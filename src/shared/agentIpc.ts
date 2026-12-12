import type {
  AgentEvent,
  ApprovalQueueItem,
  BackgroundSessionResult,
  PromptSessionResult,
  SuperAgentConfig,
  SuperScheduleItem,
  EarlierMessagesResult,
  ExtensionUiResponse,
  ForkSessionInfo,
  ModelInfo,
  NewSessionResult,
  PromptOutcome,
  SessionState,
  SessionStats,
  SessionSummary,
  WireImage,
  CompactStartAck,
  SlashCommand,
} from "./protocol";

/**
 * 主进程 ↔ Agent 子进程（utilityProcess）的消息契约。
 * 用 utilityProcess 的结构化消息通道，不走 JSONL。
 */

export interface AgentInitOptions {
  cwd: string;
  persistSession: boolean;
  extensions: boolean;
  /** 会话常驻池大小（REQ-346）：最近用过的会话各持一个运行时，池内切换瞬时。 */
  sessionPoolSize: number;
  /** 热池名额（DSH-REQ-483）：排名前 N 免闲置挂起；0 = 关闭。宿主会夹到 ≤ sessionPoolSize。 */
  sessionHotPoolSize: number;
  /** 闲置挂起毫秒数：超过就释放池内会话的运行时（0 = 不挂起）。 */
  sessionIdleSuspendMs: number;
  /** 各分组默认会话（openSessions[0]）豁免闲置挂起（REQ-352 软驻留）。 */
  sessionIdleExemptFiles?: string[];
  /**
   * 分组级 super agent 映射（REQ-443）：groupId → 会话文件路径。
   * 宿主靠它判断「这个会话是不是 super agent」，从而决定是否给它的运行时注入跨会话工具。
   */
  superAgents?: Record<string, string>;
  /** super agent 运行参数（REQ-443 P2）：巡检开关/间隔、派活并发上限。 */
  superAgent?: SuperAgentConfig;
  /** 编排者的定时任务（REQ-443 P3）：groupId → 原始列表（宿主启动时清洗）。 */
  superSchedules?: Record<string, unknown[]>;
  /**
   * 用户在设置页配置的 Agent Panel 地址（DSH-REQ-480，没配则不带）。只在本机子进程启动时用来注入
   * `AGENT_PANEL_URL`（环境里已有则不覆盖）——pi 扩展（子 agent 申诉入队）靠它找 hub。宿主不读。
   */
  panelUrl?: string;
}

export type LogLevel = "info" | "warn" | "error";

/** 主进程 → 子进程。`id` 用于把回复与请求对上。 */
export type AgentRequest =
  | { id: number; cmd: "init"; options: AgentInitOptions }
  | { id: number; cmd: "state" }
  /**
   * `target`（REQ-445）：缺省 = 当前会话；`fork` = 推到 fork 旁路会话（主会话照常跑，互不影响）。
   */
  | { id: number; cmd: "prompt"; text: string; streamingBehavior?: "steer" | "followUp"; images?: WireImage[]; target?: "fork" }
  | { id: number; cmd: "promptSuper"; text: string; images?: WireImage[]; groupPath: string }
  /**
   * 向指定会话派一条消息（DSK-REQ-504 飞书桥）：目标**不是**界面当前会话。
   * 复用编排者派活语义（ensureSiblingRuntime + 单飞队列）：受理即回，目标在跑则 followUp 排队；
   * 卡在授权/提问时直接报错，由调用方（桥）回文本告诉飞书侧。`source` 传 "feishu" 时做来源标记
   * （界面显示「飞书消息」而不是冒充用户自己说的话）。
   */
  | { id: number; cmd: "promptSession"; sessionFile: string; text: string; source?: "feishu" }
  /**
   * 后台新建会话（DSK-REQ-504 飞书桥）：会话入池、绑扩展，但**不**接成界面当前会话，
   * 也不广播 siblingSessionCreated（侧栏登记留 P2）。调用方负责持久化 chatId → sessionFile。
   */
  | { id: number; cmd: "createBackgroundSession"; cwd?: string; name?: string }
  /**
   * 同步「桥关注的后台会话」清单（DSK-REQ-504 飞书桥）：清单内的池内会话事件也转发给主进程
   *（默认只转发当前会话）。照 setSuperAgents 范式热推，启动与映射变化后由主进程下发。
   */
  | { id: number; cmd: "setWatchedSessions"; files: string[] }
  | { id: number; cmd: "abort"; target?: "fork" }
  /** Fork 旁路会话（REQ-445）：创建 / 同步到最新位置 / 收起 / 取状态。 */
  | { id: number; cmd: "forkCreate" }
  | { id: number; cmd: "forkSync" }
  | { id: number; cmd: "forkClose" }
  | { id: number; cmd: "forkState" }
  /**
   * 新建会话。`cwd` 显式指定新会话的工作目录（= 所属分组路径，REQ-409）。
   * 不传则沿用当前 runtime 的 cwd（老行为，仅测试/兼容用）。
   */
  | { id: number; cmd: "newSession"; cwd?: string }
  | { id: number; cmd: "switchSession"; sessionPath: string }
  | { id: number; cmd: "sessions" }
  /** 跨所有工作目录的会话（历史会话用：历史不绑定 cwd）。 */
  | { id: number; cmd: "sessionsAll"; cwds: string[] }
  | { id: number; cmd: "commands" }
  /**
   * pi 内置命令 `/reload` 的桌面实现（REQ-458）：重载扩展、skill、prompt 模板与上下文文件。
   * pi 只把这条命令做在 TUI 里，SDK 的 prompt() 不认识，所以桌面端单开一条通道。
   */
  | { id: number; cmd: "reload" }
  /**
   * pi 内置命令 `/compact` 的桌面实现（REQ-458 同族）：手动压缩当前会话上下文。
   * 同样只做在 TUI 里；SDK 的 `session.compact()` 是它的官方入口（会先中止当前运行）。
   */
  | { id: number; cmd: "compact"; customInstructions?: string }
  | { id: number; cmd: "models" }
  | { id: number; cmd: "stats" }
  | { id: number; cmd: "setModel"; provider: string; modelId: string; persist?: boolean }
  | { id: number; cmd: "setThinkingLevel"; level: string }
  | { id: number; cmd: "setPoolConfig"; poolSize: number; hotPoolSize: number; idleSuspendMs: number; idleExemptFiles: string[] }
  /** 同步 super agent 映射（REQ-443）：配置变更或新建 super agent 后由主进程下发。 */
  | { id: number; cmd: "setSuperAgents"; superAgents: Record<string, string> }
  /** 同步 super agent 运行参数（REQ-443 P2）：巡检定时器与派活并发上限即时生效。 */
  | { id: number; cmd: "setSuperConfig"; superAgent: SuperAgentConfig }
  /** 同步编排者定时任务（REQ-443 P3）：主进程下发（启动时），宿主清洗后进内存。 */
  | { id: number; cmd: "setSuperSchedules"; superSchedules: Record<string, SuperScheduleItem[]> }
  /** 分组状态摘要（REQ-443 P2）：右侧「分组状态」卡片用，纯查询不触发模型。 */
  | { id: number; cmd: "superGroupStatus"; cwd: string }
  /**
   * 在分组内建 super agent 会话（REQ-443）：宿主以该目录新建会话，并为它的 runtime 注入
   * 跨会话工具；返回新会话文件，调用方负责持久化 groupId → sessionFile 映射。
   */
  | { id: number; cmd: "newSuperAgent"; cwd: string }
  | { id: number; cmd: "earlierMessages"; fromEnd: number; count: number }
  | { id: number; cmd: "userMessages" }
  | { id: number; cmd: "navigateToMessage"; entryId: string }
  | { id: number; cmd: "extensionUiResponse"; response: ExtensionUiResponse }
  /**
   * 审批队列裁决回写（DSH-REQ-480）：替用户作答某个会话里还挂着的对话框。
   * 与 extensionUiResponse 同类（对正在等的对话框作答），必须绕过串行队列立即处理。
   */
  | { id: number; cmd: "answerDialog"; sessionFile: string; dialogId: string; choice: string }
  | { id: number; cmd: "shutdown" };

/** 各命令成功时的返回类型。 */
export interface AgentReplies {
  init: null;
  state: SessionState;
  prompt: PromptOutcome;
  abort: null;
  forkCreate: ForkSessionInfo;
  forkSync: ForkSessionInfo;
  forkClose: null;
  forkState: SessionState;
  newSession: NewSessionResult;
  switchSession: null;
  sessions: SessionSummary[];
  commands: SlashCommand[];
  /** 重载后刷新过的命令表（扩展/skill/模板可能变了）。 */
  reload: SlashCommand[];
  /** 手动压缩的结果摘要（完整摘要已进会话流）。 */
  compact: CompactStartAck;
  models: ModelInfo[];
  stats: SessionStats;
  setModel: null;
  /** 设置思考等级：返回 pi 夹取后的生效值与当前模型的可选档位（DSK-REQ-487）。 */
  setThinkingLevel: { level: string; levels: string[] };
  setPoolConfig: null;
  setSuperAgents: null;
  setSuperConfig: null;
  setSuperSchedules: null;
  superGroupStatus: import("./protocol").SuperGroupStatus;
  newSuperAgent: NewSessionResult;
  /** 指定会话派活（DSK-REQ-504）：受理结果 + 会话 id（桥用它把事件关联回 chatId）。 */
  promptSession: PromptSessionResult;
  createBackgroundSession: BackgroundSessionResult;
  setWatchedSessions: null;
  earlierMessages: EarlierMessagesResult;
  userMessages: { entryId: string; text: string }[];
  navigateToMessage: { editorText: string | null };
  extensionUiResponse: null;
  /** 宿主代答对话框的结果：对话框不在了 / 会话不匹配 / 选项不合法时 ok:false + 可展示原因。 */
  answerDialog: { ok: boolean; error?: string };
  shutdown: null;
}

/** 子进程 → 主进程。 */
export type AgentToMain =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; error: string }
  | { kind: "event"; event: AgentEvent }
  | { kind: "log"; level: LogLevel; message: string }
  /** 编排者定时任务变化（REQ-443 P3）：宿主是调度者，主进程只负责持久化到 config。 */
  | { kind: "superSchedulesChanged"; superSchedules: Record<string, SuperScheduleItem[]> }
  /**
   * 审批队列入队（DSH-REQ-480）：宿主把一件要用户裁决的事交给主进程，由主进程 POST 到 hub
   * （id 为空串，由 hub 生成）。入队失败只记日志，不影响发起方。
   */
  | { kind: "approvalQueueItem"; item: ApprovalQueueItem }
  /**
   * 直答自动完结（DSK-REQ-491）：用户已在会话里直接答了这个入过队的对话框，请主进程去
   * hub 查同来源的 pending 项并落裁决（decidedBy=会话内直答）。找不到就静默跳过——
   * 入队失败/不存在都没关系，对话框本身已经答完，不回压给宿主。
   */
  | { kind: "approvalAutoDecide"; sessionFile: string; dialogId: string; choice: string }
  /**
   * 取消自动撤回（DSK-REQ-502）：用户关闭/取消了已入队的对话框，队列里那条 pending 项
   * 不该再等人答。请主进程去 hub 查同来源的 pending 项并 withdraw（原因=会话内已取消）。
   * 找不到就静默跳过——同 approvalAutoDecide，不回压给宿主。
   */
  | { kind: "approvalAutoWithdraw"; sessionFile: string; dialogId: string; reason: string };

export type AgentStatus = "ready" | "restarting" | "crashed";
