/**
 * 飞书桥（DSK-REQ-504）：飞书私聊/群 @ 机器人 → 驱动本机会话，回复回发飞书。
 *
 * 职责刻意压到最小——白名单、路由、收发；派活语义全部复用子进程既有通路
 * （promptSession = 编排者派活同款：单飞提交 + followUp 排队 + pendingKind 守卫）。
 *
 * 生命周期照 serve.ts 范式（REQ-474）：句柄存在本模块里，`restartFeishuBridge()` 是唯一启动入口
 * ——boot 与「保存设置」都走它，配置改动即时重绑。自检 / 远程模式强制不启用（坑位 2：
 * 长连接集群模式随机投递，第二个实例抢事件会把消息分流到看不见的地方）。
 *
 * 安全边界：enabled 默认 false；白名单默认空 = 拒绝一切；appSecret 不落盘——
 * env（JT_FEISHU_BOT_APPID/SECRET）优先，否则运行时经 panel_secret.py 读 hub agent_credentials。
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client, Domain, EventDispatcher, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import type { AgentEvent, AppConfig, PromptOutcome } from "../shared/protocol";
import type { LogLevel } from "../shared/agentIpc";
import {
  buildDispatchText,
  buildStreamCard,
  checkWhitelist,
  clampReply,
  extractText,
  feedEvent,
  newReplyBuffer,
  resolveChatSession,
  SeenEvents,
  StreamPreview,
  type FeishuIncoming,
  type ReplyBuffer,
} from "./feishuLogic";

/** hub agent_credentials 里的键名（用户在 Panel 密钥管理页维护）。 */
const SECRET_FIELDS = { appId: "JT_FEISHU_BOT_APPID", appSecret: "JT_FEISHU_BOT_APPSECRET" };
/** panel_secret.py 所在目录（约定 agent 侧以 import 方式取值，避免明文进命令行/日志）。 */
const PANEL_SECRET_DIR = path.join(os.homedir(), ".agents", "scripts");

/** 桥需要的宿主能力（index.ts 注入，避免桥反向依赖主流程；照 ServeDeps 范式）。 */
export interface FeishuBridgeDeps {
  /** 向指定（非激活）会话派一条消息（子进程 promptSession 命令）；source=feishu 时做来源标记。 */
  promptSession(
    sessionFile: string,
    text: string,
    source?: "feishu",
  ): Promise<{ accepted: PromptOutcome; sessionId: string | null; sessionFile: string }>;
  /** 后台新建会话（子进程 createBackgroundSession 命令）。 */
  createBackgroundSession(
    cwd?: string,
    name?: string,
  ): Promise<{ sessionId: string; sessionFile: string; cwd: string }>;
  /** 同步桥关注的后台会话清单（子进程 setWatchedSessions 命令）。 */
  setWatchedSessions(files: string[]): Promise<void>;
  /**
   * 解析/自愈编排者目标（P2）：映射有效返回其会话文件；映射缺失或死映射（编排者建了但没发过
   * 消息、pi 未落盘）时新建分组编排者并持久化映射；分组不存在或创建失败返回 null。
   */
  resolveSuperTarget(groupId: string): Promise<string | null>;
  /** agent 事件订阅（停止桥时用 delete 退订）。 */
  events: { add(tap: (event: AgentEvent) => void): void; delete(tap: (event: AgentEvent) => void): void };
  /** 每次事件现读配置（白名单/映射改动即时生效）。 */
  getConfig(): AppConfig;
  /** 持久化 chatId → sessionFile（写配置由宿主负责）。 */
  persistChatSession(chatId: string, sessionFile: string): void;
  log(level: LogLevel, message: string): void;
  bootError(message: string): void;
}

interface Credentials {
  appId: string;
  appSecret: string;
}

/** 取凭证：env 覆盖优先（与 panel_secret.py 同语义），否则经它读 hub（值只进内存，不落盘不进日志）。 */
async function loadCredentials(log: (level: LogLevel, message: string) => void): Promise<Credentials> {
  const envAppId = process.env[SECRET_FIELDS.appId]?.trim();
  const envSecret = process.env[SECRET_FIELDS.appSecret]?.trim();
  if (envAppId && envSecret) {
    log("info", "[feishu] 凭证来自环境变量");
    return { appId: envAppId, appSecret: envSecret };
  }
  const read = (field: string) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        "python3",
        [
          "-c",
          `import sys; sys.path.insert(0, ${JSON.stringify(PANEL_SECRET_DIR)}); import panel_secret as ps; print(ps.get(${JSON.stringify(field)}))`,
        ],
        { encoding: "utf8", timeout: 15_000 },
        (err, stdout) => (err ? reject(err) : resolve(stdout.trim())),
      );
    });
  const [appId, appSecret] = await Promise.all([read(SECRET_FIELDS.appId), read(SECRET_FIELDS.appSecret)]);
  if (!appId || !appSecret) {
    throw new Error(
      `hub agent_credentials（${SECRET_FIELDS.appId}/${SECRET_FIELDS.appSecret}）里取不到凭证，也没设同名环境变量`,
    );
  }
  log("info", "[feishu] 凭证来自 hub agent_credentials");
  return { appId, appSecret };
}

/** SDK im.message.receive_v1 的载荷形状（收窄为桥关心的字段）。 */
interface ReceiveV1Data {
  event_id?: string;
  message: {
    message_id: string;
    chat_id: string;
    chat_type: string;
    message_type: string;
    content: string;
  };
  sender?: { sender_id?: { open_id?: string } };
}

export class FeishuBridge {
  private client: Client | null = null;
  private ws: WSClient | null = null;
  /** sessionId → chatId：把 watched 会话的事件关联回飞书会话。 */
  private readonly sessionToChat = new Map<string, string>();
  /** 正在跑的一轮回复缓冲（sessionId → buffer）。 */
  private readonly buffers = new Map<string, ReplyBuffer>();
  /** 流式卡片（sessionId → 卡片句柄）：textDelta 节流 patch，结算写权威全文。 */
  private readonly streams = new Map<
    string,
    { chatId: string; messageId: string; preview: StreamPreview; lastPatchAt: number }
  >();
  /** chatId → 发送者/聊天名（chats API 解析缓存；空串 = 解析过但失败，避免重复打 API）。 */
  private readonly nameCache = new Map<string, string>();
  /** 当前 watch 清单（已下发给子进程的）。 */
  private readonly watched = new Set<string>();
  private readonly seen = new SeenEvents();
  private readonly tap: (event: AgentEvent) => void;

  private constructor(
    private readonly deps: FeishuBridgeDeps,
    private readonly credentials: Credentials,
  ) {
    this.client = new Client({
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      domain: Domain.Feishu,
    });
    this.tap = (event) => this.onAgentEvent(event);
    deps.events.add(this.tap);
  }

  /** 建长连接并开始收事件；失败抛错由 restartFeishuBridge 统一处理。 */
  static async start(deps: FeishuBridgeDeps, config: AppConfig): Promise<FeishuBridge> {
    const credentials = await loadCredentials(deps.log);
    const bridge = new FeishuBridge(deps, credentials);
    await bridge.connect();
    // 启动即恢复映射里还活着的会话关注（Agent 子进程重启后 watchedFiles 清零，这里补上）。
    for (const sessionFile of Object.values(config.feishu.chatSessions)) {
      if (fs.existsSync(sessionFile)) bridge.watched.add(sessionFile);
    }
    if (bridge.watched.size > 0) await deps.setWatchedSessions([...bridge.watched]);
    return bridge;
  }

  private async connect(): Promise<void> {
    const dispatcher = new EventDispatcher({});
    dispatcher.register({
      "im.message.receive_v1": (data) => {
        // 3 秒 ACK 规则：handler 只做轻判定 + 占位回复，重活全部异步（不 await）。
        void this.onIncoming(data as unknown as ReceiveV1Data);
      },
    });
    this.ws = new WSClient({
      appId: this.credentials.appId,
      appSecret: this.credentials.appSecret,
      loggerLevel: LoggerLevel.warn,
    });
    await this.ws.start({ eventDispatcher: dispatcher });
  }

  /** 关长连接 + 退订事件；幂等。 */
  async stop(): Promise<void> {
    this.deps.events.delete(this.tap);
    const ws = this.ws;
    this.ws = null;
    this.client = null;
    this.sessionToChat.clear();
    this.buffers.clear();
    this.watched.clear();
    this.streams.clear();
    this.nameCache.clear();
    if (!ws) return;
    try {
      await Promise.race([ws.close(), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    } catch (err) {
      this.deps.log("warn", `[feishu] 关闭长连接异常（忽略）：${errorMessage(err)}`);
    }
  }

  // ---- 入站 ------------------------------------------------------------

  private async onIncoming(data: ReceiveV1Data): Promise<void> {
    const raw = data.message;
    if (!raw?.chat_id || !raw.message_id) return;
    const msg: FeishuIncoming = {
      eventId: data.event_id,
      messageId: raw.message_id,
      chatId: raw.chat_id,
      chatType: raw.chat_type ?? "",
      messageType: raw.message_type ?? "",
      senderOpenId: data.sender?.sender_id?.open_id ?? null,
      content: raw.content ?? "",
    };
    if (this.seen.checkAndAdd(msg.eventId)) return;
    const cfg = this.deps.getConfig().feishu;
    const verdict = checkWhitelist(msg, cfg);
    if (!verdict.ok) {
      this.deps.log("info", `[feishu] 忽略消息（${msg.chatType}）：${verdict.reason}`);
      return;
    }
    const text = extractText(msg);
    if (!text) {
      await this.sendText(msg.chatId, "（暂时只读得懂文本消息）");
      return;
    }
    const senderName = await this.resolveSenderName(msg);
    this.deps.log(
      "info",
      `[feishu] 收到 ${msg.chatType} 消息（${senderName ?? msg.senderOpenId?.slice(0, 10) ?? "未知发送者"}）：${text.slice(0, 60)}`,
    );
    // 占位回复先走（3 秒规则），真正的派发异步进行。
    await this.sendText(msg.chatId, "🔧 已收到，正在处理…");
    void this.dispatch(msg.chatId, buildDispatchText(senderName, text), cfg);
  }

  /** 发送者名解析链：手配 senderNames → chats API（p2p 会话名=对方名；群聊=群名，按 chat 缓存）→ null。 */
  private async resolveSenderName(msg: FeishuIncoming): Promise<string | null> {
    const manual = this.deps.getConfig().feishu.senderNames?.[msg.senderOpenId ?? ""];
    if (manual?.trim()) return manual.trim();
    const cached = this.nameCache.get(msg.chatId);
    if (cached !== undefined) return cached || null;
    if (this.client) {
      try {
        const res = (await this.client.im.chat.get({ params: { chat_id: msg.chatId } })) as {
          data?: { name?: string };
        };
        const name = res?.data?.name?.trim() || "";
        this.nameCache.set(msg.chatId, name);
        if (name) return name;
      } catch (err) {
        this.deps.log("warn", `[feishu] 解析聊天名称失败（降级 open_id）：${errorMessage(err)}`);
        this.nameCache.set(msg.chatId, "");
      }
    }
    return null;
  }

  /** 解析/新建会话 → 确保关注 → 派发。任何失败都以文本回给飞书侧（不静默吞）。 */
  private async dispatch(chatId: string, text: string, cfg: AppConfig["feishu"]): Promise<void> {
    try {
      // 路由优先级（P2）：显式 chatSessions → targetGroupId 指向的分组编排者（缺失/死映射自愈新建）→ 新建后台会话。
      let sessionFile = resolveChatSession(chatId, cfg, (p) => fs.existsSync(p));
      if (!sessionFile && cfg.targetGroupId) {
        const superFile = await this.deps.resolveSuperTarget(cfg.targetGroupId);
        if (!superFile) {
          await this.sendText(chatId, `⚠️ 目标分组（${cfg.targetGroupId}）没有可用的编排者（创建失败或分组不存在）`);
          return;
        }
        sessionFile = superFile;
        this.deps.log("info", `[feishu] ${chatId} 路由到分组编排者（${cfg.targetGroupId}）→ ${superFile}`);
      }
      if (!sessionFile) {
        const created = await this.deps.createBackgroundSession(cfg.cwd || undefined, `feishu:${chatId.slice(-6)}`);
        sessionFile = created.sessionFile;
        this.sessionToChat.set(created.sessionId, chatId);
        this.deps.persistChatSession(chatId, sessionFile);
        this.deps.log("info", `[feishu] 已为 ${chatId} 新建后台会话 ${sessionFile}`);
      }
      if (!this.watched.has(sessionFile)) {
        this.watched.add(sessionFile);
        await this.deps.setWatchedSessions([...this.watched]);
      }
      const result = await this.deps.promptSession(sessionFile, text, "feishu");
      if (result.sessionId) this.sessionToChat.set(result.sessionId, chatId);
      this.deps.log("info", `[feishu] 已派发（${result.accepted}）→ ${sessionFile}`);
      // 已开跑：建流式卡片（排队则不建，回复走 settle 的文本路径）。
      if (result.accepted === "started" && result.sessionId) {
        await this.startStream(result.sessionId, chatId);
      }
    } catch (err) {
      const message = errorMessage(err);
      this.deps.log("warn", `[feishu] 派发失败：${message}`);
      await this.sendText(chatId, `⚠️ 派发失败：${message}`);
    }
  }

  /** 开跑即建流式卡片：后续 textDelta 节流 patch，结算写权威全文；创建失败退化为文本回复路径。 */
  private async startStream(sessionId: string, chatId: string): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      const res = (await client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: chatId, msg_type: "interactive", content: buildStreamCard("", true) },
      })) as { data?: { message_id?: string } };
      const messageId = res?.data?.message_id;
      if (!messageId) throw new Error("响应里没有 message_id");
      this.streams.set(sessionId, { chatId, messageId, preview: new StreamPreview(), lastPatchAt: Date.now() });
    } catch (err) {
      this.deps.log("warn", `[feishu] 流式卡片创建失败（退化为文本回复）：${errorMessage(err)}`);
    }
  }

  private async patchCard(messageId: string, content: string): Promise<void> {
    const client = this.client;
    if (!client || !messageId) return;
    try {
      await client.im.message.patch({ path: { message_id: messageId }, data: { content } });
    } catch (err) {
      this.deps.log("warn", `[feishu] 卡片更新失败（忽略）：${errorMessage(err)}`);
    }
  }

  // ---- 出站 / 事件回发 --------------------------------------------------

  private async sendText(chatId: string, text: string): Promise<void> {
    const client = this.client;
    if (!client || !chatId) return;
    try {
      await client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) },
      });
    } catch (err) {
      this.deps.log("warn", `[feishu] 回发失败（${chatId}）：${errorMessage(err)}`);
    }
  }

  /** agent 事件 → 流式预览 + 回复缓冲；runSettled 时把权威全文回发对应会话的 chat。 */
  private onAgentEvent(event: AgentEvent): void {
    const chatId = this.sessionToChat.get(event.sessionId);
    if (!chatId) return;
    const stream = this.streams.get(event.sessionId);
    if (stream && event.type === "textDelta") {
      // 流式预览：节流 patch 卡片（结算后走权威文本路径，这里只管“看起来在动”）。
      stream.preview.appendDelta(event.contentIndex, event.delta);
      const now = Date.now();
      if (stream.preview.shouldPatch(now)) {
        stream.lastPatchAt = now;
        void this.patchCard(stream.messageId, buildStreamCard(stream.preview.render(), true));
      }
      return;
    }
    if (stream && event.type === "blockEnd" && event.block.type === "text") {
      // 权威块覆盖，纠正流式拼接误差；不触发 patch（由下一个 textDelta 或结算统一推）。
      stream.preview.applyBlockEnd(event.contentIndex, event.block.text);
      return;
    }
    let buffer = this.buffers.get(event.sessionId);
    if (!buffer) {
      // 首个事件不一定是 runStarted（桥可能中途接管关注）：缺缓冲就现建。
      buffer = newReplyBuffer();
      this.buffers.set(event.sessionId, buffer);
    }
    const settled = feedEvent(buffer, event);
    if (settled === null) return;
    this.buffers.delete(event.sessionId);
    let reply = settled.trim();
    if (buffer.aborted) reply = `（已中止）${reply}`.trim();
    if (!reply) reply = "（本轮没有文本输出）";
    if (stream) {
      this.streams.delete(event.sessionId);
      void this.patchCard(stream.messageId, buildStreamCard(clampReply(reply), false));
      this.deps.log("info", `[feishu] 已回发（卡片定稿）${reply.length} 字 → ${chatId}`);
      return;
    }
    void this.sendText(chatId, clampReply(reply));
    this.deps.log("info", `[feishu] 已回发 ${reply.length} 字 → ${chatId}`);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---- 模块级句柄（照 serve.ts REQ-474 范式） -----------------------------

let active: FeishuBridge | null = null;

/** 现在在跑的桥；没开就是 null。 */
export function currentFeishuBridge(): FeishuBridge | null {
  return active;
}

/** 停桥：关长连接 + 退订事件。幂等。 */
export async function stopFeishuBridge(): Promise<void> {
  const handle = active;
  active = null;
  if (!handle) return;
  await handle.stop();
  console.log("[feishu] 桥已停止");
}

/**
 * 按配置启动/重绑桥（幂等，boot 与「保存设置」共用同一条路径）。
 * 开启条件：feishu.enabled 且非远程模式；自检实例强制跳过（坑位 2：绝不与正式实例抢事件）。
 */
export async function restartFeishuBridge(deps: FeishuBridgeDeps, config: AppConfig): Promise<void> {
  await stopFeishuBridge();
  const selfTest = Boolean(process.env.DESKTOP_AGENT_SELFTEST);
  const wanted = config.feishu.enabled && !config.remote && !selfTest;
  if (!wanted) return;
  try {
    active = await FeishuBridge.start(deps, config);
  } catch (err) {
    active = null;
    deps.bootError(`飞书桥启动失败：${errorMessage(err)}`);
  }
}
