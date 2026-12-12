/**
 * 单一状态源（Zustand）。
 *
 * 设计要点：
 * 1. **流式拼接在这里做，不在组件里**。组件只读 `live` 快照，避免每帧重建数组。
 * 2. **权威内容优先**：`blockEnd` 与 `messageCommitted` 覆盖流式缓冲，因为 pi 的
 *    delta 是纯增量（wire 层去掉了 partial 快照），只有 `*_end` 的 content 可信。
 * 3. **按 sessionId 过滤**：切会话时旧会话的迟到事件必须丢弃，否则串流。
 */
import { create } from "zustand";
import { rememberSessionNames } from "@/lib/sessionLabel";
import { streamMeter } from "@/lib/throughput";
import type {
  AgentEvent,
  AppConfig,
  ChatMessage,
  InjectionSource,
  ContentBlock,
  ExtensionUiRequest,
  ForkSessionInfo,
  PanelRequirement,
  ModelInfo,
  SessionState,
  SessionStats,
  Usage,
  WireImage,
} from "@shared/protocol";
import { agentClient, cachedCommands, configClient } from "@/services/agentClient";
import { EMPTY_APPROVAL_PENDING, type ApprovalPendingIndex } from "@shared/approval-queue";
import { matchDesktopBuiltin } from "@shared/desktopCommands";
import { addGroup, ensureGroups, lastActiveSessionFor, matchGroupForCwd, openSession, rememberGroupLastSession, rememberSessionGroup, resolveGroupForSession } from "@shared/session-groups";
import { SESSION_MESSAGES_PAGE } from "@shared/protocol";

export interface LiveBlock {
  contentIndex: number;
  kind: "text" | "thinking" | "toolCall";
  text: string;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
}

/** 运行中排队、待送入上下文的消息（REQ-364）：本地持有，进入上下文前可撤回。 */
export interface QueuedMessage {
  id: string;
  text: string;
  images: WireImage[];
  /** 入队时间：撤回窗口（3s）内不提交，之后在下一个工具/思考边界送入。 */
  enqueuedAt: number;
}

export interface ToolExecution {
  toolCallId: string;
  toolName: string;
  args: unknown;
  phase: "running" | "done" | "error";
  output: string;
  durationMs?: number;
  /** 执行开始时间（REQ-350）：运行中卡片据此每秒跳动显示流逝时间。 */
  startedAt?: number;
}

interface AgentStore {
  // ---- 会话 ----
  sessionId: string | null;
  sessionFile: string | null;
  sessionName: string | null;
  cwd: string;
  model: ModelInfo | null;
  /** pi settings 全局默认模型（REQ-356）：左上角选择器展示/切换它，新会话起始模型。 */
  defaultModel: ModelInfo | null;
  thinkingLevel: string;
  /** 当前模型的可选思考等级（DSK-REQ-487）：来自 pi，模型不支持思考时只有 `off`。 */
  thinkingLevels: string[];
  messages: ChatMessage[];
  /** 更早的消息（「加载更早」往前翻页累积，REQ-346）；state 只带最近一页。 */
  olderMessages: ChatMessage[];
  /** 更早还有没有消息。 */
  hasOlder: boolean;
  /** 正在拉更早的消息。 */
  loadingOlder: boolean;
  /**
   * super 注入来源标记（REQ-443 P2）：key = `${timestamp}:${text}`。
   * 为什么要本地留一份：injectionMarked 与 messageCommitted 两条事件顺序不确定，
   * 标记先到时消息还没上屏，等它落地再补来源（重启后由宿主 hydrate 带出，不依赖这份内存）。
   */
  injectionMarks: Record<string, InjectionSource>;
  /** 池内各会话的运行状态（key = sessionFile，内存会话退化为 sessionId）：侧栏状态点用。 */
  sessionStatuses: Record<
    string,
    { running: boolean; permission: boolean; pendingKind?: "question" | "permission" | null }
  >;
  /**
   * 审批队列待裁决索引（DSK-REQ-497）：审批 tab 角标 + 会话/分组蓝点的数据源。
   * 由需求栏的常驻轮询（30s、页面可见时）与 ApprovalPanel 的 pending 列表拉取共同回写；
   * hub 不可达时保留上一份（角标宁旧勿闪）。
   */
  approvalPending: ApprovalPendingIndex;
  stats: SessionStats | null;
  lastUsage: Usage | null;

  // ---- 运行态 ----
  running: boolean;
  /** 正在执行扩展斜杠命令（不跑模型）：与 running 区分，避免误显示「等待模型响应」。 */
  commandRunning: boolean;
  compacting: boolean;
  /** 重启/恢复会话期间的进度提示（REQ-344 ④）：这个窗口期没有事件流，不提示就像卡死。 */
  sessionBusy: "restart" | "resume" | "switch" | null;
  live: LiveBlock[];
  toolExec: Record<string, ToolExecution>;
  /** 切换中的目标会话（REQ-352）：侧栏立即高亮目标行，hydrate 后清空。 */
  pendingSessionFile: string | null;
  /** 权威名字索引就绪计数（REQ-352）：侧栏收到后越过节流补拉一次。 */
  sessionsIndexTick: number;
  /**
   * 各会话的未发送输入草稿（REQ-351）：key = sessionId。
   * 切会话时输入框内容跟随会话走——A 会话没发的字只在切回 A 时可见。
   * 内存态：重启不保留（草稿是临时意图，丢了可重打；要跨重启再考虑持久化）。
   */
  drafts: Record<string, string>;
  /** 写当前会话的草稿（输入框 onChange 调）。 */
  setDraft: (text: string) => void;
  extensionUi: ExtensionUiRequest | null;
  /**
   * 被用户「稍后回答」暂缓的对话框 id（REQ-422）：问题仍挂在宿主里（agent 继续等），
   * 只是本地先收起来，好在同一会话里继续看代码/打字；切走再回来会重新弹出。
   */
  uiDeferredId: string | null;
  /**
   * 当前会话绑定的 Agent Panel 需求（主需求在前）。
   * 绑定后即使 pi 还没给会话命名，标题也能显示需求：绑需求是用户最关心的身份信息。
   */
  boundRequirements: PanelRequirement[];
  /** 上面这份需求属于哪个 sessionId：会话切换瞬间旧数据不能拿来当标题（会闪成别人的标题）。 */
  boundRequirementsFor: string | null;

  // ---- UI ----
  bootError: string | null;
  config: AppConfig | null;
  ready: boolean;

  // ---- actions ----
  /** 运行中排队、待送入上下文的消息（REQ-364）：本地持有，进入上下文前可撤回。 */
  queuedBySession: Record<string, QueuedMessage[]>;
  /** 排队消息逐条送入进行中（flush 期间不再接受新排队，新消息入队等下一轮）。 */
  flushing: boolean;
  enqueueQueued: (sessionKey: string, text: string, images?: WireImage[]) => void;
  /**
   * 撤回一条还没进入上下文的排队消息：从队列摘掉并返回它，调用方把内容回填输入框供修改重发。
   * 找不到（已被 drain 提交）返回 null。
   */
  recallQueued: (sessionKey: string, id: string) => QueuedMessage | null;
  /** 本轮已结束：把该会话排队消息逐条送入上下文（每条各成一轮）。 */
  drainQueued: (sessionKey: string) => Promise<void>;
  bootstrap: () => Promise<void>;
  applyEvent: (event: AgentEvent) => void;
  send: (text: string, images?: WireImage[]) => Promise<void>;
  /** 发送目标（DSH-REQ-479）：session = 本会话（默认）；super = 本组编排者。不持久化，切会话复位。 */
  sendTarget: "session" | "super";
  setSendTarget: (t: "session" | "super") => void;
  /** 转发给本组编排者：宿主侧定位编排者会话（sessionFile 精确匹配 superAgents）。 */
  sendToSuper: (text: string, images?: WireImage[]) => Promise<void>;
  /** 重发对话里最后一条用户消息（上游断流等瞬态失败后的恢复动作，REQ-370）。 */
  resendLastUserMessage: () => Promise<void>;
  /** 会话回退（REQ-372）：按渲染层 user 消息的「距最新序号」（0=最新一条）回退到它之前，文本回填草稿。 */
  rewindToUserMessage: (indexFromNewest: number) => Promise<string | null>;
  /** 打开/关闭历史会话选择器（REQ-375）。 */
  toggleHistoryView: () => void;
  closeHistoryView: () => void;
  /** 跨分组恢复历史会话（REQ-375）：按会话 cwd 匹配分组（无匹配自动建组），切组不重启，登记目标组。 */
  restoreSessionToGroup: (path: string, opts?: { name?: string | null; cwd?: string }) => Promise<void>;
  /** 最近一条用户消息的图片原文（ChatMessage.images 只存数量，重发需要原文，REQ-370）。 */
  lastUserImages: WireImage[] | null;
  /**
   * 执行桌面端自己实现的 pi 内置命令（REQ-458，目前只有 `reload`）：
   * 不产生对话消息，结果用界面提示汇报。
   */
  runDesktopCommand: (name: string, argsText?: string) => Promise<void>;
  /** 直发（绕过排队分流）：drain 在运行中以 steer 提交排队消息、非运行逐条直发（REQ-364）。 */
  sendCore: (text: string, images: WireImage[] | undefined, steerWhileRunning?: boolean) => Promise<void>;
  abort: () => Promise<void>;
  /** 新建会话；cwd = 该会话所属分组路径（REQ-409，保证会话 cwd 与分组一致）。 */
  newSession: (cwd?: string) => Promise<void>;
  /**
   * 切换会话。
   * @param knownName 列表里已知的会话名：先乐观顶上，省掉「标题还停在旧会话名」的那一瞬。
   */
  switchSession: (path: string, knownName?: string) => Promise<void>;
  /** 往前翻一页更早的消息（REQ-346：大会话首屏只渲染最近一页）。 */
  loadEarlier: () => Promise<void>;
  /** 重新取一次会话状态并 hydrate（扩展发起的切换、外部改动后用）。 */
  refreshSession: () => Promise<void>;
  restoreAfterRestart: () => Promise<void>;
  refreshStats: () => Promise<void>;
  respondUi: (confirmed: boolean, value?: string) => Promise<void>;
  dismissUi: () => void;
  /** 稍后回答（REQ-422）：只本地收起，问题仍 pending 在宿主，agent 继续等。 */
  deferUi: () => void;
  /** 重新展开被暂缓的对话框。 */
  revealUi: () => void;
  setBootError: (msg: string | null) => void;
  /** 需求栏拉到绑定结果后同步给标题栏/侧栏（只用于展示兜底标题）。 */
  setBoundRequirements: (sessionId: string | null, list: PanelRequirement[]) => void;
  /** 需求面板视图（REQ-366/371）：差异/审查/上线注意事项，挂在主对话区的覆盖层；null=关闭。 */
  reqView: { reqId: string; title: string; kind: "diff" | "review" | "release" } | null;
  /**
   * 右侧需求栏的数据范围（REQ-394）：
   * - `session`：当前会话绑定的需求（原有行为）
   * - `project`：某个分组目录对应的**整个项目需求池**（不打开网页也能看）
   */
  reqScope: { kind: "session" } | { kind: "project"; path: string; label: string };
  /** 需求栏折叠状态（提到 store：分组行按钮要能把它展开）。 */
  reqPanelCollapsed: boolean;
  /**
   * 子 agent 对话视图（REQ-397）：点工具卡的「子 agent 对话」后覆盖主区展示，
   * Esc / 返回主对话即关闭——宿主会话本身不切换。
   */
  subagentView: {
    toolCallId: string;
    agent: string;
    /** 时间锚；用 logPath 直连时为 0。 */
    startedAtMs: number;
    logPath?: string;
    /** 运行中每 2s 重读日志，体现"边跑边看"。 */
    running: boolean;
    bundle: import("@shared/protocol").SubagentViewBundle | null;
    loading: boolean;
    error: string | null;
  } | null;
  /** 历史会话选择器（REQ-375）：主区覆盖视图开关。 */
  historyView: boolean;
  /**
   * 项目需求列表视图（REQ-460）：主区覆盖视图，null=关闭。
   * 与右侧栏的 `reqScope=project` 是两件事——那边是「随时扫一眼」的窄栏，
   * 这边是「翻整个需求池」的全量列表（搜索 + 状态筛选，不截断成 80 张卡）。
   */
  reqPoolView: { path: string; label: string } | null;
  /** 打开某个分组目录所属项目的需求列表（分组头的「项目需求」按钮）。 */
  openReqPool: (path: string, label: string) => void;
  closeReqPool: () => void;
  /**
   * Fork 提问视图（REQ-445）：从当前会话位置 fork 出来的旁路会话，覆盖主对话区。
   *
   * 实现上**不是**另开一套消息状态：展开时把宿主顶层的对话字段整体换成 fork 会话的快照
   * （`hydrate(forkState)`），主会话现场存进 `mainSnapshot`，收起时原样放回。好处是
   * 对话流/输入框/流式拼接全部原样复用（事件按 sessionId 天然路由），主会话的消息不被卸载。
   */
  fork: {
    open: boolean;
    info: ForkSessionInfo;
    busy: "opening" | "syncing" | null;
    error: string | null;
  } | null;
  /** 展开 fork 前的主会话现场（收起时原样放回，再让宿主刷新一次对齐进度）。 */
  mainSnapshot: Partial<AgentStore> | null;
  /** 展开/收起 fork 视图（按钮 toggle）；创建复用同一个 fork 会话。 */
  toggleFork: () => Promise<void>;
  /** 同步到最新：丢弃 fork 内问答，以主会话当前 leaf 重建。 */
  syncFork: () => Promise<void>;
  /** 每会话视图记忆（REQ-382）：key=sessionFile，切回会话恢复它上次的覆盖视图状态。 */
  viewMemory: Record<string, { reqView: AgentStore["reqView"]; historyView: boolean }>;
  /** 同需求同视图再点=关闭（toggle），其他切换；对话流不卸载，滚动位置保留。 */
  toggleReqView: (reqId: string, title: string, kind: "diff" | "review" | "release") => void;
  /** 切需求栏范围；切到项目模式时顺带展开面板（REQ-394）。 */
  setReqScope: (scope: { kind: "session" } | { kind: "project"; path: string; label: string }) => void;
  setReqPanelCollapsed: (collapsed: boolean) => void;
  /**
   * 把右侧需求栏切到「某分组目录所属项目的需求池」（不切组，不重启 Agent）。
   *
   * 没有界面入口了（REQ-461 去掉了分组行 hover 里那个按钮，全量列表由主区的
   * `reqPoolView` 承担）；这个视图与动作保留着，将来要有别的入口（托盘/标题栏）直接复用。
   */
  openGroupRequirements: (path: string, label: string) => void;
  /** 打开子 agent 对话视图（REQ-397）；running=该工具是否还在跑。 */
  openSubagentView: (opts: {
    toolCallId: string;
    agent: string;
    /** 时间锚（工具卡片用）；有 logPath 时可以省略。 */
    startedAtMs?: number;
    running: boolean;
    /** 已知日志路径（队列行用），跳过时间锚定位。 */
    logPath?: string;
  }) => Promise<void>;
  /** 重读子 agent 日志（运行中轮询用）。 */
  refreshSubagentView: () => Promise<void>;
  closeSubagentView: () => void;
  closeReqView: () => void;
  /** 往对话流推一条界面提示（info 级）。 */
  pushNotice: (text: string) => void;
  /** 回写审批待裁决索引（DSK-REQ-497）：调用方先经 approvalPendingIndex 归一化。 */
  setApprovalPending: (index: ApprovalPendingIndex) => void;
  /** 把当前会话登记到激活分组的「打开」清单（新会话、重启后恢复都走它）。 */
  registerCurrentSession: () => Promise<void>;
  /** 把指定会话文件登记进激活分组（newSession 拿到 state 后直接调）。 */
  registerSessionFile: (file: string, groupId?: string) => Promise<void>;
  /**
   * 在激活分组里新建会话（侧边栏按钮与分组头共用）。
   * 空分组且目录与当前 runtime cwd 不同时，先以该目录启动一次（只有这种情况要重启）。
   */
  createSessionInActiveGroup: () => Promise<void>;
  reloadConfig: () => Promise<void>;
  saveConfig: (cfg: AppConfig) => Promise<void>;
  /** persist=true = 写入默认模型（左上角，REQ-356）；false/缺省 = 仅当前会话（输入框 chip）。 */
  setModel: (provider: string, modelId: string, persist?: boolean) => Promise<void>;
  setThinkingLevel: (level: string) => Promise<void>;
}

const EMPTY: Pick<
  AgentStore,
  "messages" | "olderMessages" | "hasOlder" | "loadingOlder" | "live" | "toolExec" | "lastUsage" | "stats" | "extensionUi" | "reqView" | "lastUserImages" | "historyView"
> = {
  messages: [],
  olderMessages: [],
  hasOlder: false,
  loadingOlder: false,
  live: [],
  toolExec: {},
  // drafts 故意不在 EMPTY：切会话/重置时草稿必须保留（REQ-351）。
  lastUsage: null,
  stats: null,
  extensionUi: null,
  reqView: null,
  historyView: false,
  lastUserImages: null,
};

/** 读取需求栏折叠偏好（无 localStorage 环境返回 false）。 */
function readCollapsedPref(): boolean {
  try {
    return globalThis.localStorage?.getItem("desktop-agent:req-panel-collapsed") === "1";
  } catch {
    return false;
  }
}

/** 注入来源标记的键（与宿主 host.ts 的 injectionKey 同构）。 */
function injectionKey(text: string, timestamp: number): string {
  return `${timestamp}:${text.trim()}`;
}

function upsertLive(live: LiveBlock[], next: LiveBlock): LiveBlock[] {
  const idx = live.findIndex(
    (b) =>
      b.contentIndex === next.contentIndex &&
      (b.toolCallId ?? "") === (next.toolCallId ?? ""),
  );
  if (idx === -1) return [...live, next].sort((a, b) => a.contentIndex - b.contentIndex);
  const copy = live.slice();
  copy[idx] = next;
  return copy;
}

// ---- 流式 delta 批量缓冲（REQ-365）----------------------------------------
// delta 逐条 set 会在大会话把主线程打满（20-50 次/秒全列表重渲染），交互全部卡死
// （实测：流式中切分组 60s 无响应）。缓冲 ~90ms 合并成一次 set，卡顿的聚合在后台完成。
type PendingLiveDelta = { kind: "text" | "thinking"; contentIndex: number; delta: string };
let pendingLiveDeltas: PendingLiveDelta[] = [];
let liveFlushTimer: ReturnType<typeof setTimeout> | null = null;

function bufferLiveDelta(kind: "text" | "thinking", contentIndex: number, delta: string) {
  pendingLiveDeltas.push({ kind, contentIndex, delta });
}

/** 排队消息撤回窗口（REQ-364）：本轮结束后延迟此时长再自动送入，期间可撤回。 */
export const QUEUED_RECALL_WINDOW_MS = 3000;

/** 清空缓冲（丢掉未应用的 delta）：运行边界/切会话时用，防止旧 delta 泄漏成重影。 */
function resetLiveBuffer() {
  pendingLiveDeltas = [];
  if (liveFlushTimer) {
    clearTimeout(liveFlushTimer);
    liveFlushTimer = null;
  }
}

/**
 * 记录「分组上次激活的会话」（DSH-REQ-475）：切分组时优先回到这条会话。
 *
 * 所有会话激活入口（点会话行 / 切组 / 关会话回落 / 重启恢复）都汇到 switchSession，
 * 新建会话走 registerSessionFile——在这两处单点写入即可覆盖全部入口。
 * 直写 config（不经 store.saveConfig）：切会话期间不该触发一次额外的 agent state 拉取
 * （写法同 SessionGroups 里关会话写 sessionGroupMemory 的先例）；读取侧统一 configClient.get()
 * 现读，不依赖 store.config 副本（它只被 saveConfig/reloadConfig 更新，会落后）。
 */
async function rememberGroupLastSessionForPath(path: string): Promise<void> {
  try {
    const cfg = await configClient.get();
    const st = ensureGroups(
      { groups: cfg.groups, activeGroupId: cfg.activeGroupId, openSessions: cfg.openSessions },
      cfg.cwd,
    );
    const group =
      st.groups.find((g) => (st.openSessions[g.id] ?? []).includes(path)) ??
      resolveGroupForSession(st, path, undefined, cfg.sessionGroupMemory);
    if (!group) return;
    await configClient.set({
      ...cfg,
      groupLastSession: rememberGroupLastSession(cfg.groupLastSession, group.id, path),
    });
  } catch {
    // 记忆失败不影响切换本身；下次激活会再写。
  }
}

export const useAgentStore = create<AgentStore>((set, get) => ({
  injectionMarks: {},
  uiDeferredId: null,
  reqView: null,
  reqScope: { kind: "session" },
  subagentView: null,
  fork: null,
  mainSnapshot: null,
  // localStorage 在 vitest（node 环境）里不存在：读失败就当未折叠（默认展开）。
  reqPanelCollapsed: readCollapsedPref(),
  historyView: false,
  reqPoolView: null,
  viewMemory: {},
  lastUserImages: null,
  sessionId: null,
  sessionFile: null,
  sessionName: null,
  cwd: "",
  model: null,
  defaultModel: null,
  thinkingLevel: "off",
  thinkingLevels: [],
  messages: [],
  stats: null,
  lastUsage: null,
  running: false,
  commandRunning: false,
  compacting: false,
  sessionBusy: null,
  live: [],
  toolExec: {},
  drafts: {},
  pendingSessionFile: null,
  sessionsIndexTick: 0,
  extensionUi: null,
  boundRequirements: [],
  boundRequirementsFor: null,
  bootError: null,
  config: null,
  ready: false,
  olderMessages: [],
  hasOlder: false,
  loadingOlder: false,
  sessionStatuses: {},
  approvalPending: EMPTY_APPROVAL_PENDING,
  queuedBySession: {},
  flushing: false,

  async bootstrap() {
    try {
      const [state, config] = await Promise.all([
        agentClient.state(),
        configClient.get().catch(() => null),
      ]);
      set({
        ...hydrate(state),
        config,
        ready: true,
        bootError: null,
      });
      void get().refreshStats();
    } catch (e) {
      set({ bootError: e instanceof Error ? e.message : String(e), ready: true });
    }
  },

  applyEvent(event) {
    const current = get().sessionId;
    // 流式缓冲的批量应用：~90ms 合并一次 set（REQ-365），bufferLiveDelta 触发。
    const scheduleLiveFlush = () => {
      if (liveFlushTimer) return;
      liveFlushTimer = setTimeout(() => {
        liveFlushTimer = null;
        const deltas = pendingLiveDeltas;
        if (deltas.length === 0) return;
        pendingLiveDeltas = [];
        set((s) => {
          let live = s.live;
          for (const d of deltas) {
            live = upsertLive(live, {
              contentIndex: d.contentIndex,
              kind: d.kind,
              text: growText(live, d.contentIndex, d.delta),
            });
          }
          return { live };
        });
      }, 90);
    };
    // 权威内容（blockEnd/messageCommitted）落地前先把缓冲里的 delta 按流序应用，
    // 避免权威覆盖后旧 delta 重放成重影。
    const flushLiveBeforeAuthoritative = () => {
      const deltas = pendingLiveDeltas;
      if (deltas.length === 0) return;
      pendingLiveDeltas = [];
      if (liveFlushTimer) { clearTimeout(liveFlushTimer); liveFlushTimer = null; }
      set((s) => {
        let live = s.live;
        for (const d of deltas) {
          live = upsertLive(live, {
            contentIndex: d.contentIndex,
            kind: d.kind,
            text: growText(live, d.contentIndex, d.delta),
          });
        }
        return { live };
      });
    };
    // 扩展发起的会话替换：新会话 id 与当前不同，必须抢在过滤之前接住，
    // 否则这条事件自己也会被丢掉，界面从此再也收不到任何新会话事件。
    if (event.type === "sessionReplaced") {
      // 渲染层主动切换进行中时，host 因这次切换广播的 sessionReplaced 不再处理：
      // switchSession 自己会拉 state 原子替换；这里再来一次 EMPTY+refresh 就是重复
      // 加载（且事件晚到时会把已渲染好的新会话清屏闪一下）。
      if (get().sessionBusy === "switch") return;
      // 刚到的界面提示（例如扩展发的「已恢复会话 …」）要保留：它们是 UI 反馈，
      // 不属于会话内容，跟着会话重置一起清掉就再也看不到了。
      const keepFrom = Date.now() - NOTICE_KEEP_MS;
      set((s) => ({
        ...EMPTY,
        sessionId: event.sessionId,
        boundRequirements: [],
        boundRequirementsFor: null,
        running: false,
        compacting: false,
        messages: s.messages.filter((m) => m.role === "notice" && m.timestamp >= keepFrom),
      }));
      void get().refreshSession();
      return;
    }
    if (event.type === "injectionMarked") {
      // super 注入的消息可能还没上屏（injectionMarked 与 messageCommitted 是两条独立事件，
      // 谁先到不确定，REQ-443 P2 实测两种顺序都出现过）：先记标记，再给已存在的消息补标识。
      const key = injectionKey(event.text, event.timestamp);
      const mark = (list: ChatMessage[]) =>
        list.map((m) => (m.role === "user" && injectionKey(m.text, m.timestamp) === key ? { ...m, source: event.source } : m));
      set((s) => ({
        injectionMarks: { ...s.injectionMarks, [key]: event.source },
        messages: mark(s.messages),
        olderMessages: mark(s.olderMessages),
      }));
      return;
    }
    if (event.type === "siblingSessionCreated") {
      // super agent 在分组里新开了会话（REQ-443 P1）：登记进它所属分组的打开清单，
      // 让侧栏立刻出现这一行；不切当前会话（用户还在跟 super agent 说话）。
      void (async () => {
        try {
          const cfg = await configClient.get();
          const st = ensureGroups(
            { groups: cfg.groups, activeGroupId: cfg.activeGroupId, openSessions: cfg.openSessions },
            cfg.cwd,
          );
          const group = matchGroupForCwd(st.groups, event.cwd);
          if (!group) return;
          await get().registerSessionFile(event.sessionFile, group.id);
          get().pushNotice(
            `super agent 在「${group.label}」新建了会话${event.name ? `「${event.name}」` : ""}：点侧栏即可接手`,
          );
        } catch {
          // 登记失败不影响对话；用户仍能在历史会话里找到它。
        }
      })();
      return;
    }
    if (event.type === "sessionStatus") {
      // 池内任意会话的状态广播：必须在 sessionId 过滤之前处理（后台会话的状态正是主体）。
      // 双键写入（REQ-361 补丁二）：广播键（sessionFile）与侧栏行 path 可能存在目录/编码形式差异，
      // basename（<时间戳>_<sessionId>.jsonl）是同一文件的稳定标识——额外按 basename 建一份，
      // 渲染层对不上精确路径时用 basename 对齐，后台会话的点不因键形式差异丢失。
      const statusKey = event.sessionFile ?? event.sessionId;
      const statusBase = statusKey.split("/").pop();
      const entry = {
        running: event.running,
        permission: event.waitingPermission,
        pendingKind: event.pendingKind ?? null,
      };
      set((s) => ({
        sessionStatuses: {
          ...s.sessionStatuses,
          [statusKey]: entry,
          ...(statusBase && statusBase !== statusKey ? { [statusBase]: entry } : {}),
        },
      }));
      return;
    }
    // fork 视图展开时（REQ-445）：主会话的事件不往对话区投（那里现在是 fork 的上下文），
    // 但要把它「落地」的消息攒进 mainSnapshot——收起时主会话现场得是跑到现在的最新样子，
    // 这样就不用收起后再拉一次 state（那次往返会和用户的下一次发送抢时序）。
    const forkNow = get().fork;
    const snapshotSid = get().mainSnapshot?.sessionId ?? null;
    if (forkNow?.open && snapshotSid && event.sessionId === snapshotSid) {
      noteMainSnapshotEvent(event);
      return;
    }
    // 会话切换期间旧事件必须丢弃，否则会串到新会话视图里。
    if (event.sessionId && current && event.sessionId !== current) return;
    // 切换窗口期（DSK-REQ-505）丢弃一切内容类事件：旧会话仍等于 current，上一条过滤放行
    // 它——曾把旧会话的中止残留消息/压缩提示堆进刚清空的目标视图（串会话；切换失败路径
    // 不 rehydrate 时永久残留）。目标会话的内容只由 hydrate(state) 权威带入，窗口期丢掉的
    // 运行中事件在 hydrate 快照里都有；extensionUi 若在窗口期到，pendingUi 也会由 hydrate 恢复。
    if (get().sessionBusy === "switch") return;

    switch (event.type) {
      case "runStarted":
        resetLiveBuffer();
        streamMeter.reset();
        set({ running: true, live: [] });
        break;

      case "runSettled":
        resetLiveBuffer();
        set((s) => ({
          running: false,
          live: [],
          // 运行结束但没收到 committed 时（如 aborted），给一条提示消息。
          messages:
            event.aborted && s.live.length === 0
              ? [...s.messages, notice("已中止本次运行")]
              : s.messages,
        }));
        // 本轮结束（REQ-364）：延迟 3s 送入排队消息——留出撤回窗口，
        // 「即将自动发送（可撤回）」期间用户可撤回任意一条。
        setTimeout(() => {
          void get().drainQueued(get().sessionFile ?? get().sessionId ?? "");
        }, QUEUED_RECALL_WINDOW_MS);
        void get().refreshStats();
        break;

      case "turnStarted":
        if (!get().running) set({ running: true });
        break;

      case "textDelta":
        // REQ-392：顺带喂流式吞吐采样（模块级采样器，不进 state，避免每个 delta 都重渲染）。
        streamMeter.note(event.delta);
        bufferLiveDelta("text", event.contentIndex, event.delta);
        scheduleLiveFlush();
        break;

      case "thinkingDelta":
        streamMeter.note(event.delta);
        bufferLiveDelta("thinking", event.contentIndex, event.delta);
        scheduleLiveFlush();
        break;

      case "blockEnd": {
        flushLiveBeforeAuthoritative();
        const block = event.block;
        if (block.type === "thinking") {
          // 思考段结束（REQ-364）：同样是送入排队消息的边界。
          void get().drainQueued(get().sessionFile ?? get().sessionId ?? "");
        }
        const kind =
          block.type === "text" ? "text" : block.type === "thinking" ? "thinking" : "toolCall";
        const text =
          block.type === "text"
            ? block.text
            : block.type === "thinking"
              ? block.thinking
              : "";
        set((s) => ({
          // 用权威内容覆盖，修掉任何拼接偏差。
          live: upsertLive(s.live, {
            contentIndex: event.contentIndex,
            kind,
            text,
            ...(block.type === "toolCall"
              ? {
                  toolCallId: block.toolCallId,
                  toolName: block.toolName,
                  args: block.args,
                }
              : {}),
          }),
        }));
        break;
      }

      case "sessionsIndexReady":
        // 权威名字索引就绪：侧栏行名可能有更新（中部名字行的会话），越过节流补拉。
        set((st) => ({ sessionsIndexTick: st.sessionsIndexTick + 1 }));
        break;

      case "toolCallStart":
        set((s) => ({
          live: upsertLive(s.live, {
            contentIndex: nextToolIndex(s.live),
            kind: "toolCall",
            text: "",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
          }),
        }));
        break;

      case "toolCallEnd":
        set((s) => ({
          live: s.live.map((b) =>
            b.toolCallId === event.toolCallId ? { ...b, args: event.args } : b,
          ),
        }));
        break;
        // 工具调用结束（REQ-364）：命令执行完立马把过窗的排队消息以 steer 送入上下文。
        void get().drainQueued(get().sessionFile ?? get().sessionId ?? "");

      case "toolExecStart":
        set((s) => ({
          toolExec: {
            ...s.toolExec,
            [event.toolCallId]: {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              args: event.args,
              phase: "running",
              output: "",
              startedAt: event.startedAt,
            },
          },
        }));
        break;

      case "toolExecEnd":
        set((s) => {
          const prev = s.toolExec[event.toolCallId];
          return {
            toolExec: {
              ...s.toolExec,
              [event.toolCallId]: {
                toolCallId: event.toolCallId,
                // pi 的 tool_execution_end 不带 toolName（已在 start 时记录），回退到上一次值。
                toolName: prev?.toolName ?? "",
                args: prev?.args ?? null,
                phase: event.isError ? "error" : "done",
                output: event.content,
                // startedAt 必须继承（REQ-401）：之前这里重建对象时丢了它，
                // 于是「跑完」的卡片拿不到执行时间——依赖时间锚的功能（子 agent 日志定位）会失效。
                ...(prev?.startedAt !== undefined ? { startedAt: prev.startedAt } : {}),
                ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
              } satisfies ToolExecution,
            },
          };
        });
        break;

      case "usage":
        set({ lastUsage: event.usage });
        break;

      case "messageCommitted":
        resetLiveBuffer();
        set((s) => {
          // 注入来源（REQ-443 P2）：标记可能先到（injectionMarked），这里落地时补上。
          const incoming =
            event.message.role === "user"
              ? (() => {
                  const src = s.injectionMarks[injectionKey(event.message.text, event.message.timestamp)];
                  return src ? { ...event.message, source: src } : event.message;
                })()
              : event.message;
          return {
            // assistant 消息落地后清空对应 live 缓冲，避免重影。
            messages: [...s.messages, incoming],
            live: event.message.role === "assistant" ? [] : s.live,
          };
        });
        break;

      case "sessionInfo":
        set((s) => ({
          sessionName: event.name ?? s.sessionName,
          sessionFile: event.sessionFile ?? s.sessionFile,
        }));
        break;

      case "compaction": {
        // 压缩完成后把 pi 带回的摘要落成一条消息（与恢复会话时 compactionSummary 的
        // mapping 文案一致）：运行中的 session.messages 不含 compactionSummary，
        // 不主动落的话摘要要切走再切回（重建投影）才能看到。DSK-REQ-505：压缩异步化后
        // 完成 token 数字由这条事件带回，一并展示。
        const summaryMessage =
          event.phase === "end" && event.summary
            ? notice(
                `上下文已压缩（压缩前 ${event.tokensBefore ?? "?"}${
                  event.tokensAfter !== undefined ? ` → ${event.tokensAfter}` : ""
                } tokens）：${event.summary.slice(0, 200)}`,
                "info",
              )
            : null;
        set((s) => ({
          compacting: event.phase === "start",
          messages:
            event.phase === "end"
              ? [
                  ...s.messages,
                  notice(`上下文压缩完成（${event.reason ?? "threshold"}）`),
                  ...(summaryMessage ? [summaryMessage] : []),
                ]
              : s.messages,
        }));
        // 压缩结束后续排队列里的消息（DSK-REQ-505）：drainQueued 在压缩期间被拦下，
        // 不在这里补一次触发，压缩前排队的消息要等到下轮结束才会被送出。
        if (event.phase === "end") {
          void get().drainQueued(get().sessionFile ?? get().sessionId ?? "");
        }
        break;
      }

      case "extensionUi": {
        const incoming = event.request;
        // notify 是只读提示（绑定成功/失败等），永远进消息流。
        // 旧实现把它塞进对话框槽位，而槽位只渲染 select/confirm/input/editor，
        // notify 就静默丢了——绑定成功了却看不到任何提示（REQ-338 复测）。
        if (incoming.kind === "notify") {
          set((s) => ({
            messages: [
              ...s.messages,
              notice(incoming.message, incoming.level === "error" ? "error" : "info"),
            ],
          }));
          break;
        }
        // 待决对话框也不能被另一个对话框顶掉：锁住的 promise 会永远不结算。
        if (get().extensionUi) {
          set((s) => ({
            messages: [
              ...s.messages,
              notice("已忽略一个新对话框（另有对话框未关闭）", "error"),
            ],
          }));
          break;
        }
        set({ extensionUi: incoming, uiDeferredId: null });
        break;
      }

      case "error":
        set((s) => ({
          running: false,
          messages: [...s.messages, notice(event.message, "error")],
        }));
        break;
    }
  },

  enqueueQueued(sessionKey, text, images) {
    const trimmed = text.trim();
    if (!trimmed && !images?.length) return;
    set((s) => ({
      queuedBySession: {
        ...s.queuedBySession,
        [sessionKey]: [
          ...(s.queuedBySession[sessionKey] ?? []),
          { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, text: trimmed, images: images ?? [], enqueuedAt: Date.now() },
        ],
      },
    }));
  },

  recallQueued(sessionKey, id) {
    const target = (get().queuedBySession[sessionKey] ?? []).find((m) => m.id === id);
    if (!target) return null;
    set((s) => ({
      queuedBySession: {
        ...s.queuedBySession,
        [sessionKey]: (s.queuedBySession[sessionKey] ?? []).filter((m) => m.id !== id),
      },
    }));
    return target;
  },

  /**
   * 本轮结束（REQ-364）：把该会话排队消息逐条送入上下文（每条各成一轮）。
   * 只在目标会话仍是当前会话且未在运行时 drain；中途切走则剩余队列保留，切回再续。
   */
  async drainQueued(sessionKey) {
    if (get().flushing) return;
    // 压缩期间不排空（DSK-REQ-505）：compact 异步化后 pi 会当场拒绝 prompt，而 sendCore
    // 失败只补错误提示不回队列——消息会丢。留在队列里，compaction_end 后统一续排。
    if (get().compacting) return;
    const currentKey = get().sessionFile ?? get().sessionId ?? "";
    if (currentKey !== sessionKey) return;
    const running = get().running;
    const queue = get().queuedBySession[sessionKey] ?? [];
    // 撤回窗口：入队未满 3s 的不提交（运行中）；非运行（整轮已结束）全部立送。
    const now = Date.now();
    const ready = running
      ? queue.filter((m) => now - m.enqueuedAt >= QUEUED_RECALL_WINDOW_MS)
      : queue;
    if (ready.length === 0) return;
    set({ flushing: true });
    try {
      for (const m of ready) {
        // 中途切走：剩余队列保留，切回再续。
        if ((get().sessionFile ?? get().sessionId ?? "") !== sessionKey) break;
        // 取出即提交：撤回窗口关闭（该条开始进入上下文）。
        set((s) => ({
          queuedBySession: {
            ...s.queuedBySession,
            [sessionKey]: (s.queuedBySession[sessionKey] ?? []).filter((x) => x.id !== m.id),
          },
        }));
        await get().sendCore(m.text, m.images, running);
      }
    } finally {
      set({ flushing: false });
    }
  },

  async rewindToUserMessage(indexFromNewest: number) {
    // 渲染层已加载的 user 消息与 pi forking 列表「尾部对齐」（同源投影，最新一条都是最后一条），
    // 因此倒序序号可直接对齐，规避重复文本/分页偏移的匹配歧义。
    const list = await agentClient.userMessages();
    const target = list[list.length - 1 - indexFromNewest];
    if (!target) throw new Error("找不到对应的用户消息（可能已被分页截断，请先加载更早的消息）");
    const r = await agentClient.navigateToMessage(target.entryId);
    // navigateTree 换了会话投影：重新 hydrate，再把自己原文本回填输入框草稿（REQ-372 编辑重发）。
    await get().refreshSession();
    const editorText = r.editorText ?? target.text;
    get().setDraft(editorText);
    return editorText;
  },

  async resendLastUserMessage() {
    // 最后一条用户消息（ChatMessage.images 只存数量，图片原文取 lastUserImages，REQ-370）。
    const last = [...get().messages].reverse().find((m) => m.role === "user");
    if (!last) return;
    await get().send(last.text, get().lastUserImages ?? undefined);
  },

  async send(text, images) {
    const trimmed = text.trim();
    if (!trimmed && !images?.length) return;
    // 压缩期间 pi 会拒绝 prompt（DSK-REQ-505）：提前给可读提示，不发请求。
    // 不影响排队语义（running 的排队在下面），也不拦 /compact /reload（上面分流）。
    if (get().compacting && !trimmed.startsWith("/")) {
      get().pushNotice("正在压缩上下文，等压缩完成再发送");
      return;
    }
    // 桌面端实现的 pi 内置命令（REQ-458）：/reload 这类命令 pi 只在 TUI 里认，
    // 直接发下去会变成一条普通用户消息交给模型。所以在这里就分流，不进对话、不跑模型。
    const builtin = matchDesktopBuiltin(trimmed);
    if (builtin) {
      // 整条文本传过去：/compact 这类命令后面可以带参数（摘要侧重指令）。
      await get().runDesktopCommand(builtin.name, trimmed);
      return;
    }
    const queueKey = get().sessionFile ?? get().sessionId ?? "";
    if (get().running) {
      get().enqueueQueued(queueKey, trimmed, images);
      return;
    }
    await get().sendCore(trimmed, images);
  },

  /**
   * 执行桌面端自己实现的 pi 内置命令（REQ-458）。
   *
   * `/reload`：重载扩展 / skill / prompt 模板 / 上下文文件。不产生对话消息，
   * 用一条界面提示汇报结果，并顺手刷新命令缓存（扩展可能增删了命令）。
   *
   * `/compact`：手动压缩当前会话上下文（pi 同名命令）。运行中也允许——对齐 pi 终端
   * 语义，压缩会先中止当前运行；压缩期间界面显示「压缩中」，完成后 compactionSummary
   * 消息（摘要）进会话流，这里再补一条数字汇报。`argsText` 是整条输入，命令名后面
   * 的剩余部分作为摘要侧重指令传给 pi。
   */
  async runDesktopCommand(name, argsText) {
    if (name === "reload") {
      // 宿主侧也会拦（pi 的 reload 在流式/压缩中会抛错），这里提前给个可读提示，不发请求。
      if (get().running) {
        get().pushNotice("本轮还在运行，等结束再 /reload");
        return;
      }
      if (get().compacting) {
        get().pushNotice("正在压缩上下文，等结束再 /reload");
        return;
      }
      // fork 视图看的是旁路会话，reload 只会作用在主会话上，容易让人以为「没反应」。
      if (get().fork?.open) {
        get().pushNotice("fork 视图里不支持 /reload，回主会话再试");
        return;
      }
      set({ commandRunning: true });
      try {
        const commands = await agentClient.reload();
        get().pushNotice(`已重载扩展、skill 与 prompt 模板（可用命令 ${commands.length} 个）`);
      } catch (e) {
        set((s) => ({ messages: [...s.messages, notice(errText(e), "error")] }));
      } finally {
        set({ commandRunning: false });
      }
      return;
    }
    if (name === "compact") {
      if (get().compacting) {
        get().pushNotice("正在压缩上下文，等结束再 /compact");
        return;
      }
      // fork 视图看的是旁路会话，compact 只会作用在主会话上（与 /reload 同理）。
      if (get().fork?.open) {
        get().pushNotice("fork 视图里不支持 /compact，回主会话再试");
        return;
      }
      // running 不拦：对齐 pi 终端语义，压缩会先中止当前运行（用户已确认）。
      // DSK-REQ-505：压缩含一次 LLM 摘要调用（大会话分钟级），宿主改为受理即回、后台执行——
      // 不再占着串行命令队列把 switchSession/state 全堵死（切会话卡「会话恢复中」的根因）。
      // 完成提示由 compaction_end 事件统一带（含 token 数字），这里只报受理。
      const customInstructions = argsText?.slice(1 + name.length).trim() || undefined;
      try {
        await agentClient.compact(customInstructions);
        get().pushNotice("开始压缩上下文，完成后会提示结果…");
      } catch (e) {
        set((s) => ({ messages: [...s.messages, notice(errText(e), "error")] }));
      }
      return;
    }
  },

  sendTarget: "session",
  setSendTarget: (t) => set({ sendTarget: t }),

  async sendToSuper(text, images) {
    const trimmed = text.trim();
    if (!trimmed && !images?.length) return;
    const cfg = await configClient.get();
    const st = ensureGroups(
      { groups: cfg.groups, activeGroupId: cfg.activeGroupId, openSessions: cfg.openSessions },
      cfg.cwd,
    );
    const group = st.groups.find((g) => g.id === st.activeGroupId);
    if (!group) throw new Error("当前没有激活分组");
    const outcome = await agentClient.sendToSuper(trimmed, { images, groupPath: group.path });
    if (outcome === "handled") return;
    // 编排者侧的消息不在本会话上下文里：给一条本地提示说明转给了谁，
    // 免得用户以为没发出去（编排者会话那边会看到「编排者派发」样式的消息）。
    set((s) => ({
      messages: [
        ...s.messages,
        notice(`已转发给「${group.label}」编排者（在本会话不显示回复；切到编排者对话看进展）`, "info"),
      ],
    }));
  },

  /** 直发（绕过排队分流）：drain 在运行中以 steer 提交排队消息、非运行逐条直发。 */
  async sendCore(text: string, images: WireImage[] | undefined, steerWhileRunning?: boolean) {
    const trimmed = text.trim();
    if (!trimmed && !images?.length) return;
    // 斜杠命令先查是不是扩展命令：扩展命令只是交互入口（弹窗、绑定、开关），pi 在
    // prompt() 里直接执行并回 "handled"，不跑模型。所以既不该把命令文本当成对话内容，
    // 也不该进入「等待模型响应」（REQ-338 复测）。
    const isCommand = trimmed.startsWith("/") && (await isExtensionCommandInput(trimmed));
    const stamp = Date.now();
    // 新发送 = 新的对话代次：在此之前发出的 state() 快照一律作废（见 refreshSession 的 epoch 守卫）。
    chatEpoch++;
    // 本次发送是否自己置起了 running（只有自己置起的才能自己收回）。
    const ownsRun = !isCommand;
    const alreadyRunning = get().running;
    if (isCommand) {
      set({ commandRunning: true });
    } else {
      // 乐观插入用户消息：pi 不回传 user 事件，等 messageCommitted 会缺一条。
      // 图片原文另存（重发断流消息需要原文，消息里只有数量，REQ-370）。
      set((s) => ({
        messages: [...s.messages, userMessage(trimmed, stamp, images?.length ?? 0)],
        lastUserImages: images ?? null,
        running: true,
        live: [],
      }));
    }
    try {
      // 运行中继续发消息按 steer 排队，符合"边看边纠偏"的使用习惯。
      const outcome = await agentClient.send(trimmed, {
        // 只有 flush 期间的运行中发送才会到这里（罕见边缘）：用 pi followUp（等本轮完成），
        // 主路径的排队/撤回由本地队列承担（REQ-364）。
        streamingBehavior: steerWhileRunning ? "steer" : get().running ? "followUp" : undefined,
        images,
        // fork 视图展开时发送到旁路会话（REQ-445）：主会话的任务不受影响。
        ...(get().fork?.open ? { target: "fork" as const } : {}),
      });
      if (outcome === "handled") {
        // 命令跑完了（没跑模型）：收工，并撕掉乐观插入的那条命令行。
        // 注意不能盲清 running：模型正在跑时插一条扩展命令，那条运行不归本次发送管。
        set((s) => ({
          running: ownsRun || !alreadyRunning ? false : s.running,
          commandRunning: false,
          live: ownsRun ? [] : s.live,
          messages: s.messages.filter((m) => !(m.role === "user" && m.timestamp === stamp)),
        }));
      } else if (isCommand) {
        // 命令缓存过期（命令已删/改名）：pi 当普通输入跑了模型，补回消息与状态。
        set((s) => ({
          commandRunning: false,
          running: true,
          messages: [...s.messages, userMessage(trimmed, stamp)],
        }));
      }
    } catch (e) {
      set((s) => ({
        running: false,
        commandRunning: false,
        messages: [...s.messages, notice(errText(e), "error")],
      }));
    }
  },

  async abort() {
    try {
      // fork 视图里中止只影响旁路会话（REQ-445），主会话照跑。
      await agentClient.abort(get().fork?.open ? { target: "fork" } : undefined);
    } finally {
      set({ running: false, live: [] });
    }
  },

  async newSession(cwd?: string) {
    // fork 视图开着就一并收掉（REQ-445）：新会话上来后，旧旁路的历史已不属于新上下文。
    const before = get();
    if (before.fork) set({ ...(before.mainSnapshot ?? {}), fork: null, mainSnapshot: null });
    set({ ...EMPTY, running: false, compacting: false, boundRequirements: [], boundRequirementsFor: null });
    // 契约（REQ-344 ②）：宿主 newSession 直接返回新会话文件，登记不再依赖事后猜时序。
    // cwd（REQ-409）：新建会话的工作目录 = 所属分组路径，由调用方传入（宿主自己猜不到分组）。
    const info = await agentClient.newSession(cwd);
    const state = await agentClient.state();
    set(hydrate(state));
    const file = info.sessionFile ?? state.sessionFile;
    if (file) await get().registerSessionFile(file);
    // 新会话的指标立刻取一次（REQ-453）：否则「上下文占用」要等这一轮跑完才出现。
    void get().refreshStats();
  },

  async switchSession(path, knownName) {
    set({ sendTarget: "session" });
    // 切换进行中或目标就是当前会话时直接忽略：连点不该排队多次整页重挂（实测表现为越点越卡）。
    const cur = get();
    // fork 视图展开时先本地收起（REQ-445）：对话区挂着的是旁路会话，
    // 不收起就去切会话，会把旁路的消息/事件错当目标会话。
    if (cur.fork?.open) {
      const snapshot = cur.mainSnapshot;
      const forkedFrom = cur.fork.info.sourceSessionFile;
      set({
        ...(snapshot ?? {}),
        fork: { ...cur.fork, open: false, busy: null },
        mainSnapshot: null,
      });
      // 点的就是刚才 fork 的主会话：视图已经回来了，不需要再切（宿主当前也是它）。
      if (path === forkedFrom || path === get().sessionFile) {
        void get().refreshSession();
        return;
      }
    }
    // 视图记忆（REQ-382）：把 A 的覆盖视图存档；restored 为 B 的上次视图状态。
    const nextMemory = cur.sessionFile
      ? { ...cur.viewMemory, [cur.sessionFile]: { reqView: cur.reqView, historyView: cur.historyView } }
      : cur.viewMemory;
    if (cur.sessionBusy === "switch") return;
    if (cur.sessionFile === path) return;
    // UI 立即切换（REQ-352 补充轮）：旧内容立刻清掉、显示「会话恢复中」，
    // 后端加载（池切换/冷加载/状态映射）完全解耦在后台跑——池命中 0ms 也要过这条异步路，
    // 流式中的大会话 state 映射 + IPC + 全量扫描（秒级）都不许再阻塞前端操作。
    set({
      sessionBusy: "switch",
      // 即时高亮目标行：冷加载几百 ms 期间侧栏不再停在旧行上。
      pendingSessionFile: path,
      boundRequirements: [],
      boundRequirementsFor: null,
      messages: [],
      live: [],
      olderMessages: [],
      hasOlder: false,
      loadingOlder: false,
      // 预估的上下文占用/吞吐是「上一条会话」的数字（REQ-453）：切换窗口期先清掉，
      // 否则冷加载那 1-2 秒里还是旧会话的百分比。真值由切换完成后的 refreshStats 补上。
      stats: null,
      lastUsage: null,
      // 视图记忆（REQ-382）：A 的覆盖视图存档，恢复 B 上次的视图状态（无存档=对话流）。
      // hydrate 的类型 Pick 虽含 reqView/historyView，但运行时对象没有这两个键——切会话清视图
      // 必须在这里显式做，别指望 hydrate。
      reqView: cur.viewMemory[path]?.reqView ?? null,
      historyView: cur.viewMemory[path]?.historyView ?? false,
      viewMemory: nextMemory,
      // 已知名字就先顶上：否则标题会停在旧会话名上，看起来像「闪了一下别的标题」。
      ...(knownName ? { sessionName: knownName } : {}),
    });
    try {
      await agentClient.switchSession(path);
      const state = await agentClient.state();
      set({ ...hydrate(state), pendingSessionFile: null, sessionBusy: null });
      // 记「分组上次激活的会话」（DSH-REQ-475）：切换成功才算激活，失败路径不写。
      await rememberGroupLastSessionForPath(path);
      // 指标按新会话取一次（REQ-453）：hydrate 只是清空，不清就永远是空的/旧的值。
      void get().refreshStats();
      // 切回有排队消息的会话且已不在运行：继续送入（REQ-364）。
      void get().drainQueued(get().sessionFile ?? get().sessionId ?? "");
    } catch (e) {
      set((s) => ({ messages: [...s.messages, notice(errText(e), "error")], pendingSessionFile: null, sessionBusy: null }));
    }
  },

  async loadEarlier() {
    const { hasOlder, loadingOlder } = get();
    if (!hasOlder || loadingOlder) return;
    set({ loadingOlder: true });
    try {
      const fromEnd = get().olderMessages.length + get().messages.length;
      const res = await agentClient.earlierMessages(fromEnd, SESSION_MESSAGES_PAGE);
      set((s) => ({ olderMessages: [...res.messages, ...s.olderMessages], hasOlder: res.hasMore }));
    } catch (e) {
      set((s) => ({ messages: [...s.messages, notice(errText(e), "error")] }));
    } finally {
      set({ loadingOlder: false });
    }
  },

  /**
   * Agent 重启后（改 extensions、空分组首次新建等）恢复现场。
   * 只做「新建会话」：切分组已改为不重启（pi 会跟随会话自己的 cwd）。
   */
  async restoreAfterRestart() {
    // 重启后的恢复有重试退避，慢时十几秒：期间挂进度提示（REQ-344 ④）。
    set({ sessionBusy: "resume" });
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          // 优先回到激活分组的第一个打开会话（REQ-361 补丁三）：此前无条件 newSession，
          // 每次重启都产生一个「未登记/登记错位」的孤儿会话——侧栏行与实际会话脱节，
          // 行高亮、运行状态点全部错位（后台会话点不亮的真正根源之一）。回归语义也更对：
          // 重启后回到刚才的工作会话，而不是一张白纸。没有打开会话才新建。
          const cfg = await configClient.get();
          const st = ensureGroups(
            { groups: cfg.groups, activeGroupId: cfg.activeGroupId, openSessions: cfg.openSessions },
            cfg.cwd,
          );
          // 上次激活的会话优先（DSH-REQ-475）：重启前在用哪条就回哪条；
          // 记忆已关闭/无记忆时回落第一个打开会话（REQ-369 兕底语义不变）。
          const openInActive = st.activeGroupId ? (st.openSessions[st.activeGroupId] ?? []) : [];
          const first = lastActiveSessionFor(cfg.groupLastSession, st.activeGroupId, openInActive) ?? openInActive[0];
          if (first) {
            await get().switchSession(first);
          } else {
            await get().newSession();
            await get().registerCurrentSession();
          }
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
        }
      }
    } finally {
      set({ sessionBusy: null });
    }
  },

  async refreshSession() {
    // 只 hydrate，不清空：调用方已经按需重置（sessionReplaced 分支）。
    try {
      const epoch = chatEpoch;
      const next = hydrate(await agentClient.state());
      // 期间用户发了消息/切了会话/fork 展开：这份快照已经过期，套上去会把新内容刷掉。
      if (epoch !== chatEpoch) return;
      // 会话替换前后产生的界面提示再贴回底部，否则刚弹出的「已恢复/已切换」看不到。
      const keepFrom = Date.now() - NOTICE_KEEP_MS;
      const notices = get().messages.filter((m) => m.role === "notice" && m.timestamp >= keepFrom);
      set({ ...next, messages: [...(next.messages ?? []), ...notices] });
      // 指标跟着刷新（REQ-453）：扩展发起的切换同样要显示目标会话自己的数字。
      void get().refreshStats();
    } catch (e) {
      set((s) => ({ messages: [...s.messages, notice(errText(e), "error")] }));
    }
  },

  async refreshStats() {
    // fork 视图展开时 stats 接口拿的是宿主当前会话（主会话），写进来会污染 fork 的指标（REQ-445）。
    if (get().fork?.open) return;
    try {
      set({ stats: await agentClient.stats() });
    } catch {
      // stats 失败不影响主流程（例如会话还没落盘）。
    }
  },

  async respondUi(confirmed, value) {
    const req = get().extensionUi;
    if (!req) return;
    set({ extensionUi: null });
    try {
      switch (req.kind) {
        case "confirm":
          await agentClient.respondExtensionUi({ kind: "confirm", id: req.id, confirmed });
          break;
        case "select":
          // 空串不是有效作答（点选选项才有值）；兜底到第一个选项，避免扩展拿到 "" 后静默退出。
          await agentClient.respondExtensionUi({
            kind: "select",
            id: req.id,
            value: value || req.options[0] || "",
          });
          break;
        case "batch":
          // 批量提问（DSK-REQ-495）：value = 整包答案 JSON 字符串，原样回给扩展解析。
          await agentClient.respondExtensionUi({ kind: "batch", id: req.id, value: value ?? "" });
          break;
        case "input":
        case "editor":
          await agentClient.respondExtensionUi({ kind: req.kind, id: req.id, value: value ?? "" });
          break;
        case "notify":
          break;
      }
    } catch (e) {
      set((s) => ({ messages: [...s.messages, notice(errText(e), "error")] }));
    }
  },

  dismissUi() {
    const req = get().extensionUi;
    if (!req) return;
    set({ extensionUi: null, uiDeferredId: null });
    void agentClient
      .respondExtensionUi({ kind: "cancelled", id: req.id })
      .catch(() => undefined);
  },

  deferUi() {
    const req = get().extensionUi;
    if (!req) return;
    // 注意：**不发响应**。宿主那边 promise 还挂着、agent 继续等；这里只是本地收起来，
    // 让用户能切到别的会话干活，或在同一会话里继续看代码。
    set({ uiDeferredId: req.id });
  },

  revealUi() {
    set({ uiDeferredId: null });
  },

  setDraft(text) {
    const sid = get().sessionId ?? "";
    set((s) => ({ drafts: { ...s.drafts, [sid]: text } }));
  },

  setReqScope(scope) {
    set({ reqScope: scope });
    if (scope.kind === "project") get().setReqPanelCollapsed(false);
  },

  setReqPanelCollapsed(collapsed) {
    set({ reqPanelCollapsed: collapsed });
    try {
      localStorage.setItem("desktop-agent:req-panel-collapsed", collapsed ? "1" : "0");
    } catch {
      // 无 localStorage（测试环境）时忽略：折叠状态只在当前内存生效。
    }
  },

  async openSubagentView(opts) {
    set({
      subagentView: {
        toolCallId: opts.toolCallId,
        agent: opts.agent,
        startedAtMs: opts.startedAtMs ?? 0,
        ...(opts.logPath ? { logPath: opts.logPath } : {}),
        running: opts.running,
        bundle: null,
        loading: true,
        error: null,
      },
    });
    await get().refreshSubagentView();
  },

  async refreshSubagentView() {
    const view = get().subagentView;
    if (!view) return;
    try {
      const bundle = await agentClient.subagentOpen(
        view.logPath
          ? { logPath: view.logPath }
          : { agent: view.agent, startedAtMs: view.startedAtMs },
      );
      // 期间用户可能已经关掉/换了一个视图：只更新仍然是这一条的那些字段
      if (get().subagentView?.toolCallId !== view.toolCallId) return;
      set((s) =>
        s.subagentView
          ? {
              subagentView: {
                ...s.subagentView,
                bundle,
                loading: false,
                error: bundle.ok ? null : (bundle.error ?? "读取失败"),
              },
            }
          : {},
      );
    } catch (e) {
      if (get().subagentView?.toolCallId !== view.toolCallId) return;
      set((s) =>
        s.subagentView
          ? {
              subagentView: {
                ...s.subagentView,
                loading: false,
                error: e instanceof Error ? e.message : String(e),
              },
            }
          : {},
      );
    }
  },

  closeSubagentView() {
    set({ subagentView: null });
  },

  // ---- Fork 提问视图（REQ-445） -----------------------------------------

  async toggleFork() {
    const st = get();
    if (st.fork?.open) {
      // 收起：把主会话现场放回（消息/工具卡/扩展对话框都回来）。
      // 主会话在 fork 期间的新内容已经由 applyEvent 累积进 mainSnapshot（见 noteMainEvent），
      // 这里不再向宿主拉一次 state——那次多秒级的往返会和用户的下一次发送抢时序，
      // 实测把刚插入的用户消息整条刷掉（2026-12-03 隔离实例复现）。
      const snapshot = st.mainSnapshot;
      chatEpoch++;
      set({
        ...(snapshot ?? {}),
        fork: st.fork ? { ...st.fork, open: false, busy: null } : null,
        mainSnapshot: null,
      });
      return;
    }
    if (st.fork?.busy) return;
    // 展开：先存主会话现场（整块对话字段），再换成 fork 会话的快照。
    const snapshot = chatSnapshot(st);
    set((s) => ({
      fork: { open: true, info: s.fork?.info ?? EMPTY_FORK_INFO, busy: "opening", error: null },
      mainSnapshot: snapshot,
    }));
    try {
      // 已存在就复用（收起后再展开回到同一个 fork，含问答）。
      const info = st.fork?.info ?? (await agentClient.forkCreate());
      const state = await agentClient.forkState();
      chatEpoch++;
      set({ ...hydrate(state), fork: { open: true, info, busy: null, error: null } });
      // 会话名缓存里给它一个名字（标题栏/侧栏不用，但避免回退成编号）。
      rememberSessionNames([{ path: info.sessionFile, name: state.sessionName ?? "fork 提问" }]);
    } catch (e) {
      // 建不起来就把主会话现场放回，别把用户晾在一张空白盖上。
      set({
        ...(snapshot ?? {}),
        fork: st.fork ? { ...st.fork, open: false, busy: null, error: errText(e) } : null,
        mainSnapshot: null,
      });
      throw e;
    }
  },

  async syncFork() {
    const st = get();
    if (!st.fork?.open || st.fork.busy) return;
    set((s) => ({ fork: s.fork ? { ...s.fork, busy: "syncing", error: null } : null }));
    try {
      // 丢弃 fork 内已问过的问答，以主会话当前 leaf 重建一份干净快照（用户拍板 2026-12-03）。
      const info = await agentClient.forkSync();
      const state = await agentClient.forkState();
      chatEpoch++;
      set({ ...hydrate(state), fork: { open: true, info, busy: null, error: null } });
    } catch (e) {
      set((s) => ({
        fork: s.fork ? { ...s.fork, busy: null, error: errText(e) } : null,
      }));
    }
  },

  openGroupRequirements(path, label) {
    set({ reqScope: { kind: "project", path, label } });
    get().setReqPanelCollapsed(false);
  },

  toggleReqView(reqId, title, kind) {
    set((s) => ({
      reqView: s.reqView?.reqId === reqId && s.reqView?.kind === kind ? null : { reqId, title, kind },
    }));
  },

  closeReqView() {
    set({ reqView: null });
  },

  setBoundRequirements(sessionId, list) {
    // 内容相同就不触发重渲染（轮询 30s 一次）。
    const cur = get().boundRequirements;
    const same =
      get().boundRequirementsFor === sessionId &&
      cur.length === list.length &&
      cur.every((r, i) => r.id === list[i]?.id && r.title === list[i]?.title);
    if (same) return;
    set({ boundRequirements: list, boundRequirementsFor: sessionId });
  },

  setBootError(msg) {
    set({ bootError: msg });
  },

  pushNotice(text) {
    set((s) => ({ messages: [...s.messages, notice(text, "info")] }));
  },

  setApprovalPending(index) {
    set({ approvalPending: index });
  },

  async createSessionInActiveGroup() {
    try {
      const cfg = await configClient.get();
      const st = ensureGroups(
        { groups: cfg.groups, activeGroupId: cfg.activeGroupId, openSessions: cfg.openSessions },
        cfg.cwd,
      );
      const group = st.groups.find((g) => g.id === st.activeGroupId);
      // 新会话 cwd = 分组路径（REQ-409）：宿主用它建会话，不再依赖"当前 runtime 的 cwd"，
      // 因此不需要为了 cwd 重启 Agent（重启会打断其它会话）。只有老宿主才走下面的兜底。
      if (group) {
        set({ sessionBusy: null });
        await get().newSession(group.path);
        await get().registerCurrentSession();
        return;
      }
      // 没有分组（老配置/首次启动）：沿用当前 runtime 的 cwd。
      await get().newSession();
      await get().registerCurrentSession();
    } catch (e) {
      set((s) => ({ messages: [...s.messages, notice(errText(e), "error")], sessionBusy: null }));
    }
  },

  toggleHistoryView() {
    set({ historyView: !get().historyView });
  },

  closeHistoryView() {
    set({ historyView: false });
  },

  openReqPool(path, label) {
    set({ reqPoolView: { path, label } });
  },

  closeReqPool() {
    set({ reqPoolView: null });
  },

  /**
   * 跨分组恢复历史会话（REQ-375）：会话归属由它自己的 cwd 决定——
   * 匹配到分组就切到那个组（切组不重启），再 switchSession（pi 跟随会话 cwd 重建运行时），
   * 最后登记到目标组的打开清单。cwd 不属于任何分组时自动建组（含子目录语义）。
   */
  async restoreSessionToGroup(path, opts) {
    const { name, cwd: knownCwd } = opts ?? {};
    const cfg = await configClient.get();
    const st = ensureGroups(
      { groups: cfg.groups, activeGroupId: cfg.activeGroupId, openSessions: cfg.openSessions },
      cfg.cwd,
    );
    // 目标会话自己的 cwd（HistoryDialog 从 sessionsAll 数据透传；缺了再拉一次）
    let summaryCwd = knownCwd;
    if (summaryCwd === undefined) {
      const cwds = st.groups.map((g) => g.path);
      const list = await agentClient.sessionsAll(cwds).catch(() => []);
      summaryCwd = list.find((s) => s.path === path)?.cwd;
    }
    // 归属优先级（REQ-408）：已登记组 > 归属记忆 > cwd 前缀 > 新建组。
    // 只按 cwd 推断会把"cwd 是 app 目录"的 WMS 会话恢复进 tools 组（真实故障）。
    const target = resolveGroupForSession(st, path, summaryCwd, cfg.sessionGroupMemory);
    let groupId: string;
    let nextGroups = st.groups;
    if (target) {
      groupId = target.id;
    } else if (summaryCwd) {
      const added = addGroup(st, summaryCwd);
      groupId = added.group.id;
      nextGroups = added.state.groups;
    } else {
      // 连 cwd 都没有（极老会话）：退回激活组
      groupId = st.activeGroupId ?? st.groups[0]?.id ?? "";
      if (!groupId) throw new Error("没有可用分组");
    }
    if (groupId !== st.activeGroupId) {
      await get().saveConfig({
        ...cfg,
        groups: nextGroups,
        activeGroupId: groupId,
        openSessions: st.openSessions,
      });
    } else if (nextGroups !== st.groups) {
      // 同组但自动建了组（理论少见）：只保存 groups
      await get().saveConfig({ ...cfg, groups: nextGroups, openSessions: st.openSessions });
    }
    await get().switchSession(path, name ?? undefined);
    // 登记到目标组（switchSession 后 registerSessionFile 默认登记激活组——切组后激活组即目标组；
    // 但同组恢复时不经过切组，显式指定保证语义）
    await get().registerSessionFile(path, groupId);
    set({ historyView: false });
  },

  async registerCurrentSession() {
    const file = get().sessionFile ?? (await agentClient.state().catch(() => null))?.sessionFile;
    if (file) await get().registerSessionFile(file);
  },

  async registerSessionFile(file, groupId) {
    try {
      const cfg = await configClient.get();
      const st = ensureGroups(
        { groups: cfg.groups, activeGroupId: cfg.activeGroupId, openSessions: cfg.openSessions },
        cfg.cwd,
      );
      const group = groupId ? st.groups.find((g) => g.id === groupId) : st.groups.find((g) => g.id === st.activeGroupId);
      if (!group) return;
      if ((st.openSessions[group.id] ?? []).includes(file)) return;
      const next = openSession(st, group.id, file);
      await get().saveConfig({
        ...cfg,
        groups: next.groups,
        activeGroupId: next.activeGroupId,
        openSessions: next.openSessions,
        // 归属记忆（REQ-408）：关掉再恢复要回到这个组，而不是按 cwd 猜
        sessionGroupMemory: rememberSessionGroup(cfg.sessionGroupMemory, file, group.id),
        // 新建即激活（DSH-REQ-475）：新建的会话成为该分组「上次激活」，切走再切回能回到它
        groupLastSession: rememberGroupLastSession(cfg.groupLastSession, group.id, file),
      });
    } catch {
      // 登记失败不影响当前对话；下次新建/切换会再登记。
    }
  },

  async reloadConfig() {
    set({ config: await configClient.get() });
  },

  async saveConfig(cfg) {
    await configClient.set(cfg);
    set({ config: cfg });
    // 保存已经生效。改 cwd / extensions 会让主进程重启 Agent，重启期间取状态会抛
    // 「Agent 子进程已停止」——这里绝不能让它冒泡：否则调用方（切分组、关会话）
    // 看起来失败且会把旧 config 写回去。恢复现场交给 reset → restoreAfterRestart。
    try {
      set(hydrate(await agentClient.state()));
    } catch {
      // Agent 正在重启，等它起来后由 onReset 恢复。
    }
  },

  async setModel(provider, modelId, persist = false) {
    await agentClient.setModel(provider, modelId, persist);
    const state = await agentClient.state();
    // 换模型会改可选档位，pi 也会把超能力的思考等级夹下来（DSK-REQ-487），所以一并刷新。
    set({
      model: state.model,
      defaultModel: state.defaultModel,
      thinkingLevel: state.thinkingLevel,
      thinkingLevels: state.thinkingLevels,
    });
  },

  async setThinkingLevel(level) {
    // 以 pi 夹取后的生效值为准：模型上限低于用户点的档位时它会降档，界面不能乐观写入。
    const applied = await agentClient.setThinkingLevel(level);
    set({ thinkingLevel: applied.level, thinkingLevels: applied.levels });
  },
}));

/**
 * 对话代次（REQ-445）：每来一次「新发送 / 切换 / fork 展开」就 +1。
 * 在途的 `refreshSession()` 结果如果代次已经变了就丢弃——state() 在缓存冷的时候要几秒，
 * 这段时间用户完全可能已经发出新消息，套旧快照会把刚上屏的消息刷掉（2026-12-03 复现）。
 */
let chatEpoch = 0;

/**
 * fork 视图展开期间，把主会话「落地」类事件攒进 mainSnapshot（REQ-445）。
 * 只接消息/运行态：流式 delta 不接（收起后主会话的后续增量会照常送到对话区，
 * 这里攒的只是「收起那一刻主会话已经产生了什么」）。
 */
function noteMainSnapshotEvent(event: AgentEvent): void {
  if (event.type !== "messageCommitted" && event.type !== "runStarted" && event.type !== "runSettled") return;
  useAgentStore.setState((s) => {
    if (!s.mainSnapshot) return {};
    if (event.type === "messageCommitted") {
      return {
        mainSnapshot: { ...s.mainSnapshot, messages: [...(s.mainSnapshot.messages ?? []), event.message] },
      };
    }
    return {
      mainSnapshot: {
        ...s.mainSnapshot,
        running: event.type === "runStarted",
        ...(event.type === "runSettled" ? { live: [] } : {}),
      },
    };
  });
}

/** fork 视图展开前的占位 info（真值由宿主返回）。 */
const EMPTY_FORK_INFO: ForkSessionInfo = {
  sessionFile: "",
  sessionId: "",
  sourceSessionFile: null,
  sourceSessionId: null,
  createdAtMs: 0,
};

/**
 * 主会话对话现场快照（REQ-445）：展开 fork 前存下来，收起时整块放回去。
 * 只拷「对话区跟着会话走」的字段；分组/配置/视图开关不属于现场。
 */
function chatSnapshot(s: AgentStore): Partial<AgentStore> {
  return {
    sessionId: s.sessionId,
    sessionFile: s.sessionFile,
    sessionName: s.sessionName,
    cwd: s.cwd,
    model: s.model,
    defaultModel: s.defaultModel,
    thinkingLevel: s.thinkingLevel,
    thinkingLevels: s.thinkingLevels,
    messages: s.messages,
    olderMessages: s.olderMessages,
    hasOlder: s.hasOlder,
    loadingOlder: s.loadingOlder,
    running: s.running,
    compacting: s.compacting,
    live: s.live,
    toolExec: s.toolExec,
    extensionUi: s.extensionUi,
    uiDeferredId: s.uiDeferredId,
    stats: s.stats,
    lastUsage: s.lastUsage,
    boundRequirements: s.boundRequirements,
    boundRequirementsFor: s.boundRequirementsFor,
    lastUserImages: s.lastUserImages,
  };
}

function hydrate(state: SessionState): Partial<AgentStore> {
  // 切会话：丢弃旧会话的未应用 delta（防串流重影，REQ-365 同款缓冲）。
  resetLiveBuffer();
  // 权威名字入本地缓存（REQ-352）：pi 的 sessionName 来自全量解析，比扫描的头尾 64KB
  // 更全（名字行在文件中部时扫描会漏）。访问过的会话名字永久缓存，行上不再退化成编号。
  if (state.sessionFile && state.sessionName) {
    rememberSessionNames([{ path: state.sessionFile, name: state.sessionName }]);
  }
  return {
    sessionId: state.sessionId,
    sessionFile: state.sessionFile,
    sessionName: state.sessionName,
    // 会话级指标必须跟着会话走（REQ-453）：stats 是「当前会话」的上下文占用/吞吐快照，
    // 之前没在这里清，切到别的会话后输入框仍显示上一个会话的百分比（用户实测 25% 串到新会话），
    // 而且 refreshStats 只在 bootstrap/runSettled 调，所以会一直错到新会话跑完一轮。
    stats: null,
    lastUsage: null,
    cwd: state.cwd,
    model: state.model,
    defaultModel: state.defaultModel,
    thinkingLevel: state.thinkingLevel,
    thinkingLevels: state.thinkingLevels,
    messages: state.messages,
    // 会话切换/刷新后翻页状态重置（REQ-346）：新页从 state 带来的最近一页重新算。
    olderMessages: [],
    hasOlder: state.messagesTotal > state.messages.length,
    loadingOlder: false,
    running: state.isStreaming,
    compacting: state.isCompacting,
    live: [],
    // 工具执行快照（REQ-350）：state 带回 running + 近期完成项，切会话后卡片才有转圈/时长，
    // 否则全部退化成 pending——绿点说在跑、对话里看不出谁在跑。
    toolExec: Object.fromEntries(
      (state.toolExecs ?? []).map((e) => [
        e.toolCallId,
        {
          toolCallId: e.toolCallId,
          toolName: e.toolName,
          args: e.args,
          phase: e.phase,
          output: e.output ?? "",
          startedAt: e.startedAt,
          ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
        } satisfies ToolExecution,
      ]),
    ),
    // 对话框跟着会话走：切回有待答对话框（如后台会话的权限确认）时重现，否则清空。
    // REQ-422：切回来就把「稍后回答」的暂缓清掉 —— 用户是主动回到这个会话来作答的。
    extensionUi: state.pendingUi ?? null,
    uiDeferredId: null,
  };
}

/** 拼接：找到已有块则追加 delta，否则新建。 */
function growText(live: LiveBlock[], contentIndex: number, delta: string): string {
  const found = live.find((b) => b.contentIndex === contentIndex);
  return (found?.text ?? "") + delta;
}

/** toolCall 没有可靠的 contentIndex 时，排在所有已知块之后。 */
function nextToolIndex(live: LiveBlock[]): number {
  const max = live.reduce((m, b) => Math.max(m, b.contentIndex), -1);
  return max + 1;
}

/** 扩展产出的界面提示（notice）在会话重置后仍保留这么久。 */
const NOTICE_KEEP_MS = 15_000;

function notice(text: string, level: "error" | "info" = "info"): ChatMessage {
  return { role: "notice", text, timestamp: Date.now(), ...(level === "error" ? { level } : {}) };
}

function userMessage(text: string, timestamp: number, images = 0): ChatMessage {
  return { role: "user", text, images, timestamp };
}

/**
 * 这条斜杠输入是不是「扩展命令」——与 pi 侧 prompt() 的判定同源：只有扩展命令会被
 * 直接执行、不跑模型。命令列表取不到时按普通输入处理（宁多跑一次，不吞用户输入）。
 */
async function isExtensionCommandInput(trimmed: string): Promise<boolean> {
  const token = trimmed.slice(1).split(/\s+/, 1)[0] ?? "";
  if (!token) return false;
  const commands = await cachedCommands();
  return commands.some((command) => command.name === token && command.source === "extension");
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 供组件读取：committed 消息里的 toolCall 块 → 对应执行结果。 */
export function findToolExec(
  toolExec: Record<string, ToolExecution>,
  toolCallId: string,
): ToolExecution | undefined {
  return toolExec[toolCallId];
}

/** 把 live 块转成渲染用的 ContentBlock，复用同一套渲染组件。 */
export function liveToBlocks(live: LiveBlock[]): ContentBlock[] {
  return live.map((b) => {
    if (b.kind === "text") return { type: "text", text: b.text } as ContentBlock;
    if (b.kind === "thinking") return { type: "thinking", thinking: b.text } as ContentBlock;
    return {
      type: "toolCall",
      toolCallId: b.toolCallId ?? "",
      toolName: b.toolName ?? "",
      args: b.args ?? null,
    } as ContentBlock;
  });
}
