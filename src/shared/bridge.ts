import type {
  AgentEvent,
  AppConfig,
  ApprovalQueueItem,
  ApprovalQueueStatus,
  SuperAgentConfig,
  SuperGroupStatus,
  EarlierMessagesResult,
  ExtensionUiResponse,
  ForkSessionInfo,
  ModelInfo,
  NewSessionResult,
  PanelDiffBundle,
  PanelReleaseBundle,
  PanelRequirementBundle,
  PanelProjectRequirementBundle,
  PanelEdgeProbeArgs,
  PanelEdgeProbeResult,
  HubTrafficSummary,
  SubagentViewBundle,
  PanelReviewBundle,
  PromptOutcome,
  SessionState,
  SessionStats,
  LinkInfo,
  SessionSummary,
  SlashCommand,
  CompactStartAck,
  WireImage,
} from "./protocol";

/**
 * 渲染进程与主进程之间的通道名。preload 只放行这里列出的事件与命令。
 * 命名沿用 `协议://用途` 的形式，`agent://event` 承载 `AgentEvent` 流。
 */
export const AGENT_EVENT_CHANNEL = "agent://event";
export const AGENT_RESET_CHANNEL = "agent://reset";
export const AGENT_BOOT_ERROR_CHANNEL = "agent://boot-error";
export const EXTERNAL_ASK_CHANNEL = "external://ask";
/** 对话窗口最大化状态变化（按钮、窗口管理器快捷键都会触发）。 */
export const WINDOW_MAXIMIZED_CHANNEL = "window://maximized-changed";

export const EVENT_CHANNELS = [
  AGENT_EVENT_CHANNEL,
  AGENT_RESET_CHANNEL,
  AGENT_BOOT_ERROR_CHANNEL,
  EXTERNAL_ASK_CHANNEL,
  WINDOW_MAXIMIZED_CHANNEL,
] as const;
export type EventChannel = (typeof EVENT_CHANNELS)[number];

/** 各事件通道的 payload 类型。 */
export interface EventPayloads {
  "agent://event": AgentEvent;
  /**
   * payload.sessionFile 非空 = 宿主侧（托盘）新建了会话：渲染进程只需登记它，
   * 视图刷新靠 sessionReplaced 事件（REQ-344 ②，此前托盘路径会让渲染进程再建一个会话）。
   * sessionFile 为 null = Agent 重启：走 restoreAfterRestart 恢复现场。
   */
  "agent://reset": { sessionFile: string | null };
  "agent://boot-error": string;
  "external://ask": string;
  "window://maximized-changed": boolean;
}

/** 渲染进程可以调用的命令。主进程必须为每一项注册处理器（类型上强制）。 */
export const COMMANDS = [
  "agent_state",
  "agent_send",
  "agent_send_super",
  "agent_abort",
  // fork 旁路会话（REQ-445）：创建 / 同步到最新 / 收起 / 取快照
  "agent_fork_create",
  "agent_fork_sync",
  "agent_fork_close",
  "agent_fork_state",
  "agent_new_session",
  "agent_switch_session",
  "agent_set_pool_config",
  "agent_set_super_agents",
  "agent_new_super_agent",
  "agent_set_super_schedules",
  "agent_set_super_config",
  "agent_super_group_status",
  "agent_earlier_messages",
  "agent_user_messages",
  "agent_navigate_to_message",
  "agent_stats",
  "agent_set_model",
  "agent_set_thinking_level",
  "agent_extension_ui_response",
  "agent_sessions",
  "agent_sessions_all",
  "agent_commands",
  // 桌面端实现的 pi 内置命令（REQ-458）：/reload 与 /compact
  "agent_reload",
  /** 手动压缩当前会话上下文（pi 的 `/compact`，REQ-458 同族）。 */
  "agent_compact",
  "agent_models",
  // 审批队列（DSH-REQ-480）：右栏「审批」视图读 hub 待决项 / 裁决并回写
  "agent_approval_list",
  "agent_approval_decide",
  // 撤回待决项（DSK-REQ-502）：孤儿/误入队列的清理出口（取消已自动撤回，这里是人工兜底）
  "agent_approval_withdraw",
  // 需求「亲自控制」标记（DSH-REQ-481）：状态弹窗里勾选；关闭会话后自动解除 auto 标记
  "agent_set_user_driven",
  "panel_release_user_driven",
  "window_minimize",
  "window_close",
  "window_toggle_maximize",
  "window_is_maximized",
  "dialog_pick_directory",
  "config_get",
  "config_set",
  "link_info",
  "panel_requirements",
  "panel_req_roster",
  "panel_req_set_product_tester",
  // ONES 绑定（DSK-REQ-503）：候选推荐 / 粘贴解析 / 写绑定（空串=解绑）
  "panel_ones_tasks",
  "panel_ones_parse",
  "panel_req_set_ones",
  "panel_project_requirements",
  "panel_req_status_flow",
  "panel_req_branch_names",
  "panel_req_set_status",
  // 会话绑定需求（DSK-REQ-501）：项目需求弹窗「新建绑定会话」的落库一步
  "panel_req_associate_session",
  "panel_deploy_freeze_get",
  "panel_deploy_freeze_set",
  "subagent_open",
  "cmdq_list",
  "cmdq_output",
  "cmdq_cancel",
  "cmdq_pool_get",
  "cmdq_pool_set",
  "subagent_runs",
  "subagent_meta_for_output",
  "panel_requirement_diff",
  "panel_git_blame",
  "panel_requirement_diff_generate",
  "panel_requirement_review",
  "panel_requirement_release",
  // edge 节点轻量探测（REQ-472）：渲染层直连 hub 撞 CSP/CORS，探测下沉主进程
  "panel_edge_probe",
  // 右下角真实流量汇总（主进程 hub 出口打点，替代已移除的合成测速）
  "panel_traffic",
] as const;
export type CommandName = (typeof COMMANDS)[number];

/** 各命令的入参与返回类型。 */
export interface CommandIO {
  agent_state: { args: null; result: SessionState };
  agent_send: {
    args: { text: string; streamingBehavior?: "steer" | "followUp"; images?: WireImage[]; target?: "fork" };
    result: PromptOutcome;
  };
  /** 把消息（含图片）转给本组编排者（DSH-REQ-479）：渲染层「发到编排者」目标切换用。 */
  agent_send_super: {
    args: { text: string; images?: WireImage[]; groupPath: string };
    result: PromptOutcome;
  };
  /** target=fork：中止 fork 旁路会话的运行（不影响主会话）。 */
  agent_abort: { args: { target?: "fork" } | null; result: void };
  /** fork 旁路会话（REQ-445）：从当前会话位置 fork 一个新的提问会话。 */
  agent_fork_create: { args: null; result: ForkSessionInfo };
  /** 同步到最新：丢弃 fork 内问答，从主会话当前 leaf 重建。 */
  agent_fork_sync: { args: null; result: ForkSessionInfo };
  /** 收起：释放运行时（会话文件保留，列表不可见）。 */
  agent_fork_close: { args: null; result: void };
  /** fork 会话快照（消息/运行态/工具执行），展开时 hydrate 用。 */
  agent_fork_state: { args: null; result: SessionState };
  /** cwd（REQ-409）：新会话工作目录 = 所属分组路径。 */
  agent_new_session: { args: { cwd?: string } | null; result: NewSessionResult };
  agent_switch_session: { args: { sessionPath: string }; result: void };
  agent_stats: { args: null; result: SessionStats };
  agent_set_model: { args: { provider: string; modelId: string; persist?: boolean }; result: void };
  agent_set_thinking_level: {
    args: { level: string };
    /** 返回 pi 夹取后的生效值与可选档位（模型能力有限时会降档，DSK-REQ-487）。 */
    result: { level: string; levels: string[] };
  };
  /** 调整会话常驻池参数（设置页保存后主进程推送，不重启 Agent）。 */
  agent_set_pool_config: { args: { poolSize: number; hotPoolSize: number; idleSuspendMs: number }; result: void };
  /** 同步分组 super agent 映射（REQ-443）：新建/清除后让宿主重新判定身份。 */
  agent_set_super_agents: { args: { superAgents: Record<string, string> }; result: void };
  /** 在分组目录新建 super agent 会话（REQ-443），返回新会话文件供持久化映射。 */
  agent_new_super_agent: { args: { cwd: string }; result: NewSessionResult };
  /** super agent 运行参数（REQ-443 P2）：巡检开关/间隔、派活并发上限，即时生效。 */
  agent_set_super_config: { args: { superAgent: SuperAgentConfig }; result: void };
  /** 同步编排者定时任务（REQ-443 P3）：设置页/外部改动后热推。 */
  agent_set_super_schedules: { args: { superSchedules: Record<string, unknown[]> }; result: void };
  /** 分组状态摘要（REQ-443 P2）：super 会话里的「分组状态」卡片轮询它。 */
  agent_super_group_status: { args: { cwd: string }; result: SuperGroupStatus };
  /** 会话消息往前翻页（REQ-346 首屏只渲染最近一页）。 */
  agent_earlier_messages: { args: { fromEnd: number; count: number }; result: EarlierMessagesResult };
  /** 会话回退（REQ-372）：当前会话全部用户消息（entryId+文本，会话顺序）。 */
  agent_user_messages: { args: null; result: { entryId: string; text: string }[] };
  /** 回退到某条用户消息之前（同文件切分支），editorText 为该条文本（供编辑重发）。 */
  agent_navigate_to_message: { args: { entryId: string }; result: { editorText: string | null } };
  agent_extension_ui_response: { args: { response: ExtensionUiResponse }; result: void };
  agent_sessions: { args: null; result: SessionSummary[] };
  /** 历史会话（REQ-346 修复轮二）：只扫现有分组的目录，不再全局扫描。 */
  agent_sessions_all: { args: { cwds: string[] }; result: SessionSummary[] };
  /** 斜杠命令联想用的命令列表。 */
  agent_commands: { args: null; result: SlashCommand[] };
  /**
   * 重载扩展 / skill / prompt 模板 / 上下文文件（pi 的 `/reload`，REQ-458）。
   * 返回重载后的命令表：联想列表与「是不是扩展命令」判断共用同一份缓存，必须跟着更新。
   */
  agent_reload: { args: null; result: SlashCommand[] };
  /**
   * 手动压缩当前会话上下文（pi 的 `/compact`，DSH-REQ-458 同族）。
   * `customInstructions` 是命令后面的可选摘要侧重指令；不传 = pi 默认摘要格式。
   * 压缩中/已压缩无新内容/会话太小时以 error 带回可读原因。
   */
  agent_compact: { args: { customInstructions?: string }; result: CompactStartAck };
  /** 切换模型用的可选列表：当前有可用凭据的模型。 */
  agent_models: { args: null; result: ModelInfo[] };
  /** 审批队列列表（DSH-REQ-480）：按状态拉 hub 的待决项（缺省 pending），createdAt 倒序。 */
  agent_approval_list: {
    args: { status?: ApprovalQueueStatus | "all" } | null;
    result: { items: ApprovalQueueItem[] };
  };
  /**
   * 裁决一条审批项（DSH-REQ-480）：先在 hub 落裁决（version 乐观锁，冲突 409），
   * 再按 `item.source.kind` 回写到发起方；回写失败不回滚裁决，用 delivered/deliverError 如实带回。
   */
  agent_approval_decide: {
    args: { id: string; choice: string; note?: string; version?: number };
    result: { item: ApprovalQueueItem; delivered: boolean; deliverError?: string };
  };
  /**
   * 撤回一条待决项（DSK-REQ-502）：`POST /api/approval/queue/:id/withdraw`。
   * 仅 pending 可撤；撤后条目转 withdrawn 留痕（不删），不可再裁决。
   */
  agent_approval_withdraw: {
    args: { id: string; reason?: string };
    result: { item: ApprovalQueueItem };
  };
  /**
   * 需求「亲自控制」标记（DSH-REQ-481）：桌面勾选属人工（source 固定 manual）。
   * 写 hub `POST /api/requirement/user-driven`；失败由宿主带回可展示的 error。
   */
  agent_set_user_driven: {
    args: { reqId: string; userDriven: boolean };
    result: { ok: boolean; changed: boolean; userDriven: boolean };
  };
  /**
   * 会话关闭后自动解除「亲自控制」（DSH-REQ-481）：只解除 auto 来源且依据的是这个会话的标记。
   * 失败只记日志、以 `ok:false + error` 带回，**绝不抛错**——关闭会话是用户操作，不能被它卡住。
   */
  panel_release_user_driven: {
    args: { sessionId: string | null };
    result: { ok: boolean; released: string[]; error?: string };
  };
  /** 最小化窗口（标题栏按钮）。 */
  window_minimize: { args: null; result: void };
  /** 关闭窗口（= 退出应用；退出流程在主进程 will-quit 里等 Agent 收尾）。 */
  window_close: { args: null; result: void };
  /** 最大化 / 还原对话窗口。 */
  window_toggle_maximize: { args: null; result: void };
  window_is_maximized: { args: null; result: boolean };
  /** 弹出系统的目录选择框；用户取消时返回 null。 */
  dialog_pick_directory: { args: { defaultPath: string | null }; result: string | null };
  config_get: { args: null; result: AppConfig };
  /** 当前 Agent 连接形态：本机子进程 / 远程实例（标题栏展示用）。 */
  link_info: { args: null; result: LinkInfo };
  config_set: { args: { config: AppConfig }; result: AppConfig };
  /** 当前会话绑定的 Agent Panel 需求（右侧信息栏）。 */
  panel_requirements: { args: { sessionId: string | null }; result: PanelRequirementBundle };
  /** 需求关联名单（DSK-REQ-494）：hub config 的产品/测试下拉选项，未配置 = 空数组。 */
  panel_req_roster: { args: null; result: import("./protocol").PanelRoster };
  /** 写选中需求的关联产品/测试（PATCH /api/requirement；空串 = 清空即「无」）。 */
  panel_req_set_product_tester: {
    args: { reqId: string; project?: string | null; product?: string; tester?: string };
    result: { ok: boolean; error?: string };
  };
  /** ONES 候选推荐（DSK-REQ-503）：绑定弹窗打开时现取（refresh=true 强制回源 ONES）。 */
  panel_ones_tasks: {
    args: { reqId: string; refresh?: boolean };
    result: import("./protocol").PanelOnesTasks;
  };
  /** ONES 粘贴文本解析预览（DSK-REQ-503）：只取 onesRef，不做建分支。 */
  panel_ones_parse: {
    args: { reqId: string; ones: string };
    result: import("./protocol").PanelOnesParseResult;
  };
  /** 写 ONES 绑定（DSK-REQ-503）：ones 空串 = 解绑；失败抛错给渲染层提示。 */
  panel_req_set_ones: {
    args: { reqId: string; ones: string };
    result: import("./protocol").PanelOnesSetResult;
  };
  /** 命令队列（REQ-402）：worker 的任务列表 / 输出尾部 / 取消。 */
  cmdq_list: { args: null; result: import("./protocol").CmdqListResult };
  cmdq_output: {
    args: { path: string; maxBytes?: number };
    result: { ok: boolean; text: string; truncated: boolean; error?: string };
  };
  cmdq_cancel: { args: { id: string }; result: { ok: boolean; error?: string } };
  /** 子 agent 运行列表（REQ-403）：队列视图里与 cmdq 任务并列展示。 */
  subagent_runs: {
    args: { hours?: number; limit?: number } | null;
    result: { ok: boolean; runs: import("./protocol").SubagentRunInfo[]; error?: string };
  };
  /** 嵌套标注（DSK-REQ-489）：按 cmdq outputFile 反查 meta 的派发方身份（渲染层按行懒查+缓存）。 */
  subagent_meta_for_output: {
    args: { outputFile: string };
    result: {
      ok: boolean;
      dispatchedBy?: string;
      dispatchDepth?: number;
      error?: string;
    };
  };
  /** 并发池配置（REQ-435）：读本机 worker 的 cmdq 并发槽（含子 agent 独立槽）。 */
  cmdq_pool_get: { args: null; result: import("./protocol").CmdqPoolConfigState };
  /** 并发池配置保存（worker 即时生效 + hub SSOT 下发）。 */
  cmdq_pool_set: {
    args: { concurrency: number; queueLimit: number; subagentConcurrency: number };
    result: import("./protocol").CmdqPoolSaveResult;
  };
  /** 子 agent 对话（REQ-397）：按工具调用开始时间 locate 它的 stdout.jsonl 并还原成条目。 */
  subagent_open: {
    /** logPath 直连（队列行点进来）；否则按 agent + startedAtMs 定位（工具卡片）。 */
    args: { agent?: string | null; startedAtMs?: number; logPath?: string | null };
    result: SubagentViewBundle;
  };
  /** 需求状态切换（REQ-415）：读状态流 + 写状态。 */
  panel_req_status_flow: { args: { reqId: string }; result: import("./protocol").RequirementStatusFlowState };
  /** 需求分支名（DSH-REQ-482）：round1 登记分支唯一值 + hub 计算的公司规范分支名，纯读。 */
  panel_req_branch_names: { args: { reqId: string }; result: import("./protocol").PanelRequirementBranchNames };
  panel_req_set_status: {
    args: { reqId: string; status: string; note?: string };
    result: import("./protocol").RequirementStatusSetResult;
  };
  /** 新建会话后把 sessionId 绑到需求（DSK-REQ-501）；需求组由 hub 一并处理。 */
  panel_req_associate_session: {
    args: { reqId: string; sessionId: string };
    result: import("./protocol").RequirementAssociateResult;
  };
  /** 发版冻结（REQ-410）：读 Panel state / 显式切换。 */
  panel_deploy_freeze_get: { args: null; result: import("./protocol").DeployFreezeState };
  panel_deploy_freeze_set: {
    args: { enabled: boolean; reason?: string };
    result: { ok: boolean; hubUrl: string; error?: string };
  };
  /** 项目（分组）需求池（REQ-394）：path=分组目录，或显式 project。 */
  panel_project_requirements: {
    args: { path?: string | null; project?: string | null };
    result: PanelProjectRequirementBundle;
  };
  /** 读需求的代码差异（Panel 已物化的快照，只读）。 */
  panel_requirement_diff: { args: { reqId: string; round?: number }; result: PanelDiffBundle };
  /** 行级 blame（REQ-381）：hub 侧 git blame，第四列显示 author·date。 */
  panel_git_blame: {
    args: { hubUrl: string; projectPath: string; commit: string; path: string };
    result: { lines: { no: number; author: string; date: string }[] };
  };
  /** 让 Panel 生成一版新差异（在其机器上跑 git diff 并存快照）。用户显式触发。 */
  panel_requirement_diff_generate: { args: { reqId: string; round: number }; result: PanelDiffBundle };
  panel_requirement_review: { args: { reqId: string }; result: PanelReviewBundle };
  panel_requirement_release: { args: { reqId: string }; result: PanelReleaseBundle };
  /**
   * edge 节点轻量探测（REQ-472）：延迟（/health 首字节）与下载速度（SPA asset）。
   * 失败以 `{ok:false,error}` 作为**返回值**带回（不是抛错），渲染层据此保留上一次数值。
   */
  panel_edge_probe: { args: PanelEdgeProbeArgs; result: PanelEdgeProbeResult };
  panel_traffic: { args: null; result: HubTrafficSummary };
}

/** 命令的统一返回：成功带 data，失败带可直接展示给用户的 error。 */
export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: string };

/** preload 暴露给渲染进程的全部能力。 */
export interface DesktopAgentBridge {
  invoke<C extends CommandName>(cmd: C, args?: CommandIO[C]["args"]): Promise<IpcResult<CommandIO[C]["result"]>>;
  on<C extends EventChannel>(channel: C, handler: (payload: EventPayloads[C]) => void): () => void;
}
