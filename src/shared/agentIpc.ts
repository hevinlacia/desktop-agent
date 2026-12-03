import type {
  AgentEvent,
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
  /** 闲置挂起毫秒数：超过就释放池内会话的运行时（0 = 不挂起）。 */
  sessionIdleSuspendMs: number;
  /** 各分组默认会话（openSessions[0]）豁免闲置挂起（REQ-352 软驻留）。 */
  sessionIdleExemptFiles?: string[];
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
  | { id: number; cmd: "models" }
  | { id: number; cmd: "stats" }
  | { id: number; cmd: "setModel"; provider: string; modelId: string; persist?: boolean }
  | { id: number; cmd: "setThinkingLevel"; level: string }
  | { id: number; cmd: "setPoolConfig"; poolSize: number; idleSuspendMs: number; idleExemptFiles: string[] }
  | { id: number; cmd: "earlierMessages"; fromEnd: number; count: number }
  | { id: number; cmd: "userMessages" }
  | { id: number; cmd: "navigateToMessage"; entryId: string }
  | { id: number; cmd: "extensionUiResponse"; response: ExtensionUiResponse }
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
  models: ModelInfo[];
  stats: SessionStats;
  setModel: null;
  setThinkingLevel: null;
  setPoolConfig: null;
  earlierMessages: EarlierMessagesResult;
  userMessages: { entryId: string; text: string }[];
  navigateToMessage: { editorText: string | null };
  extensionUiResponse: null;
  shutdown: null;
}

/** 子进程 → 主进程。 */
export type AgentToMain =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; error: string }
  | { kind: "event"; event: AgentEvent }
  | { kind: "log"; level: LogLevel; message: string };

export type AgentStatus = "ready" | "restarting" | "crashed";
