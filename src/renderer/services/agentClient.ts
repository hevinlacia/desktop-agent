/**
 * 宿主 IPC 唯一出口。UI 层不允许直接碰 window.desktopAgent，一律经过这里。
 *
 * 好处：换宿主（Electron → 其他壳）或加 mock / 浏览器调试模式时只改这一个文件。
 */
import type {
  AgentEvent,
  AppConfig,
  ApprovalQueueStatus,
  ExtensionUiResponse,
  LinkInfo,
  PanelDiffBundle,
  PanelEdgeProbeArgs,
  PanelEdgeProbeResult,
  HubTrafficSummary,
  PromptOutcome,
  SessionSummary,
  SuperAgentConfig,
  SlashCommand,
  WireImage,
} from "@shared/protocol";
import type { CommandIO, CommandName, EventChannel, EventPayloads, IpcResult } from "@shared/bridge";

export type { LinkInfo, PanelDiffBundle };

function bridge() {
  if (!("desktopAgent" in window) || !window.desktopAgent) {
    throw new Error("宿主桥接未就绪（window.desktopAgent 不存在）：页面需要在 Electron 里打开");
  }
  return window.desktopAgent;
}

async function call<C extends CommandName>(
  cmd: C,
  args?: CommandIO[C]["args"],
): Promise<CommandIO[C]["result"]> {
  const result: IpcResult<CommandIO[C]["result"]> = await bridge().invoke(cmd, args);
  // 失败时宿主带回的是可直接展示的文案。
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

function listen<C extends EventChannel>(channel: C, handler: (payload: EventPayloads[C]) => void): () => void {
  return bridge().on(channel, handler);
}

/** 订阅 agent 事件流。返回取消订阅函数。 */
export function onAgentEvent(handler: (event: AgentEvent) => void): () => void {
  return listen("agent://event", handler);
}

/** 订阅外部唤起时直接发送的文本。 */
export function onExternalAsk(handler: (text: string) => void): () => void {
  return listen("external://ask", handler);
}

/** 订阅「新建会话/Agent 重启」广播（托盘菜单、配置变更触发）。 */
export function onReset(handler: (payload: { sessionFile: string | null }) => void): () => void {
  return listen("agent://reset", handler);
}

/** 订阅启动期/运行期的宿主告警（例如快捷键注册失败、Agent 重启）。 */
export function onBootError(handler: (message: string) => void): () => void {
  return listen("agent://boot-error", handler);
}

/** 订阅对话窗口的最大化状态变化（按钮、窗口管理器快捷键都会触发）。 */
export function onMaximizedChanged(handler: (maximized: boolean) => void): () => void {
  return listen("window://maximized-changed", handler);
}

export const agentClient = {
  state: () => call("agent_state"),
  send: (
    text: string,
    opts?: { streamingBehavior?: "steer" | "followUp"; images?: WireImage[]; target?: "fork" },
  ): Promise<PromptOutcome> =>
    call("agent_send", {
      text,
      streamingBehavior: opts?.streamingBehavior,
      images: opts?.images,
      ...(opts?.target ? { target: opts.target } : {}),
    }),
  /** 把消息（含图片）转给本组编排者（DSH-REQ-479）：受理即回，不等它跑完。 */
  sendToSuper: (text: string, opts?: { images?: WireImage[]; groupPath?: string }) =>
    call("agent_send_super", {
      text,
      images: opts?.images,
      groupPath: opts?.groupPath ?? "",
    }),
  /** target=fork：中止 fork 旁路会话（REQ-445），主会话不受影响。 */
  abort: (opts?: { target?: "fork" }) =>
    call("agent_abort", opts?.target ? { target: opts.target } : null),
  // ---- fork 旁路会话（REQ-445） -----------------------------------------
  /** 从当前会话位置 fork 一个提问会话（不影响正在跑的主会话）。 */
  forkCreate: () => call("agent_fork_create"),
  /** 同步到最新：丢弃 fork 内问答，以主会话当前 leaf 重建。 */
  forkSync: () => call("agent_fork_sync"),
  forkClose: () => call("agent_fork_close"),
  /** fork 会话快照（消息/运行态/工具执行），展开时 hydrate 用。 */
  forkState: () => call("agent_fork_state"),
  /** 新建会话；传 cwd = 所属分组路径（REQ-409），不传沿用当前 runtime cwd。 */
  newSession: (cwd?: string) => call("agent_new_session", cwd ? { cwd } : undefined),
  /** 在分组目录新建 super agent 会话（REQ-443）：宿主会给它注入跨会话工具。 */
  newSuperAgent: (cwd: string) => call("agent_new_super_agent", { cwd }),
  /** 同步 super agent 映射（新建/清除后调用，宿主据此判定身份）。 */
  setSuperAgents: (superAgents: Record<string, string>) => call("agent_set_super_agents", { superAgents }),
  /** super agent 运行参数（巡检开关/间隔、派活并发上限），即时生效。 */
  setSuperConfig: (superAgent: SuperAgentConfig) => call("agent_set_super_config", { superAgent }),
  /** 分组状态摘要（「分组状态」卡片）：纯查询，不触发模型。 */
  superGroupStatus: (cwd: string) => call("agent_super_group_status", { cwd }),
  switchSession: (sessionPath: string) => call("agent_switch_session", { sessionPath }),
  stats: () => call("agent_stats"),
  setModel: (provider: string, modelId: string, persist?: boolean) => call("agent_set_model", { provider, modelId, persist }),
  setThinkingLevel: (level: string) => call("agent_set_thinking_level", { level }),
  respondExtensionUi: (response: ExtensionUiResponse) =>
    call("agent_extension_ui_response", { response }),
  sessions: () => call("agent_sessions"),
  /** 跨所有工作目录的会话（历史会话用）。 */
  /** 历史会话（REQ-346 修复轮二）：只扫现有分组的目录。 */
  sessionsAll: (cwds: string[]) => call("agent_sessions_all", { cwds }),
  /** 斜杠命令联想用的命令列表（扩展命令 / prompt 模板 / skill）。 */
  commands: () => call("agent_commands"),
  /**
   * 重载扩展 / skill / prompt 模板 / 上下文文件（pi 的 `/reload`，REQ-458）。
   * 返回重载后的命令表，顺手把本地缓存换成新的一份。
   */
  reload: async () => {
    const list = await call("agent_reload");
    setCommandsCache(list);
    return list;
  },
  /**
   * 手动压缩当前会话上下文（pi 的 `/compact`，REQ-458 同族；DSK-REQ-505 起受理即回、
   * 后台执行，结果由 compaction_end 事件带回）。`customInstructions` 是命令后面的可选
   * 摘要侧重指令；不传 = pi 默认摘要格式。
   */
  compact: (customInstructions?: string) => call("agent_compact", { customInstructions }),
  /** 切换模型用的可选列表（当前有可用凭据的模型）。 */
  models: () => call("agent_models"),
  /** 审批队列列表（DSH-REQ-480）：按状态拉 hub 待决项（缺省 pending）。 */
  approvalList: (status?: ApprovalQueueStatus | "all") =>
    call("agent_approval_list", status ? { status } : null),
  /**
   * 裁决一条审批项（DSH-REQ-480）：hub 落裁决（version 乐观锁）+ 回写发起方。
   * `version` 必须传列表里读到的那个；回写失败不抛，用 `delivered/deliverError` 带回。
   */
  approvalDecide: (id: string, choice: string, note?: string, version?: number) =>
    call("agent_approval_decide", {
      id,
      choice,
      ...(note ? { note } : {}),
      ...(version !== undefined ? { version } : {}),
    }),
  /** 撤回一条待决项（DSK-REQ-502）：孤儿/误入队的清理兜底，仅 pending 可撤。 */
  approvalWithdraw: (id: string, reason?: string) =>
    call("agent_approval_withdraw", { id, ...(reason ? { reason } : {}) }),
  /** 往前翻页拿更早的消息（REQ-346 首屏只渲染最近一页）。 */
  earlierMessages: (fromEnd: number, count: number) => call("agent_earlier_messages", { fromEnd, count }),
  userMessages: () => call("agent_user_messages"),
  navigateToMessage: (entryId: string) => call("agent_navigate_to_message", { entryId }),
  /** 当前会话绑定的 Agent Panel 需求（右侧信息栏）。 */
  panelRequirements: (sessionId: string | null) => call("panel_requirements", { sessionId }),
  /** 需求状态切换（REQ-415）：读状态流（含阻断门禁）/ 写状态。 */
  requirementStatusFlow: (reqId: string) => call("panel_req_status_flow", { reqId }),
  /** 需求分支名（DSH-REQ-482）：round1 登记分支 + hub 计算的公司规范分支，纯读。 */
  requirementBranchNames: (reqId: string) => call("panel_req_branch_names", { reqId }),
  /** 需求关联名单（DSK-REQ-494）：产品/测试下拉选项（hub config；未配置 = 空数组）。 */
  panelReqRoster: () => call("panel_req_roster", null),
  /**
   * 写选中需求的关联产品/测试（DSK-REQ-494）：product/tester 传空串 = 清空（「无」）。
   * 失败抛错，调用方回滚下拉并提示。
   */
  setRequirementProductTester: (args: {
    reqId: string;
    project?: string | null;
    product?: string;
    tester?: string;
  }) => call("panel_req_set_product_tester", args),
  /** ONES 候选推荐（DSK-REQ-503）：绑定弹窗打开时现取；失败抛错，弹窗降级为纯手粘。 */
  onesTasks: (reqId: string, refresh?: boolean) => call("panel_ones_tasks", { reqId, refresh }),
  /** ONES 粘贴文本解析预览（DSK-REQ-503）：保存前确认识别出的编号/标题；失败抛错（含 hub 原因）。 */
  onesParse: (reqId: string, ones: string) => call("panel_ones_parse", { reqId, ones }),
  /** 写 ONES 绑定（DSK-REQ-503）：ones 空串 = 解绑。失败抛错，弹窗就地提示。 */
  setRequirementOnes: (reqId: string, ones: string) => call("panel_req_set_ones", { reqId, ones }),
  setRequirementStatus: (reqId: string, status: string, note?: string) =>
    call("panel_req_set_status", { reqId, status, note }),
  /**
   * 会话绑定需求（DSK-REQ-501）：新建会话拿到 sessionId 后调一次落库；
   * 失败不抛（返回 ok:false + error，调用方决定提示与回滚）。
   */
  associateRequirement: (reqId: string, sessionId: string) =>
    call("panel_req_associate_session", { reqId, sessionId }),
  /**
   * 需求「亲自控制」标记（DSH-REQ-481）：勾选 = 手动标记/取消（source=manual）。
   * 失败抛错（调用方要回滚勾选）；成功回 `changed` 供界面判断要不要刷新数据。
   */
  setUserDriven: (reqId: string, userDriven: boolean) =>
    call("agent_set_user_driven", { reqId, userDriven }),
  /** 关闭会话后自动解除 auto 标记（DSH-REQ-481）：宿主内部只记日志，渲染层只做兜底 catch。 */
  releaseUserDriven: (sessionId: string) => call("panel_release_user_driven", { sessionId }),
  /** 发版冻结（REQ-410）。 */
  deployFreezeGet: () => call("panel_deploy_freeze_get", null),
  deployFreezeSet: (enabled: boolean, reason?: string) =>
    call("panel_deploy_freeze_set", { enabled, reason }),
  /** 命令队列（REQ-402）。 */
  cmdqList: () => call("cmdq_list", null),
  cmdqOutput: (path: string, maxBytes?: number) => call("cmdq_output", { path, maxBytes }),
  cmdqCancel: (id: string) => call("cmdq_cancel", { id }),
  /** cmdq 并发池（REQ-435）：普通任务并行上限 + 子 agent 独立槽。 */
  cmdqPoolGet: () => call("cmdq_pool_get", null),
  cmdqPoolSet: (cfg: { concurrency: number; queueLimit: number; subagentConcurrency: number }) =>
    call("cmdq_pool_set", cfg),
  /** 子 agent 运行列表（REQ-403）。 */
  subagentRuns: (opts?: { hours?: number; limit?: number }) => call("subagent_runs", opts ?? null),
  subagentMetaForOutput: (outputFile: string) => call("subagent_meta_for_output", { outputFile }),
  /** 子 agent 对话（REQ-397）。 */
  subagentOpen: (opts: { agent?: string | null; startedAtMs?: number; logPath?: string | null }) =>
    call("subagent_open", opts),
  /** 项目（分组）需求池（REQ-394）。 */
  panelProjectRequirements: (opts: { path?: string | null; project?: string | null }) =>
    call("panel_project_requirements", opts),
  /** 当前 Agent 连接形态（本机 / 远程）。 */
  linkInfo: () => call("link_info"),
  /** 需求代码差异（读 Panel 已物化快照，只读）。 */
  requirementDiff: (reqId: string, round?: number) => call("panel_requirement_diff", { reqId, round }),
  gitBlame: (hubUrl: string, projectPath: string, commit: string, path: string) =>
    call("panel_git_blame", { hubUrl, projectPath, commit, path }),
  /** 让 Panel 生成一版新差异（在其机器上跑 git diff），成功后返回新快照。 */
  generateRequirementDiff: (reqId: string, round: number) =>
    call("panel_requirement_diff_generate", { reqId, round }),
  requirementReview: (reqId: string) => call("panel_requirement_review", { reqId }),
  requirementRelease: (reqId: string) => call("panel_requirement_release", { reqId }),
  /**
   * edge 节点轻量探测（REQ-472）：延迟走主进程 fetch
   * （渲染进程直连 hub 会被 CSP/CORS 拦掉）。失败以 `{ok:false,error}` 返回，不抛错。
   */
  edgeProbe: (args: PanelEdgeProbeArgs): Promise<PanelEdgeProbeResult> =>
    call("panel_edge_probe", args),
  /** 右下角真实流量汇总（主进程 hub 出口打点，10min 滚动窗口）。 */
  panelTraffic: (): Promise<HubTrafficSummary> => call("panel_traffic"),
};

export const windowClient = {
  /** 最小化（标题栏按钮）。 */
  minimize: () => call("window_minimize"),
  /** 关窗 = 退出应用（主进程 will-quit 等 Agent 收尾）。 */
  close: () => call("window_close"),
  isMaximized: () => call("window_is_maximized"),
  toggleMaximize: () => call("window_toggle_maximize"),
};

export const configClient = {
  get: () => call("config_get"),
  set: (config: AppConfig) => call("config_set", { config }),
  /** 弹出系统的目录选择框；用户取消时返回 null。 */
  pickDirectory: (defaultPath: string) => call("dialog_pick_directory", { defaultPath }),
};

export type { SessionSummary };

/** 斜杠命令列表的缓存有效期：扩展和 skill 可能在运行中变化，但不必每次发送都问一遍。 */
const COMMANDS_TTL_MS = 30_000;
let commandsCache: { list: SlashCommand[]; fetchedAt: number } | null = null;

/** 用一份新列表顶掉命令缓存（`/reload` 之后命令表可能整个变了，REQ-458）。 */
export function setCommandsCache(list: SlashCommand[]): void {
  commandsCache = { list, fetchedAt: Date.now() };
}

/**
 * 带缓存的命令列表（联想、以及 `send()` 判断「是不是扩展命令」共用）。
 * 取不到就当没有命令——调用方按普通输入处理，不会卡住发送。
 */
export async function cachedCommands(): Promise<SlashCommand[]> {
  if (commandsCache && Date.now() - commandsCache.fetchedAt < COMMANDS_TTL_MS) {
    return commandsCache.list;
  }
  try {
    const list = await agentClient.commands();
    commandsCache = { list, fetchedAt: Date.now() };
    return list;
  } catch {
    // 失败不写缓存：下次发送再试。返回空表示「不知道」，调用方降级。
    return commandsCache?.list ?? [];
  }
}
