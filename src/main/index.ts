/**
 * 主进程入口：装配窗口、快捷键、IPC 与 Agent 子进程。
 * 这里只做启动与编排，各能力的实现都在同目录的单个模块里。
 */
import { app, dialog } from "electron";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentProcess } from "./agentProcess";
import { remoteLink } from "./agentLink";
import { currentServe, restartServe, type ServeRuntimeDeps } from "./serve";
import { restartFeishuBridge, stopFeishuBridge, type FeishuBridgeDeps } from "./feishuBridge";
import { configPath, getConfig, loadConfig, saveConfig } from "./config";
import { legacyKWinWarning } from "./legacy";
import { registerIpc, type CommandHandlers } from "./ipc";
import { registerToggleShortcut, unregisterShortcut, unregisterShortcuts } from "./shortcut";
import { isShortcutOptIn, planShortcut } from "./shortcutPolicy";
import { runSelfTest } from "./selftest";
import { resolveStatusMachine } from "@shared/statusMachine";
import {
  decideApprovalQueue,
  enqueueApprovalQueue,
  fetchApprovalQueue,
  fetchDeployFreeze,
  setDeployFreeze,
  setPanelCmdqPool,
  withdrawApprovalQueue,
} from "./panel-client";
import { probeEdge } from "./edgeProbe";
import { hubTrafficSummary } from "./hubTraffic";
import {
  cancelCmdqTask,
  fetchCmdqPoolConfig,
  listCmdqTasks,
  readCmdqOutput,
  saveCmdqPoolConfig,
  steerCmdqTask,
} from "./cmdqClient";
import { decideApprovalItem } from "./approvalRouter";
import { findMetaForOutputFile, listSubagentRuns, locateSubagentLog, readSubagentRun, readSubagentTranscript } from "./subagentLogs";
import {
  fetchGitBlame,
  fetchProjectRequirements,
  fetchRequirementBranchNames,
  fetchRequirementDiff,
  fetchRequirementReleaseBundle,
  fetchRequirementReviewBundle,
  fetchProjectStateMachines,
  fetchRequirementBrief,
  fetchRequirementStatusFlow,
  fetchRequirementRoster,
  fetchSessionRequirements,
  setRequirementProductTester,
  fetchOnesTasks,
  parseOnesRef,
  setRequirementOnes,
  generateRequirementDiff,
  setRequirementStatus,
  setRequirementUserDriven,
  associateRequirementSession,
} from "./panel-client";
import { planUserDrivenRelease, type UserDrivenDetail } from "./userDrivenRelease";
import {
  applyWindowSize,
  closeWindow,
  createMainWindow,
  isMaximized,
  mainWindow,
  minimizeWindow,
  showWindow,
  toggleMaximize,
  toggleWindow,
} from "./window";
import { formatScheduleExpr, sanitizeSchedules } from "../agent/super-schedule";
import type { SuperScheduleItem } from "../shared/protocol";
import { AGENT_BOOT_ERROR_CHANNEL, AGENT_EVENT_CHANNEL, AGENT_RESET_CHANNEL, EXTERNAL_ASK_CHANNEL } from "../shared/bridge";
import { askText, wantsServe, wantsToggle } from "./args";
import type { EventChannel, EventPayloads } from "../shared/bridge";
import type { AgentInitOptions, AgentStatus } from "../shared/agentIpc";
import type { AppConfig } from "../shared/protocol";

// 远程模式下不拉起本机子进程，而是连到对端的 serve 实例；两者只差一个传输工厂。
let agent = new AgentProcess();
let lastAgentStatus: AgentStatus | null = null;
/** 远程模式的目标描述（标题栏展示用）。 */
let remoteInfo: { host: string; port: number } | null = null;

// 配置固定放在 appData/desktop-agent（Linux: ~/.config/desktop-agent），单实例锁也在这个目录。
app.setName("desktop-agent");

// 自检与正式版互不干扰：自检用独立的 userData（单实例锁和配置都按它算）。
// 不然用户正开着应用时，自检实例拿不到锁会静默退出，还会把用户的窗口弹到前台。
// 自检里拉起的第二个实例只继承 DESKTOP_AGENT_USERDATA、不继承自检开关：它只负责转交参数，
// 绝不能自己也变成一个跑自检的完整实例（否则会一环扣一环地互相拉起）。
const selfTestDir = process.env.DESKTOP_AGENT_SELFTEST
  ? path.resolve(process.env.DESKTOP_AGENT_SELFTEST)
  : null;
const userDataOverride = selfTestDir
  ? path.join(selfTestDir, "userData")
  : process.env.DESKTOP_AGENT_USERDATA || null;
if (userDataOverride) app.setPath("userData", userDataOverride);

// 诊断开关（REQ-346）：设置端口后可让 CDP 附加到本实例（隔离 userData + 调试端口 =
// 完全独立的可测量实例，用于定位「切换卡」这类只能真机复现的问题）。
const remoteDebugPort = process.env.DESKTOP_AGENT_REMOTE_DEBUG_PORT;
if (remoteDebugPort) app.commandLine.appendSwitch("remote-debugging-port", remoteDebugPort);

if (!app.requestSingleInstanceLock()) {
  // 已有实例在跑：它那边会收到 second-instance 并把窗口带到前台，这里直接退出。
  app.quit();
} else {
  wireAppEvents();
  app
    .whenReady()
    .then(boot)
    .catch((err: unknown) => {
      console.error("启动失败：", err);
      app.quit();
    });
}

/** 系统的目录选择框。用户取消时返回 null。 */
async function pickDirectory(defaultPath: string | null): Promise<string | null> {
  const options: Electron.OpenDialogOptions = {
    title: "选择 Agent 的工作目录",
    properties: ["openDirectory", "createDirectory"],
    ...(defaultPath && isDirectory(defaultPath) ? { defaultPath } : {}),
  };
  const win = mainWindow();
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 退出后删除自检用的 userData。只认「某个目录/userData」这一种形状，路径不是这样就不删——
 * 它来自环境变量，不能因为一个奇怪的取值删错东西。
 */
function scheduleUserDataCleanup(dir: string): void {
  const parent = path.dirname(dir);
  if (path.basename(dir) !== "userData" || parent === path.parse(dir).root || parent === os.homedir()) return;
  spawn("sh", ["-c", 'sleep 2; rm -rf -- "$1"', "desktop-agent-cleanup", dir], {
    detached: true,
    stdio: "ignore",
  }).unref();
}

function wireAppEvents(): void {
  // 再启动一次 = 想看界面；`desktop-agent toggle` / `desktop-agent ask "<问题>"` 也走这里，
  // 参数由已经在跑的实例处理，新实例拿不到单实例锁后自行退出。
  app.on("second-instance", (_event, argv: string[]) => {
    // 外部程序代用户提问，等同于在输入框里发了一句。
    const text = askText(argv);
    if (text !== null) {
      showWindow();
      sendToRenderer(EXTERNAL_ASK_CHANNEL, text);
      return;
    }
    if (wantsToggle(argv)) toggleWindow();
    else showWindow();
  });
  // 所有窗口都关了 = 退出（没有托盘常驻）；走 app.quit() 让 will-quit 里的 Agent 收尾跑完。
  app.on("window-all-closed", () => app.quit());
  app.on("activate", () => showWindow());
  app.on("will-quit", (event) => {
    // 真正退出前等 Agent 收尾（会话落盘）。拦下默认退出后必须自己调 app.exit。
    event.preventDefault();
    unregisterShortcuts();
    const startedAt = Date.now();
    // 先停飞书桥（不再受理新消息），再收 Agent（等会话落盘）。
    void stopFeishuBridge()
      .catch((err: unknown) => console.error("飞书桥关闭失败：", err))
      .finally(() => {
        void agent
          .shutdown()
          .catch((err: unknown) => console.error("Agent 关闭失败：", err))
          .finally(() => {
            console.log(`[quit] Agent 已收尾（${Date.now() - startedAt}ms），退出`);
            app.exit();
          });
      });
  });

  wireAgentStreams();
}

/**
 * 把 agent 的三条流接到本地窗口（并在 serve 开启时同步广播给远程客户端）。
 * 远程模式下 agent 会被换成 socket 实现，所以单独抽出来便于重挂。
 */
function wireAgentStreams(): void {
  // 编排者定时任务（REQ-443 P3）：宿主是调度者，写 SSOT 只经主进程。清洗在读取时已做过，
  // 这里再过一遍防脏数据（宿主可能在重启前写过老格式）。
  agent.onSuperSchedulesChanged.add((superSchedules) => {
    const cfg = getConfig();
    const next = sanitizeSuperSchedules(superSchedules);
    if (JSON.stringify(next) === JSON.stringify(cfg.superSchedules ?? {})) return;
    try {
      saveConfig({ ...cfg, superSchedules: next });
    } catch (err) {
      console.error(`[super] 定时任务持久化失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });
  // 审批队列入队（DSH-REQ-480）：宿主每产出一条待裁决项就 POST 到 hub。入队是旁路——失败只记日志，
  // 不回压给发起方（对话框照常在会话里等人点，编排者照常被通知），下次有待决项时自然会再试。
  agent.onApprovalQueueItem.add((item) => {
    void enqueueApprovalQueue({ item, configUrl: getConfig().panelUrl })
      .then((res) => {
        if (!res.ok) {
          console.warn(`[approval] 入队失败（${item.source.kind} / ${item.type}）：${res.error}`);
          return;
        }
        console.log(
          `[approval] 已入队 ${res.item?.id ?? "?"}（${item.source.kind} / ${item.type}${res.deduped ? "，已有同来源待决项" : ""}）`,
        );
      })
      .catch((err: unknown) => {
        console.warn(`[approval] 入队异常（${item.source.kind}）：${errorMessage(err)}`);
      });
  });
  // 直答自动完结（DSK-REQ-491）：用户已在会话里亲手答了入过队的对话框，hub 上的对应 pending
  // 项不该再等人裁决。查同来源的 pending 项落裁决（decidedBy=会话内直答），找不到就静默——
  // 入队失败/被面板先裁决/条目过期都属正常，对话框本身已经答完，不需要回压。
  agent.onApprovalAutoDecide.add(({ sessionFile, dialogId, choice }) => {
    void (async () => {
      const list = await fetchApprovalQueue({ status: "pending", configUrl: getConfig().panelUrl });
      if (!list.ok) {
        console.warn(`[approval] 直答完结查队列失败：${list.error}`);
        return;
      }
      const matched = list.items.find(
        (it) =>
          it.source.kind === "sibling-dialog" &&
          it.source.dialogId === dialogId &&
          (it.source.sessionFile ?? "") === sessionFile,
      );
      if (!matched) return;
      const res = await decideApprovalQueue({
        id: matched.id,
        choice,
        version: matched.version,
        decidedBy: "会话内直答",
        configUrl: getConfig().panelUrl,
      });
      if (res.ok) console.log(`[approval] 直答自动完结 ${res.item.id} → ${choice.slice(0, 80)}`);
      else console.warn(`[approval] 直答自动完结失败（${matched.id}）：${res.error}`);
    })().catch((err: unknown) => {
      console.warn(`[approval] 直答自动完结异常：${errorMessage(err)}`);
    });
  });
  // 取消自动撤回（DSK-REQ-502）：用户关闭/取消了已入队的对话框，hub 上的对应 pending 项
  // 不该再等人答（没人会答，hub 也不会自动收）——查同来源的 pending 项落撤回。
  // 找不到就静默：入队失败/已被面板裁决/条目已终态都属正常，弹窗本身已关闭，不需要回压。
  agent.onApprovalAutoWithdraw.add(({ sessionFile, dialogId, reason }) => {
    void (async () => {
      const list = await fetchApprovalQueue({ status: "pending", configUrl: getConfig().panelUrl });
      if (!list.ok) {
        console.warn(`[approval] 取消撤回查队列失败：${list.error}`);
        return;
      }
      const matched = list.items.find(
        (it) =>
          it.source.kind === "sibling-dialog" &&
          it.source.dialogId === dialogId &&
          (it.source.sessionFile ?? "") === sessionFile,
      );
      if (!matched) return;
      const res = await withdrawApprovalQueue({ id: matched.id, reason, configUrl: getConfig().panelUrl });
      if (res.ok) console.log(`[approval] 取消自动撤回 ${res.item.id}（${reason}）`);
      else console.warn(`[approval] 取消自动撤回失败（${matched.id}）：${res.error}`);
    })().catch((err: unknown) => {
      console.warn(`[approval] 取消自动撤回异常：${errorMessage(err)}`);
    });
  });
  agent.onEvent.add((event) => {
    sendToRenderer(AGENT_EVENT_CHANNEL, event);
    currentServe()?.broadcast({ kind: "event", event });
  });
  agent.onLog.add((level, message) => {
    if (level === "error") console.error(`[agent] ${message}`);
    else if (level === "warn") console.warn(`[agent] ${message}`);
    else console.log(`[agent] ${message}`);
    currentServe()?.broadcast({ kind: "log", level, message });
  });
  agent.onStatus.add((status) => {
    lastAgentStatus = status;
    currentServe()?.broadcast({ kind: "status", status });
    if (status === "restarting") sendBootError("Agent 子进程意外退出，正在重启…");
    if (status === "crashed") {
      sendBootError("Agent 子进程反复崩溃，已停止自动重启。请退出应用后重试，并查看终端日志。");
    }
  });
}

/**
 * serve 运行时依赖：转发命令到本机 agent，并把配置读写 / 报错交回宿主这一层。
 * 每次启动现取——`agent` 会被远程模式换成 socket 实现，闭包里读当前值。
 */
function serveDeps(): ServeRuntimeDeps {
  return {
    sendCommand: (payload) => agent.sendCommand(payload),
    getConfig: () => getConfig(),
    applyConfig: (next) => applyConfig(next),
    log: (level, message) => {
      if (level === "error") console.error(message);
      else if (level === "warn") console.warn(message);
      else console.log(message);
    },
    persistToken: (token) => {
      saveConfig({ ...getConfig(), serve: { ...getConfig().serve, token } });
      console.log(`[serve] 已生成访问 token 并写入配置：${configPath()}`);
    },
    bootError: (message) => sendBootError(message),
  };
}

/**
 * 启动 / 停止 serve（本机被远程接管）。
 * 具体语义全在 serve.ts 的 restartServe：先停再按配置起，远程模式下不提供 serve（避免成环）。
 */
async function maybeStartServe(config: AppConfig, forceByFlag: boolean): Promise<void> {
  await restartServe(serveDeps(), config, { forceByFlag });
}

/** 飞书桥运行时依赖：派活走子进程命令，事件/配置/持久化交回宿主这一层。 */
function feishuBridgeDeps(): FeishuBridgeDeps {
  return {
    promptSession: (sessionFile, text, source) => agent.promptSession(sessionFile, text, source),
    createBackgroundSession: (cwd, name) => agent.createBackgroundSession(cwd, name),
    setWatchedSessions: (files) => agent.setWatchedSessions(files),
    resolveSuperTarget: async (groupId) => {
      const cfg = getConfig();
      const group = cfg.groups.find((g) => g.id === groupId);
      if (!group) return null;
      const mapped = cfg.superAgents?.[groupId];
      if (mapped && fs.existsSync(mapped)) return mapped;
      // 映射缺失/死映射（编排者建了但没发过消息，pi 未落盘，启动对账会清掉）：新建分组编排者
      // 并持久化映射 + 热推子进程。注意 newSuperAgent 走渲染层建编排者的同一条路径，会把新会话
      // 接成界面当前会话——编排者首次启用时用户正在看的会话会被切走一次，属既有语义。
      const created = await agent.newSuperAgent(group.path);
      const file = created.sessionFile;
      if (!file) return null;
      const superAgents = { ...(cfg.superAgents ?? {}), [groupId]: file };
      saveConfig({ ...cfg, superAgents });
      await agent.setSuperAgents(superAgents);
      console.log(`[feishu] 已为目标分组新建编排者会话：${groupId} → ${file}`);
      return file;
    },
    events: {
      add: (tap) => agent.onEvent.add(tap),
      delete: (tap) => agent.onEvent.delete(tap),
    },
    getConfig: () => getConfig(),
    persistChatSession: (chatId, sessionFile) => {
      const cfg = getConfig();
      saveConfig({
        ...cfg,
        feishu: { ...cfg.feishu, chatSessions: { ...cfg.feishu.chatSessions, [chatId]: sessionFile } },
      });
      console.log(`[feishu] 会话映射已持久化：${chatId} → ${sessionFile}`);
    },
    log: (level, message) => {
      if (level === "error") console.error(message);
      else if (level === "warn") console.warn(message);
      else console.log(message);
    },
    bootError: (message) => sendBootError(message),
  };
}

/** 启动 / 停止飞书桥（DSK-REQ-504）：具体语义全在 feishuBridge.ts 的 restartFeishuBridge。 */
async function maybeStartFeishu(config: AppConfig): Promise<void> {
  await restartFeishuBridge(feishuBridgeDeps(), config);
}

async function boot(): Promise<void> {
  const loaded = loadConfig();
  const config = loaded.config;
  const warnings = loaded.warnings;
  // 旧版的 KWin 脚本会在合成器层抢占快捷键，新版启动时提示用户卸载。
  const legacy = process.platform === "linux" ? legacyKWinWarning(os.homedir()) : null;
  if (legacy) warnings.push(legacy);

  // 首次启动直接显示窗口；按记住的偏好恢复最大化。
  const win = createMainWindow();
  win.once("ready-to-show", () => showWindow());
  win.webContents.once("did-finish-load", () => {
    for (const warning of warnings) sendBootError(warning);
  });

  // 远程模式：连对端 serve 实例，不拉本机子进程（工具在对端执行）。
  if (config.remote) {
    remoteInfo = { host: config.remote.host, port: config.remote.port };
    agent = new AgentProcess(remoteLink(config.remote));
    wireAgentStreams();
    console.log(`[remote] 连接 ${config.remote.host}:${config.remote.port}`);
  }

  registerIpc(createHandlers());
  applyShortcut(config.toggleShortcut);

  try {
    await agent.start(agentOptions(config));
  } catch (err) {
    sendBootError(
      remoteInfo
        ? `连接远程实例失败（${remoteInfo.host}:${remoteInfo.port}）：${errorMessage(err)}`
        : `Agent 启动失败：${errorMessage(err)}`,
    );
  }

  await maybeStartServe(config, wantsServe(process.argv));

  // 飞书桥（DSK-REQ-504）：enabled 且本机模式下才建长连接；自检/远程模式在 restart 内部强制跳过。
  await maybeStartFeishu(config);

  // 端到端自检：跑完直接退出，退出码即结果。
  const selfTestDir = process.env.DESKTOP_AGENT_SELFTEST;
  if (selfTestDir) {
    const code = await runSelfTest(
      {
        win,
        agent,
        agentStatus: () => lastAgentStatus,
        applyConfig,
        getConfig,
        toggleMaximize,
        isMaximized,
      },
      selfTestDir,
    );
    // Chromium 在退出过程中还会往 userData 里写几个收尾文件，当场删不干净：起一个脱离进程的延时清理。
    scheduleUserDataCleanup(app.getPath("userData"));
    app.exit(code);
  }
}

/**
 * 关闭会话后解除「亲自控制」标记（DSH-REQ-481）：只解除 auto 来源且依据这个会话的标记。
 * 只读 hub（会话绑定需求 + 逐条判定字段）→ 纯函数算命中 → 逐条写回 false。
 * 整段 try/catch：失败只记 warn，`ok:false` 带回，关闭会话流程不受影响。
 */
async function releaseUserDriven(
  sessionId: string | null,
): Promise<{ ok: boolean; released: string[]; error?: string }> {
  if (!sessionId) return { ok: true, released: [] };
  try {
    const configUrl = getConfig().panelUrl;
    const bundle = await fetchSessionRequirements({ sessionId, configUrl });
    const boundReqIds = bundle.requirements.map((req) => req.id);
    if (boundReqIds.length === 0) return { ok: true, released: [] };
    const details: UserDrivenDetail[] = [];
    for (const reqId of boundReqIds) {
      // 单条取不到就跳过：宁可留一个标记，也不拿猜测去解别人的标记。
      try {
        const brief = await fetchRequirementBrief({ reqId, configUrl });
        details.push({ reqId, ...brief });
      } catch (err) {
        console.warn(`[user-driven] 取 ${reqId} 判定字段失败：${errorMessage(err)}`);
      }
    }
    const released: string[] = [];
    for (const reqId of planUserDrivenRelease(boundReqIds, details, sessionId)) {
      try {
        await setRequirementUserDriven({
          reqId,
          userDriven: false,
          source: "auto",
          sessionId,
          reason: "session-closed",
          configUrl,
        });
        released.push(reqId);
      } catch (err) {
        console.warn(`[user-driven] 解除 ${reqId} 失败：${errorMessage(err)}`);
      }
    }
    return { ok: true, released };
  } catch (err) {
    const message = errorMessage(err);
    console.warn(`[user-driven] 关闭会话后解除标记失败（${sessionId}）：${message}`);
    return { ok: false, released: [], error: message };
  }
}

function createHandlers(): CommandHandlers {
  return {
    agent_state: () => agent.state(),
    agent_send: ({ text, streamingBehavior, images, target }) => agent.prompt(text, streamingBehavior, images, target),
    agent_send_super: ({ text, images, groupPath }) => agent.promptSuper(text, images, groupPath),
    agent_abort: (args) => agent.abort(args?.target),
    // fork 旁路会话（REQ-445）
    agent_fork_create: () => agent.forkCreate(),
    agent_fork_sync: () => agent.forkSync(),
    agent_fork_close: () => agent.forkClose(),
    agent_fork_state: () => agent.forkState(),
    agent_new_session: (args) => agent.newSession(args?.cwd),
    agent_switch_session: ({ sessionPath }) => agent.switchSession(sessionPath),
    agent_set_pool_config: ({ poolSize, hotPoolSize, idleSuspendMs }) =>
      agent.setPoolConfig(poolSize, idleSuspendMs, [], hotPoolSize),
    agent_set_super_agents: ({ superAgents }) => agent.setSuperAgents(superAgents),
    agent_new_super_agent: ({ cwd }) => agent.newSuperAgent(cwd),
    agent_set_super_config: ({ superAgent }) => agent.setSuperConfig(superAgent),
    agent_set_super_schedules: ({ superSchedules }) => agent.setSuperSchedules(sanitizeSuperSchedules(superSchedules)),
    agent_super_group_status: ({ cwd }) => agent.superGroupStatus(cwd),
    agent_earlier_messages: ({ fromEnd, count }) => agent.earlierMessages(fromEnd, count),
    agent_user_messages: () => agent.userMessages(),
    agent_navigate_to_message: ({ entryId }) => agent.navigateToMessage(entryId),
    agent_stats: () => agent.stats(),
    agent_set_model: async ({ provider, modelId, persist }) => {
      await agent.setModel(provider, modelId, persist);
    },
    agent_set_thinking_level: ({ level }) => agent.setThinkingLevel(level),
    agent_extension_ui_response: ({ response }) => agent.respondExtensionUi(response),
    agent_sessions: () => agent.sessions(),
    agent_sessions_all: ({ cwds }) => agent.sessionsAll(cwds),
    agent_commands: () => agent.commands(),
    // 桌面端实现的 pi 内置命令（REQ-458）：/reload 与 /compact
    agent_reload: () => agent.reload(),
    agent_compact: ({ customInstructions }) => agent.compact(customInstructions),
    agent_models: () => agent.models(),
    // 审批队列（DSH-REQ-480）：列表读 hub；裁决 = hub 落裁决 + 按来源回写发起方（路由见 approvalRouter）。
    agent_approval_list: async (args) => {
      const res = await fetchApprovalQueue({ status: args?.status, configUrl: getConfig().panelUrl });
      if (!res.ok) throw new Error(res.error);
      return { items: res.items };
    },
    agent_approval_decide: (args) =>
      decideApprovalItem(args, {
        decide: (req) =>
          decideApprovalQueue({ ...req, configUrl: getConfig().panelUrl }).then((res) => {
            if (!res.ok) throw new Error(res.error);
            return res.item;
          }),
        answerDialog: (sessionFile, dialogId, choice) => agent.answerDialog(sessionFile, dialogId, choice),
        steer: (cmdqTaskId, input) => steerCmdqTask({ id: cmdqTaskId, input }),
        notifySuper: (text, groupPath) => agent.promptSuper(text, undefined, groupPath),
      }),
    // 撤回待决项（DSK-REQ-502）：审批面板的人工兜底出口——取消弹窗/宿主重启后的孤儿、
    // 误入队的条目，在 UI 里一键收掉，不用再手调 hub API。仅 pending 可撤（hub 校验）。
    agent_approval_withdraw: async ({ id, reason }) => {
      const res = await withdrawApprovalQueue({ id, reason, configUrl: getConfig().panelUrl });
      if (!res.ok) throw new Error(res.error);
      return { item: res.item };
    },
    window_minimize: () => minimizeWindow(),
    window_close: () => closeWindow(),
    window_toggle_maximize: () => toggleMaximize(),
    window_is_maximized: () => isMaximized(),
    // 远程模式下配置归对端（分组路径、cwd 都是对端的路径，本地那份没意义）。
    config_get: () => (agent.isRemote() ? remoteConfigGet() : getConfig()),
    config_set: ({ config }) => (agent.isRemote() ? remoteConfigSet(config) : applyConfig(config)),
    link_info: () => {
      const serve = currentServe();
      return {
        mode: remoteInfo ? ("remote" as const) : ("local" as const),
        ...(remoteInfo ? { host: remoteInfo.host, port: remoteInfo.port } : {}),
        serving: Boolean(serve),
        ...(serve ? { serveHost: serve.host, servePort: serve.port } : {}),
      };
    },
    // 右侧需求栏：只读 Agent Panel，失败降级为可展示的 error（不抛）。
    panel_requirements: ({ sessionId }) =>
      fetchSessionRequirements({ sessionId, configUrl: getConfig().panelUrl }),
    // 需求关联名单（DSK-REQ-494）：产品/测试下拉选项（hub config，未配置 = 空）。
    panel_req_roster: () => fetchRequirementRoster({ configUrl: getConfig().panelUrl }),
    // 写选中需求的关联产品/测试（DSH-REQ-494）：失败抛给渲染层回滚下拉并提示。
    panel_req_set_product_tester: async ({ reqId, project, product, tester }) => {
      const res = await setRequirementProductTester({
        reqId,
        project,
        product,
        tester,
        configUrl: getConfig().panelUrl,
      });
      if (!res.ok) throw new Error(res.error ?? "写入失败");
      return { ok: true };
    },
    // ONES 候选推荐（DSK-REQ-503）：绑定弹窗打开时现取；失败抛错给弹窗降级为纯手粘。
    panel_ones_tasks: async ({ reqId, refresh }) => {
      const res = await fetchOnesTasks({ reqId, refresh, configUrl: getConfig().panelUrl });
      if (!res.ok) throw new Error(res.error ?? "获取 ONES 候选失败");
      return res;
    },
    // ONES 粘贴文本解析预览（DSK-REQ-503）：保存前确认识别出的编号/标题。
    panel_ones_parse: async ({ reqId, ones }) => {
      const res = await parseOnesRef({ reqId, ones, configUrl: getConfig().panelUrl });
      if (!res.ok) throw new Error(res.error ?? "解析失败");
      return res;
    },
    // 写 ONES 绑定（DSK-REQ-503）：ones 空串 = 解绑；失败抛错给弹窗就地提示。
    panel_req_set_ones: async ({ reqId, ones }) => {
      const res = await setRequirementOnes({ reqId, ones, configUrl: getConfig().panelUrl });
      if (!res.ok) throw new Error(res.error ?? "写入失败");
      return res;
    },
    // 需求「亲自控制」标记（DSH-REQ-481）：桌面勾选属人工（source=manual）；失败抛给渲染层
    // 以便回滚勾选（这句是用户点的，必须能感知失败）。
    agent_set_user_driven: async ({ reqId, userDriven }) => {
      const res = await setRequirementUserDriven({
        reqId,
        userDriven,
        source: "manual",
        configUrl: getConfig().panelUrl,
      });
      return { ok: res.ok, changed: res.changed, userDriven: res.userDriven };
    },
    // 会话关闭后自动解除 auto 来源的「亲自控制」（DSH-REQ-481）：任何失败只 warn，
    // 关会话是用户操作，绝不能被这一步卡住。
    panel_release_user_driven: ({ sessionId }) => releaseUserDriven(sessionId),
    // 项目（分组）需求池（REQ-394）：不打开网页也能看该项目的需求列表。
    panel_project_requirements: ({ path, project }) =>
      fetchProjectRequirements({ path, project, configUrl: getConfig().panelUrl }),
    // 需求分支名（DSH-REQ-482）：点编号弹卡片复制用，纯读。
    panel_req_branch_names: ({ reqId }) =>
      fetchRequirementBranchNames({ reqId, configUrl: getConfig().panelUrl }),
    // 命令队列（REQ-402）：侧栏「队列」视图读 worker 的任务列表与输出尾部。
    cmdq_list: () => listCmdqTasks(),
    cmdq_output: ({ path, maxBytes }) => readCmdqOutput({ path, maxBytes }),
    cmdq_cancel: ({ id }) => cancelCmdqTask(id),
    // 并发池（REQ-435）：设置页直接读写。本机 worker 写入立即生效（worker 会 kick 调度器），
    // 同时写 hub（配置 SSOT，心跳下发覆盖），hub 不可达/未发版不影响本机值。
    cmdq_pool_get: () => fetchCmdqPoolConfig(),
    cmdq_pool_set: async ({ concurrency, queueLimit, subagentConcurrency }) => {
      const worker = await saveCmdqPoolConfig({ concurrency, queueLimit, subagentConcurrency });
      // 回读校验：写接口对**不认识的配置键**是静默忽略的（老 worker 没有 REQ-435 的字段），
      // 不校验就会出现「保存成功但没生效」——直接把哪个值没被接受摆出来。
      const applied = worker.ok ? await fetchCmdqPoolConfig() : null;
      const mismatched: string[] = [];
      if (applied?.ok) {
        if (applied.concurrency !== concurrency) mismatched.push(`普通任务并行=${applied.concurrency}`);
        if (applied.queueLimit !== queueLimit) mismatched.push(`未完成上限=${applied.queueLimit}`);
        if (applied.subagentConcurrency !== subagentConcurrency) {
          mismatched.push(
            `子 agent 并行=${applied.subagentConcurrency}（本机 worker 版本未含 REQ-435，需先发版）`,
          );
        }
      }
      const hub = await setPanelCmdqPool({
        configUrl: getConfig().panelUrl,
        concurrency,
        queueLimit,
        subagentConcurrency,
      });
      return {
        ok: worker.ok,
        workerOk: worker.ok,
        hubOk: hub.ok,
        hubUrl: hub.hubUrl,
        applied: applied ?? undefined,
        mismatched,
        error: worker.ok
          ? mismatched.length > 0
            ? `本机 worker 没接受：${mismatched.join("；")}`
            : hub.ok
              ? undefined
              : `hub 未写入（${hub.error ?? "不可达"}）：本机已生效，下次心跳可能覆盖普通任务槽`
          : worker.error,
      };
    },
    // 需求状态切换（REQ-415）：卡片状态胶囊点开弹窗 → 读状态流 / 写状态（via=ui，等价人在 Panel 上点）。
    panel_req_status_flow: async ({ reqId }) => {
      const configUrl = getConfig().panelUrl;
      // 状态列表不能直接用 status-flow 的 statuses（REQ-425）：它不认项目状态机/面板轻流程，
      // 会给「面板改进」需求列出 WMS 全流程。这里按 Panel 同源规则解析机器 + 项目机器配置。
      const [flow, detail, machines] = await Promise.all([
        fetchRequirementStatusFlow({ reqId, configUrl }),
        fetchRequirementBrief({ reqId, configUrl }),
        fetchProjectStateMachines({ configUrl }),
      ]);
      const resolved = resolveStatusMachine({
        category: detail.category,
        project: detail.project,
        isSubReq: detail.isSubReq,
        projectMachines: machines,
      });
      // 把 transitions 归约成「目标状态 → 阻断门禁」：渲染层只关心"能不能改、为什么不能"。
      const blockedBy: Record<string, string[]> = {};
      for (const tr of flow.transitions) {
        const failed = tr.gates.filter((g) => g.blocking && g.state === "failed");
        if (failed.length > 0) blockedBy[tr.to] = failed.map((g) => g.label || g.reason || "门禁未通过");
      }
      // 状态列表主源 = hub status-flow（REQ-425 根治已在 Panel 落地：statuses 按项目机器返回），
      // 本地 resolveStatusMachine 仅在 hub 未提供时兜底。历史教训（DSH-REQ-469）：本地常量
      // 滞后于 Panel 退役经验总结，把已退役状态当选项提供给用户——以 hub 为权威后，机器演进
      // 桌面端不再需要手工同步常量。
      const statuses = flow.ok && flow.statuses.length > 0 ? flow.statuses : resolved.statuses;
      return {
        ok: flow.ok,
        hubUrl: flow.hubUrl,
        reqId: flow.reqId,
        currentStatus: flow.currentStatus,
        suspended: flow.suspended,
        resumeStatus: flow.resumeStatus,
        statuses,
        blockedBy,
        machine: resolved.id,
        machineReason: resolved.reason,
        error: flow.error,
      };
    },
    panel_req_set_status: async ({ reqId, status, note }) => {
      return await setRequirementStatus({ reqId, status, note, configUrl: getConfig().panelUrl });
    },
    // 会话绑定需求（DSK-REQ-501）：项目需求弹窗「新建绑定会话」的落库一步。
    panel_req_associate_session: async ({ reqId, sessionId }) => {
      return await associateRequirementSession({ reqId, sessionId, configUrl: getConfig().panelUrl });
    },
    // 发版冻结（REQ-410）：标题栏读/切 Panel 的发版状态。
    panel_deploy_freeze_get: () => fetchDeployFreeze({ configUrl: getConfig().panelUrl }),
    panel_deploy_freeze_set: ({ enabled, reason }) =>
      setDeployFreeze({ enabled, reason, configUrl: getConfig().panelUrl }),
    // 子 agent 运行列表（REQ-403）：队列视图里与 cmdq 任务并列。
    subagent_runs: (args) => listSubagentRuns(args ?? undefined),
    // 嵌套标注（DSK-REQ-489）：cmdq 队列行只有 outputFile，按它精确反查 meta 的派发方。
    subagent_meta_for_output: async ({ outputFile }) => {
      const meta = await findMetaForOutputFile(outputFile);
      return {
        ok: true,
        ...(meta?.dispatchedBy ? { dispatchedBy: meta.dispatchedBy } : {}),
        ...(typeof meta?.dispatchDepth === "number" ? { dispatchDepth: meta.dispatchDepth } : {}),
      };
    },
    // 子 agent 对话（REQ-397/403）：subagent 子进程没有 session 文件，只能读它的 stdout JSONL。
    subagent_open: async ({ agent, startedAtMs, logPath }) => {
      if (logPath) {
        // 队列行点进来：路径已知，直接读（不猜时间锚）
        return await readSubagentRun(logPath);
      }
      const { match, approximate } = await locateSubagentLog({
        agent,
        startedAtMs: startedAtMs ?? Date.now(),
      });
      if (!match) {
        return {
          ok: false,
          logPath: null,
          meta: null,
          approximate: false,
          transcript: { entries: [], finished: false, turns: 0, toolCalls: 0 },
          error: "没找到这次派发的日志（subagent-logs 里没有可匹配的记录）",
        };
      }
      const read = await readSubagentTranscript(match.stdoutPath);
      return {
        ok: read.ok,
        logPath: read.path,
        meta: match.meta,
        approximate,
        transcript: read.transcript,
        ...(read.error ? { error: read.error } : {}),
      };
    },
    // 代码差异：默认只读 Panel 已物化的快照；生成是用户显式点击的动作。
    panel_requirement_diff: ({ reqId, round }) =>
      fetchRequirementDiff({ reqId, round, configUrl: getConfig().panelUrl }),
    panel_requirement_diff_generate: async ({ reqId, round }) => {
      await generateRequirementDiff({ reqId, round, configUrl: getConfig().panelUrl });
      // 生成后统一按同一条读路径回数据，界面不必关心两种响应结构。
      return fetchRequirementDiff({ reqId, round, configUrl: getConfig().panelUrl });
    },
    panel_requirement_review: ({ reqId }) =>
      fetchRequirementReviewBundle({ reqId, configUrl: getConfig().panelUrl }),
    panel_git_blame: ({ hubUrl, projectPath, commit, path }) =>
      fetchGitBlame(hubUrl, projectPath, commit, path),
    panel_requirement_release: ({ reqId }) =>
      fetchRequirementReleaseBundle({ reqId, configUrl: getConfig().panelUrl }),
    dialog_pick_directory: ({ defaultPath }) => pickDirectory(defaultPath),
    // edge 节点轻量探测（REQ-472）：渲染进程直连 hub 会撞 CSP/CORS，网络统一在主进程做。
    panel_edge_probe: (args) => probeEdge(args),
    panel_traffic: () => hubTrafficSummary(),
  };
}

/** 远程模式下读对端配置。 */
async function remoteConfigGet(): Promise<AppConfig> {
  const reply = await agent.control({ kind: "config-get" });
  if (reply.ok !== true || !reply.config) throw new Error(String(reply.error ?? "读取远程配置失败"));
  return reply.config as AppConfig;
}

/** 远程模式下写对端配置，并在本地按新尺寸调整窗口（窗口尺寸是本机显示属性）。 */
async function remoteConfigSet(config: AppConfig): Promise<AppConfig> {
  const reply = await agent.control({ kind: "config-set", config });
  if (reply.ok !== true || !reply.config) throw new Error(String(reply.error ?? "保存远程配置失败"));
  applyWindowSize();
  return reply.config as AppConfig;
}

function applyShortcut(accelerator: string): boolean {
  const plan = planShortcut({
    accelerator,
    packaged: app.isPackaged,
    optIn: isShortcutOptIn(process.env.DESKTOP_AGENT_SHORTCUT),
  });
  if (!plan.register) {
    // 跳过不算失败：不要往界面上报错。开发态每次热重启都会走到这里，保持安静。
    console.log(
      plan.reason === "off"
        ? "[shortcut] 配置里没有全局快捷键，跳过注册"
        : `[shortcut] 开发态跳过全局快捷键 ${accelerator}（DESKTOP_AGENT_SHORTCUT=1 可强制注册）`,
    );
    return true;
  }
  const registered = registerToggleShortcut(plan.accelerator, () => toggleWindow());
  if (registered) {
    console.log(`[shortcut] 全局快捷键已注册：${registered}`);
    return true;
  }
  sendBootError(
    `全局快捷键 ${accelerator} 注册失败：写法不合法或已被其他应用占用。可以改配置文件里的 toggleShortcut，或从任务栏再启动一次来唤起窗口。`,
  );
  return false;
}

/** 保存设置，并处理需要立即生效的部分：快捷键、窗口尺寸、Agent 重启。 */
function applyConfig(next: AppConfig): AppConfig {
  const prev = getConfig();
  let saved = saveConfig(next);

  if (saved.toggleShortcut !== prev.toggleShortcut) {
    // 先注册新的（失败时旧的还没被释放，仍在生效），成功后再精确释放旧的那一个。
    if (!applyShortcut(saved.toggleShortcut)) {
      saved = saveConfig({ ...saved, toggleShortcut: prev.toggleShortcut });
      throw new Error(
        `快捷键 ${next.toggleShortcut} 注册失败（写法不合法或已被其他应用占用），已保留原来的 ${prev.toggleShortcut || "（无）"}；其余设置已保存。`,
      );
    }
    if (prev.toggleShortcut) unregisterShortcut(prev.toggleShortcut);
  }

  if (saved.fullWidth !== prev.fullWidth || saved.fullHeight !== prev.fullHeight) {
    applyWindowSize();
  }

  // 本机 serve 设置变化（REQ-474）：地址/端口/token/开关任一改动都要重绑，不然新 token 要重启才生效。
  // 延时一拍再重绑：config-set 可能就是远程客户端发来的，先让对方收到回复，再断开旧连接。
  if (
    saved.serve.enabled !== prev.serve.enabled ||
    saved.serve.host !== prev.serve.host ||
    saved.serve.port !== prev.serve.port ||
    saved.serve.token !== prev.serve.token
  ) {
    // 远程配置变化也会影响 serve（成环守卫），但 restartServe 内部会重新判断，这里只负责触发。
    setTimeout(() => {
      void maybeStartServe(saved, false).catch((err: unknown) =>
        sendBootError(`serve 重绑失败：${errorMessage(err)}`),
      );
    }, 0);
  }

  // 飞书桥配置变化（DSK-REQ-504）：开关/白名单/映射任一改动都重绑（照 serve 范式延时一拍）。
  if (JSON.stringify(saved.feishu) !== JSON.stringify(prev.feishu)) {
    setTimeout(() => {
      void maybeStartFeishu(saved).catch((err: unknown) =>
        sendBootError(`飞书桥重绑失败：${errorMessage(err)}`),
      );
    }, 0);
  }

  if (saved.cwd !== prev.cwd || saved.persistSession !== prev.persistSession || saved.extensions !== prev.extensions) {
    // 这三项是子进程的启动参数，只能重启。期间发来的请求会等新进程就绪。
    sendToRenderer(AGENT_RESET_CHANNEL, { sessionFile: null });
    void agent
      .restart(agentOptions(saved))
      .catch((err: unknown) => sendBootError(`Agent 重启失败：${errorMessage(err)}`));
    // 重启即全量（REQ-464）：agentOptions 已带池参数 / super 配置 / 映射 / 定时任务，
    // 新进程 init 一次性下发。本次保存里同拍的热推分支直接跳过——restart 第一步
    // stop() 会摘除旧通道，热推撞上会 reject「Agent 通道未运行」，产生瞬态误报红条。
    return saved;
  } else if (
    saved.sessionPoolSize !== prev.sessionPoolSize ||
    saved.sessionHotPoolSize !== prev.sessionHotPoolSize ||
    saved.sessionIdleSuspendMinutes !== prev.sessionIdleSuspendMinutes ||
    JSON.stringify(exemptSessionFiles(saved)) !== JSON.stringify(exemptSessionFiles(prev))
  ) {
    // 池参数热生效（REQ-346/DSH-REQ-483）：不需要重启，直接推给 Agent 子进程。
    // 豁免集变化也热推（REQ-352）：分组开关会话会改变各组默认会话。
    void agent
      .setPoolConfig(
        saved.sessionPoolSize,
        saved.sessionIdleSuspendMinutes * 60_000,
        exemptSessionFiles(saved),
        saved.sessionHotPoolSize,
      )
      .catch((err: unknown) => sendBootError(`会话池参数下发失败：${errorMessage(err)}`));
  }
  // super agent 运行参数变化（REQ-443 P2）：巡检定时器与并发上限即时生效。
  if (JSON.stringify(saved.superAgent ?? {}) !== JSON.stringify(prev.superAgent ?? {})) {
    void agent
      .setSuperConfig(saved.superAgent)
      .catch((err: unknown) => sendBootError(`super agent 参数下发失败：${errorMessage(err)}`));
  }
  // 编排者定时任务变化（REQ-443 P3）：设置页/外部改动后热推（宿主启动时也会带一份）。
  if (JSON.stringify(saved.superSchedules ?? {}) !== JSON.stringify(prev.superSchedules ?? {})) {
    void agent
      .setSuperSchedules(sanitizeSuperSchedules(saved.superSchedules))
      .catch((err: unknown) => sendBootError(`定时任务下发失败：${errorMessage(err)}`));
  }
  // super agent 映射变化（REQ-443）：宿主据此判定身份并决定注入哪套工具，热推即可（不重启）。
  if (JSON.stringify(saved.superAgents ?? {}) !== JSON.stringify(prev.superAgents ?? {})) {
    void agent
      .setSuperAgents(saved.superAgents ?? {})
      .catch((err: unknown) => sendBootError(`super agent 映射下发失败：${errorMessage(err)}`));
  }
  return saved;
}

function sendToRenderer<C extends EventChannel>(channel: C, payload: EventPayloads[C]): void {
  // 退出期竞态防护（DSK-REQ-504 实装实测）：Agent 子进程的事件可能在窗口已销毁后才到
  //（touch 重启/退出窗口期），optional chain 只能挡 null 挡不了 destroyed，裸 send 会抛
  // Object has been destroyed 弹主进程错误框。
  const win = mainWindow();
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send(channel, payload);
}

function sendBootError(message: string): void {
  sendToRenderer(AGENT_BOOT_ERROR_CHANNEL, message);
}

/**
 * 编排者定时任务清洗（REQ-443 P3）：config 里是原始形状（resolveConfig 不 import agent 层），
 * 这里统一调 agent/super-schedule 的 sanitize（表达式/文本/上限/id）。
 */
function sanitizeSuperSchedules(raw: unknown): Record<string, SuperScheduleItem[]> {
  if (typeof raw !== "object" || raw === null) return {};
  const out: Record<string, SuperScheduleItem[]> = {};
  for (const [groupId, list] of Object.entries(raw as Record<string, unknown[]>)) {
    const cleaned = sanitizeSchedules(list);
    if (cleaned.length > 0) {
      out[groupId] = cleaned.map((s) => ({
        id: s.id,
        expr: formatScheduleExpr(s.expr),
        task: s.task,
        enabled: s.enabled,
        lastRunAt: s.lastRunAt,
        ...(s.note ? { note: s.note } : {}),
      }));
    }
  }
  return out;
}

/** 各分组默认会话（openSessions[0]）= 分组切换的目标，豁免闲置挂起（REQ-352 软驻留）。 */
function exemptSessionFiles(cfg: AppConfig): string[] {
  return [...new Set(Object.values(cfg.openSessions ?? {}).map((list) => list[0]).filter((f): f is string => Boolean(f)))];
}

function agentOptions(cfg: AppConfig): AgentInitOptions {
  // 自检模式下会话不落盘：测试提问不能在 pi 的会话目录里留下文件。
  const persistSession = process.env.DESKTOP_AGENT_SELFTEST ? false : cfg.persistSession;
  return {
    cwd: cfg.cwd,
    persistSession,
    extensions: cfg.extensions,
    sessionPoolSize: cfg.sessionPoolSize,
    sessionHotPoolSize: cfg.sessionHotPoolSize,
    sessionIdleSuspendMs: cfg.sessionIdleSuspendMinutes * 60_000,
    sessionIdleExemptFiles: exemptSessionFiles(cfg),
    superAgents: cfg.superAgents ?? {},
    superAgent: cfg.superAgent,
    superSchedules: sanitizeSuperSchedules(cfg.superSchedules),
    // 用户在设置页显式配置的 Panel 地址，注入给 Agent 子进程（AGENT_PANEL_URL，DSH-REQ-480），
    // 让 pi 扩展（子 agent 申诉入队等）与桌面端访问同一个 hub。没配就不注入：AGENT_PANEL_URL 在
    // 扩展与脚本里是「最高优先级、不探测」的覆盖，拿内置候选去填会把它们自己的
    // 「缓存 → 探活 → 域名兜底」解析链（panel_url.py）整个短路掉。
    panelUrl: cfg.panelUrl.trim() || undefined,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
