/**
 * 飞书桥的纯函数层（DSK-REQ-504）：白名单、文本归一化、回复缓冲等可单测的判定逻辑。
 * 网络与 SDK 生命周期在 feishuBridge.ts；本文件不 import electron / 飞书 SDK。
 */
import type { AgentEvent, FeishuConfig } from "../shared/protocol";

/** 飞书入站事件里桥关心的最小形状（对齐 SDK im.message.receive_v1 载荷）。 */
export interface FeishuIncoming {
  /** 飞书事件 id：重推去重用。 */
  eventId?: string;
  messageId: string;
  chatId: string;
  /** "p2p" | "group"（SDK 类型是宽 string，这里同样收宽）。 */
  chatType: string;
  /** "text" | "post" | "image" | …；P1 只处理 text。 */
  messageType: string;
  senderOpenId: string | null;
  /** content 是 JSON 字符串：text 类型为 {"text":"..."}。 */
  content: string;
}

export type WhitelistVerdict = { ok: true } | { ok: false; reason: string };

/**
 * 白名单判定（安全默认收紧）：私聊按发件人；群聊要求「群 + 发件人」双白名单。
 * 白名单为空 = 拒绝一切——飞书消息等于远程驱动全工具 agent，宁可不响应也不留敞口。
 */
export function checkWhitelist(msg: FeishuIncoming, cfg: FeishuConfig): WhitelistVerdict {
  const sender = msg.senderOpenId ?? "";
  if (!sender || !cfg.allowedOpenIds.includes(sender)) {
    return { ok: false, reason: `发件人不在白名单（${sender || "无 open_id"}）` };
  }
  if (msg.chatType === "group" && !cfg.allowedChatIds.includes(msg.chatId)) {
    return { ok: false, reason: `群不在白名单（${msg.chatId}）` };
  }
  return { ok: true };
}

/** 解析 text 消息并剥离 @ 提及（群聊里 content.text 形如 "@_user_1 你好"）。非文本返回 null。 */
export function extractText(msg: FeishuIncoming): string | null {
  if (msg.messageType !== "text") return null;
  try {
    const parsed = JSON.parse(msg.content) as { text?: unknown };
    if (typeof parsed.text !== "string") return null;
    return parsed.text.replace(/@_user_\d+/g, "").trim();
  } catch {
    return null;
  }
}

/** chatId → 会话映射解析：没映射过、或会话文件已不存在（被清理）= 需要新建。 */
export function resolveChatSession(
  chatId: string,
  cfg: FeishuConfig,
  fileExists: (path: string) => boolean,
): string | null {
  const file = cfg.chatSessions[chatId];
  if (!file) return null;
  return fileExists(file) ? file : null;
}

/** 回复文本上限（飞书文本消息安全值）：超出截断并指路桌面端。 */
export const MAX_REPLY_CHARS = 3800;

export function clampReply(text: string): string {
  const body = text.trim();
  if (body.length <= MAX_REPLY_CHARS) return body;
  return `${body.slice(0, MAX_REPLY_CHARS)}\n…（过长已截断，完整内容在桌面端会话里）`;
}

// ---- 回复缓冲（runStarted 清空 → messageCommitted 取 assistant 文本 → runSettled 结算） ----

export interface ReplyBuffer {
  /** 本轮最后一条 assistant 权威文本（覆盖而非追加）。 */
  text: string;
  /** 是否收到过非空 assistant 文本（区分「没输出」与「空输出」）。 */
  hasText: boolean;
  aborted: boolean;
}

export function newReplyBuffer(): ReplyBuffer {
  return { text: "", hasText: false, aborted: false };
}

/**
 * 把一条 agent 事件喂进缓冲；本轮结算（runSettled）时返回最终文本（可能为空串），否则 null。
 * 事件是否属于受关注会话由调用方过滤；这里只按事件类型推进状态机。
 */
export function feedEvent(buffer: ReplyBuffer, event: AgentEvent): string | null {
  switch (event.type) {
    case "runStarted":
      buffer.text = "";
      buffer.hasText = false;
      buffer.aborted = false;
      return null;
    case "messageCommitted":
      // pi 约定：流刚建立时会先给一条空 assistant 消息，要跳过；message_end 是最终权威值。
      if (event.message.role === "assistant") {
        const text = event.message.blocks
          .filter((b): b is Extract<(typeof event.message.blocks)[number], { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        if (text) {
          buffer.text = text;
          buffer.hasText = true;
        }
      }
      return null;
    case "runSettled":
      buffer.aborted = event.aborted;
      return buffer.hasText ? buffer.text : "";
    default:
      return null;
  }
}

/** 已见事件去重（飞书可能重推同一条 event）：小容量 FIFO，满了挤掉最早的。 */
export class SeenEvents {
  private readonly seen = new Set<string>();

  constructor(private readonly capacity = 512) {}

  /** 返回 true = 重复事件（应忽略）。无 id 的事件视为新事件。 */
  checkAndAdd(id: string | undefined): boolean {
    if (!id) return false;
    if (this.seen.has(id)) return true;
    this.seen.add(id);
    if (this.seen.size > this.capacity) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return false;
  }
}

// ---- 流式卡片预览（P2）：textDelta 增量 → 节流 patch；结算文本仍以 ReplyBuffer 权威值为准 ----

export const STREAM_PATCH_MIN_MS = 1500;
/** 卡片预览文本上限（防超长卡片；最终回复仍有 clampReply 的权威截断）。 */
export const STREAM_PREVIEW_MAX_CHARS = 2800;

export class StreamPreview {
  private readonly blocks = new Map<number, string>();
  private lastPatchAt = 0;

  appendDelta(contentIndex: number, delta: string): void {
    this.blocks.set(contentIndex, (this.blocks.get(contentIndex) ?? "") + delta);
  }

  /** 权威块内容覆盖（blockEnd），纠正流式拼接误差。 */
  applyBlockEnd(contentIndex: number, text: string): void {
    if (text.trim()) this.blocks.set(contentIndex, text);
  }

  reset(): void {
    this.blocks.clear();
    this.lastPatchAt = 0;
  }

  render(): string {
    const parts = [...this.blocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, text]) => text.trim())
      .filter(Boolean);
    const joined = parts.join("\n\n");
    if (joined.length <= STREAM_PREVIEW_MAX_CHARS) return joined;
    return `${joined.slice(0, STREAM_PREVIEW_MAX_CHARS)}\n…（生成中，预览已截断）`;
  }

  shouldPatch(now: number, minIntervalMs = STREAM_PATCH_MIN_MS): boolean {
    return this.blocks.size > 0 && now - this.lastPatchAt >= minIntervalMs;
  }

  markPatched(now: number): void {
    this.lastPatchAt = now;
  }
}

/** 飞书 interactive 卡片（单 markdown 元素）：running 时尾部带「生成中」提示。返回卡片 JSON 字符串。 */
export function buildStreamCard(text: string, running: boolean): string {
  const body = text.trim() || "…";
  const content = running ? `${body}\n\n*（生成中…）*` : body;
  return JSON.stringify({ config: { wide_screen_mode: true }, elements: [{ tag: "markdown", content }] });
}

/**
 * 派发文本前缀（P2）：标明来源渠道与飞书发送者——会话历史与 agent 都能看出「这句话是
 * 谁在飞书发的」（Multica 同款做法：prompt 附带来源信息）。无名字时不加前缀。
 */
export function buildDispatchText(senderName: string | null, text: string): string {
  const name = senderName?.trim();
  return name ? `[飞书·${name}] ${text}` : text;
}
