/**
 * 三个进程共享的唯一契约：主进程、Agent 子进程、渲染进程都从这里取类型。
 * 改这里必须同时检查产出方 `src/agent/mapping.ts` 与消费方
 * `src/renderer/stores/useAgentStore.ts`。
 */

/** Agent 事件。所有事件都带 `sessionId`，前端据此丢弃切会话后的迟到事件。 */
export type AgentEvent =
  | { type: "runStarted"; sessionId: string }
  | { type: "runSettled"; sessionId: string; aborted: boolean }
  | { type: "turnStarted"; sessionId: string }
  | { type: "textDelta"; sessionId: string; contentIndex: number; delta: string }
  | { type: "thinkingDelta"; sessionId: string; contentIndex: number; delta: string }
  /** 权威块内容，用于校正流式拼接结果（覆盖而非追加）。 */
  | { type: "blockEnd"; sessionId: string; contentIndex: number; block: ContentBlock }
  | { type: "sessionsIndexReady"; sessionId: string }
  | { type: "toolCallStart"; sessionId: string; toolCallId: string; toolName: string }
  | { type: "toolCallEnd"; sessionId: string; toolCallId: string; args: unknown }
  | {
      type: "toolExecStart";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      args: unknown;
      /** 执行开始的时间戳（REQ-350）：切会话回来后据此显示流逝时间。 */
      startedAt: number;
    }
  | {
      type: "toolExecEnd";
      sessionId: string;
      toolCallId: string;
      isError: boolean;
      durationMs?: number;
      content: string;
    }
  | { type: "usage"; sessionId: string; usage: Usage }
  | { type: "messageCommitted"; sessionId: string; message: ChatMessage }
  | { type: "sessionInfo"; sessionId: string; name?: string; sessionFile?: string }
  /**
   * 会话被替掉（新建 / 切换）。扩展自己发起的切换不经过渲染进程，渲染层必须靠这条
   * 事件跟上，否则新会话的事件会被当成「过期会话」全部丢掉（界面看起来死掉）。
   * 这条事件必须在 sessionId 过滤之前处理。
   */
  | { type: "sessionReplaced"; sessionId: string; previousSessionId: string | null }
  | {
      type: "compaction";
      sessionId: string;
      phase: "start" | "end";
      reason?: string;
      /** 压缩成功时带回（pi TUI 同款）：摘要文本与压缩前 token 数，end 且无摘要时不带。 */
      summary?: string;
      tokensBefore?: number;
      /** 压缩后估算 token 数（DSK-REQ-505）：compact 异步化后完成数字只能由事件带回，pi 不保证有。 */
      tokensAfter?: number;
    }
  | { type: "error"; sessionId: string; message: string }
  /** 需要用户在 UI 上作答的扩展对话框（权限确认等）。 */
  | { type: "extensionUi"; sessionId: string; request: ExtensionUiRequest }
  /**
   * super agent 的注入消息已认领（REQ-443 P2）：给**正在看的会话**补来源标识。
   * 注入发生在目标会话里，若目标正好是当前会话，消息会经 messageCommitted 先上屏（没有 source），
   * 这条事件负责把它标成「编排者派发 / 定时巡检 / 定时任务」，不用等下次 hydrate。
   */
  | {
      type: "injectionMarked";
      sessionId: string;
      text: string;
      timestamp: number;
      source: "super" | "patrol" | "schedule" | "feishu";
    }
  /**
   * super agent 在分组里新建了一个普通会话（REQ-443 P1）：让侧栏把它登记进分组的打开清单，
   * 用户点开就能接手。`sessionId` 是发起的 super 会话（保证不被会话过滤丢掉）。
   */
  | {
      type: "siblingSessionCreated";
      sessionId: string;
      createdSessionId: string;
      sessionFile: string;
      cwd: string;
      name?: string | null;
    }
  /**
   * 池内任意会话的运行状态变化（REQ-346 修复轮四）：后台会话的事件不转发，
   * 只广播轻量状态，侧栏用它画运行中/申请权限的圆点。在 sessionId 过滤之前处理。
   */
  | {
      type: "sessionStatus";
      sessionId: string;
      sessionFile: string | null;
      running: boolean;
      waitingPermission: boolean;
      /**
       * 待答对话框的类型（REQ-422）：`permission` = 危险操作确认（confirm），
       * `question` = 向用户提问（select/input/editor，含 ask_user）。侧栏据此用不同颜色标记，
       * 用户一眼能看出「哪个会话在等我回答问题」。
       */
      pendingKind?: "question" | "permission" | null;
    };

/**
 * 对联合类型逐分支 Omit。直接 `Omit<联合, K>` 会把各分支揉成一个对象、丢掉判别字段。
 * 不导出：外面只用下面两个结果类型。
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends T ? Omit<T, K> : never;

/** 事件体：子进程补上 `sessionId` 再发出。 */
export type AgentEventBody = DistributiveOmit<AgentEvent, "sessionId">;

/** 扩展 UI 请求体：宿主补上 `id`（用来把作答回配给发起的扩展调用）。 */
export type ExtensionUiRequestBody = DistributiveOmit<ExtensionUiRequest, "id">;

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "toolCall"; toolCallId: string; toolName: string; args: unknown };

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens: number;
  costTotal: number;
}

/** 线上传输的图片附件（base64 无 data: 前缀；host 侧转成 pi 的 ImageContent）。 */
export interface WireImage {
  data: string;
  mimeType: string;
}

/** 会话消息（已归一，前端直接渲染）。 */
export type ChatMessage =
  | {
      role: "user";
      text: string;
      images: number;
      timestamp: number;
      /**
       * 这条用户消息是谁写的（REQ-443）：`user` = 用户自己，`super` = 分组 super agent（编排者）派发的指令，
       * `patrol` = 定时巡检（应用自己发起），`schedule` = 定时任务到点（应用自己发起），
       * `feishu` = 飞书桥转发（DSK-REQ-504 P2）。
       * 缺失视为 `user`（历史消息、普通会话都没有这个字段）。
       */
      source?: "user" | "super" | "patrol" | "schedule" | "feishu";
    }
  | {
      role: "assistant";
      blocks: ContentBlock[];
      timestamp: number;
      stopReason?: string;
      errorMessage?: string;
      usage?: Usage;
    }
  | {
      role: "tool";
      toolCallId: string;
      toolName: string;
      content: string;
      isError: boolean;
      timestamp: number;
    }
  | { role: "system"; text: string; timestamp: number }
  | { role: "notice"; text: string; timestamp: number; level?: "info" | "error" };

export type ExtensionUiRequest =
  /**
   * `customLabel`（REQ-412）：宿主把「自定义回答」那一项从 options 里摘出来，改由渲染层
   * 用内联输入框承载（一步作答）。不设 = 普通选择器。扩展侧只认约定文案，宿主负责翻译。
   */
  | {
      kind: "select";
      id: string;
      title: string;
      options: string[];
      timeout?: number;
      customLabel?: string;
    }
  /**
   * 批量提问（DSK-REQ-495）：ask_user 扩展把 background+questions 打包进 select 的 title
   * （marker JSON），宿主解包成 batch 对话框交给渲染层分页弹窗（上背景 / 下逐题作答）。
   * `message` = background + 逐题清单的纯文本（审批队列/审计展示用）。
   */
  | {
      kind: "batch";
      id: string;
      title: string;
      message: string;
      background?: string;
      questions: Array<{
        question: string;
        options: string[];
        allowCustom?: boolean;
        allowSkip?: boolean;
      }>;
    }
  | { kind: "confirm"; id: string; title: string; message: string; timeout?: number }
  | { kind: "input"; id: string; title: string; placeholder?: string }
  | { kind: "editor"; id: string; title: string; prefill?: string }
  | { kind: "notify"; id: string; message: string; level: "info" | "warning" | "error" };

export type ExtensionUiResponse =
  | { kind: "select"; id: string; value: string }
  /** batch 的 value = JSON 字符串 {answers:[{question,answer}]}（渲染层弹窗整包提交）。 */
  | { kind: "batch"; id: string; value: string }
  | { kind: "confirm"; id: string; confirmed: boolean }
  | { kind: "input"; id: string; value: string }
  | { kind: "editor"; id: string; value: string }
  | { kind: "cancelled"; id: string };

/** `agent_state` 返回的会话快照。 */
export interface SessionState {
  sessionId: string | null;
  sessionFile: string | null;
  sessionName: string | null;
  cwd: string;
  model: ModelInfo | null;
  /** pi settings 里的全局默认模型（新会话的起始模型）；未设置时为 null。左上角选择器展示/切换的就是它。 */
  defaultModel: ModelInfo | null;
  thinkingLevel: string;
  /**
   * 当前模型可选的思考等级（pi 的 getAvailableThinkingLevels，按从低到高排列）。
   * 模型不支持思考时只有 `off` 一档——界面据此隐藏思考等级入口（DSK-REQ-487）。
   */
  thinkingLevels: string[];
  isStreaming: boolean;
  isCompacting: boolean;
  messages: ChatMessage[];
  /**
   * 会话里实际的消息总数（REQ-346）：`messages` 只带最近一页（首屏渲染不冻结），
   * 更早的用 `agent_earlier_messages` 按页拉。
   */
  messagesTotal: number;
  /** 当前会话有待答的扩展对话框（权限确认等）：切换回来时重新弹出，不丢。 */
  pendingUi: ExtensionUiRequest | null;
  /**
   * 当前会话的工具执行快照（REQ-350）：running 的 + 近期完成的（带 durationMs）。
   * 没有它，切进一个正在运行的会话后所有工具卡片都退化为 pending，绿点说在跑、对话里看不出谁在跑。
   */
  toolExecs: ToolExecSnapshot[];
}

/**
 * Fork 旁路会话（REQ-445）：从当前会话 fork 出来的「提问用」会话。
 *
 * 为什么不是一个普通会话：它必须和主会话**并行运行**（主会话在跑长任务时也能提问），
 * 所以宿主给它一个独立 runtime（不能走 `runtime.fork()`，那会替换并销毁主会话对象）。
 * 它不出现在侧栏/历史里；收起只是把视图收起来，运行时与问答都保留。
 */
export interface ForkSessionInfo {
  /** fork 出来的会话文件（独立 jsonl，parentSession 指向主会话）。 */
  sessionFile: string;
  sessionId: string;
  /** fork 来源（主会话）标识，展示用。 */
  sourceSessionFile: string | null;
  sourceSessionId: string | null;
  createdAtMs: number;
}

/** 工具执行的会话侧快照（REQ-350）：host 维护，随 state 下发，渲染层据此重建 toolExec 表。 */
/** 会话名字索引行：worker 里 pi SessionManager.list 的权威结果（REQ-352）。 */
export interface SessionIndexRow {
  path: string;
  id: string;
  name: string;
  cwd: string;
  modifiedMs: number;
  messageCount: number;
}

export interface ToolExecSnapshot {
  toolCallId: string;
  toolName: string;
  args: unknown;
  phase: "running" | "done" | "error";
  startedAt: number;
  /** 仅 done/error：pi 回传的真实执行时长。 */
  durationMs?: number;
  /** 仅 done/error：截断后的结果文本（展开卡片可见，快照里只留最近一段）。 */
  output?: string;
}

/** `agent_earlier_messages` 的返回：从尾部往前数的第 `fromEnd + 1` 页更早的消息。 */
export interface EarlierMessagesResult {
  messages: ChatMessage[];
  /** 再往前还有没有。 */
  hasMore: boolean;
  /** 会话消息总数（校对用）。 */
  total: number;
}

/**
 * `agent_new_session` 的返回（REQ-344 ②）：新会话的文件路径。
 * 会话被扩展取消时会直接报错而不是返回；这里一般不为 null，保留兜底。
 */
export interface NewSessionResult {
  sessionFile: string | null;
}

export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  contextWindow: number;
  reasoning: boolean;
}

export interface SessionStats {
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  totalMessages: number;
  tokens: Usage;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

/** 会话列表里的一项。列表按工作目录分组，来自 pi 的会话目录。 */
export interface SessionSummary {
  path: string;
  sessionId: string;
  /** 会话自己的 cwd（jsonl header 记录）；历史会话按激活分组 path 前缀过滤用（REQ-368）。 */
  cwd: string;
  name: string | null;
  modifiedMs: number;
  sizeBytes: number;
  messageCount: number;
}

/** `agent_send` 的受理结果：立即开跑 / 排队（steer、followUp）/ 被扩展命令直接处理。 */
export type PromptOutcome = "started" | "queued" | "handled";

/** 后台新建会话的结果（DSK-REQ-504 飞书桥）：会话入池但**不**接成界面当前会话。 */
export interface BackgroundSessionResult {
  sessionId: string;
  sessionFile: string;
  cwd: string;
}

/** 向指定会话派一条消息的结果（DSK-REQ-504 飞书桥）：受理结果 + 会话 id（事件关联用）。 */
export interface PromptSessionResult {
  accepted: PromptOutcome;
  sessionId: string | null;
  sessionFile: string;
}

/**
 * 手动压缩（`/compact`）的受理结果（DSK-REQ-505）：命令立即返回，压缩在后台跑。
 * 压缩含一次 LLM 摘要调用（大会话分钟级），绝不能占着子进程的串行命令队列——
 * 否则 compact 期间 switchSession/state 全部排队，界面卡在「会话恢复中」。
 * 进度与结果走既有事件通道：compaction_start/end 经 mapping 进渲染层，
 * 摘要与 token 数字由 compaction_end 事件带回。
 */
export interface CompactStartAck {
  /** 固定 true：受理即回，压缩结果不在这条应答里。 */
  started: true;
}

/**
 * 斜杠命令联想的一项，与 pi 自带 RPC 模式的 get_commands 同源：
 * 扩展注册的命令、prompt 模板、skill（名字带 `skill:` 前缀）。
 * 联想只负责把命令名补进输入框；回车提交仍走普通 prompt()，由 pi 自己识别并执行 / 展开。
 *
 * `builtin` 是例外：pi 的内置命令（`/reload` 等）只做在 TUI 交互模式里、SDK 的 prompt()
 * 根本不认识，桌面端自己实现（见 REQ-458 与 `shared/desktopCommands.ts`）。
 */
export interface SlashCommand {
  name: string;
  description: string;
  source: "extension" | "prompt" | "skill" | "builtin";
  /** 参数提示，例如 `<provider:model>`；没有就不带。 */
  argumentHint?: string;
}

/** 当前 Agent 连接形态。 */
export interface LinkInfo {
  mode: "local" | "remote";
  /** 远程模式下的对端地址。 */
  host?: string;
  port?: number;
  /** 本机是否开启 serve（被远程接管）。 */
  serving: boolean;
  /** serve 监听地址（serving 为 true 时）。 */
  serveHost?: string;
  servePort?: number;
}

/** 本机 serve 设置。host 默认只听回环，要对端可达需显式填 Tailscale IP 或 0.0.0.0。 */
export interface ServeConfig {
  enabled: boolean;
  host: string;
  port: number;
  /** 共享密钥；为空时 serve 拒绝启动（不生成默认值，避免误开）。 */
  token: string;
}

/** 远程连接目标。 */
export interface RemoteConfig {
  host: string;
  port: number;
  token: string;
}

/**
 * 飞书桥（DSK-REQ-504）：飞书私聊/群 @ 机器人 → 驱动本机会话，回复回发飞书。
 * 安全默认全部收紧：开关默认关、白名单默认空（不配 = 拒绝一切）。
 * appSecret 刻意不入配置：运行时从 hub agent_credentials 读（env 可覆盖），不落盘。
 */
export interface FeishuConfig {
  /** 总开关：false = 不建长连接（默认）。 */
  enabled: boolean;
  /** 发件人白名单（open_id）。私聊必配；群聊里除了群白名单也校验它。空 = 拒绝一切。 */
  allowedOpenIds: string[];
  /** 群白名单（chat_id）。群聊必配；空 = 所有群都不响应。 */
  allowedChatIds: string[];
  /** 会话映射：chatId → 会话文件路径。私聊/群各自一条会话，重启保持。显式映射优先级高于 targetGroupId。 */
  chatSessions: Record<string, string>;
  /** 新建会话的工作目录；空 = 沿用全局 cwd。 */
  cwd?: string;
  /**
   * 路由到分组编排者（P2）：无显式 chatSessions 映射的聊天 → 派给该分组的 super agent
   * （取 superAgents[groupId] 的会话文件，跨会话工具照常注入）。空/分组不存在 = 回落到新建会话。
   */
  targetGroupId?: string;
  /** 发送者显示名（open_id → 名字）：手配覆盖；未配时桥尝试 chats API 解析，再退化为 open_id 短码。 */
  senderNames?: Record<string, string>;
}

/** 定位一个模型：provider + 模型 id。 */
export interface ModelRef {
  provider: string;
  id: string;
}

/** 编排者（分组 super agent）的一条定时任务（REQ-443 P3）。 */
export interface SuperScheduleItem {
  id: string;
  /** 触发表达式：`every:N`（分钟）或 `daily:HH:MM`（本地时区）。 */
  expr: string;
  /** 到点注入给编排者的指令（自包含）。 */
  task: string;
  enabled: boolean;
  /** 上次触发时间（ms）；0 = 从未触发。 */
  lastRunAt: number;
  note?: string;
}

/** 分组 super agent 的运行参数（REQ-443 P2）。 */
export interface SuperAgentConfig {
  /** 定时巡检：让 super agent 自己定期看一遍组内状态（会产生模型调用，默认关）。 */
  patrolEnabled: boolean;
  /** 巡检间隔（分钟），clamp 到 [5, 1440]。 */
  patrolIntervalMinutes: number;
  /** 同时运行中的「被派活会话」上限，0 = 不限；超限时 session_ask 直接回报忙，不排队吊死。 */
  maxConcurrent: number;
}

/** 「分组状态」卡片的数据（REQ-443 P2）：纯查询，不触发模型。 */
export interface SuperGroupStatus {
  groupPath: string;
  total: number;
  running: number;
  waitingPermission: number;
  waitingQuestion: number;
  /** 卡住/运行中的会话（最多 8 条），点击可切过去。 */
  attention: Array<{
    path: string;
    sessionId: string;
    name: string | null;
    running: boolean;
    pendingKind: "question" | "permission" | null;
    modifiedMs: number;
  }>;
}

export const DEFAULT_SUPER_AGENT_CONFIG: SuperAgentConfig = {
  patrolEnabled: false,
  patrolIntervalMinutes: 30,
  maxConcurrent: 3,
};

// ---- 审批队列（DSH-REQ-480）---------------------------------------------
//
// 「待用户裁决的事项」的结构化收件箱，SSOT 在 Agent Panel（`/api/approval/queue`）。
// 生产者：宿主（后台会话的权限确认自动入队）/ pi 扩展（子 agent 申诉）/ 编排者（approval_push）。
// 消费者：右栏「审批」视图。**裁决回写不在 hub 做**——调用方按 `source.kind` 自己路由回写。

/** 审批项的来源：决定裁决后怎么回写（见 `shared/approval-queue.ts` 的 approvalDeliveryPlan）。 */
export interface ApprovalQueueSource {
  /**
   * - `sibling-dialog`：宿主自动入队的权限确认（回写 = 让宿主代答那个对话框）；
   * - `subagent-appeal`：pi 扩展入队的子 agent 申诉（回写 = 往 cmdq 任务的 stdin 写应答帧）；
   * - `orchestrator-decision`：编排者 approval_push 的请示（回写 = 把裁决转告编排者）；
   * - `status-advance`：编排者请示的状态推进（回写同上；hub 侧目前只认前三种，桌面端不产出这个值）。
   */
  kind: "sibling-dialog" | "subagent-appeal" | "orchestrator-decision" | "status-advance";
  sessionFile?: string;
  sessionId?: string;
  dialogId?: string;
  appealId?: string;
  cmdqTaskId?: string;
  /** 编排者所在分组目录（orchestrator-decision 回写时定位编排者用）。 */
  groupPath?: string;
}

export type ApprovalQueueType = "permission" | "question" | "status-advance" | "acceptance";
/** 风险档：`policy-allowed` = 命中放权白名单（裁决先到也可直接代答）；`needs-user` = 必须人裁决；`hard-deny` = 硬黑名单。 */
export type ApprovalQueueRisk = "hard-deny" | "needs-user" | "policy-allowed";
export type ApprovalQueueStatus = "pending" | "decided" | "withdrawn";

/** 审批队列里的一条待决项（与 hub `/api/approval/queue` 的 item 逐字段对齐）。 */
export interface ApprovalQueueItem {
  /** hub 生成（`apq-…`）；宿主/扩展刚产出、还没入队时为空串。 */
  id: string;
  source: ApprovalQueueSource;
  type: ApprovalQueueType;
  title: string;
  detail: string;
  /** 选项原文；裁决时 choice 必须是其中之一（回写靠原文匹配）。 */
  options: string[];
  /** agent 侧的判断依据（给用户看的，不参与裁决）。 */
  agentAssessment?: string;
  risk?: ApprovalQueueRisk;
  status: ApprovalQueueStatus;
  choice?: string;
  /** 裁决备注 / 撤回原因。 */
  note?: string;
  decidedBy?: string;
  /** 毫秒时间戳。 */
  createdAt: number;
  decidedAt?: number;
  /** 毫秒时间戳；只是陈旧提示，hub 不据此改 status。 */
  expiresAt: number;
  /** 乐观锁版本：decide 必须带上读到的 version，不一致 409。 */
  version: number;
}

export interface AppConfig {
  /** Agent 工作目录：工具 cwd、项目资源发现、会话按此目录分组。 */
  cwd: string;
  /** 是否把会话落盘到 pi 的会话目录（false = 每次全新、不保存）。 */
  persistSession: boolean;
  /** 是否加载 pi 的扩展 / skills（~/.pi/agent 与项目目录下的资源）。 */
  extensions: boolean;
  /** 全局快捷键，Electron accelerator 写法，如 "Super+Space"。 */
  toggleShortcut: string;
  /** 完整窗口尺寸。 */
  fullWidth: number;
  fullHeight: number;
  /** 对话窗口是否最大化。记住用户的选择：下次启动照此恢复。 */
  fullMaximized: boolean;
  /**
   * 本机 serve（被远程连接）：默认关闭。开启后本机 Agent 可被持有相同 token 的
   * 远程实例接管（方案 A：工具仍在本机执行）。
   */
  serve: ServeConfig;
  /** 飞书桥（DSK-REQ-504）：默认关闭。 */
  feishu: FeishuConfig;
  /** 远程连接目标：非空时不再拉起本机 Agent，而是连到对端 serve 实例。 */
  remote: RemoteConfig | null;
  /** Agent Panel 地址（右侧需求栏用）。空串 = 自动探测（env → 内网 → tailnet）。 */
  panelUrl: string;
  /** 会话分组（= 工作目录）。设置页不再暴露单一「工作目录」，改由分组管理。 */
  groups: SessionGroup[];
  /** 当前激活的分组。会话列表、执行 cwd 都跟着它。 */
  activeGroupId: string | null;
  /** 每个分组「打开」的会话（session 文件路径，最近活跃在前）；不在清单里的进历史会话。 */
  openSessions: Record<string, string[]>;
  /**
   * 分组级 super agent（REQ-443）：groupId → super agent 会话文件路径，同一分组最多一条。
   *
   * 身份唯一真源就是这份映射（不靠会话名/名字前缀——用户随时能改名）。
   * 用户删掉会话文件后由应用侧对账清空该条，不留下指向不存在会话的坏状态。
   */
  superAgents: Record<string, string>;
  /**
   * 会话归属记忆（REQ-408）：会话文件 → 它上次所在的分组 id。
   *
   * 为什么需要：分组是"工作目录"，但会话文件头里记的 cwd 未必等于用户心里的项目
   * （实测：一堆 WMS 需求的会话 header cwd 是 `/home/…/tools/desktop-agent`）。
   * 只按 cwd 推断归属，恢复历史会话就会落到 tools 组。这里记住"关掉时它在哪个组"，
   * 恢复时优先用它，cwd 只作为没有记忆时的兜底。
   * 上限由应用侧裁剪（只保留最近若干条），无记忆的会话不受影响。
   */
  sessionGroupMemory?: Record<string, string>;
  /**
   * 分组上次激活的会话（DSH-REQ-475）：groupId → 会话文件路径。
   *
   * 切分组时优先回到这条会话；指向已关闭（不在 openSessions 清单）的会话时回落清单第一条。
   * 刻意与 openSessions 的顺序解耦：那份顺序是「打开顺序」，承担关会话后切哪个的兜底语义
   * （REQ-459 注记），重排它会让回落行为变得不可预期。可选字段：老配置无此键 = 无记忆 =
   * 行为与现状一致。
   */
  groupLastSession?: Record<string, string>;
  /**
   * 会话常驻池大小（REQ-346）：最近用过的会话各持一个完整运行时驻留后台，池内切换瞬时。
   * 内存代价与池大小成正比，闲置挂起负责实际占用收敛。
   */
  /**
   * 分组 super agent 的运行参数（REQ-443 P2）：定时巡检与派活并发上限。
   * 巡检会真实调用模型（每个启用巡检的 super agent 每轮一次），默认关闭。
   */
  superAgent: SuperAgentConfig;
  /**
   * 编排者的定时任务（REQ-443 P3）：groupId → 任务列表（每任务独立表达式）。
   * 到点由宿主注入一条消息给编排者（真实模型调用）；触发即写 lastRunAt，重启不重跑。
   */
  superSchedules: Record<string, unknown[]>;
  sessionPoolSize: number;
  /** 闲置挂起分钟数：池内会话超过这个时长未使用就释放运行时（0 = 不挂起）。回切走一次冷加载。 */
  sessionIdleSuspendMinutes: number;
  /**
   * 热池名额（DSH-REQ-483）：池内按「优先级（super > 普通）+ 最近使用」排名的前 N 名免闲置挂起，
   * 永不过期；掉出排名自动降级为冷池成员。0 = 关闭（兼容旧行为）。
   */
  sessionHotPoolSize: number;
}

/** 用户消息来源（REQ-443 + DSK-REQ-504 P2 飞书桥）。 */
export type InjectionSource = "super" | "patrol" | "schedule" | "feishu";

/** 会话分组：一个工作目录。 */
export interface SessionGroup {
  id: string;
  /** 工作目录绝对路径。 */
  path: string;
  /** 展示名，默认取目录名。 */
  label: string;
}

/** state / 往前翻页的每页消息条数（REQ-346）：大会话全量过 IPC + 全量渲染是切换卡顿的另一半根因。 */
export const SESSION_MESSAGES_PAGE = 200;

/** 「亲自控制」标记的来源（DSH-REQ-481）：auto = 宿主自动判定，manual = 人在界面勾选。 */
export type UserDrivenSource = "auto" | "manual";

/** 右侧信息栏展示的一条需求摘要（来自 Agent Panel）。 */
export interface PanelRequirement {
  id: string;
  title: string;
  status: string;
  project?: string;
  category?: string;
  updatedAt?: number;
  /** ONES 原文（meta.md ones: 字段；旧版 hub 只给这个，作为 onesRef 缺失时的兜底，REQ-384）。 */
  ones?: string | null;
  /** ONES 结构化关联（hub 从 meta.md ones: 派生，REQ-383）；未绑定为 null/缺省。 */
  onesRef?: {
    raw?: string;
    url?: string | null;
    label?: string;
    numericId?: string | null;
    title?: string | null;
  } | null;
  /**
   * 关联产品 / 关联测试（REQ-292 meta 字段，邮箱可逗号分隔多个）：
   * 右侧需求栏「产品/测试」下拉的当前值（DSK-REQ-494）；未设置为缺省。
   */
  product?: string;
  tester?: string;
  /**
   * 「亲自控制」（DSH-REQ-481）：用户单独开了 session 亲自推进这条需求，编排者不要介入。
   * 只有 auto 来源的标记会在所依据的会话关闭时自动解除。
   */
  userDriven?: boolean;
  userDrivenSource?: UserDrivenSource;
  /** 自动标记所依据的会话 id；该会话关闭时宿主自动解除标记。 */
  userDrivenSessionId?: string;
}

/** 需求关联名单条目（DSK-REQ-494 / DSK-REQ-500）：hub config productRoster/testerRoster 的元素。 */
export interface PanelRosterEntry {
  /** 展示名（后端归一化时空名回落邮箱；可以只填邮箱，中文名后补）。 */
  name: string;
  /** 邮箱（写入需求 meta 的值）。 */
  email: string;
  /** 最近一次被绑定的时间（RFC3339，DSK-REQ-500）：下拉据此把「最近使用」排前面。 */
  lastUsedAt?: string;
}

/** 需求关联名单（DSK-REQ-494）：GET /api/config 的 productRoster/testerRoster。 */
export interface PanelRoster {
  ok: boolean;
  hubUrl: string;
  productRoster: PanelRosterEntry[];
  testerRoster: PanelRosterEntry[];
  error?: string;
}

/** 当前会话绑定的需求集合。 */
/** 差异里单个文件的摘要（来自 Panel 已物化的代码差异快照）。 */
export interface PanelDiffFile {
  path: string;
  /** git 状态字母：A/M/D/R… */
  status: string;
  additions: number;
  deletions: number;
}

/** 一个仓库（应用）在本轮需求里的代码差异。 */
export interface PanelDiffRepo {
  repoName: string;
  branch: string;
  baseRef: string;
  additions: number;
  deletions: number;
  files: PanelDiffFile[];
  /** 本机仓库路径（行级 blame 用，REQ-381）。 */
  projectPath?: string;
  /** 目标分支 commit（行级 blame 用）。 */
  targetCommit?: string;
  /** 完整 unified diff（可能被 Panel 侧截断）。 */
  diff?: string;
  diffTruncated?: boolean;
  /** 该仓库生成差异时的错误（如仓库路径缺失）。 */
  error?: string | null;
}

/** 一次「需求代码差异」查询结果。 */
export interface PanelDiffBundle {
  ok: boolean;
  hubUrl: string;
  reqId: string;
  /** 当前查看的登记轮次（1 = 原始分支，2+ = 修复轮次）。 */
  round: number;
  /** 可用的登记轮次（升序）；空 = 还没登记过分支。 */
  rounds: number[];
  /** 快照生成时间（毫秒）。 */
  savedAt?: number;
  repos: PanelDiffRepo[];
  /** 零代码需求等情况的说明。 */
  note?: string;
  /** 失败原因。 */
  error?: string;
}

/** 需求审查结果包（REQ-371）：快照概要 + 代码问题备注 + 审查正文，三者都可能为空。 */
export interface PanelReviewBundle {
  ok: boolean;
  hubUrl: string;
  reqId: string;
  review: unknown | null;
  annotations: unknown | null;
  reviewMd: string | null;
  error?: string;
}

/** 上线资产附件条目：hub /api/requirement/attachments 行的归一化子集（REQ-467：行是对象不是字符串，字段名 filename）。 */
export interface PanelReleaseAttachment {
  /** 文件名（hub 行主字段 filename；兼容旧字段 name；脏数据丢弃）。 */
  filename: string;
  /** 小写扩展名，未知为空串。 */
  extension: string;
  /** 字节数，未知为 null。 */
  size: number | null;
  /** 毫秒时间戳，未知为 null。 */
  mtime: number | null;
  /** SQL 类附件的操作统计（"12 UPDATE" 等）；非 SQL/未知为空数组。 */
  summary: string[];
}

/** 上线注意事项包（REQ-371）：release-check.md 正文 + 附件清单。 */
export interface PanelReleaseBundle {
  ok: boolean;
  hubUrl: string;
  reqId: string;
  releaseMd: string | null;
  attachments: PanelReleaseAttachment[];
  error?: string;
}

/**
 * 子 agent 运行条目（REQ-403）：来自 `~/.pi/agent/subagent-logs/<day>/*.meta.json`。
 *
 * subagent 是扩展自己 spawn 的子进程，不经过 cmdq；但它是「后台在跑的一次工作」，
 * 所以和队列任务并列展示在侧栏队列视图里，点开就是它的完整对话（REQ-397 的视图）。
 */
export interface SubagentRunInfo {
  /** 日志基名（`<stamp>-<pid>-<agent>-<rand>`），用作稳定 id。 */
  id: string;
  agent: string;
  model?: string;
  task: string;
  cwd?: string;
  startedAtMs: number;
  /** 由日志尾部是否出现 agent_end/agent_settled 推断。 */
  state: "running" | "done" | "stalled";
  /** DSK-REQ-489：派发方身份（meta.json 还原）。非空 = 嵌套派发（subagent 再派发的 subagent）。 */
  dispatchedBy?: string;
  dispatchDepth?: number;
  /**
   * DSK-REQ-489 落的根会话 id（嵌套链最外层；顶层派发 = 派发方自己的会话）。
   * DSK-REQ-490：队列面板「本会话」按它精确归属；旧 meta 没有该字段，才回落 cwd 近似。
   */
  rootSessionId?: string;
  stdoutPath: string;
  /** 日志文件大小，用来判断"还在写"。 */
  sizeBytes?: number;
  /** 结束时刻（运行中为空）：用日志文件 mtime 近似（meta 里没有 endedAt）。 */
  finishedAtMs?: number;
}

/**
 * cmdq 并发池配置（REQ-435）：桌面端设置页直接读写，不必开浏览器进 Panel 设置页。
 * 归口：`cmdqConcurrency`（普通任务并行上限）与 `cmdqQueueLimit` 的 SSOT 在 hub，
 * `cmdqSubagentConcurrency`（子 agent 独立并发槽）在 hub 发版前由本机 worker config 兜底。
 */
export interface CmdqPoolConfigState {
  ok: boolean;
  /** 普通任务同时运行上限（1~8，默认 1 = FIFO 串行）。 */
  concurrency: number;
  /** 未完成任务上限（queued+running，1~100，默认 10）。 */
  queueLimit: number;
  /** 子 agent 独立并发槽（0~8，默认 3；0 = 与普通任务共用并发槽）。 */
  subagentConcurrency: number;
  error?: string;
}

/** 并发池保存结果：worker 即时生效与 hub SSOT 写入分开报，便于 UI 说清哪边没成。 */
export interface CmdqPoolSaveResult {
  ok: boolean;
  /** 本机 worker 是否写入成功（不成就没生效）。 */
  workerOk: boolean;
  /** hub 是否写入成功（不成仅影响后续心跳下发，当前本机值已生效）。 */
  hubOk: boolean;
  hubUrl?: string;
  /** 写后回读到的实际值（worker 有效配置）。 */
  applied?: CmdqPoolConfigState;
  /** 没被接受的值（老 worker 会静默忽略不认识的键，这里点名，例如缺少 REQ-435 支持）。 */
  mismatched?: string[];
  error?: string;
}

/**
 * 需求状态切换弹窗用的数据（REQ-415）：状态流顺序 + 当前状态 + 每个目标状态的阻断门禁摘要。
 * 在 main 侧把 Panel 的 transitions 归约成「到某个状态有哪些 blocking 且 failed 的门禁」。
 */
export interface RequirementStatusFlowState {
  ok: boolean;
  hubUrl: string;
  reqId: string;
  currentStatus: string;
  suspended: boolean;
  resumeStatus: string | null;
  statuses: string[];
  /** 目标状态 → 未通过的阻断门禁文案（空数组 = 无阻断）。 */
  blockedBy: Record<string, string[]>;
  /** 实际采用的状态机（REQ-425）：panel / issue / sub / wms，用于 tooltip 说明。 */
  machine?: string;
  /** 选这个状态机的依据（如「category=面板改进 → 面板轻流程」）。 */
  machineReason?: string;
  error?: string;
}

export interface RequirementStatusSetResult {
  ok: boolean;
  hubUrl: string;
  error?: string;
}

/**
 * 会话绑定需求（DSK-REQ-501）：`POST /api/requirement/associate` 的结果。
 * `boundReqIds` 是实际落库的绑定目标（需求组时含全部成员，通常 ≥1 条）。
 */
export interface RequirementAssociateResult {
  ok: boolean;
  hubUrl: string;
  boundReqIds?: string[];
  error?: string;
}

export interface DeployFreezeState {
  ok: boolean;
  hubUrl: string;
  enabled: boolean;
  reason: string;
  since: string;
  error?: string;
}

/** 命令队列任务（REQ-402）：worker `/api/cmdq/list` 的裁剪结果。 */
export interface CmdqTaskInfo {
  id: string;
  command: string;
  /** queued / running / done / failed / timeout / cancelled。 */
  state: string;
  tag?: string | null;
  note?: string | null;
  /** 提交它的会话（wake 目标）。 */
  sessionId?: string | null;
  outputFile?: string | null;
  exitCode?: number | null;
  queuedAtMs?: number;
  startedAtMs?: number | null;
  finishedAtMs?: number | null;
  deadlineSec?: number;
  deadlineAtMs?: number;
  pid?: number | null;
  now?: boolean;
  interrupt?: boolean;
}

export interface CmdqListResult {
  ok: boolean;
  /** 正在跑的任务 id。 */
  running: string[];
  tasks: CmdqTaskInfo[];
  error?: string;
}

/** 子 agent 对话视图（REQ-397）：工具调用 → 子进程 stdout 日志 → 可读条目。 */
export interface SubagentViewBundle {
  ok: boolean;
  /** 命中/尝试的 stdout.jsonl 绝对路径。 */
  logPath: string | null;
  /** meta.json 里的关键信息（agent/model/cwd/task/startedAt/status）。 */
  meta: {
    agent?: string;
    model?: string;
    cwd?: string;
    task?: string;
    startedAt?: string;
    endedAt?: string;
    status?: string;
  } | null;
  transcript: import("./subagent").SubagentTranscript;
  /** 时间锚不可靠、按宽松窗口/最新一条匹配出来的（UI 要提示「近似匹配」）。 */
  approximate?: boolean;
  error?: string;
}

/** 项目（分组）需求池（REQ-394）：右侧栏在「项目」模式下用它渲染整组需求。 */
/** 需求分支登记涉及的一个仓库（branches.json scope.repos，DSH-REQ-484）。 */
export interface PanelRequirementRepoRef {
  repoName: string;
  /** 登记角色（后端/前端/PDA…），可能缺省。 */
  role?: string;
}

/** 需求分支名查询（DSH-REQ-482）：点编号弹卡片复制需求分支 / 公司规范分支用。 */
export interface PanelRequirementBranchNames {
  ok: boolean;
  hubUrl: string;
  reqId: string;
  /** 需求分支（round 1 登记 branches.json 全部仓分支唯一值，升序）；空数组 = 未登记。 */
  reqBranches: string[];
  /** 涉及的代码仓库（登记 repos 去重，DSH-REQ-484）；空数组 = 未登记。 */
  repos: PanelRequirementRepoRef[];
  /** 公司规范分支名（hub 由 ONES 绑定 + adapter 命名规则计算）；null = 未绑 ONES / 规则未配置。 */
  complianceBranch: string | null;
  /** 规范分支名拿不到的原因（未绑 ONES / 命名规则未配置），置灰提示用。 */
  complianceNote?: string;
  error?: string;
}

/** ONES 绑定引用（hub parse_ones_ref 的派生形态，DSK-REQ-503）：绑定/解析结果里回显用。 */
export interface PanelOnesRef {
  /** 原文（写入 meta.md ones: 字段的完整文本）。 */
  raw: string;
  /** 任务链接（无链接粘贴时为 null）。 */
  url?: string | null;
  /** 任务编号（如 JTYC-1348467）。 */
  label: string;
  title?: string | null;
  numericId?: string | null;
}

/** ONES 候选推荐条目（DSK-REQ-503）：GET /api/ones/tasks 的 recommendations 元素。 */
export interface PanelOnesRecommendation {
  displayId: string;
  name: string;
  project: string;
  url: string;
  /** 可直接写入 meta.md ones 字段的整段文本（编号 + 标题 + 链接），点击填入输入框。 */
  refText: string;
  /** 信号来源：notice（消息通知）/ manhour（登记过工时）。 */
  sources: string[];
  /** 按需求标题匹配度 0~1（保留两位）。 */
  score: number;
  /** 需求文本里已引用该编号（最强直接信号，UI 标注）。 */
  displayIdBoost?: boolean;
}

/** ONES 候选推荐查询（DSK-REQ-503）：绑定弹窗打开时现取，不做缓存。 */
export interface PanelOnesTasks {
  ok: boolean;
  hubUrl: string;
  reqId: string;
  requirementTitle: string;
  recommendations: PanelOnesRecommendation[];
  /** 单一信号源失败等降级警告（候选仍可用）。 */
  warnings: string[];
  cacheHit: boolean;
  /** 候选缓存时间（毫秒时间戳，实时回源为 0）。 */
  cachedAt: number;
  error?: string;
}

/** ONES 粘贴文本解析预览（DSK-REQ-503）：POST compliance-branch/preview 只取 onesRef，不做建分支。 */
export interface PanelOnesParseResult {
  ok: boolean;
  hubUrl: string;
  ref: PanelOnesRef | null;
  error?: string;
}

/** 写 ONES 绑定（DSK-REQ-503）：POST /api/requirement/ones；ones 空串 = 解绑。 */
export interface PanelOnesSetResult {
  ok: boolean;
  hubUrl: string;
  /** 落盘后的 ONES 原文（解绑为空串）。 */
  ones: string;
  ref: PanelOnesRef | null;
  error?: string;
}

export interface PanelProjectRequirementBundle {
  ok: boolean;
  hubUrl: string;
  /** 匹配到的项目名；分组目录没对上任何项目时为 null。 */
  project: string | null;
  /** hub 里出现过的全部项目名（需求栏里直接切项目用）。 */
  projects: string[];
  requirements: PanelRequirement[];
  error?: string;
}

export interface PanelRequirementBundle {
  ok: boolean;
  /** 实际使用的 hub 地址；ok=false 时是最后尝试的地址。 */
  hubUrl: string;
  requirements: PanelRequirement[];
  /** 失败原因（网络/非 JSON/无绑定等）。 */
  error?: string;
}

/**
 * edge 节点轻量探测（DSH-REQ-472）。
 *
 * 探测必须在主进程做：渲染进程直连 hub 会撞 CSP / CORS（上轮实测已被拦掉），
 * 而主进程的 fetch 没有这两层限制。渲染层只提供 hub 地址。
 *
 * 原有的合成测速（下载 asset 折算 KB/s）已移除：数值因自动解压虚高，
 * 且测速本身是假流量源头；速度段改为主进程真实流量打点（panel_traffic）。
 */
export interface PanelEdgeProbeArgs {
  /** hub 入口地址（配置值 / 需求栏里拿到的实际地址）。 */
  hubUrl: string;
  /** 目前只有延迟探测；保留字段以便后续加指标。 */
  kind: "latency";
}

export type PanelEdgeProbeResult =
  | { ok: true; latencyMs: number }
  | { ok: false; error: string };

/** 流量类目：panel=面板 API 数据；probe=edge 探测（/health）。 */
export type HubTrafficKind = "panel" | "probe";

/** 右下角真实流量汇总（主进程 hub 出口打点，滚动窗口）。 */
export interface HubTrafficSummary {
  /** 汇总窗口宽度（毫秒），文案直接折分钟。 */
  windowMs: number;
  downBytes: number;
  upBytes: number;
  requests: number;
  kinds: Record<HubTrafficKind, { downBytes: number; requests: number }>;
}
