/**
 * Agent 子进程的宿主：直接调用 pi 官方 SDK，把会话事件归一化后发给主进程。
 *
 * 结构参照 pi 自带的 RPC 模式：
 * - `AgentSessionRuntime` 负责新建 / 切换会话；每次替换后必须重新订阅事件并重新绑定扩展。
 * - 扩展的 UI 请求（确认、选择、输入、通知）通过 `ExtensionUIContext` 转发给主进程，
 *   等渲染进程作答后再 resolve，扩展代码本身无感知。
 */
/** 待答对话框归类（REQ-422）：confirm 优先算「要授权」，其余都算「要回答」。 */function pendingDialogsKind(
  pendings: Array<{ kind: string }>,
): "question" | "permission" | null {
  if (pendings.length === 0) return null;
  return pendings.some((d) => d.kind === "confirm") ? "permission" : "question";
}

/**
 * 「自定义回答」选项的约定文案（REQ-412）。扩展在 options 末尾追加这一项；
 * 桌面宿主 `select()` 把它摘出来 → 渲染层内联输入框，其余选项保持点选。
 * 只匹配前缀，扩展后面可以写自己的措辞。
 */
const CUSTOM_ANSWER_PATTERN = /^(?:✏️?\s*)?(?:其他|自定义)[（(].*[)）]$/;
// 批量提问（DSK-REQ-495）：ask_user 扩展的 marker 式 select，解包见 ask-batch.ts。
import { parseAskBatch } from "../shared/ask-batch";

/**
 * 跨会话待答提示（DSH-REQ-476）：延迟多久才告知编排者。
 * 用户就在那个会话里点掉的话，这条提示根本不必发出（每次注入都是一轮模型调用）。
 */
const PENDING_DIALOG_NOTIFY_DELAY_MS = 8_000;
/** 同一个编排者的两条待答提示最小间隔：批量任务会接连弹窗，逐条注入会刷屏。 */
const PENDING_DIALOG_NOTIFY_COOLDOWN_MS = 90_000;

import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type * as Pi from "@earendil-works/pi-coding-agent";
import type { AgentSession, AgentSessionRuntime, CreateAgentSessionRuntimeFactory } from "@earendil-works/pi-coding-agent";
import type {
  AgentEvent,
  ApprovalQueueItem,
  BackgroundSessionResult,
  PromptSessionResult,
  SessionIndexRow,
  SuperAgentConfig,
  SuperGroupStatus,
  SuperScheduleItem,
  ToolExecSnapshot,
  AgentEventBody,
  ChatMessage,
  ExtensionUiRequestBody,
  ExtensionUiResponse,
  ForkSessionInfo,
  ModelInfo,
  PromptOutcome,
  SessionState,
  SessionStats,
  SessionSummary,
  SlashCommand,
  WireImage,
  CompactStartAck,
} from "@shared/protocol";
import type { AgentInitOptions, AgentRequest, LogLevel } from "@shared/agentIpc";
import type { EarlierMessagesResult } from "@shared/protocol";
import { mapSessionEvent, toChatMessage, toModelInfo, toSessionSummary } from "./mapping";
import { orchestratorPromptFiles } from "./orchestrator-prompts";
import { createPlainTheme } from "./plain-theme";
import {
  clampHotPoolSize,
  clampPoolSize,
  mergeNameIndexRows,
  pageSlice,
  pickEvict,
  pickHot,
  pickIdle,
  type PoolEntryState,
} from "./sessionPool";
import { isWithinGroup, orderSiblingRows, patrolDue, tailSlice, toSiblingRow, type SiblingRow } from "./sibling";
import {
  dueSchedules,
  formatScheduleExpr,
  parseScheduleExpr,
  schedulePrompt,
  sanitizeSchedules,
  upsertSchedule,
  SCHEDULES_MAX,
  type SuperSchedule,
} from "./super-schedule";
import { createSuperAgentTools, type AnswerDialogResult, type ApprovalPushFields, type PendingDialogView, type SiblingMessageView } from "./super-tools";
import {
  claimPendingInjections,
  type InjectionCandidate,
  type InjectionKind,
  type PendingInjection,
} from "./injection";
import {
  ALLOW_ONCE_LABEL,
  autoAnswerChoice,
  classifyAutoAnswer,
  DENY_LABEL,
  EMPTY_POLICY,
  extractCommand,
  isGateWarningNotice,
  isPermissionDialog,
  parseApprovalPolicy,
  summarizeDialogForAgent,
  type ApprovalPolicy,
  type ApprovalVerdict,
  type DialogSummary,
} from "./approval-policy";
import { appendApprovalAudit } from "./approval-audit";
import {
  dialogAnswerProblem,
  dialogQueueKind,
  dialogVisibleToUser,
  pendingDialogNotifyText,
  permissionQueueItem,
  questionQueueItem,
  type DialogQueueType,
} from "./dialog-approval";
import { scanGroupSessionDirs } from "./sessionScan";
import { DEFAULT_SUPER_AGENT_CONFIG, SESSION_MESSAGES_PAGE } from "@shared/protocol";

type ExtensionBindings = Parameters<AgentSession["bindExtensions"]>[0];
type ExtensionUIContext = NonNullable<ExtensionBindings["uiContext"]>;
type DialogOptions = { signal?: AbortSignal; timeout?: number };
type ThinkingLevel = Parameters<AgentSession["setThinkingLevel"]>[0];

interface PendingDialog {
  kind: ExtensionUiRequestBody["kind"];
  settle: (response: ExtensionUiResponse | "timeout") => void;
  /** 发起对话框的会话：后台会话的权限申请要能归属到行（侧栏状态点）并在切回时重现。 */
  sessionFile: string | null;
  sessionId: string;
  /** 原始请求（含 id）：state() 带回 pendingUi，切回会话时不丢对话框。 */
  request: ExtensionUiRequestBody & { id: string };
}

/**
 * 权限确认前那条 warning 通知的留存时间（DSK-REQ-492）。
 * permission-gate 先 `notify` 出规则原因与命令原文、再弹 select；两者之间只有几毫秒，但中间
 * 可能隔着用户随手切会话，所以不按「紧邻一次调用」配对，而是按会话记最近一条、限时取用。
 */
const GATE_WARNING_TTL_MS = 5 * 60_000;

export class AgentHost {
  private constructor(
    private readonly pi: typeof Pi,
    private readonly options: AgentInitOptions,
    private readonly send: (message: AgentToMainLike) => void,
  ) {}

  static async create(
    pi: typeof Pi,
    options: AgentInitOptions,
    send: (message: AgentToMainLike) => void,
  ): Promise<AgentHost> {
    const host = new AgentHost(pi, options, send);
    await host.start();
    return host;
  }

  private readonly pendingDialogs = new Map<string, PendingDialog>();
  /**
   * 已自动入审批队列的对话框（DSK-REQ-491/492）：dialogId → 队列条目类型（`dialogQueueKind`）。
   *
   * 用户在会话里直答了这些对话框时，宿主要请主进程去 hub 把对应 pending 项落成 decided
   * （置权确认也一样：亲手点了 Allow/Deny，队列里那条就不该再等人）。主进程找不到就静默跳过，
   * 所以宿主侧入队后乐观标记即可，不需要等 hub 确认。
   */
  private readonly queuedDialogs = new Map<string, DialogQueueType>();
  /**
   * 每个会话最近一条 permission-gate 的 warning 通知（DSK-REQ-492）：进审批队列时当作命令原文
   * 与规则原因写进 detail。只留最新一条，取走即删。
   */
  private readonly gateWarnings = new Map<string, { text: string; ts: number }>();

  /** DSH-REQ-476：待答对话框的「通知编排者」定时器（按 dialogId；作答即撤销）。 */
  private readonly dialogNotifyTimers = new Map<string, NodeJS.Timeout>();
  /** 每个编排者会话上次收到待答提示的时间（节流，防弹窗风暴刷屏上下文）。 */
  private readonly lastDialogNotifyAt = new Map<string, number>();
  /** 会话文件 → 分组路径缓存（判断某个会话归属哪个编排者）。 */
  private readonly cwdBySessionFile = new Map<string, string | null>();
  /** 放权策略文件的 mtime 缓存（DSH-REQ-476；改动即时生效，无需重启）。 */
  private approvalPolicyCache: { mtimeMs: number; policy: ApprovalPolicy } | null = null;

  private dialogSeq = 0;
  private runtime!: InstanceType<typeof Pi.AgentSessionRuntime>;
  private session!: AgentSession;

  // ---- 会话常驻池（REQ-346） ---------------------------------------------
  /** sessionFile → 常驻运行时。最近用过的会话各持一个完整 runtime，池内切换≈0 成本。 */
  private readonly pool = new Map<string, { runtime: AgentSessionRuntime; lastUsedAt: number; unsub?: () => void }>();
  /** 当前接线的会话文件（池 key；内存会话为 null）。 */
  private currentFile: string | null = null;
  private poolSize = clampPoolSize(Number.NaN);
  /** 热池名额（DSH-REQ-483）：排名前 N 免闲置挂起；0 = 关闭。随 setPoolConfig 热更新。 */
  private hotPoolSize = 0;
  private idleSuspendMs = 0;
  /** 各分组默认会话豁免闲置挂起（REQ-352 软驻留），随 setPoolConfig 热更新。 */
  private idleExempt = new Set<string>();

  // ---- super agent / 跨会话（REQ-443） -----------------------------------
  /** 分组 super agent 映射（groupId → 会话文件）：靠它判定某会话是不是 super agent。 */
  private superAgents: Record<string, string> = {};
  /** 正在创建 super agent 会话（工厂据此给它的 runtime 注入跨会话工具；newSession 期间有效）。 */
  private pendingSuperCreate = false;
  /** 跨会话单飞队列：key = 会话文件。用户输入与 super 派发共用，避免两条 prompt 并发插进同一会话。 */
  private readonly siblingQueues = new Map<string, Promise<unknown>>();
  /** 被 super agent 持有的会话（已排队/正在派活）：驱逐与闲置挂起都要跳过，否则排队中的派活悬空。 */
  private readonly heldFiles = new Set<string>();
  /**
   * 桥关注的后台会话（DSK-REQ-504 飞书桥）：清单内的池内会话事件也转发主进程
   * （默认只转当前会话）。飞书桥靠它拿到回复文本；照 setSuperAgents 范式热推。
   */
  private watchedFiles = new Set<string>();
  /**
   * super 注入的 user 消息（timestamp+文本为键）：会话文件 → 来源（`super` 派发 / `patrol` 定时巡检）。
   * 渲染层据此标「Super 派发」而不是冒充用户自己说的话。
   */
  private readonly injectedTexts = new Map<string, Map<string, InjectionKind>>();
  /**
   * 排队中（preflight=queued）的派发：还没落盘，等的消息一落地就认领（DSH-REQ-478）。
   * key = 会话文件路径；数组按派发先后排列，认领时按先后一一对应。
   */
  private readonly pendingInjections = new Map<string, PendingInjection[]>();
  /** 每个会话一条认领轮询（1s 一拍，最多 2min；不拖住进程）。 */
  private readonly injectionClaimTimers = new Map<string, NodeJS.Timeout>();
  /** super agent 运行参数（REQ-443 P2）：巡检开关/间隔、派活并发上限。 */
  private superConfig: SuperAgentConfig = { ...DEFAULT_SUPER_AGENT_CONFIG };
  /** 编排者的定时任务（REQ-443 P3）：groupId → 列表；宿主 tick 到点注入，触发即写 lastRunAt。 */
  private superSchedules: Record<string, SuperSchedule[]> = {};
  /** 巡检定时器（每 30s 醒一次，按间隔判断是否到点）。 */
  private patrolTimer: ReturnType<typeof setInterval> | undefined;
  /** 各 super agent 上次巡检时间：groupId → ms（进程内，重启后重新计）。 */
  private readonly patrolLastAt = new Map<string, number>();
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private agentDir = "";

  /** 运行时工厂：start 与池内冷加载共用（原来内联在 start 里）。 */
  private readonly createRuntime: CreateAgentSessionRuntimeFactory = async (target) => {
    const settingsManager = this.pi.SettingsManager.create(target.cwd, target.agentDir);
    // 编排者提示词注入：super 会话加载 ~/.pi/agent/orchestrators/ 下的定义（与终端
    // --append-system-prompt 同一套文件、同一真源）；普通会话不注入。
    const superTarget = this.isSuperTarget(target);
    const services = await this.pi.createAgentSessionServices({
      cwd: target.cwd,
      agentDir: target.agentDir,
      settingsManager,
      modelRuntimeSignal: AbortSignal.timeout(15_000),
      resourceLoaderOptions: {
        // 没有终端可显示安装输出，交给 pi 自己捕获。
        packageCommandOutput: "capture",
        noExtensions: !this.options.extensions,
        ...(superTarget
          ? { appendSystemPrompt: orchestratorPromptFiles({ agentDir: target.agentDir, groupPath: target.cwd }) }
          : {}),
        // CLI 默认带的三类内置扩展，SDK 会话默认不带；补齐以保持和命令行一致。
        extensionFactories: [
          this.pi.createCodemodeExtension(),
          this.pi.createToolSearchExtension(),
          this.pi.createMcpExtension(),
        ],
      },
    });
    const created = await this.pi.createAgentSessionFromServices({
      services,
      sessionManager: target.sessionManager,
      sessionStartEvent: target.sessionStartEvent,
      // super agent（REQ-443）：只有它的运行时拿到跨会话工具，普通会话不注入。
      ...(superTarget ? { customTools: this.superTools(target) } : {}),
    });
    // super 会话统一叫「编排者」（REQ-443 + DSK-REQ-504：与渲染层 sessionLabel.SUPER_AGENT_TITLE 统一；
    // 旧名「分组组长」已弃用）：老会话没名字的在这里补齐，新建的也走这条，
    // 这样终端 / 历史 / 侧栏看到的是同一个名字（侧栏另有同值兜底）。
    if (superTarget && !created.session.sessionName) {
      try {
        created.session.setSessionName(SUPER_AGENT_TITLE);
      } catch (err) {
        this.log("warn", `super 会话命名失败（忽略）：${errorMessage(err)}`);
      }
    }
    return { ...created, services, diagnostics: [] };
  };
  /** 上次广播的状态签名（key → sig）：状态没变不重复发。 */
  private readonly statusCache = new Map<string, string>();

  /** 已建过的会话订阅（session 对象 → unsub）。新建/切换会在同一个 runtime 里换 session 对象，
   *  旧对象被 pi dispose；按对象存才能既避免重复订阅、又能在换对象时订上新的。 */
  private readonly sessionSubs = new WeakMap<AgentSession, () => void>();

  /** 池内运行时的订阅：当前会话事件照常转发渲染层；所有会话（含后台）都驱动状态广播。 */
  private subscribeRuntime(rt: AgentSessionRuntime): () => void {
    const session = rt.session;
    // 同一个 session 对象只订一次：rebind 入池与 wire 接线都会走到这里。
    const existing = this.sessionSubs.get(session);
    if (existing) return existing;
    const rawUnsub = session.subscribe((event) => {
      // 转发条件：当前会话照旧；桥关注的后台会话（DSK-REQ-504）也转发——飞书桥靠这些事件
      // 拿回复文本。事件带各自 sessionId，主进程按它路由（渲染层照旧丢弃非激活会话的迟到事件）。
      const watched = session.sessionFile ? this.watchedFiles.has(session.sessionFile) : false;
      if (rt === this.runtime || watched) {
        for (const mapped of mapSessionEvent(event, session.sessionId)) {
          this.trackExecSnapshot(rt, mapped);
          this.send({ kind: "event", event: mapped });
        }
      }
      // 会话名的来源：pi 在对话里自动命名、`/name`、扩展绑需求时写名，事件名是
      // session_info_changed（落盘为 session_info 行，追加在文件末尾）。
      // 名字变了列表缓存必须失效，否则侧栏行上停在旧名字/ id 前缀（拿的是旧快照）。
      if ((event as { type?: string }).type === "session_info_changed") this.invalidateSessionsCache();
      this.emitStatusValues(session.sessionId, session.sessionFile ?? null);
    });
    // 驱逐/替换时退订：同时把 WeakMap 里的死 unsub 清掉，避免对象没被 GC 时又拿它当真订阅用。
    const unsub = () => {
      this.sessionSubs.delete(session);
      rawUnsub();
    };
    this.sessionSubs.set(session, unsub);
    return unsub;
  }

  // ---- Fork 旁路会话（REQ-445） -----------------------------------------
  //
  // 场景：主会话正在跑长任务，用户想就当前上下文问点旁边的问题，且不能污染主会话。
  // 为什么不用 runtime.fork()：pi 的 fork 会**替换并销毁**当前 session 对象，主会话正在跑的
  // 任务会被 abort（实测语义见 AgentSessionRuntime.fork 文档）。所以这里给 fork 会话一个
  // 独立 runtime（与池内会话并列，但不进池、不被窗口切换接管），主会话完全不知道它存在。
  //
  // 生命周期：创建后常驻到「同步到最新」或主会话切换；收起只关视图，运行时与问答保留。

  /** fork 会话名统一前缀：侧欄/历史扫盘时按它过滤，不把临时提问会话混进真实会话列表。 */
  private static readonly FORK_NAME_PREFIX = "fork:";

  private fork: {
    runtime: AgentSessionRuntime;
    sessionFile: string;
    unsub: () => void;
    sourceSessionFile: string | null;
    createdAtMs: number;
  } | null = null;

  /**
   * 旁路运行时的订阅：和池内会话不同，这里**不看 rt === this.runtime**——
   * fork 会话从来不是「当前会话」，不无条件转事件就一个字节也到不了渲染层。
   * 事件带自己的 sessionId，渲染层按它路由到 fork 视图。
   */
  private subscribeForkRuntime(rt: AgentSessionRuntime): () => void {
    const session = rt.session;
    return session.subscribe((event) => {
      // fork 会话的名字不参与侧栏/历史（按前缀过滤掉了），改名不必让列表缓存失效——
      // 一次失效会触发全量重扫（实测 ~4s），把 agent 命令队列堵住，反而拖慢主会话。
      for (const mapped of mapSessionEvent(event, session.sessionId)) {
        this.trackExecSnapshot(rt, mapped);
        this.send({ kind: "event", event: mapped });
      }
    });
  }

  private forkInfo(fork: NonNullable<AgentHost["fork"]>): ForkSessionInfo {
    return {
      sessionFile: fork.sessionFile,
      sessionId: fork.runtime.session.sessionId,
      sourceSessionFile: fork.sourceSessionFile,
      sourceSessionId: this.session.sessionId ?? null,
      createdAtMs: fork.createdAtMs,
    };
  }

  /** 从主会话当前 leaf fork 一份历史，拉起独立运行时。 */
  private async openForkRuntime(): Promise<NonNullable<AgentHost["fork"]>> {
    const sourceFile = this.session.sessionFile ?? null;
    const cwd = this.runtime.cwd;
    // forkFrom 把主会话到当前 leaf 的条目整份复制到新文件，header.parentSession 指向主会话。
    // 空会话（刚开还没发过消息，或还没落盘）：pi 明确拒绝 fork 空文件，
    // 而「fork 一个空会话」本身就是「开一个空会话」，退化为新建即可（不是错误）。
    const sm = sourceFile ? this.forkOrFresh(sourceFile, cwd) : this.pi.SessionManager.create(cwd);
    const sessionFile = sm.getSessionFile();
    if (!sessionFile) throw new Error("fork 会话文件创建失败");
    const rt = await this.pi.createAgentSessionRuntime(this.createRuntime, {
      cwd: sm.getCwd(),
      agentDir: this.agentDir,
      sessionManager: sm,
      sessionStartEvent: { type: "session_start", reason: "resume" },
    });
    // fork 会话里扩展发起的「新建/切换会话」不接管宿主（否则会真把主会话换掉）。
    rt.setRebindSession(() => Promise.resolve());
    try {
      // 名字带前缀：侧欄/历史靠它过滤（见 isForkSession）。
      const label = this.session.sessionName ?? this.session.sessionId.slice(0, 8);
      rt.session.setSessionName(`${AgentHost.FORK_NAME_PREFIX} ${label}`);
    } catch (err) {
      this.log("warn", `fork 会话命名失败（忽略）：${errorMessage(err)}`);
    }
    await rt.session.bindExtensions({
      // uiContext 归到 fork 自己的会话：它的权限申请带 fork 的 sessionId，渲染层能归到 fork 视图。
      uiContext: this.createUiContext(() => ({ id: rt.session.sessionId, file: rt.session.sessionFile ?? null })),
      mode: "rpc",
      commandContextActions: {
        waitForIdle: () => rt.session.waitForIdle(),
        newSession: () => {
          throw new Error("fork 视图不支持新建会话，请回主会话操作");
        },
        fork: () => {
          throw new Error("fork 视图不支持再 fork，请回主会话操作");
        },
        navigateTree: async (targetId, opts) => {
          const result = await rt.session.navigateTree(targetId, opts);
          return { cancelled: result.cancelled };
        },
        switchSession: () => {
          throw new Error("fork 视图不支持切换会话，请回主会话操作");
        },
        reload: () => rt.session.reload(),
      },
      onError: (err) => this.emitError(`fork 会话扩展错误：${err.error}`),
    });
    const unsub = this.subscribeForkRuntime(rt);
    this.log("info", `fork 旁路会话就绪（源 ${sourceFile}）：${sessionFile}`);
    return { runtime: rt, sessionFile, unsub, sourceSessionFile: sourceFile, createdAtMs: Date.now() };
  }

  /** fork 源会话；源为空（只有 header / 还没发过消息）时退化为新建空会话。 */
  private forkOrFresh(sourceFile: string, cwd: string) {
    try {
      return this.pi.SessionManager.forkFrom(sourceFile, cwd);
    } catch (err) {
      this.log("info", `fork 源会话为空，退化为新建空会话：${errorMessage(err)}`);
      return this.pi.SessionManager.create(cwd);
    }
  }

  private async forkCreate(): Promise<ForkSessionInfo> {
    // 收起后再展开要回到同一个 fork（含问答）：已存在就直接回，不重建。
    if (this.fork) return this.forkInfo(this.fork);
    this.fork = await this.openForkRuntime();
    // 刻意不 invalidateSessionsCache：fork 会话按名字前缀过滤、本来就不进侧栏/历史，
    // 而一次失效会触发全量重扫（实测 ~4s，期间 agent 命令队列被堵住）。
    return this.forkInfo(this.fork);
  }

  /** 同步到最新：丢弃 fork 内的问答，以主会话当前 leaf 重建一份干净快照。 */
  private async forkSync(): Promise<ForkSessionInfo> {
    const previous = this.fork;
    // 先建新的再收旧的：新建失败时旧 fork 仍在，用户不会两个都丢。
    const next = await this.openForkRuntime();
    this.fork = next;
    if (previous) {
      await this.disposeFork(previous, "sync");
      await this.removeSessionFile(previous.sessionFile);
    }
    return this.forkInfo(next);
  }

  private async forkClose(): Promise<void> {
    const current = this.fork;
    this.fork = null;
    if (current) await this.disposeFork(current, "close");
  }

  private async disposeFork(
    fork: NonNullable<AgentHost["fork"]>,
    reason: "sync" | "close" | "session-change" | "shutdown",
  ): Promise<void> {
    try {
      fork.unsub();
      await fork.runtime.dispose();
      this.log("info", `fork 旁路会话已释放（${reason}）：${fork.sessionFile}`);
    } catch (err) {
      this.log("warn", `释放 fork 会话失败（忽略）：${errorMessage(err)}`);
    }
  }

  /** 删掉 fork 生成的会话文件（只删我们自己建的临时文件）。 */
  private async removeSessionFile(file: string): Promise<void> {
    try {
      await fs.promises.rm(file, { force: true });
    } catch (err) {
      this.log("warn", `删除 fork 会话文件失败（忽略）：${errorMessage(err)}`);
    }
  }

  /** fork 会话不该出现在侧欄/历史里（应用退出后它们只是磁盘上的孤儿文件）。 */
  private static isForkSession(row: { name?: string | null }): boolean {
    return (row.name ?? "").startsWith(AgentHost.FORK_NAME_PREFIX);
  }

  /** 维护某运行时的执行快照：running 置入/完成更新；一轮跑完清掉僵尸 running（abort 可能没有 end 事件）。 */
  private trackExecSnapshot(rt: AgentSessionRuntime, event: AgentEvent): void {
    if (event.type !== "toolExecStart" && event.type !== "toolExecEnd" && event.type !== "runSettled") return;
    let map = this.runtimeExecs.get(rt);
    if (!map) this.runtimeExecs.set(rt, (map = new Map()));
    if (event.type === "toolExecStart") {
      map.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
        phase: "running",
        startedAt: event.startedAt,
      });
    } else if (event.type === "toolExecEnd") {
      const prev = map.get(event.toolCallId);
      if (!prev) return;
      map.set(event.toolCallId, {
        ...prev,
        phase: event.isError ? "error" : "done",
        ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
        // 快照里只留最近一段（展开卡片够看结论即可；实时流的完整输出走事件，不走快照）。
        output:
          event.content.length > AgentHost.EXEC_OUTPUT_SNAPSHOT_MAX
            ? `${event.content.slice(0, AgentHost.EXEC_OUTPUT_SNAPSHOT_MAX)}…`
            : event.content,
      });
    } else {
      for (const [id, snap] of map) if (snap.phase === "running") map.delete(id);
    }
    this.trimExecSnapshots(map);
  }

  /** 完成项超限时删最老的（running 的不能删，正在跑的丢了会假死）。 */
  private trimExecSnapshots(map: Map<string, ToolExecSnapshot>): void {
    for (const [id, snap] of map) {
      if (map.size <= AgentHost.EXEC_SNAPSHOT_CAP) break;
      if (snap.phase !== "running") map.delete(id);
    }
  }

  /** 广播一个会话的运行状态（去重）；running 不传时从池内 runtime 实时取。 */
  private emitStatusValues(sessionId: string, sessionFile: string | null): void {
    // 池键以 sessionFile 为主；键失配（新建会话内部换文件、rebind 残留、路径形式差异）时
    // 回退到按 sessionId 找 runtime——宁可多查一次，也不能让 running 恒为 false（REQ-361 补丁）。
    const rt =
      (sessionFile ? this.pool.get(sessionFile)?.runtime : undefined) ??
      [...this.pool.values()].find((e) => e.runtime.session.sessionId === sessionId)?.runtime ??
      (this.runtime.session.sessionId === sessionId ? this.runtime : undefined);
    const running = rt ? rt.session.isStreaming || rt.session.isCompacting : false;
    // 待答对话框按类型区分（REQ-422）：confirm = 危险操作授权，其余（select/input/editor，
    // 含 ask_user 提问）= 问题。侧栏用不同颜色标记，用户能一眼分出「要授权」和「要回答」。
    const pendings = [...this.pendingDialogs.values()].filter((d) => d.sessionId === sessionId);
    const waitingPermission = pendings.length > 0;
    const pendingKind = pendingDialogsKind(pendings);
    const key = sessionFile ?? sessionId;
    const sig = JSON.stringify({ running, waitingPermission, pendingKind });
    if (this.statusCache.get(key) === sig) return;
    this.statusCache.set(key, sig);
    this.send({
      kind: "event",
      event: { type: "sessionStatus", sessionId, sessionFile, running, waitingPermission, pendingKind },
    });
  }
  /**
   * 重发所有会话的运行状态（REQ-413）。
   *
   * `emitStatusValues` 按 key+签名去重，避免每次事件都广播；但渲染层是**无状态**的：
   * HMR / 窗口 reload / 崩溃恢复之后 `sessionStatuses` 从空开始，而宿主认为「状态没变、
   * 不用再发」→ 已经在后台跑着的会话就永远点不亮（用户看到「在运行但没有绿点」）。
   * 因此渲染层每次 (重新) 拉 agent_state 时，宿主清一次去重缓存并全量重发。
   */
  broadcastSessionStatuses(): void {
    this.statusCache.clear();
    const seen = new Set<string>();
    this.emitStatusValues(this.runtime.session.sessionId, this.runtime.session.sessionFile ?? null);
    seen.add(this.runtime.session.sessionId);
    for (const { runtime } of this.pool.values()) {
      const id = runtime.session.sessionId;
      if (seen.has(id)) continue;
      seen.add(id);
      this.emitStatusValues(id, runtime.session.sessionFile ?? null);
    }
  }

  /** 上一次 rebind 时的会话 id：用来发现「不经过渲染进程的会话替换」（如扩展调 ctx.switchSession）。 */
  private lastSessionId: string | null = null;

  // ---- 生命周期 ---------------------------------------------------------

  private async start() {
    const { pi, options } = this;
    const cwd = options.cwd;
    const agentDir = pi.getAgentDir();
    this.agentDir = agentDir;
    this.poolSize = clampPoolSize(options.sessionPoolSize);
    this.hotPoolSize = clampHotPoolSize(options.sessionHotPoolSize, this.poolSize);
    this.idleSuspendMs = Math.max(0, Math.floor(options.sessionIdleSuspendMs) || 0);
    this.idleExempt = new Set(options.sessionIdleExemptFiles ?? []);
    this.superAgents = { ...(options.superAgents ?? {}) };
    this.superConfig = { ...DEFAULT_SUPER_AGENT_CONFIG, ...(options.superAgent ?? {}) };
    this.superSchedules = sanitizeScheduleGroups(options.superSchedules);
    this.startPatrolTimer();
    // 不持久化时用内存会话：关闭应用即丢弃，不在 pi 的会话目录留文件。
    const sessionManager = options.persistSession
      ? pi.SessionManager.create(cwd)
      : pi.SessionManager.inMemory(cwd);

    this.runtime = await pi.createAgentSessionRuntime(this.createRuntime, { cwd, agentDir, sessionManager });
    this.runtime.setRebindSession(() => this.rebind());
    await this.rebind();
    // 模型语义（REQ-356）：会话启动用自己文件里记录的模型（pi 重放 modelChange），
    // 新会话用 pi settings 的默认模型——都由 pi 原生处理，desktop 不再介入。

    // 闲置挂起扫描（REQ-346）：一分钟一次，把超时未用的池内会话 dispose 掉。
    this.idleTimer = setInterval(() => this.suspendIdle(), 60_000);
    this.idleTimer.unref?.();
  }

  /**
   * 会话被替换（新建 / 切换）后调用：旧订阅全部作废。
   * 这里只负责「当前 runtime 内部换了 session 对象」的池同步（重新入池 + 驱逐），接线在 wire 里。
   */
  private async rebind() {
    const rt = this.runtime;
    const file = rt.session.sessionFile ?? null;
    // runtime 内部替换（新建/扩展切换/fork）：旧 session 对象已被 pi 销毁，池 key 跟着 runtime 挪到新文件。
    // 这里必须清掉**所有**指向同一 runtime 的旧 key：只要有一个残留，那个 key 就成了「陈旧别名」——
    // 之后按它切换会命中一个 session 早已换成别的会话的 runtime，表现为「点了没反应」。
    for (const [key, entry] of this.pool) {
      if (entry.runtime === rt && key !== file) {
        entry.unsub?.(); // 旧 session 对象已销毁，它的订阅一起退掉
        this.pool.delete(key);
      }
    }
    if (file) {
      this.pool.set(file, { runtime: rt, lastUsedAt: Date.now(), unsub: this.subscribeRuntime(rt) });
      this.evictIfNeeded();
    }
    this.currentFile = file;
    await this.wire(rt, { bind: true });
  }

  /**
   * 把某个池内运行时接线为「当前会话」：重接事件订阅，必要时绑定扩展。
   * bind=true 用于刚创建/刚被 runtime 内部替换的新 session 对象（老 rebind 语义）；
   * 池内命中复用已绑定的 session 对象，**不重绑**（重绑会重复投递扩展事件/重复注册命令）。
   */
  private async wire(rt: AgentSessionRuntime, opts?: { bind?: boolean }) {
    this.session = rt.session;
    this.runtime = rt;
    // 主会话换了：fork 的历史属于旧主会话，留着提问会串上下文 → 丢弃（REQ-445）。
    if (this.fork && opts?.bind && (rt.session.sessionFile ?? null) !== this.fork.sourceSessionFile) {
      const stale = this.fork;
      this.fork = null;
      void this.disposeFork(stale, "session-change");
    }
    // 订阅必须在这里保底建上：池键是 sessionFile，内存会话（自检模式 persistSession=false）
    // 没有文件、进不了池，此前只在入池分支订阅 → 内存会话一个事件都收不到，
    // 症状是「消息上屏了但 agent 15 秒没开跑」。subscribeRuntime 按 session 对象去重，重复调用安全。
    this.subscribeRuntime(rt);
    // 池 key 的基准必须跟着「当前接线的会话」走：漏了这一步，之后 rebind 会拿旧 key 做迁移，
    // 留下陈旧别名（实测症状：点某个会话没反应，其实切到了一个已经被替换掉的旧 session）。
    this.currentFile = rt.session.sessionFile ?? null;

    // 订阅按 session 对象去重（见 subscribeRuntime），这里入池只负责记住 unsub 供驱逐使用。
    const previousSessionId = this.lastSessionId;
    this.lastSessionId = this.session.sessionId;
    if (previousSessionId && previousSessionId !== this.session.sessionId) {
      // 扩展发起的切换（如 /resume-session 调 ctx.switchSession）不经过渲染进程，
      // 渲染层不知道会话换了；不同步的话它会把新会话的事件全当成过期事件丢掉。
      this.emit({ type: "sessionReplaced", previousSessionId });
    }

    if (!opts?.bind) return;
    await this.bindRuntime(rt);
  }

  /**
   * 给一个运行时绑上扩展宿主（不把它接成当前会话）。
   * 为什么必须和 wire 分开：super agent 派活时要让目标会话的扩展（权限门禁、斜杠命令）真正生效，
   * 但**不能**把界面当前会话换掉（wire 会改 this.session / this.runtime）。
   */
  private async bindRuntime(rt: AgentSessionRuntime) {
    await rt.session.bindExtensions({
      // uiContext 按「被绑定的会话」归属：后台会话的权限申请也能正确带上它自己的 sessionId。
      uiContext: this.createUiContext(() => ({ id: rt.session.sessionId, file: rt.session.sessionFile ?? null })),
      // 与 pi 的 RPC 模式相同：告诉扩展「没有 TUI」。
      mode: "rpc",
      commandContextActions: {
        waitForIdle: () => rt.session.waitForIdle(),
        // 新建 / 切会话是全局动作（真的会换掉界面当前会话），仍走宿主全局入口。
        newSession: (opts) => this.newSession(opts),
        fork: async (entryId, forkOptions) => {
          const result = await rt.fork(entryId, forkOptions);
          return { cancelled: result.cancelled };
        },
        navigateTree: async (targetId, opts) => {
          const result = await rt.session.navigateTree(targetId, opts);
          return { cancelled: result.cancelled };
        },
        switchSession: (sessionPath) => this.poolSwitch(sessionPath),
        reload: () => rt.session.reload(),
      },
      onError: (err) => this.emitError(`扩展错误：${err.error}`),
    });

    for (const d of rt.takeUnreportedDiagnostics()) this.log(diagnosticLevel(d.type), d.message);
  }

  // ---- 会话常驻池（REQ-346） ---------------------------------------------

  /**
   * 切换会话：池内命中直接换接（≈0 成本，旧会话不销毁——这就是「常驻」）；
   * 未命中冷加载一个独立 runtime 入池再激活（与旧 runtime.switchSession 同价）。
   * 与 pi 的 runtime.switchSession 的差异：池内命中不触发扩展 before-switch 钩子（桌面端没有用它）；
   * 旧会话不 teardown，由闲置挂起/驱逐回收。
   */
  private async poolSwitch(sessionPath: string, opts?: { cwdOverride?: string }): Promise<{ cancelled: boolean }> {
    const hit = this.freshPoolEntry(sessionPath);
    if (hit && !opts?.cwdOverride) {
      const t0 = Date.now();
      hit.lastUsedAt = t0;
      // session 对象没换（不重绑扩展），但 sessionId 变了要让渲染层重新 hydrate。
      await this.wire(hit.runtime);
      // 切到的会话自带模型（pi 重放其 modelChange 记录），不覆盖。
      this.log("info", `池内命中切换：${sessionPath}（${Date.now() - t0}ms，池 ${this.pool.size}/${this.poolSize}）`);
      return { cancelled: false };
    }
    const sm = this.pi.SessionManager.open(sessionPath, undefined, opts?.cwdOverride);
    const coldT0 = Date.now();
    const rt = await this.pi.createAgentSessionRuntime(this.createRuntime, {
      cwd: sm.getCwd(),
      agentDir: this.agentDir,
      sessionManager: sm,
      sessionStartEvent: { type: "session_start", reason: "resume" },
    });
    rt.setRebindSession(() => {
      // 只有「当前」运行时的内部替换（扩展发起新建/切换/fork）才需要重绑与池同步。
      if (rt !== this.runtime) return Promise.resolve();
      return this.rebind();
    });
    this.pool.set(sessionPath, { runtime: rt, lastUsedAt: Date.now(), unsub: this.subscribeRuntime(rt) });
    this.evictIfNeeded();
    await this.wire(rt, { bind: true });
    this.log("info", `冷加载会话入池：${sessionPath}（${Date.now() - coldT0}ms，池 ${this.pool.size}/${this.poolSize}）`);
    return { cancelled: false };
  }

  /**
   * 取一个仍然新鲜的池条目：key 必须还是该 runtime **当前**的会话文件。
   * 不是就说明是陈旧别名（runtime 内部已换成别的会话），顺手清掉并按未命中处理。
   */
  private freshPoolEntry(sessionPath: string) {
    const hit = this.pool.get(sessionPath);
    if (!hit) return undefined;
    if ((hit.runtime.session.sessionFile ?? null) === sessionPath) return hit;
    hit.unsub?.();
    this.pool.delete(sessionPath);
    this.statusCache.delete(sessionPath);
    return undefined;
  }

  private evictIfNeeded() {
    while (this.pool.size > this.poolSize) {
      const states = this.poolStatesNow();
      const victim = pickEvict(states, this.currentFile, pickHot(states, this.hotPoolSize));
      if (!victim) return; // 全忙或只剩当前/热池：允许暂时超员，忙会话不能杀
      // 先取 entry 再删：disposeRuntime 靠它退订 + dispose（旧实现在删除后查找，永远拿到 undefined）。
      const entry = this.pool.get(victim);
      this.pool.delete(victim);
      void this.disposeRuntime(victim, entry, "evict");
    }
  }

  /** 拉起名字索引 worker（去抖：15s 内不重跑；运行中只记 pending，完成后按最新 cwds 补跑）。 */
  private kickNameIndex(cwds: string[]): void {
    this.indexPendingCwds = cwds;
    if (this.indexWorker) return;
    if (!this.indexPendingCwds?.length) return;
    if (Date.now() - this.indexLastKick < AgentHost.INDEX_MIN_INTERVAL_MS) {
      this.indexPendingCwds = null;
      return;
    }
    const pending = this.indexPendingCwds;
    this.indexPendingCwds = null;
    this.indexLastKick = Date.now();
    const worker = new Worker(path.join(__dirname, "session_index.js"), {
      workerData: { agentDir: this.agentDir, cwds: pending },
    });
    this.indexWorker = worker;
    worker.on("message", (msg: { kind?: string; rows?: SessionIndexRow[] }) => {
      if (msg?.kind !== "result" || !msg.rows) return;
      for (const row of msg.rows) if (row.path) this.nameIndexByPath.set(row.path, row);
      // 通知渲染层补拉一次：门控里 index tick 变化会越过节流。
      this.send({
        kind: "event",
        event: { type: "sessionsIndexReady", sessionId: this.session?.sessionId ?? "" },
      });
      this.log("info", `会话名字索引已就绪：${msg.rows.length} 条`);
    });
    worker.on("error", () => {
      if (this.indexWorker === worker) this.indexWorker = null;
    });
    worker.on("exit", () => {
      if (this.indexWorker === worker) this.indexWorker = null;
    });
  }


  private suspendIdle() {
    const states = this.poolStatesNow();
    for (const key of pickIdle(states, this.currentFile, Date.now(), this.idleSuspendMs, this.idleExempt, pickHot(states, this.hotPoolSize))) {
      const entry = this.pool.get(key);
      this.pool.delete(key);
      void this.disposeRuntime(key, entry, "idle");
    }
  }

  /**
   * 当前池快照（DSH-REQ-483）：busy/held 之外再标 super——super 会话在热池排名与容量驱逐里优先级更高。
   * super 判定用 superAgents 映射的值集合（groupId → 会话文件）。
   */
  private poolStatesNow(): Map<string, PoolEntryState> {
    const superFiles = new Set(Object.values(this.superAgents ?? {}));
    return poolStates(this.pool, this.heldFiles, superFiles);
  }

  private async disposeRuntime(
    key: string,
    entry: { runtime: AgentSessionRuntime; lastUsedAt: number; unsub?: () => void } | undefined,
    reason: "evict" | "idle",
  ) {
    try {
      if (entry) {
        entry.unsub?.();
        const sessionId = entry.runtime.session.sessionId;
        const sessionFile = entry.runtime.session.sessionFile ?? null;
        this.statusCache.delete(sessionFile ?? sessionId);
        // 会话没了：状态归零，侧栏点熄灭。
        this.send({ kind: "event", event: { type: "sessionStatus", sessionId, sessionFile, running: false, waitingPermission: false } });
        this.log("info", `挂起会话（${reason}）：${key}`);
        await entry.runtime.dispose();
      }
    } catch (err) {
      this.log("warn", `挂起会话失败（忽略）：${errorMessage(err)}`);
    }
  }

  async shutdown() {
    if (this.idleTimer) clearInterval(this.idleTimer);
    // dispose 会等凭据写入完成，避免 OAuth 刷新令牌丢失；池内所有运行时 + 当前（含内存会话）都收尾。
    const runtimes = new Set<AgentSessionRuntime>([this.runtime]);
    for (const p of this.pool.values()) runtimes.add(p.runtime);
    this.pool.clear();
    for (const rt of runtimes) {
      try {
        await rt.dispose();
      } catch (err) {
        this.log("warn", `会话收尾失败（忽略）：${errorMessage(err)}`);
      }
    }
    // fork 旁路运行时不在池里，单独收尾（REQ-445）。
    const fork = this.fork;
    this.fork = null;
    if (fork) await this.disposeFork(fork, "shutdown");
  }

  // ---- 命令 -------------------------------------------------------------

  async handle(req: AgentRequest): Promise<unknown> {
    switch (req.cmd) {
      case "state":
        return this.state();
      case "prompt":
        // target=fork：推到旁路会话，主会话照常跑（REQ-445）。fork 是另一个会话，
        // 不进下面那条按「当前会话文件」串行的队列（否则会和主会话的提交互相排队）。
        if (req.target === "fork") return this.prompt(req.text, req.streamingBehavior, req.images, "fork");
        // 与 super agent 的派发共用一条单飞队列（REQ-443）：两条 prompt 同时插进同一会话的
        // leaf 会互相踩（消息顺序与 leaf 都对不上）。这里只串行「提交」，不串行整轮运行。
        return this.enqueueSibling(this.currentFile ?? this.session.sessionId, () =>
          this.prompt(req.text, req.streamingBehavior, req.images),
        );
      case "promptSuper":
        // 把消息转给本组编排者（DSH-REQ-479）：渲染层「发到编排者」目标切换的宿主实现。
        // 图片随消息一起转发；编排者侧来源标 super（复用 DSH-REQ-478 的排队认领）。
        return this.sendToSuperAgent(req.groupPath, req.text, req.images);
      case "promptSession":
        // 向指定（非激活）会话派一条消息（DSK-REQ-504 飞书桥）：编排者派活同款语义。
        return this.promptSession(req.sessionFile, req.text, req.source);
      case "createBackgroundSession":
        // 后台新建会话（DSK-REQ-504 飞书桥）：入池不接当前，调用方持久化 chatId → sessionFile。
        return this.createBackgroundSession(req.cwd, req.name);
      case "setWatchedSessions":
        // 同步桥关注清单（DSK-REQ-504）：清单内后台会话事件也转发主进程。
        this.watchedFiles = new Set(req.files);
        return null;
      case "abort":
        if (req.target === "fork") {
          if (this.fork) await this.fork.runtime.session.abort();
          return null;
        }
        await this.session.abort();
        return null;
      case "forkCreate":
        return this.forkCreate();
      case "forkSync":
        return this.forkSync();
      case "forkClose":
        await this.forkClose();
        return null;
      case "forkState":
        if (!this.fork) throw new Error("fork 会话不存在（未创建或已释放）");
        return this.stateOf(this.fork.runtime, this.fork.runtime.session);
      case "newSession": {
        const result = await this.newSession({ cwd: req.cwd });
        if (result.cancelled) throw new Error("新会话被扩展取消");
        // 契约（REQ-344 ②）：直接回新会话文件，登记不靠事后扫盘/猜时序。
        return { sessionFile: this.session.sessionFile ?? null };
      }
      case "switchSession": {
        const result = await this.poolSwitch(req.sessionPath);
        if (result.cancelled) throw new Error("切换会话被扩展取消");
        return null;
      }
      case "setPoolConfig": {
        this.poolSize = clampPoolSize(req.poolSize);
        this.hotPoolSize = clampHotPoolSize(req.hotPoolSize, this.poolSize);
        this.idleSuspendMs = Math.max(0, Math.floor(req.idleSuspendMs) || 0);
        this.idleExempt = new Set(req.idleExemptFiles ?? []);
        // 立即按新阈值收敛一次（调小池/调短挂起时不用等下一个扫描周期）。
        this.evictIfNeeded();
        this.suspendIdle();
        return null;
      }
      case "setSuperAgents":
        this.superAgents = { ...req.superAgents };
        return null;
      case "setSuperSchedules":
        this.superSchedules = sanitizeScheduleGroups(req.superSchedules);
        return null;
      case "setSuperConfig":
        this.superConfig = { ...DEFAULT_SUPER_AGENT_CONFIG, ...req.superAgent };
        // 间隔/开关变了就从现在重新计时（不立刻触发一轮，避免保存设置就烧一次模型）。
        this.patrolLastAt.clear();
        this.startPatrolTimer();
        return null;
      case "superGroupStatus":
        return this.superGroupStatus(req.cwd);
      case "newSuperAgent": {
        // 工厂靠这个标记给新会话注入跨会话工具（新会话此刻还没有会话文件）。
        this.pendingSuperCreate = true;
        try {
          const result = await this.newSession({ cwd: req.cwd });
          if (result.cancelled) throw new Error("super agent 会话被扩展取消");
          return { sessionFile: this.session.sessionFile ?? null };
        } finally {
          this.pendingSuperCreate = false;
        }
      }
      case "earlierMessages":
        return this.earlierMessages(req.fromEnd, req.count);
      case "userMessages":
        // 会话回退选择器数据源（REQ-372）：当前会话全部用户消息（entryId + 文本，按会话顺序）。
        return this.session.getUserMessagesForForking();
      case "navigateToMessage":
        // 回退到某条用户消息之前（同文件切分支，非破坏性；旧分支保留在会话文件里）。
        if (this.session.isStreaming) throw new Error("正在运行，等本轮结束后再回退");
        return this.session.navigateTree(req.entryId).then((r) => ({ editorText: r.editorText ?? null }));
      case "sessions":
        return this.sessions();
      case "sessionsAll":
        this.lastSessionsAllCwds = req.cwds;
        return await this.sessionsAll(req.cwds);
      case "commands":
        return this.commands();
      case "reload":
        return this.reloadSession();
      case "compact":
        return this.compactSession(req.customInstructions);
      case "models":
        return this.models();
      case "stats":
        return this.stats();
      case "setModel": {
        const model = this.session.modelRuntime.getModel(req.provider, req.modelId);
        if (!model) {
          throw new Error(`找不到模型 ${req.provider}/${req.modelId}，请确认 pi 里已配置该 provider`);
        }
        // persist（REQ-356）：true = 同时写入 pi settings 全局默认（新会话的起始模型）；
        // false/缺省 = 仅当前会话（记入会话文件，切会话互不影响）。
        await this.session.setModel(model, req.persist ? { persist: true } : {});
        return null;
      }
      case "setThinkingLevel":
        this.session.setThinkingLevel(req.level as ThinkingLevel);
        // 以 pi 夹取后的生效值为准（模型不支持那么高的档位时会自动降档）。
        return { level: this.session.thinkingLevel, levels: this.session.getAvailableThinkingLevels() };
      case "extensionUiResponse":
        this.resolveDialog(req.response, "direct");
        return null;
      case "answerDialog":
        // 审批队列裁决回写（DSH-REQ-480）：同步处理、不 await，所以也能安全地绕过串行队列。
        return this.answerQueuedDialog(req.sessionFile, req.dialogId, req.choice);
      case "init":
      case "shutdown":
        throw new Error(`${req.cmd} 不应到达这里`);
      default:
        return null;
    }
  }

  private state(): SessionState {
    // 快照即「渲染层刚连上/刚 reload」的信号：把状态去重缓存清掉重发（REQ-413）。
    this.broadcastSessionStatuses();
    return this.stateOf(this.runtime, this.session);
  }

  /** 快照构造：主会话与 fork 旁路会话共用（fork 不是当前会话，不能走 this.session）。 */
  private stateOf(rt: AgentSessionRuntime, s: AgentSession): SessionState {
    const mapped = this.mappedMessages(s);
    return {
      sessionId: s.sessionId || null,
      sessionFile: s.sessionFile ?? null,
      sessionName: s.sessionName ?? null,
      cwd: rt.cwd,
      model: toModelInfo(s.model),
      defaultModel: toModelInfo(this.defaultModel() ?? undefined),
      thinkingLevel: s.thinkingLevel,
      // 可选档位由 pi 按模型能力给出（虚拟路由模型也有自己的档位表），界面只负责展示。
      thinkingLevels: s.getAvailableThinkingLevels(),
      isStreaming: s.isStreaming,
      isCompacting: s.isCompacting,
      // 只带最近一页（REQ-346）：大会话全量过 IPC + 全量渲染是切换卡顿的另一半根因。
      messages: mapped.slice(-SESSION_MESSAGES_PAGE),
      messagesTotal: mapped.length,
      // 当前会话有待答的扩展对话框：切走再切回来不丢（后台会话的权限申请就是靠它重现的）。
      pendingUi: [...this.pendingDialogs.values()].find((d) => d.sessionFile === (s.sessionFile ?? null))?.request ?? null,
      toolExecs: [...(this.runtimeExecs.get(rt) ?? new Map()).values()],
    };
  }

  /**
   * pi settings 里的全局默认模型（REQ-356）：新会话的起始模型，左上角选择器展示/切换它。
   * 未设置（或记录的模型已不在目录里）返回 null——pi 会回落内置默认。
   */
  private defaultModel() {
    const provider = this.session.settingsManager.getDefaultProvider();
    const id = this.session.settingsManager.getDefaultModel();
    if (!provider || !id) return null;
    // 校验后返回完整 Model（toModelInfo 需要），目录里不存在视为未设默认。
    return this.session.modelRuntime.getModel(provider, id) ?? null;
  }

  private mappedMessages(session: AgentSession = this.session): ChatMessage[] {
    const file = session.sessionFile ?? null;
    return session.messages
      .map(toChatMessage)
      .filter((m): m is ChatMessage => m !== null)
      .map((m) =>
        // super agent 派发的指令在目标会话里就是一条 user 消息（REQ-443）：hydrate 时标上来源，
        // 渲染层据此换成「Super 派发」样式，而不是冒充用户自己说的话。
        m.role === "user" && file
          ? (() => {
              const src = this.injectionSourceOf(file, m.text, m.timestamp);
              return src ? { ...m, source: src } : m;
            })()
          : m,
      );
  }

  /** 往前翻页拿更早的消息（MessageList 顶部「加载更早」）。 */
  private earlierMessages(fromEnd: number, count: number): EarlierMessagesResult {
    const mapped = this.mappedMessages();
    const page = pageSlice(mapped, fromEnd, count);
    return { messages: page.items, hasMore: page.hasMore, total: mapped.length };
  }

  // ---- super agent / 跨会话（REQ-443） -----------------------------------

  /**
   * 该 runtime 是不是 super agent（创建时判定，决定注入跨会话工具）。
   * 两个来源：正在建 super 会话（新会话此刻还没有文件），或这个文件已在配置的 super 映射里。
   */
  private isSuperTarget(target: { sessionManager: { getSessionFile(): string | undefined } }): boolean {
    if (this.pendingSuperCreate) return true;
    const file = target.sessionManager.getSessionFile();
    return Boolean(file && Object.values(this.superAgents).includes(file));
  }

  /** super agent 的跨会话工具集：分组 = 它自己会话的 cwd。 */
  private superTools(target: {
    cwd: string;
    sessionManager: { getSessionId(): string; getSessionFile(): string | undefined };
  }) {
    return createSuperAgentTools({
      groupPath: target.cwd,
      selfId: () => target.sessionManager.getSessionId(),
      listSiblings: async () => {
        const rows = await this.siblingRows(target.cwd);
        const selfId = target.sessionManager.getSessionId();
        return rows.filter((r) => r.sessionId !== selfId);
      },
      readSibling: (row, limit, skipFromEnd) => this.siblingMessages(row.path, limit, skipFromEnd),
      askSibling: (row, text) => this.askSibling(row.path, text),
      listSiblingDialogs: (row) => this.pendingDialogsOf(row.sessionId),
      answerSiblingDialog: (row, dialogId, opts) => this.answerSiblingDialog(row, dialogId, opts),
      approvalPolicySummary: () => {
        const policy = this.currentApprovalPolicy();
        return { path: this.approvalPolicyPath(), allowCount: policy.allow.length, denyCount: policy.deny.length };
      },
      abortSibling: (row) => this.abortSibling(row.path),
      spawnSession: (opts) => this.siblingSpawn(target.cwd, opts),
      listSchedules: () => this.schedulesForTarget(target.cwd),
      upsertSchedule: (entry) => this.saveSchedule(target.cwd, entry),
      removeSchedule: (id) => this.deleteSchedule(target.cwd, id),
      enqueueApproval: (fields) => this.enqueueOrchestratorApproval(target, fields),
    });
  }

  /**
   * 编排者的 approval_push（DSH-REQ-480）：补上来源后转交主进程入队到 hub。
   *
   * 来源记编排者**自己**的会话：用 target（发起工具调用的 runtime）而不是 `this.session`——
   * 编排者经常在后台跑（用户此刻看着别的会话），`this.session` 是界面当前会话，记错了裁决就转告不到它。
   * 受理即回、不等 hub 响应；裁决到达后主进程用 promptSuper 转告（按 groupPath 定位编排者）。
   */
  private enqueueOrchestratorApproval(
    target: { cwd: string; sessionManager: { getSessionId(): string; getSessionFile(): string | undefined } },
    fields: ApprovalPushFields,
  ): { ok: boolean; error?: string } {
    const now = Date.now();
    this.send({
      kind: "approvalQueueItem",
      item: {
        id: "",
        source: {
          kind: "orchestrator-decision",
          sessionId: target.sessionManager.getSessionId(),
          sessionFile: target.sessionManager.getSessionFile() ?? undefined,
          groupPath: target.cwd.replace(/\/+$/, ""),
        },
        type: fields.type,
        title: fields.title,
        detail: fields.detail,
        options: fields.options ?? [],
        ...(fields.agentAssessment ? { agentAssessment: fields.agentAssessment } : {}),
        ...(fields.risk ? { risk: fields.risk } : {}),
        status: "pending",
        createdAt: now,
        expiresAt: now + 24 * 3_600_000,
        version: 1,
      },
    });
    return { ok: true };
  }

  /** 某个会话的实时状态（池内 runtime + 按会话归属的待答对话框）。 */
  private siblingState(path: string): { running: boolean; pendingKind: "question" | "permission" | null } {
    const rt = this.freshPoolEntry(path)?.runtime;
    if (!rt) return { running: false, pendingKind: null };
    const pendings = [...this.pendingDialogs.values()].filter((d) => d.sessionId === rt.session.sessionId);
    return {
      running: rt.session.isStreaming || rt.session.isCompacting,
      pendingKind: pendingDialogsKind(pendings),
    };
  }

  /**
   * 分组内会话行。用轻量扫描（只读头尾）+ 名字索引 + 实时状态，**不**碰 sessionsAll 的缓存
   * （那是渲染层列表用的，键是「全部分组」，这里混写会把它打乱）。
   */
  private async siblingRows(groupPath: string): Promise<SiblingRow[]> {
    const scanned = await scanGroupSessionDirs(this.agentDir, [groupPath]);
    const list = mergeNameIndexRows(scanned, [...this.nameIndexByPath.values()]);
    // 池内会话补进来（REQ-443）：pi 只在会话有了第一条消息才落盘，刚建的空会话扫不到，
    // 但它确实在池里活着——super agent 要能找到它，否则「新建 → 派活」这条路是断的。
    const known = new Set(list.map((s) => s.path));
    const prefix = groupPath.replace(/\/+$/, "");
    for (const [key, entry] of this.pool) {
      if (known.has(key)) continue;
      const session = entry.runtime.session;
      const cwd = entry.runtime.cwd || session.sessionManager.getCwd();
      if (!(cwd === prefix || cwd.startsWith(prefix + "/"))) continue;
      list.push({
        path: key,
        sessionId: session.sessionId,
        cwd,
        name: session.sessionName ?? null,
        modifiedMs: Date.now(),
        sizeBytes: 0,
        messageCount: session.messages.length,
      });
    }
    return orderSiblingRows(list.map((s) => toSiblingRow(s, this.siblingState(s.path))));
  }

  /**
   * 读某会话最近消息（带 entryId 与注入标记）。
   * 池内有运行时就用活的 sessionManager（含未落盘条目）；否则只读打开文件——**不为读而建 runtime**。
   */
  private async siblingMessages(
    path: string,
    limit: number,
    skipFromEnd: number,
  ): Promise<{ items: SiblingMessageView[]; hasMore: boolean; total: number }> {
    const rt = this.freshPoolEntry(path)?.runtime;
    if (!rt && !fs.existsSync(path)) {
      throw new Error(`这个会话还没有落盘（没发过任何消息）：${path}。先在界面里给它发一条消息，或换一个会话`);
    }
    const manager = rt?.session.sessionManager ?? this.pi.SessionManager.open(path);
    const views: SiblingMessageView[] = [];
    for (const entry of manager.getEntries()) {
      if (entry.type !== "message") continue;
      const mapped = toChatMessage(entry.message as never);
      if (!mapped) continue;
      if (mapped.role === "user") {
        views.push({
          entryId: entry.id,
          role: "user",
          text: mapped.text,
          timestamp: mapped.timestamp,
          ...(this.injectionSourceOf(path, mapped.text, mapped.timestamp) === "super" ? { injected: true } : {}),
        });
      } else if (mapped.role === "assistant") {
        const text = mapped.blocks
          .filter((b): b is Extract<(typeof mapped.blocks)[number], { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        if (text.trim()) views.push({ entryId: entry.id, role: "assistant", text, timestamp: mapped.timestamp });
      } else if (mapped.role === "system" || mapped.role === "notice") {
        views.push({ entryId: entry.id, role: mapped.role, text: mapped.text, timestamp: mapped.timestamp });
      }
    }
    const page = tailSlice(views, limit, skipFromEnd);
    return { items: page.items, hasMore: page.hasMore, total: views.length };
  }

  /**
   * 跨会话单飞队列：同一会话的「提交」串行（用户输入与 super 派发共用一条）。
   * 只串行提交、不串行整轮运行——目标在跑时 pi 自己会把下一条按 followUp 排进队列。
   */
  private enqueueSibling<T>(key: string, task: () => Promise<T>): Promise<T> {
    this.heldFiles.add(key);
    const prev = this.siblingQueues.get(key) ?? Promise.resolve();
    const run = prev.then(task, task);
    const next = run.finally(() => {
      if (this.siblingQueues.get(key) === next) {
        this.siblingQueues.delete(key);
        this.heldFiles.delete(key);
      }
    });
    this.siblingQueues.set(key, next);
    return next;
  }

  /**
   * 向指定（非激活）会话派一条消息（DSK-REQ-504 飞书桥）。
   * 编排者 sendToSuperAgent 的同款派活语义（pendingKind 守卫 + 单飞提交 + followUp 排队），
   * 减去 super 身份查找与注入来源记录：飞书消息先按普通输入呈现（来源标记 P2）。
   * 返回受理结果与目标会话 id：桥用 sessionId 把后续事件关联回 chatId。
   */
  private async promptSession(sessionFile: string, text: string, source?: "feishu"): Promise<PromptSessionResult> {
    const body = text.trim();
    if (!body) throw new Error("派发内容为空");
    const before = this.siblingState(sessionFile);
    if (before.pendingKind) {
      throw new Error(
        before.pendingKind === "permission"
          ? "会话正卡在授权确认上：先在桌面端处理那个对话框，再发下一条"
          : "会话在等你回答一个问题：先在桌面端处理那个对话框，再发下一条",
      );
    }
    const rt = await this.ensureSiblingRuntime(sessionFile);
    const busy = rt.session.isStreaming || rt.session.isCompacting;
    const accepted = await this.enqueueSibling(sessionFile, () =>
      this.promptOn(rt.session, body, busy ? "followUp" : undefined),
    );
    // 来源标记（DSK-REQ-504 P2）：桥转发的消息标「飞书消息」，不冒充用户自己说的话。
    if (source) {
      if (accepted === "started") await this.recordInjection(sessionFile, rt, body, source);
      else if (accepted === "queued") this.queueInjectionRecord(sessionFile, rt, body, source);
    }
    return { accepted, sessionId: rt.session.sessionId, sessionFile };
  }

  /**
   * 后台新建会话（DSK-REQ-504 飞书桥）：siblingSpawn 同款池登记（入池、绑扩展、不接当前），
   * 减 super 工具注入 / 任务派发 / 侧栏广播（侧栏登记与「飞书」分组留 P2）。
   */
  private async createBackgroundSession(cwd?: string, name?: string): Promise<BackgroundSessionResult> {
    const dir = cwd?.trim() || this.runtime.cwd;
    const sm = this.pi.SessionManager.create(dir);
    const rt = await this.pi.createAgentSessionRuntime(this.createRuntime, {
      cwd: sm.getCwd(),
      agentDir: this.agentDir,
      sessionManager: sm,
      sessionStartEvent: { type: "session_start", reason: "new" },
    });
    const file = rt.session.sessionFile ?? null;
    if (!file) throw new Error("新建会话失败：宿主没有拿到会话文件（大概是 pi 的会话目录不可写）");
    rt.setRebindSession(() => (rt === this.runtime ? this.rebind() : Promise.resolve()));
    this.pool.set(file, { runtime: rt, lastUsedAt: Date.now(), unsub: this.subscribeRuntime(rt) });
    await this.bindRuntime(rt);
    this.evictIfNeeded();
    const label = name?.trim();
    if (label) {
      try {
        rt.session.setSessionName(label);
      } catch (err) {
        this.log("warn", `飞书会话命名失败（忽略）：${errorMessage(err)}`);
      }
    }
    return { sessionId: rt.session.sessionId, sessionFile: file, cwd: sm.getCwd() };
  }

  /** 冷加载一个会话 runtime 用于派活（**不**接成界面当前会话）。 */
  private async ensureSiblingRuntime(path: string): Promise<AgentSessionRuntime> {
    const hit = this.freshPoolEntry(path);
    if (hit) {
      hit.lastUsedAt = Date.now();
      return hit.runtime;
    }
    // pi 只在会话有了第一条消息才落文件：没落盘的会话打不开，直接给可执行的提示。
    if (!fs.existsSync(path)) {
      throw new Error(`这个会话还没有落盘（没发过任何消息）：${path}。先在界面里给它发一条消息，或换一个会话`);
    }
    const sm = this.pi.SessionManager.open(path);
    const rt = await this.pi.createAgentSessionRuntime(this.createRuntime, {
      cwd: sm.getCwd(),
      agentDir: this.agentDir,
      sessionManager: sm,
      sessionStartEvent: { type: "session_start", reason: "resume" },
    });
    // 后台会话永远不是「当前」运行时：只有真被接成当前时才需要 rebind。
    rt.setRebindSession(() => (rt === this.runtime ? this.rebind() : Promise.resolve()));
    this.pool.set(path, { runtime: rt, lastUsedAt: Date.now(), unsub: this.subscribeRuntime(rt) });
    // 必须绑扩展：权限门禁/斜杠命令对这条会话要真正生效（但不动界面当前会话）。
    await this.bindRuntime(rt);
    this.evictIfNeeded();
    this.log("info", `super 派活：冷加载会话入池 ${path}（池 ${this.pool.size}/${this.poolSize}）`);
    return rt;
  }

  /**
   * 把消息转发给本组编排者（DSH-REQ-479）：渲染层「发到编排者」目标切换的宿主实现。
   *
   * 查找用 sessionFile 精确匹配 superAgents 映射（渲染层传来的 groupPath 只做日志归属），
   * 不按 cwd 前缀猜——两个分组路径有嵌套时会歧义。
   * 转发走 askSibling 同款语义：受理即回，queued 时由 DSH-REQ-478 的 pending 认领补来源标记；
   * 编排者卡在授权/提问时如实报错（宿主不代答），渲染层把消息退回输入框让用户自己决定。
   */
  private async sendToSuperAgent(
    groupPath: string,
    text: string,
    images?: WireImage[],
  ): Promise<PromptOutcome> {
    const body = text.trim();
    if (!body && !images?.length) throw new Error("消息为空");
    const hit = Object.entries(this.superAgents).find(([, file]) => {
      const cwd = this.cwdOfSessionFile(file) ?? this.freshPoolEntry(file)?.runtime.cwd ?? "";
      return cwd.replace(/\/+$/, "") === groupPath.replace(/\/+$/, "");
    });
    const superFile = hit?.[1];
    if (!superFile) {
      throw new Error("这个分组没有配置编排者：切到分组设置里创建，或直接在本会话继续");
    }
    if (superFile === (this.currentFile ?? this.session.sessionFile)) {
      // 已经在编排者会话里：普通发送即可（不该走到这，渲染层会隐藏切换）
      return this.prompt(body, undefined, images);
    }
    // askSibling 只支持文本：带图时把图片落盘成临时文件，正文里引用路径，
    // 编排者侧用 read 工具查看（WireImage 通道只面向当前会话的 prompt）。
    let forward = body;
    if (images?.length) {
      const dir = "/tmp/pi/super-relay";
      fs.mkdirSync(dir, { recursive: true });
      const lines: string[] = body ? [body, ""] : [];
      lines.push(`[图片 x${images.length}]（已存到下列路径，用 read 工具查看）：`);
      images.forEach((img, i) => {
        const ext = img.mimeType.includes("jpeg") ? "jpg" : img.mimeType.includes("webp") ? "webp" : "png";
        const file = `${dir}/${Date.now()}-${i + 1}.${ext}`;
        fs.writeFileSync(file, Buffer.from(img.data, "base64"));
        lines.push(`- ${file}`);
      });
      forward = lines.join("\n");
    }
    const before = this.siblingState(superFile);
    if (before.pendingKind) {
      throw new Error(
        before.pendingKind === "permission"
          ? "编排者正卡在授权确认上，先把那个处理掉再发（或用 session_answer 代答）"
          : "编排者正等你回答一个问题，先处理那个对话框再发",
      );
    }
    const result = await this.askSibling(superFile, forward);
    if (result.accepted === "blocked") {
      throw new Error("编排者正卡在对话框上，暂时接收不了新消息");
    }
    if (result.accepted === "busy") {
      throw new Error("编排者忙（并发上限），稍后再发");
    }
    return result.accepted;
  }

  /** 把一条指令派发到另一个会话：不等完成，只回报受理结果与目标当前状态。 */
  private async askSibling(
    path: string,
    text: string,
  ): Promise<{
    accepted: PromptOutcome | "blocked" | "busy";
    blocked?: "question" | "permission";
    running: boolean;
    pendingKind: "question" | "permission" | null;
  }> {
    const body = text.trim();
    if (!body) throw new Error("派发内容为空");
    // 卡在授权/提问的会话不派（REQ-443 P1）：prompt 只会排在对话框后面，用户不点就永远不动，
    // 而 super agent 不许代答——直接如实回报，让它把这条转达给用户。
    const before = this.siblingState(path);
    if (before.pendingKind) {
      return { accepted: "blocked" as const, blocked: before.pendingKind, running: before.running, pendingKind: before.pendingKind };
    }
    // 并发上限（REQ-443 P2）：同时跑的被派活会话太多会把机器与模型配额打满。
    // 超限直接回报忙，让 super agent 汇报而不是排队吊死（排队的 prompt 用户看不见）。
    const limit = this.superConfig.maxConcurrent;
    if (limit > 0 && this.runningSiblingCount() >= limit) {
      return { accepted: "busy" as const, running: true, pendingKind: null };
    }
    this.heldFiles.add(path);
    try {
      const rt = await this.ensureSiblingRuntime(path);
      const busy = rt.session.isStreaming || rt.session.isCompacting;
      const accepted = await this.enqueueSibling(path, () =>
        this.promptOn(rt.session, body, busy ? "followUp" : undefined),
      );
      // 开跑的就直接认领；排队的先登记 pending，等它落盘再认领（DSH-REQ-478：
      // 目标会话正在跑是很常见的情况——不登记，那条消息上屏后就是「用户自己说的」）。
      if (accepted === "started") await this.recordInjection(path, rt, body);
      else if (accepted === "queued") this.queueInjectionRecord(path, rt, body, "super");
      const state = this.siblingState(path);
      return { accepted, running: state.running, pendingKind: state.pendingKind };
    } finally {
      if (!this.siblingQueues.has(path)) this.heldFiles.delete(path);
    }
  }

  /**
   * 在分组目录里新建一个**普通** agent 会话（REQ-443 P1），可选立刻派一条任务。
   *
   * 为什么由宿主建而不是让 super agent 自己 bash 调 pi：只有宿主能把新会话挂进常驻池、
   * 绑扩展、登记进侧栏，并且能让它的状态点立刻亮起来。新建的会话**不接成界面当前会话**
   * （用户还在跟 super agent 说话），完成后广播 `siblingSessionCreated` 让侧栏登记。
   */
  private async siblingSpawn(
    groupPath: string,
    opts: { cwd?: string; name?: string; task?: string },
  ): Promise<{ sessionId: string; sessionFile: string; cwd: string; dispatched: boolean }> {
    const cwd = (opts.cwd?.trim() || groupPath).replace(/\/+$/, "");
    if (!isWithinGroup(groupPath, cwd)) {
      throw new Error(`只能在当前分组目录内新建会话（分组：${groupPath}，收到：${cwd}）`);
    }
    const sm = this.pi.SessionManager.create(cwd);
    const rt = await this.pi.createAgentSessionRuntime(this.createRuntime, {
      cwd: sm.getCwd(),
      agentDir: this.agentDir,
      sessionManager: sm,
      sessionStartEvent: { type: "session_start", reason: "new" },
    });
    const file = rt.session.sessionFile ?? null;
    if (!file) throw new Error("新建会话失败：宿主没有拿到会话文件（大概是 pi 的会话目录不可写）");
    rt.setRebindSession(() => (rt === this.runtime ? this.rebind() : Promise.resolve()));
    this.pool.set(file, { runtime: rt, lastUsedAt: Date.now(), unsub: this.subscribeRuntime(rt) });
    await this.bindRuntime(rt);
    this.evictIfNeeded();

    const name = opts.name?.trim();
    if (name) {
      try {
        rt.session.setSessionName(name);
      } catch (err) {
        this.log("warn", `新会话命名失败（忽略）：${errorMessage(err)}`);
      }
    }

    const task = opts.task?.trim();
    let dispatched = false;
    if (task) {
      const busy = rt.session.isStreaming || rt.session.isCompacting;
      const accepted = await this.enqueueSibling(file, () =>
        this.promptOn(rt.session, task, busy ? "followUp" : undefined),
      );
      // 只有真开跑了才认领注入来源（排队中的那条还没落盘）。
      if (accepted === "started") await this.recordInjection(file, rt, task);
      dispatched = true;
    }

    this.invalidateSessionsCache();
    this.emit({
      type: "siblingSessionCreated",
      createdSessionId: rt.session.sessionId,
      sessionFile: file,
      cwd,
      name: name ?? null,
    });
    this.log("info", `super agent 新建会话：${file}（cwd=${cwd}${task ? "，已派活" : ""}）`);
    return { sessionId: rt.session.sessionId, sessionFile: file, cwd, dispatched };
  }

  /** 分组状态摘要（REQ-443 P2）：纯查询，不触发模型，供「分组状态」卡片轮询。 */
  private async superGroupStatus(groupPath: string): Promise<SuperGroupStatus> {
    const rows = await this.siblingRows(groupPath);
    const selfId = this.session.sessionId;
    const others = rows.filter((r) => r.sessionId !== selfId);
    const attention = others
      .filter((r) => r.pendingKind !== null || r.running)
      .slice(0, 8)
      .map((r) => ({
        path: r.path,
        sessionId: r.sessionId,
        name: r.name,
        running: r.running,
        pendingKind: r.pendingKind,
        modifiedMs: r.modifiedMs,
      }));
    return {
      groupPath,
      total: others.length,
      running: others.filter((r) => r.running).length,
      waitingPermission: others.filter((r) => r.pendingKind === "permission").length,
      waitingQuestion: others.filter((r) => r.pendingKind === "question").length,
      attention,
    };
  }

  /** 当前正在跑的「被派活会话」数（并发上限用；不含 super 自己）。 */
  private runningSiblingCount(): number {
    const self = this.session.sessionId;
    let n = 0;
    for (const { runtime } of this.pool.values()) {
      if (runtime.session.sessionId === self) continue;
      if (runtime.session.isStreaming || runtime.session.isCompacting) n += 1;
    }
    return n;
  }

  // ---- 定时巡检（REQ-443 P2） -------------------------------------------

  /**
   * 巡检定时器：每 30s 醒一次，按配置的间隔判断哪些分组的 super agent 该巡检了。
   * 只对**空闲**的 super agent 派巡检指令（正在跑就跳过这一轮，不排队堆积）；
   * 间隔为 0 / 开关关闭时什么都不做。默认关闭——巡检每轮都是一次真实模型调用。
   */
  private startPatrolTimer(): void {
    if (this.patrolTimer) return;
    this.patrolTimer = setInterval(() => void this.patrolTick(), 30_000);
    this.patrolTimer.unref?.();
  }

  private async patrolTick(): Promise<void> {
    await this.scheduleTick();
    const cfg = this.superConfig;
    if (!cfg.patrolEnabled) return;
    const intervalMs = Math.max(5, cfg.patrolIntervalMinutes) * 60_000;
    const now = Date.now();
    for (const [groupId, file] of Object.entries(this.superAgents)) {
      if (!patrolDue(this.patrolLastAt.get(groupId) ?? 0, now, intervalMs)) continue;
      this.patrolLastAt.set(groupId, now);
      try {
        await this.patrolSuperAgent(file);
      } catch (err) {
        this.log("warn", `巡检失败（${file}）：${errorMessage(err)}`);
      }
    }
  }

  // ---- 编排者定时任务（REQ-443 P3） -------------------------------------

  /**
   * 定时任务扫描：与巡检共用 30s 定时器。到点的任务逐条注入给**该分组的编排者**；
   * 编排者忙也写 lastRunAt（这次触发作废，按表达式等下一轮）——不排队堆积：
   * 排队的注入用户看不见，且忙过后可能一次涌进好几条。
   */
  private async scheduleTick(): Promise<void> {
    const now = Date.now();
    for (const [groupId, list] of Object.entries(this.superSchedules)) {
      const due = dueSchedules(list, now);
      if (due.length === 0) continue;
      const file = this.superAgents[groupId];
      if (!file) continue;
      let mutated: SuperSchedule[] = list;
      for (const schedule of due) {
        const result = await this.injectIntoSession(file, schedulePrompt(schedule), "schedule");
        mutated = upsertSchedule(mutated, { ...schedule, lastRunAt: now }) ?? mutated;
        if ("skipped" in result) {
          this.log("warn", `定时任务 ${schedule.id} 到点但编排者不可用（${result.skipped}），本次作废`);
        } else {
          this.log("info", `定时任务 ${schedule.id} 已触发`);
        }
      }
      this.superSchedules[groupId] = mutated;
      this.persistSuperSchedules();
    }
  }

  /** 该分组编排者的定时任务（工具读；内部 SuperSchedule → 契约形状）。 */
  private schedulesForTarget(groupPath: string): SuperScheduleItem[] {
    const groupId = this.resolveScheduleGroupId(groupPath);
    if (!groupId) return [];
    return (this.superSchedules[groupId] ?? []).map((s) => ({
      id: s.id,
      expr: formatScheduleExpr(s.expr),
      task: s.task,
      enabled: s.enabled,
      lastRunAt: s.lastRunAt,
      ...(s.note ? { note: s.note } : {}),
    }));
  }

  /** 增改一条定时任务（工具写）。表达式在此校验；上限 SCHEDULES_MAX；写回即持久化。 */
  private saveSchedule(
    groupPath: string,
    entry: SuperScheduleItem,
  ): { ok: true } | { ok: false; error: string } {
    const groupId = this.resolveScheduleGroupId(groupPath);
    if (!groupId) return { ok: false, error: "找不到该分组的编排者（先创建编排者再设定时任务）" };
    const expr = parseScheduleExpr(entry.expr);
    if (!expr) return { ok: false, error: `表达式不合法：${entry.expr}（every:N 或 daily:HH:MM）` };
    const record: SuperSchedule = {
      id: entry.id,
      expr,
      task: entry.task,
      enabled: entry.enabled,
      lastRunAt: entry.lastRunAt,
      ...(entry.note ? { note: entry.note } : {}),
    };
    const next = upsertSchedule(this.superSchedules[groupId] ?? [], record);
    if (!next) return { ok: false, error: `定时任务已达上限（${SCHEDULES_MAX} 条），先删一条` };
    this.superSchedules[groupId] = next;
    this.persistSuperSchedules();
    return { ok: true };
  }

  /** 删一条定时任务（工具写）。 */
  private deleteSchedule(groupPath: string, id: string): { removed: boolean } {
    const groupId = this.resolveScheduleGroupId(groupPath);
    if (!groupId || !this.superSchedules[groupId]) return { removed: false };
    const next = this.superSchedules[groupId].filter((s) => s.id !== id);
    if (next.length === this.superSchedules[groupId].length) return { removed: false };
    if (next.length === 0) delete this.superSchedules[groupId];
    else this.superSchedules[groupId] = next;
    this.persistSuperSchedules();
    return { removed: true };
  }

  /**
   * 定时任务的 groupId 解析：编排者会话的 cwd == 分组目录。
   * 池里没有（挂起/未加载）且只有一组映射时直接用它（单编排者是常态）。
   */
  private resolveScheduleGroupId(groupPath: string): string | null {
    const root = groupPath.replace(/\/+$/, "");
    for (const [groupId, file] of Object.entries(this.superAgents)) {
      const entry = file ? this.freshPoolEntry(file) : undefined;
      const cwd = entry?.runtime.cwd;
      if (cwd && cwd.replace(/\/+$/, "") === root) return groupId;
    }
    const ids = Object.keys(this.superAgents);
    return ids.length === 1 ? (ids[0] ?? null) : null;
  }

  /**
   * 定时任务持久化：宿主不直接写 config（SSOT 在主进程），发专用消息让主进程合并。
   * 读取链路相反：主进程经 agentOptions/setSuperConfig 下发，宿主 sanitize 后进内存。
   */
  private persistSuperSchedules(): void {
    const out: Record<string, SuperScheduleItem[]> = {};
    for (const [groupId, list] of Object.entries(this.superSchedules)) {
      out[groupId] = list.map((s) => ({
        id: s.id,
        expr: formatScheduleExpr(s.expr),
        task: s.task,
        enabled: s.enabled,
        lastRunAt: s.lastRunAt,
        ...(s.note ? { note: s.note } : {}),
      }));
    }
    this.send({ kind: "superSchedulesChanged", superSchedules: out });
  }

  /** 给某个 super agent 派一条巡检指令；忙就跳过（下一轮再来）。 */
  private async patrolSuperAgent(file: string): Promise<void> {
    await this.injectIntoSession(file, PATROL_PROMPT, "patrol");
    this.log("info", `巡检已派发：${file}`);
  }

  /**
   * 给一个（通常是编排者的）会话注入一条宿主发起的消息（巡检 / 定时任务共用）。
   * 忙 = 跳过不排队：宿主发起的注入错过这轮等下一轮，堆积没有意义（用户看不见排队中的消息）。
   * 来源记为 source（super|patrol|schedule），渲染层显示「编排者派发 / 定时巡检 / 定时任务」。
   */
  private async injectIntoSession(
    path: string,
    text: string,
    source: InjectionKind,
  ): Promise<{ accepted: PromptOutcome } | { skipped: "busy" | "missing" }> {
    if (!fs.existsSync(path)) return { skipped: "missing" };
    const hit = this.freshPoolEntry(path);
    if (hit?.runtime.session.isStreaming || hit?.runtime.session.isCompacting) return { skipped: "busy" };
    const rt = hit?.runtime ?? (await this.ensureSiblingRuntime(path));
    this.heldFiles.add(path);
    try {
      const accepted = await this.enqueueSibling(path, () => this.promptOn(rt.session, text));
      if (accepted === "started") await this.recordInjection(path, rt, text, source);
      return { accepted };
    } finally {
      if (!this.siblingQueues.has(path)) this.heldFiles.delete(path);
    }
  }

  private async abortSibling(path: string): Promise<{ ok: boolean; error?: string }> {
    const rt = this.freshPoolEntry(path)?.runtime;
    if (!rt) return { ok: false, error: "没有加载运行时（它没在跑，无需中止）" };
    if (!rt.session.isStreaming && !rt.session.isCompacting) return { ok: false, error: "当前没有在跑的任务" };
    await rt.session.abort();
    return { ok: true };
  }

  /**
   * 记下「这条用户消息是 super agent 派发的」。
   * 键用 timestamp + 文本：state() 走的是 session.messages（没有 entryId），对齐键比把
   * entryId 一路塞进协议更省事；文本对不上的宁可先不标，也不能标错人。
   */
  /**
   * 注入来源索引的惰性加载：先看内存，第一次访问某会话时读它的自定义条目补上。
   * 记录本身写在会话文件里（`desktop.superInjection`），所以重启后来源标识不会丢。
   */
  private ensureInjectionIndex(path: string): void {
    if (this.injectedTexts.has(path)) return;
    const index = new Map<string, InjectionKind>();
    const pendings: PendingInjection[] = [];
    const candidates: InjectionCandidate[] = [];
    try {
      for (const entry of this.pi.SessionManager.open(path).getEntries()) {
        if (entry.type === "message") {
          const mapped = toChatMessage(entry.message as never);
          if (mapped?.role === "user") candidates.push({ text: mapped.text, timestamp: mapped.timestamp });
          continue;
        }
        if (entry.type !== "custom") continue;
        const data = entry.data as { text?: unknown; timestamp?: unknown; kind?: unknown; at?: unknown } | undefined;
        if (typeof data?.text !== "string") continue;
        const kind =
          data.kind === "patrol" || data.kind === "schedule" || data.kind === "super" ? data.kind : "super";
        if (entry.customType === SUPER_INJECTION_ENTRY && typeof data.timestamp === "number") {
          index.set(injectionKey(data.text, data.timestamp), kind);
        } else if (entry.customType === SUPER_INJECTION_PENDING_ENTRY && typeof data.at === "number") {
          // 重启/从未打开过：排队时写了 pending，消息已经在文件里 → 这里一次性认领（离线、无事件）
          pendings.push({ text: data.text, kind, at: data.at });
        }
      }
      for (const { claimed, pending } of claimPendingInjections(pendings, candidates)) {
        index.set(injectionKey(claimed.text, claimed.timestamp), pending.kind);
      }
    } catch {
      // 文件还不存在（会话没发过消息）/读失败：当作没有注入记录，不阻断 hydrate。
    }
    this.injectedTexts.set(path, index);
  }

  /**
   * 排队派发的来源登记（DSH-REQ-478）：消息还没落盘，先写一条 pending 进目标会话文件，
   * 再起一个短命轮询等它落地后认领。为什么不能像「立即开跑」那样直接认领：
   * followUp 要等目标本轮跑完，几秒到几十分钟都有可能。
   */
  private queueInjectionRecord(path: string, rt: AgentSessionRuntime, text: string, kind: InjectionKind): void {
    const at = Date.now();
    const list = this.pendingInjections.get(path) ?? [];
    list.push({ text, kind, at });
    this.pendingInjections.set(path, list);
    try {
      rt.session.sessionManager.appendCustomEntry(SUPER_INJECTION_PENDING_ENTRY, { text, kind, at, by: this.session.sessionId });
    } catch (err) {
      this.log("warn", `排队派发的来源标记落盘失败（仅内存认领）：${errorMessage(err)}`);
    }
    if (this.injectionClaimTimers.has(path)) return;
    const deadline = at + INJECTION_CLAIM_MAX_MS;
    const timer = setInterval(() => {
      this.claimQueuedInjections(path);
      const left = this.pendingInjections.get(path) ?? [];
      if (left.length === 0 || Date.now() > deadline) {
        clearInterval(timer);
        this.injectionClaimTimers.delete(path);
        if (left.length > 0) {
          this.log("warn", `排队派发的来源标记 ${left.length} 条未认领（超时）：界面上会显示成普通用户消息`);
        }
      }
    }, INJECTION_CLAIM_TICK_MS);
    timer.unref?.();
    this.injectionClaimTimers.set(path, timer);
  }

  /** 一拍认领：把已经落盘的排队派发消息标上来源（并立刻通知界面改标识）。 */
  private claimQueuedInjections(path: string): void {
    const pendings = this.pendingInjections.get(path);
    if (!pendings || pendings.length === 0) return;
    const rt = this.freshPoolEntry(path)?.runtime;
    if (!rt) return;
    const candidates: InjectionCandidate[] = [];
    for (const entry of rt.session.sessionManager.getEntries()) {
      if (entry.type !== "message") continue;
      const mapped = toChatMessage(entry.message as never);
      if (mapped?.role !== "user") continue;
      candidates.push({ text: mapped.text, timestamp: mapped.timestamp });
    }
    const index = this.injectedTexts.get(path) ?? new Map<string, InjectionKind>();
    const claimed = claimPendingInjections(pendings, candidates);
    if (claimed.length === 0) return;
    for (const { pending, claimed: hit } of claimed) {
      index.set(injectionKey(hit.text, hit.timestamp), pending.kind);
      try {
        rt.session.sessionManager.appendCustomEntry(SUPER_INJECTION_ENTRY, {
          text: hit.text,
          timestamp: hit.timestamp,
          kind: pending.kind,
          by: this.session.sessionId,
        });
      } catch {
        /* 落盘失败：内存标记仍然生效，下次打开退化为普通用户消息，不阻断 */
      }
      // 目标可能正是用户当前在看的会话：补一条事件让渲染层立刻换成「编排者派发」
      this.emit({ type: "injectionMarked", text: hit.text, timestamp: hit.timestamp, source: pending.kind }, rt.session.sessionId);
    }
    this.injectedTexts.set(path, index);
    this.pendingInjections.set(
      path,
      pendings.filter((p) => !claimed.some((c) => c.pending === p)),
    );
  }

  private async recordInjection(
    path: string,
    rt: AgentSessionRuntime,
    text: string,
    kind: InjectionKind = "super",
  ): Promise<void> {
    // preflightResult 在「消息已备好、首个请求还没发」时就 resolve，那一刻 user 条目可能刚写进去
    // 也可能还差一拍：轮询几拍再认领，宁可先不标也不能标错人（标错 = 把用户自己的话伪装成派发）。
    const want = text.trim();
    const deadline = Date.now() + 3000;
    do {
      const entries = rt.session.sessionManager.getEntries();
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        if (!entry || entry.type !== "message") continue;
        const mapped = toChatMessage(entry.message as never);
        if (mapped?.role !== "user") continue;
        if (mapped.text.trim() !== want) break; // 最后一条 user 不是它 → 还没落盘，等下一拍
        const key = injectionKey(mapped.text, mapped.timestamp);
        const index = this.injectedTexts.get(path) ?? new Map<string, InjectionKind>();
        index.set(key, kind);
        this.injectedTexts.set(path, index);
        // 落成会话自定义条目（REQ-443 P1）：重启后读回来，来源标识不依赖内存。
        try {
          rt.session.sessionManager.appendCustomEntry(SUPER_INJECTION_ENTRY, {
            text: mapped.text,
            timestamp: mapped.timestamp,
            kind,
            by: this.session.sessionId,
          });
        } catch (err) {
          this.log("warn", `注入来源落盘失败（这次仍按内存标记）：${errorMessage(err)}`);
        }
        // 目标会话可能正是用户当前在看的那个（定时巡检就是）：那条消息已经经 messageCommitted
        // 上屏且没有 source，这里补一条事件让渲染层立刻改标识，不必等下次 hydrate。
        this.emit(
          { type: "injectionMarked", text: mapped.text, timestamp: mapped.timestamp, source: kind },
          rt.session.sessionId,
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 150));
    } while (Date.now() < deadline);
    this.log("warn", `super 派发已受理，但没认领到注入消息（${path}）：界面上会显示成普通用户消息`);
  }

  private injectionSourceOf(path: string, text: string, timestamp: number): InjectionKind | null {
    this.ensureInjectionIndex(path);
    return this.injectedTexts.get(path)?.get(injectionKey(text, timestamp)) ?? null;
  }

  /**
   * `prompt()` 在整轮运行结束后才 resolve，所以用 `preflightResult` 尽早拿到受理结果：
   * started = 已开跑；queued = 排队（steer / followUp）；handled = 被扩展命令直接处理。
   */
  private prompt(
    text: string,
    streamingBehavior?: "steer" | "followUp",
    images?: WireImage[],
    target?: "fork",
  ): Promise<PromptOutcome> {
    // target=fork：推到旁路会话（REQ-445），主会话一动不动。
    const session = target === "fork" ? this.fork?.runtime.session : this.session;
    if (!session) throw new Error("fork 会话不存在（未创建或已释放）");
    return this.promptOn(session, text, streamingBehavior, images);
  }

  /**
   * 对**指定会话对象**提交一轮输入（REQ-443）：当前会话与 super agent 派活的目标会话共用这套
   * 受理语义（preflightResult 尽早拿结果，不等整轮结束）。REQ-445 的 fork 旁路会话也走这里。
   */
  private promptOn(
    session: AgentSession,
    text: string,
    streamingBehavior?: "steer" | "followUp",
    images?: WireImage[],
  ): Promise<PromptOutcome> {
    return new Promise<PromptOutcome>((resolve) => {
      let done = false;
      const settle = (outcome: PromptOutcome) => {
        if (!done) {
          done = true;
          resolve(outcome);
        }
      };
      // 线上格式转 pi 的 ImageContent：base64 无 data: 前缀，type 恒为 "image"。
      const attachments = images?.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType }));
      session
        .prompt(text, {
          streamingBehavior,
          preflightResult: (disposition) => settle(disposition),
          ...(attachments?.length ? { images: attachments } : {}),
        })
        .then(
          () => settle("started"),
          (err: unknown) => {
            this.emitError(errorMessage(err));
            settle("handled");
          },
        );
    });
  }

  /** 跨所有工作目录的会话：历史会话分组不绑定 cwd，所以要看全局。 */
  // ---- 会话列表缓存（REQ-346 修复轮二） -----------------------------------
  // 实测：pi 的 listAll 对每个文件全量逐行 parse，1929 个文件几百 MB 时单次 12-16s，
  // 且 agent 命令队列串行，会把下一次 switchSession 堵在后面（表现为「点切换没反应」）。
  // 策略（性能优化 + 按需加载双层）：
  // ① 扫描本身换成 sessionScan 的头部读取（每文件只读 64KB，分组合计亚秒级）；
  // ② stale-while-revalidate：缓存新鲜直接回；过期立即回旧值并后台单航刷新；
  // ③ 渲染层只在历史面板可见时才调（懒加载），切换/新建零调用。
  private static readonly SESSIONS_CACHE_TTL_MS = 300_000;
  /**
   * 每个运行时的工具执行快照（REQ-350）：running 的 + 近期完成的（含 durationMs/output 截断）。
   * key 用 runtime 对象（WeakMap，池驱逐后自动回收）；state 快照带出去，渲染层切会话后重建 toolExec 表，
   * 否则切进正在运行的会话看不到哪条命令在跑（绿点与对话脱节）。
   */
  private runtimeExecs = new WeakMap<AgentSessionRuntime, Map<string, ToolExecSnapshot>>();
  // ---- 会话名字权威索引（REQ-352）：worker 线程跑 pi SessionManager.list ----------
  /** 权威行（pi 全量解析所得，名字取最新 session_info）：覆盖轻量扫描读不到的中部名字行。 */
  private nameIndexByPath = new Map<string, SessionIndexRow>();
  private indexWorker: Worker | null = null;
  private indexPendingCwds: string[] | null = null;
  private indexLastKick = 0;
  private static readonly INDEX_MIN_INTERVAL_MS = 15_000;
  /** 快照里完成项的上限：足够覆盖一屏卡片，防止长会话无限增长。 */
  private static readonly EXEC_SNAPSHOT_CAP = 100;
  private static readonly EXEC_OUTPUT_SNAPSHOT_MAX = 2000;
  private sessionsAllCache: { key: string; at: number; list: SessionSummary[] } | null = null;
  private sessionsAllRefreshing = false;
  /** 最近一次 sessionsAll 的分组目录：新建会话失效后用它后台重扫。 */
  private lastSessionsAllCwds: string[] | null = null;

  private async sessionsAll(cwds: string[]): Promise<SessionSummary[]> {
    const t0 = Date.now();
    const key = [...new Set(cwds)].sort().join("|");
    const cached = this.sessionsAllCache;
    if (cached && cached.key === key && Date.now() - cached.at < AgentHost.SESSIONS_CACHE_TTL_MS) {
      return cached.list;
    }
    if (cached && cached.key === key) {
      // 缓存过期：旧值立即回（低优先级视图），后台刷新，不堵命令队列。
      this.refreshSessionsAllInBackground(cwds);
      return cached.list;
    }
    // 首次（或分组集合变化）：阻塞扫一次——分组口径下只读头部，很快。
    const list = await scanGroupSessionDirs(this.agentDir, cwds);
    // 权威名字索引后台刷新（worker 线程）：就绪后经 sessionsIndexReady 事件让渲染层补拉。
    this.kickNameIndex(cwds);
    const merged = mergeNameIndexRows(list, [...this.nameIndexByPath.values()]).filter(
      (row) => !AgentHost.isForkSession(row),
    );
    this.sessionsAllCache = { key, at: Date.now(), list: merged };
    this.log("info", `分组会话列表已扫描：${merged.length} 条（${Date.now() - t0}ms）`);
    return merged;
  }

  private refreshSessionsAllInBackground(cwds: string[]) {
    if (this.sessionsAllRefreshing) return;
    this.sessionsAllRefreshing = true;
    const t0 = Date.now();
    void (async () => {
      try {
        const list = await scanGroupSessionDirs(this.agentDir, cwds);
        const visible = mergeNameIndexRows(list, [...this.nameIndexByPath.values()]).filter(
          (row) => !AgentHost.isForkSession(row),
        );
        this.sessionsAllCache = { key: [...new Set(cwds)].sort().join("|"), at: Date.now(), list: visible };
        this.log("info", `分组会话列表已后台刷新：${visible.length} 条（${Date.now() - t0}ms）`);
      } catch (err) {
        this.log("warn", `刷新分组会话列表失败（保留旧值）：${errorMessage(err)}`);
      } finally {
        this.sessionsAllRefreshing = false;
      }
    })();
  }

  private async sessions(): Promise<SessionSummary[]> {
    const list = await this.pi.SessionManager.list(this.runtime.cwd);
    return list
      .map((info) => toSessionSummary(info, fileSize(info.path)))
      // fork 临时提问会话不进列表（REQ-445）。
      .filter((row) => !AgentHost.isForkSession(row))
      .sort((a, b) => b.modifiedMs - a.modifiedMs);
  }

  /** 新会话落盘后调用：列表缓存失效并后台重扫，让新会话尽快出现在名字表/历史里。 */
  private invalidateSessionsCache() {
    this.sessionsAllCache = null;
    if (this.lastSessionsAllCwds) {
      this.refreshSessionsAllInBackground(this.lastSessionsAllCwds);
      // 名字可能变了：权威名字索引也重跑（worker 线程，15s 去抖）。
      this.kickNameIndex(this.lastSessionsAllCwds);
    }
  }

  /** 当前有可用凭据的模型，切换模型的下拉列表用。 */
  private async models(): Promise<ModelInfo[]> {
    const available = await this.session.modelRuntime.getAvailable();
    return available.map((model) => toModelInfo(model)).filter((m): m is ModelInfo => m !== null);
  }

  /** 与 pi 自带 RPC 模式的 get_commands 同源：扩展命令、prompt 模板、skill（名字带 skill: 前缀）。 */
  private commands(): SlashCommand[] {
    const s = this.session;
    return [
      ...s.extensionRunner.getRegisteredCommands().map((command) => ({
        name: command.invocationName,
        description: command.description ?? "",
        source: "extension" as const,
      })),
      ...s.promptTemplates.map((template) => ({
        name: template.name,
        description: template.description,
        source: "prompt" as const,
        ...(template.argumentHint ? { argumentHint: template.argumentHint } : {}),
      })),
      ...s.resourceLoader.getSkills().skills.map((skill) => ({
        name: `skill:${skill.name}`,
        description: skill.description,
        source: "skill" as const,
      })),
    ];
  }

  /**
   * 重载扩展 / skill / prompt 模板 / 上下文文件（REQ-458）——pi 的 `/reload` 的桌面实现。
   *
   * pi 把 `/reload` 实现在 TUI 交互模式里（`handleReloadCommand`），SDK 的 `prompt()` 不认识它，
   * 直接发下去会被当成普通用户消息交给模型。这里直接调 `session.reload()`：
   * 它会在同一个会话对象上重建扩展运行时（bindings 是会话级状态，会自动套到新 runner 上），
   * 重放 `session_shutdown` / `session_start`，并重新发现 skill/模板/上下文文件。
   *
   * 返回重载后的命令表：渲染层的命令联想与「是不是扩展命令」判断共用缓存，必须一起刷新。
   */
  private async reloadSession(): Promise<SlashCommand[]> {
    const s = this.session;
    // pi 自己在同样条件下抛错（流式/压缩中），提前给出可读的中文原因。
    if (s.isStreaming) throw new Error("本轮还在运行，等结束再 /reload");
    if (s.isCompacting) throw new Error("正在压缩上下文，等结束再 /reload");
    // 旧扩展实例马上作废：把它们挂着的对话框按「取消」结掉，否则那些 promise 永远不结算，
    // 界面上的对话框点了也只会石沉大海。
    this.cancelPendingDialogs(s.sessionId);
    const t0 = Date.now();
    await s.reload();
    this.log("info", `已重载扩展 / skill / 模板 / 上下文文件（${Date.now() - t0}ms）`);
    return this.commands();
  }

  /**
   * 手动压缩当前会话上下文（pi 的 `/compact`，REQ-458 同族）。
   *
   * pi 同样只把这条命令做在 TUI 里，SDK 的入口是 `session.compact(customInstructions)`：
   * 它会先中止当前 agent 运行（与 pi 终端一致，用户已确认采用该语义），走扩展
   * `session_before_compact` 钩子后生成摘要并追加 CompactionEntry；压缩期间的事件
   * （compaction_start/end）经 mapping 进渲染层展示「压缩中」状态。
   *
   * DSK-REQ-505：压缩含一次 LLM 摘要调用（大会话分钟级），绝不能占着子进程的串行
   * 命令队列——否则 compact 期间 switchSession/state/sessions 全部排队，界面卡在
   * 「会话恢复中…」、侧栏与切模型全部假死。这里立即受理返回，压缩在后台跑完：
   * - 进度/结果走既有事件通道（compaction_end 带回摘要与 token 数字，含失败路径——
   *   pi 在 catch 里也保证发 compaction_end，isCompacting 一定复位）；
   * - 切走后压缩照常完成、正常落盘（compact 只操作自己的 session 对象）；
   * - 压缩期间 pi 会拒绝 prompt/reload/navigateTree，渲染层在 compacting 期间拦发送。
   *
   * 错误交由 pi 抛出（会话太小 / 已压缩无新内容 / 没选模型），这里只拦压缩中的重入。
   */
  private compactSession(customInstructions?: string): CompactStartAck {
    const s = this.session;
    if (s.isCompacting) throw new Error("正在压缩上下文，等结束再 /compact");
    void s
      .compact(customInstructions)
      .then((result) => {
        this.log("info", `已压缩上下文：${result.tokensBefore} → ${result.estimatedTokensAfter ?? "?"} tokens`);
      })
      .catch((err) => {
        // 后台失败没有应答通道，走错误事件进渲染层；compaction_end 由 pi 自己发（复位压缩中状态）。
        this.emitError(`压缩失败：${errorMessage(err)}`);
      });
    return { started: true };
  }

  private stats(): SessionStats {
    const s = this.session.getSessionStats();
    return {
      userMessages: s.userMessages,
      assistantMessages: s.assistantMessages,
      toolCalls: s.toolCalls,
      totalMessages: s.totalMessages,
      tokens: {
        input: s.tokens.input,
        output: s.tokens.output,
        cacheRead: s.tokens.cacheRead,
        cacheWrite: s.tokens.cacheWrite,
        totalTokens: s.tokens.total,
        costTotal: s.cost,
      },
      contextUsage: s.contextUsage && {
        tokens: s.contextUsage.tokens,
        contextWindow: s.contextUsage.contextWindow,
        percent: s.contextUsage.percent,
      },
    };
  }

  /** 新建会话（界面、托盘、扩展都走这里）：新会话用 pi settings 的默认模型（pi 原生行为，REQ-356）。 */
  /**
   * 新建会话。
   *
   * 两条路径（REQ-407）：
   * - 当前会话**空闲**：照旧在同一个 runtime 上 `newSession()`（最省成本）；
   * - 当前会话**正在跑**：另起一个 runtime 承载新会话，让上一条继续跑完。
   *   旧实现无条件 `runtime.newSession()`，pi 会把当前 runtime 的会话换掉并 abort 在跑的
   *   请求——用户看到的就是「每开一个新会话，上一个会话就停止并报错 This operation was aborted」。
   *   桌面端本来就是多 runtime 会话池（后台会话照常运行/上报状态），所以"新开会话"没理由
   *   必须牺牲正在跑的那条。
   */
  private async newSession(
    opts?: Parameters<AgentSessionRuntime["newSession"]>[0] & { cwd?: string },
  ) {
    const busy = this.session.isStreaming || this.session.isCompacting;
    // 目标目录（REQ-409）：调用方指定了分组路径就必须用它建会话。
    // 只靠 runtime.newSession 会继承当前 runtime 的 cwd——切分组已不再重启 Agent，
    // 于是"在 WMS 组新建的会话"会带着上个分组的 cwd（实测：一堆 WMS 会话 cwd 是 desktop-agent 目录，
    // 恢复历史会话时按 cwd 归组就落到 tools）。
    const desiredCwd = opts?.cwd?.trim() ? opts.cwd : null;
    const currentCwd = this.session.sessionManager.getCwd();
    const needOtherCwd = Boolean(desiredCwd) && desiredCwd !== currentCwd;
    if (busy || needOtherCwd) {
      const spawned = await this.spawnDetachedSession(desiredCwd ?? (busy ? currentCwd : null));
      if (spawned) return { cancelled: false };
      // 起不来（极端情况）就退回原路径：宁可打断/用旧目录，也别什么都不发生。
    }
    const result = await this.runtime.newSession(opts);
    if (!result.cancelled) {
      // 新会话文件已落盘：列表缓存失效并后台重扫，名字表/历史里尽快出现（REQ-346）。
      this.invalidateSessionsCache();
      await this.applyConfiguredDefaultModel();
    }
    return result;
  }

  /**
   * 另起一个 runtime 跑新会话，原会话留在池里继续（REQ-407）。
   * 返回 false 表示这条路没走通（调用方回落到 runtime.newSession）。
   */
  private async spawnDetachedSession(cwdOverride?: string | null): Promise<boolean> {
    try {
      const cwd = cwdOverride ?? this.session.sessionManager.getCwd();
      const sm = this.pi.SessionManager.create(cwd);
      const rt = await this.pi.createAgentSessionRuntime(this.createRuntime, {
        cwd: sm.getCwd(),
        agentDir: this.agentDir,
        sessionManager: sm,
        sessionStartEvent: { type: "session_start", reason: "new" },
      });
      const file = rt.session.sessionFile ?? null;
      rt.setRebindSession(() => (rt === this.runtime ? this.rebind() : Promise.resolve()));
      if (file) {
        this.pool.set(file, { runtime: rt, lastUsedAt: Date.now(), unsub: this.subscribeRuntime(rt) });
      }
      await this.wire(rt, { bind: true });
      this.evictIfNeeded();
      this.invalidateSessionsCache();
      await this.applyConfiguredDefaultModel();
      const why = this.session.isStreaming || this.session.isCompacting ? "原会话继续运行" : "cwd 与当前会话不同";
      this.log("info", `新会话另起 runtime（cwd=${cwd}，${why}）：${file ?? "(内存会话)"}`);
      return true;
    } catch (err) {
      this.log("warn", `另起 runtime 新建会话失败，回落到替换当前 runtime：${errorMessage(err)}`);
      return false;
    }
  }

  /**
   * 新会话强制回到「配置的默认模型」（REQ-390）。
   *
   * pi 的 session_start 阶段有扩展会改写模型（最典型是 last-model-restore：
   * 它把"上次用过的模型"套到新会话上），于是桌面端左上角显示「默认 Medium」、
   * 输入框却是 Low —— 用户明确设置了默认却看起来没生效。
   * 桌面端的默认模型是应用自己的语义（设置页可改、标题栏展示），因此新会话创建后
   * 由宿主统一对齐一次：只改当前会话（persist=false），不动 pi settings。
   */
  private async applyConfiguredDefaultModel(): Promise<void> {
    try {
      const provider = this.session.settingsManager.getDefaultProvider();
      const id = this.session.settingsManager.getDefaultModel();
      if (!provider || !id) return;
      const model = this.session.modelRuntime.getModel(provider, id);
      const current = this.session.model;
      if (!model) return;
      if (current && current.provider === provider && current.id === id) return;
      await this.session.setModel(model, {});
      this.log("info", `新会话已对齐默认模型：${provider}/${id}`);
    } catch (err) {
      // 对齐失败不影响新会话可用性（用户仍可手动切模型）。
      this.log("warn", `对齐默认模型失败（忽略）：${errorMessage(err)}`);
    }
  }

  // ---- 扩展 UI ----------------------------------------------------------

  private createUiContext(origin: () => { id: string; file: string | null }): ExtensionUIContext {
    // 「自定义回答」入口（REQ-412）：扩展按约定把这一项追加到 options 末尾。
    // TUI 里它就是普通可点项；桌面端由宿主摘出来交给渲染层的**内联输入框**，一步作答。
    const select = (title: string, options: string[], opts?: DialogOptions) => {
      // 批量提问（DSK-REQ-495）：marker 式 select 解包成分页弹窗（上背景 / 下逐题作答，
      // 整包提交）；解析失败回落普通 select，不因 payload 问题炸掉提问链路。
      const batch = parseAskBatch(title);
      if (batch) {
        const message = [batch.background, ...batch.questions.map((q, i) => `${i + 1}. ${q.question}`)]
          .filter(Boolean)
          .join("\n");
        return this.ask(
          {
            kind: "batch",
            title: batch.title,
            message,
            ...(batch.background ? { background: batch.background } : {}),
            questions: batch.questions,
          },
          opts,
          (r) => (r?.kind === "batch" ? r.value : undefined),
          origin(),
        );
      }
      const customIndex = options.findIndex((o) => CUSTOM_ANSWER_PATTERN.test(o));
      const customLabel = customIndex >= 0 ? options[customIndex] : undefined;
      const preset = customIndex >= 0 ? options.filter((_, i) => i !== customIndex) : options;
      return this.ask(
        {
          kind: "select",
          title,
          options: preset,
          timeout: opts?.timeout,
          ...(customLabel ? { customLabel } : {}),
        },
        opts,
        (r) => (r?.kind === "select" ? r.value : undefined),
        origin(),
      );
    };
    const confirm = (title: string, message: string, opts?: DialogOptions) =>
      this.ask(
        { kind: "confirm", title, message, timeout: opts?.timeout },
        opts,
        (r) => (r?.kind === "confirm" ? r.confirmed : false),
        origin(),
      );
    const input = (title: string, placeholder?: string, opts?: DialogOptions) =>
      this.ask(
        { kind: "input", title, placeholder },
        opts,
        (r) => (r?.kind === "input" ? r.value : undefined),
        origin(),
      );
    const editor = (title: string, prefill?: string, opts?: DialogOptions) =>
      this.ask(
        { kind: "editor", title, prefill },
        opts,
        (r) => (r?.kind === "editor" ? r.value : undefined),
        origin(),
      );
    const notify = (message: string, level: "info" | "warning" | "error" = "info") => {
      // 归属必须打到发起方会话（REQ-396）：池里的**后台会话**也会产生扩展提示
      // （最典型是 auto-title 在 agent_end 里异步出标题），不打 origin 就会被标成
      // 当前会话 → 渲染层当成自己的一条通知插进对话（「已自动命名：别的话题」串台）。
      const who = origin();
      // 权限确认的 warning（规则原因 + 命令原文）是入队条目 detail 的唯一来源（DSK-REQ-492）：
      // 弹窗本身只带 120 字命令预览，用户要看到「为什么拦它」，靠的就是这一条。
      const warning = message.trim();
      if (level === "warning" && isGateWarningNotice(warning)) {
        this.gateWarnings.set(who.id, { text: warning, ts: Date.now() });
      }
      this.emit({ type: "extensionUi", request: { kind: "notify", id: "", message, level } }, who.id);
    };

    const base = {
      select,
      confirm,
      input,
      editor,
      notify,
      onTerminalInput: () => () => undefined,
      // 素主题：契约里 fg/bg 是函数，恒等返回原文（见 plain-theme.ts，REQ-339）。
      theme: createPlainTheme(),
    };

    // 其余是 TUI 专用能力（状态栏、组件、主题切换……），对桌面宿主没有意义，一律空实现，
    // 与 pi 的 RPC 模式一致。必须逐个显式列出：pi 把 UI 上下文交给扩展时会拷贝方法，
    // 用 Proxy 兜底「未知属性返回空函数」是无效的。
    const noop = () => undefined;
    return {
      ...base,
      onTerminalInput: () => noop,
      setStatus: noop,
      setWorkingMessage: noop,
      setWorkingVisible: noop,
      setWorkingIndicator: noop,
      setHiddenThinkingLabel: noop,
      setWidget: noop,
      setFooter: noop,
      setHeader: noop,
      setTitle: noop,
      custom: async () => {
        throw new Error("扩展的自定义界面组件（ctx.ui.custom）在桌面端不受支持");
      },
      pasteToEditor: noop,
      setEditorText: noop,
      getEditorText: () => "",
      addAutocompleteProvider: noop,
      setEditorComponent: noop,
      getEditorComponent: () => undefined,
      theme: createPlainTheme(),
      getAllThemes: () => [createPlainTheme()],
      getTheme: () => createPlainTheme(),
      setTheme: () => ({ success: false, error: "桌面宿主不支持切换主题" }),
      getToolsExpanded: () => false,
      setToolsExpanded: noop,
    } as unknown as ExtensionUIContext;
  }

  /** 发起一次对话框请求，等渲染进程作答；超时或 abort 时按默认值结算。origin 是发起它的会话（后台会话也要能归属状态）。 */
  private ask<T>(
    request: ExtensionUiRequestBody,
    opts: DialogOptions | undefined,
    pick: (response: ExtensionUiResponse | undefined) => T,
    origin?: { id: string; file: string | null },
  ): Promise<T> {
    if (opts?.signal?.aborted) return Promise.resolve(pick(undefined));
    // id 要跨进程重启唯一（DSH-REQ-480）：审批队列按「来源 + dialogId」在 hub 去重，纯自增序号
    // 每次 Agent 重启都从 1 重数，新的权限确认会被当成「同一条已入队」而悄悄丢掉。
    // 序号保留在前面是为了人读（编排者的工具输出里仍是 `ui-7-…`），后缀只负责不撞号。
    const id = `ui-${++this.dialogSeq}-${randomUUID().slice(0, 8)}`;
    const sessionId = origin?.id ?? this.session.sessionId;
    const sessionFile = origin ? origin.file : (this.session.sessionFile ?? null);
    return new Promise<T>((resolve) => {
      const finish = (response: ExtensionUiResponse | "timeout") => {
        opts?.signal?.removeEventListener("abort", onAbort);
        if (timer) clearTimeout(timer);
        this.pendingDialogs.delete(id);
        this.queuedDialogs.delete(id);
        this.cancelDialogNotify(id);
        this.emitStatusValues(sessionId, sessionFile);
        resolve(pick(response === "timeout" ? undefined : response));
      };
      const onAbort = () => finish("timeout");
      const timer = opts?.timeout ? setTimeout(() => finish("timeout"), opts.timeout) : undefined;
      this.pendingDialogs.set(id, { kind: request.kind, settle: finish, sessionFile, sessionId, request: { ...request, id } });
      this.emitStatusValues(sessionId, sessionFile);
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      this.emit({ type: "extensionUi", request: { ...request, id } }, sessionId);
      // DSH-REQ-476：后台会话弹对话框时，延迟告知该分组的编排者（用户不必切会话也不丢请求）
      this.scheduleDialogNotify(id, request, sessionFile);
    });
  }

  private resolveDialog(response: ExtensionUiResponse, origin: "direct" | "queued" | "sibling" = "direct") {
    const dialog = this.pendingDialogs.get(response.id);
    if (!dialog) return;
    // 直答自动完结（DSK-REQ-491）：用户在会话里亲手答了这个入过队的对话框，队列里那条
    // pending 不该再等裁决。编排者转达（sibling）也是用户已给结论，一并完结。
    // 队列裁决自己的回写（queued）不走这里，避免对已 decided 的条目再 decide 一次 409。
    const queuedType = this.queuedDialogs.get(response.id);
    if (queuedType && origin !== "queued" && response.kind !== "cancelled") {
      const choice = this.choiceTextOf(response);
      if (choice && dialog.sessionFile) {
        this.send({ kind: "approvalAutoDecide", sessionFile: dialog.sessionFile, dialogId: response.id, choice });
        this.log("info", `直答自动完结：${dialog.sessionId.slice(0, 8)} ${response.id} → ${choice.slice(0, 80)}`);
      }
    }
    // 取消自动撤回（DSK-REQ-502）：用户关掉了已入队的弹窗（未回答），队列里那条 pending
    // 不会有人再来答——不收回就成了「无法作答也无法关闭」的孤儿卡（hub 不自动过期）。
    // 只信本地 queuedDialogs 记录（入队成功才会记），找不到/未入队都不发，避免误撤。
    if (queuedType && origin !== "queued" && response.kind === "cancelled" && dialog.sessionFile) {
      this.send({
        kind: "approvalAutoWithdraw",
        sessionFile: dialog.sessionFile,
        dialogId: response.id,
        reason: "发起会话内已取消（用户关闭弹窗，未作答）",
      });
      this.log("info", `取消自动撤回：${dialog.sessionId.slice(0, 8)} ${response.id}`);
    }
    dialog.settle(response);
  }

  /** 把一条应答翻回「选项原文/答案文本」，供队列自动裁决记账用。 */
  private choiceTextOf(response: ExtensionUiResponse): string | null {
    switch (response.kind) {
      case "select":
      case "input":
      case "editor":
        return response.value.trim() || null;
      case "batch":
        return response.value.trim() || null;
      case "confirm":
        return response.confirmed ? "确认" : "取消";
      default:
        return null;
    }
  }

  /**
   * 审批队列的裁决回写（DSH-REQ-480）：用户在右栏「审批」里点了选项，主进程带着条目里的
   * `source.sessionFile + dialogId + choice` 转来这里。校验与回写帧都复用跨会话代答那套，
   * 另外逐笔记审计（authority=user、actorSessionFile=null = 裁决来自审批队列而不是某个编排者）。
   */
  private answerQueuedDialog(
    sessionFile: string,
    dialogId: string,
    choice: string,
  ): { ok: boolean; error?: string } {
    const dialog = this.pendingDialogs.get(dialogId);
    // queueType（DSK-REQ-491）：question 条目放行自由文本作答；不在 Map 里就是权限类，维持严格校验。
    const queuedType = dialog ? this.queuedDialogs.get(dialogId) : undefined;
    const problem = dialogAnswerProblem(dialog ? { ...dialog, queueType: queuedType } : undefined, { sessionFile, dialogId, choice });
    if (problem || !dialog) return { ok: false, error: problem ?? "对话框不可作答" };
    const summary = this.dialogSummaryOf(dialog.request);
    this.resolveDialog(this.responseFor(dialog.request, choice), "queued");
    appendApprovalAudit({
      ts: new Date().toISOString(),
      sessionId: dialog.sessionId,
      sessionFile: dialog.sessionFile,
      sessionLabel: null,
      dialogId,
      dialogKind: dialog.request.kind,
      title: summary.title ?? "",
      command: summary.options ? extractCommand(summary) : null,
      authority: "user",
      rule: null,
      choice,
      actorSessionFile: null,
    });
    this.log("info", `审批队列代答：${dialog.sessionId.slice(0, 8)} ${dialogId} → ${choice}`);
    return { ok: true };
  }

  // ---- 跨会话代答（DSH-REQ-476 P0）----------------------------------------

  /** 放权策略文件：默认 `~/.pi/agent/approval-policy.json`，环境变量可覆盖（隔离实例/测试用）。 */
  private approvalPolicyPath(): string {
    const override = (process.env.DESKTOP_AGENT_APPROVAL_POLICY ?? "").trim();
    if (override) return override;
    return path.join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".pi", "agent", "approval-policy.json");
  }

  /** 读策略（mtime 变化即重读）。文件缺失/损坏/形状不对 → 空策略（= 全上报，fail-closed）。 */
  private currentApprovalPolicy(): ApprovalPolicy {
    const target = this.approvalPolicyPath();
    try {
      const stat = fs.statSync(target);
      if (this.approvalPolicyCache?.mtimeMs === stat.mtimeMs) return this.approvalPolicyCache.policy;
      const parsed = parseApprovalPolicy(JSON.parse(fs.readFileSync(target, "utf8")));
      this.approvalPolicyCache = { mtimeMs: stat.mtimeMs, policy: parsed };
      return parsed;
    } catch {
      this.approvalPolicyCache = null;
      return EMPTY_POLICY;
    }
  }

  private dialogSummaryOf(request: ExtensionUiRequestBody): DialogSummary {
    return {
      kind: request.kind,
      ...("title" in request && request.title ? { title: request.title } : {}),
      ...("message" in request && request.message ? { message: request.message } : {}),
      ...("options" in request && Array.isArray(request.options) ? { options: request.options } : {}),
      ...("customLabel" in request && typeof request.customLabel === "string" ? { customLabel: request.customLabel } : {}),
    };
  }

  /** 某个会话还没答的对话框（含权限确认的解析信息）。 */
  private pendingDialogsOf(sessionId: string): PendingDialogView[] {
    const out: PendingDialogView[] = [];
    for (const dialog of this.pendingDialogs.values()) {
      if (dialog.sessionId !== sessionId) continue;
      const summary = this.dialogSummaryOf(dialog.request);
      out.push({
        dialogId: dialog.request.id,
        kind: dialog.request.kind,
        title: summary.title ?? "",
        message: summary.message ?? null,
        options: summary.options ?? [],
        isPermission: isPermissionDialog(summary),
        command: isPermissionDialog(summary) ? extractCommand(summary) : null,
      });
    }
    return out;
  }

  /** 会话文件的 cwd（cap 一次；找不到就是 null，不当错误）。 */
  private cwdOfSessionFile(sessionFile: string | null): string | null {
    if (!sessionFile) return null;
    if (this.cwdBySessionFile.has(sessionFile)) return this.cwdBySessionFile.get(sessionFile) ?? null;
    let cwd: string | null = null;
    try {
      cwd = this.pi.SessionManager.open(sessionFile).getCwd() ?? null;
    } catch {
      cwd = null;
    }
    this.cwdBySessionFile.set(sessionFile, cwd);
    return cwd;
  }

  /** 某个会话所属分组的编排者会话文件（取最长前缀匹配；超出所有分组返回 null）。 */
  private superFileForSession(sessionFile: string | null): string | null {
    const cwd = this.cwdOfSessionFile(sessionFile);
    if (!cwd) return null;
    const target = cwd.replace(/\/+$/, "");
    let best: { file: string; len: number } | null = null;
    for (const file of Object.values(this.superAgents)) {
      if (!file) continue;
      const superCwd = this.cwdOfSessionFile(file) ?? this.freshPoolEntry(file)?.runtime.cwd ?? null;
      if (!superCwd) continue;
      const root = superCwd.replace(/\/+$/, "");
      if (!(target === root || target.startsWith(`${root}/`))) continue;
      if (!best || root.length > best.len) best = { file, len: root.length };
    }
    return best?.file ?? null;
  }

  /**
   * 有待答对话框出现时，延迟给该分组的编排者发一条提示（DSH-REQ-476）。
   *
   * 为什么延迟：用户很可能就在那个会话里，自己点了就完了；延迟几秒能把「用户自己答完」的
   * 情况滤掉，避免每次弹窗都白唤醒一次编排者（每次唤醒都是一轮模型调用）。
   * 为什么要节流：同一批任务会接连弹好几个确认，逐个注入会把编排者上下文刷满。
   */
  private scheduleDialogNotify(dialogId: string, request: ExtensionUiRequestBody, sessionFile: string | null) {
    if (request.kind === "notify") return;
    // 归属解析（读会话头拿 cwd）放到定时器里做：对话框是热路径，不能为了发通知阻塞应答。
    const timer = setTimeout(() => {
      this.dialogNotifyTimers.delete(dialogId);
      // 主会话（当前前台会话）的弹窗用户直接可答（DSK-REQ-499）：不入审批队列、不打扰编排者。
      // 入了队用户直答后必剩一张「会话内自答」死卡；判定放回调时做——用户中途切走了会话，
      // 弹窗已从视野消失，仍按后台弹窗入队兜底。
      if (dialogVisibleToUser(sessionFile, this.currentFile, this.session.sessionFile ?? null)) return;
      const superFile = this.superFileForSession(sessionFile);
      if (!superFile || superFile === sessionFile) return; // 编排者自己的对话框走常规 UI
      void this.notifySuperOfPendingDialog(superFile, dialogId);
    }, PENDING_DIALOG_NOTIFY_DELAY_MS);
    timer.unref?.();
    this.dialogNotifyTimers.set(dialogId, timer);
  }

  private cancelDialogNotify(dialogId: string) {
    const timer = this.dialogNotifyTimers.get(dialogId);
    if (timer) clearTimeout(timer);
    this.dialogNotifyTimers.delete(dialogId);
  }

  private async notifySuperOfPendingDialog(superFile: string, dialogId: string) {
    const dialog = this.pendingDialogs.get(dialogId);
    if (!dialog) return; // 已被作答/超时，不用打扰
    const summary = this.dialogSummaryOf(dialog.request);
    const policy = this.currentApprovalPolicy();
    const verdict = classifyAutoAnswer(summary, policy);
    // 审批队列：权限确认与提问**都入队**（DSH-REQ-480 / DSK-REQ-491），且**不受下面给编排者的
    // 节流影响**——节流防的是刷编排者的上下文，队列是给用户看的独立列表，少一条就是少一次裁决机会。
    // 入队的对话框，编排者只收到「已入队」转告（DSK-REQ-492：权限确认不再经编排者 ask_user 转发）。
    const queueType = dialogQueueKind(summary);
    const queued = queueType ? this.enqueueDialogQueueItem(dialog, summary, verdict, superFile, queueType) : null;
    const now = Date.now();
    const last = this.lastDialogNotifyAt.get(superFile) ?? 0;
    if (now - last < PENDING_DIALOG_NOTIFY_COOLDOWN_MS) {
      // 节流窗口内不再注入：编排者下次 group_sessions / 轮询也能看到（对话框一直挂着）
      this.log("info", `待答提示节流：${dialogId} 未注入编排者（${Math.round((now - last) / 1000)}s < ${PENDING_DIALOG_NOTIFY_COOLDOWN_MS / 1000}s）`);
      return;
    }
    const label = this.freshPoolEntry(dialog.sessionFile ?? "")?.runtime.session.sessionName ?? null;
    const text = pendingDialogNotifyText({
      queueType: queued,
      digest: summarizeDialogForAgent({
        sessionLabel: label ?? "(未命名)",
        sessionId: dialog.sessionId,
        dialogId,
        summary,
      }),
      verdict,
      policyPath: this.approvalPolicyPath(),
    });
    this.lastDialogNotifyAt.set(superFile, now);
    try {
      await this.notifySuper(superFile, text);
    } catch (err) {
      this.log("warn", `待答提示注入编排者失败：${errorMessage(err)}`);
    }
  }

  /** 给编排者会话注入一条提示（followUp 排队不打断正在跑的判断，空闲就直接起一轮）。 */
  private async notifySuper(superFile: string, text: string): Promise<void> {
    const hit = this.freshPoolEntry(superFile);
    if (!hit && !fs.existsSync(superFile)) return;
    const rt = hit?.runtime ?? (await this.ensureSiblingRuntime(superFile));
    // 编排者在跑时用 followUp 排队（提示不该打断它正在做的判断），空闲就直接起一轮
    const busy = rt.session.isStreaming || rt.session.isCompacting;
    await this.enqueueSibling(superFile, () => this.promptOn(rt.session, text, busy ? "followUp" : undefined));
  }

  /** 取走某会话最近一条 permission-gate warning（DSK-REQ-492）；取后删除，过期当没有。 */
  private takeGateWarning(sessionId: string): string | null {
    const hit = this.gateWarnings.get(sessionId);
    this.gateWarnings.delete(sessionId);
    if (!hit) return null;
    if (Date.now() - hit.ts > GATE_WARNING_TTL_MS) return null;
    return hit.text;
  }

  /**
   * 把一个还挂着的对话框（权限确认 / 提问）交给主进程入队到 hub 审批队列（DSH-REQ-480 / DSK-REQ-491）。
   *
   * 只有落盘会话入队：内存会话没有 sessionFile，队列裁决回来也定位不到对话框，入队就是一条
   * 点了必然「回写未送达」的死项。入队结果由主进程记日志，这里发完即走、不等待；同时乐观
   * 记入 queuedDialogs（用户直答时宿主据此请主进程自动完结队列项）。
   * 返回入队的条目类型；返回 null = 没入队（内存会话）。
   */
  private enqueueDialogQueueItem(
    dialog: PendingDialog,
    summary: DialogSummary,
    verdict: ApprovalVerdict,
    superFile: string,
    type: DialogQueueType,
  ): DialogQueueType | null {
    if (!dialog.sessionFile) return null;
    const groupPath =
      (this.cwdOfSessionFile(superFile) ?? this.freshPoolEntry(superFile)?.runtime.cwd ?? "").replace(/\/+$/, "") || null;
    const item =
      type === "permission"
        ? permissionQueueItem({
            dialogId: dialog.request.id,
            sessionId: dialog.sessionId,
            sessionFile: dialog.sessionFile,
            groupPath,
            summary,
            verdict,
            // 权限确认的 warning 正文（规则原因 + 命令原文）：取走即删，避免下一条弹窗复用旧命令。
            warningText: this.takeGateWarning(dialog.sessionId),
          })
        : questionQueueItem({
            dialogId: dialog.request.id,
            sessionId: dialog.sessionId,
            sessionFile: dialog.sessionFile,
            groupPath,
            summary,
          });
    this.queuedDialogs.set(dialog.request.id, type);
    this.send({ kind: "approvalQueueItem", item });
    return type;
  }

  /**
   * 为一个待答对话框作答（super agent 的代答通道）。
   *
   * 两条合法来源：
   *   - `authorizedBy: "user"`：用户已在编排者会话里经 ask_user 给出结论，编排者转达；
   *   - 策略白名单自动放行（默认空 → 全部落回 needs-user）。
   * 硬黑名单（sudo / git push / secrets / DB 写 …）即使命中白名单也不自动放，必须先问人。
   */
  private answerSiblingDialog(
    row: SiblingRow,
    dialogId: string,
    opts: { choice?: string; authorizedByUser?: boolean },
  ): AnswerDialogResult {
    const dialog = this.pendingDialogs.get(dialogId);
    if (!dialog) {
      return { status: "error", reason: "这个对话框已经不在待答列表里（用户可能已作答、已取消或已超时）" };
    }
    if (dialog.sessionId !== row.sessionId) {
      return { status: "error", reason: `对话框 ${dialogId} 不属于会话「${row.name ?? row.sessionId.slice(0, 8)}」` };
    }
    const summary = this.dialogSummaryOf(dialog.request);
    const options = summary.options ?? [];
    const policy = this.currentApprovalPolicy();

    let authority: "user" | "policy";
    let choice: string;
    let rule: string | null = null;

    if (opts.authorizedByUser) {
      const wanted = (opts.choice ?? "").trim();
      if (!wanted) return { status: "error", reason: "authorizedBy=user 时必须带 choice（用户选定的选项原文）" };
      if (!options.includes(wanted)) {
        return {
          status: "error",
          reason: `choice 必须是该对话框的选项原文之一：${options.join(" / ") || "(无选项)"}`,
        };
      }
      authority = "user";
      choice = wanted;
    } else {
      const verdict = classifyAutoAnswer(summary, policy);
      if (verdict.kind !== "allow") {
        return {
          status: "needs-user",
          reason: verdict.reason,
          suggestedChoice: autoAnswerChoice(policy, summary),
          options,
        };
      }
      authority = "policy";
      rule = verdict.reason;
      choice = autoAnswerChoice(policy, summary);
      if (!options.includes(choice)) choice = ALLOW_ONCE_LABEL;
    }

    this.resolveDialog(this.responseFor(dialog.request, choice));
    const auditWritten = appendApprovalAudit({
      ts: new Date().toISOString(),
      sessionId: dialog.sessionId,
      sessionFile: dialog.sessionFile,
      sessionLabel: row.name ?? null,
      dialogId,
      dialogKind: dialog.request.kind,
      title: summary.title ?? "",
      command: summary.options ? extractCommand(summary) : null,
      authority,
      rule,
      choice,
      actorSessionFile: this.superFileForSession(dialog.sessionFile),
    });
    this.log(
      "info",
      `跨会话代答：${authority === "user" ? "用户授权" : "策略放行"} → ${dialog.sessionId.slice(0, 8)} ${choice}`,
    );
    return { status: "answered", choice, authority, rule, auditWritten };
  }

  /** 把「选项原文」翻译成该 kind 对应的原生应答帧（select/confirm/input/editor 形状不同）。 */
  private responseFor(request: ExtensionUiRequestBody & { id: string }, choice: string): ExtensionUiResponse {
    switch (request.kind) {
      case "select":
        return { kind: "select", id: request.id, value: choice };
      case "batch":
        return { kind: "batch", id: request.id, value: choice };
      case "confirm":
        return { kind: "confirm", id: request.id, confirmed: choice !== DENY_LABEL && !/^(deny|拒绝|no)$/i.test(choice.trim()) };
      case "input":
        return { kind: "input", id: request.id, value: choice };
      case "editor":
        return { kind: "editor", id: request.id, value: choice };
      default:
        return { kind: "cancelled", id: request.id };
    }
  }

  /**
   * 把某个会话还没答的对话框全部按「取消」结掉（REQ-458 重载用）。
   * 只结算宿主侧的 promise（扩展侧按「用户取消」继续），界面上的卡片会被用户点掉或随
   * 下一次 state() 清空，不在这里主动推事件。
   */
  private cancelPendingDialogs(sessionId: string) {
    for (const dialog of [...this.pendingDialogs.values()]) {
      if (dialog.sessionId === sessionId) {
        dialog.settle({ kind: "cancelled", id: dialog.request.id });
      }
    }
  }

  // ---- 工具 -------------------------------------------------------------

  private emit(event: AgentEventBody, sessionIdOverride?: string) {
    this.send({
      kind: "event",
      event: { ...event, sessionId: sessionIdOverride ?? this.session.sessionId } as AgentEvent,
    });
  }

  private emitError(message: string) {
    this.emit({ type: "error", message });
  }

  private log(level: LogLevel, message: string) {
    this.send({ kind: "log", level, message });
  }
}

type AgentToMainLike =
  | { kind: "event"; event: AgentEvent }
  | { kind: "log"; level: LogLevel; message: string }
  | { kind: "superSchedulesChanged"; superSchedules: Record<string, SuperScheduleItem[]> }
  | { kind: "approvalQueueItem"; item: ApprovalQueueItem }
  /** 直答自动完结（DSK-REQ-491）：与 shared/agentIpc.ts 的 AgentToMain 同形。 */
  | { kind: "approvalAutoDecide"; sessionFile: string; dialogId: string; choice: string }
  /** 取消自动撤回（DSK-REQ-502）：与 shared/agentIpc.ts 的 AgentToMain 同形。 */
  | { kind: "approvalAutoWithdraw"; sessionFile: string; dialogId: string; reason: string };

function diagnosticLevel(type: "info" | "warning" | "error"): LogLevel {
  return type === "warning" ? "warn" : type;
}

function fileSize(path: string): number {
  try {
    return fs.statSync(path).size;
  } catch {
    return 0;
  }
}

export function poolStates(
  pool: ReadonlyMap<string, { runtime: AgentSessionRuntime; lastUsedAt: number }>,
  held?: ReadonlySet<string>,
  /** super agent 会话文件集合（DSH-REQ-483）：命中的 entry 标 super，参与热池排名。 */
  superFiles?: ReadonlySet<string>,
): Map<string, PoolEntryState> {
  const out = new Map<string, PoolEntryState>();
  for (const [key, value] of pool) {
    out.set(key, {
      lastUsedAt: value.lastUsedAt,
      busy: value.runtime.session.isStreaming || value.runtime.session.isCompacting,
      // super agent 持有的会话（REQ-443）：排队期间不忙，但同样不能驱逐/挂起。
      ...(held?.has(key) ? { held: true } : {}),
      // super agent 会话本体（DSH-REQ-483）：热池排名优先级更高。
      ...(superFiles?.has(key) ? { super: true } : {}),
    });
  }
  return out;
}

/** options 里带进来的 superSchedules 逐组清洗（宿主启动时跑一次）。 */
function sanitizeScheduleGroups(raw: unknown): Record<string, SuperSchedule[]> {
  if (typeof raw !== "object" || raw === null) return {};
  const out: Record<string, SuperSchedule[]> = {};
  for (const [groupId, list] of Object.entries(raw as Record<string, unknown>)) {
    const cleaned = sanitizeSchedules(list);
    if (cleaned.length > 0) out[groupId] = cleaned;
  }
  return out;
}

/** super agent 会话的统一名字（REQ-443）：与渲染层 sessionLabel.SUPER_AGENT_TITLE 保持一致
 *  （2026-12-12 统一为「编排者」——此前宿主「分组组长」/渲染层「编排者」漂移，DSK-REQ-504 实测发现）。 */
const SUPER_AGENT_TITLE = "编排者";

/** 巡检指令（REQ-443 P2）：固定文本，只让它看状态、只报变化，避免每轮都长篇汇报。 */
const PATROL_PROMPT =
  "（定时巡检）用 group_sessions 看一眼本组状态：只汇报**有变化的**或卡在授权/提问的会话；"
  + "都没变化就只回一句「组内无变化」，不要做其它动作、不要重复列举全部会话。";

/** super agent 注入来源在会话文件里的自定义条目类型（REQ-443）。 */
const SUPER_INJECTION_ENTRY = "desktop.superInjection";
/** 排队派发的「待认领」标记（DSH-REQ-478）：落在目标会话文件里，重启也能继续认领。 */
const SUPER_INJECTION_PENDING_ENTRY = "desktop.superInjectionPending";
/** 排队派发的认领节拍/寿命：followUp 可能等很久，但超过 2min 就不该再猜了。 */
const INJECTION_CLAIM_TICK_MS = 1_000;
const INJECTION_CLAIM_MAX_MS = 120_000;

function injectionKey(text: string, timestamp: number): string {
  return `${timestamp}:${text.trim()}`;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}
