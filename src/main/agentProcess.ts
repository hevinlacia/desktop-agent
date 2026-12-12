/**
 * Agent 子进程管理：拉起 utilityProcess、请求/回复配对、事件转发与崩溃重启。
 *
 * pi SDK 跑在独立进程里：Agent 的工具（bash / write）不和主进程混在一起，
 * 子进程出问题也不会带走窗口。
 */
import path from "node:path";
import type { AgentLink, AgentLinkFactory } from "./agentLink";
import { localLink } from "./agentLink";
import type {
  AgentEvent,
  ApprovalQueueItem,
  BackgroundSessionResult,
  EarlierMessagesResult,
  ExtensionUiResponse,
  ForkSessionInfo,
  ModelInfo,
  NewSessionResult,
  PromptOutcome,
  PromptSessionResult,
  SessionState,
  SessionStats,
  SessionSummary,
  SlashCommand,
  CompactStartAck,
  SuperAgentConfig,
  SuperGroupStatus,
  SuperScheduleItem,
  WireImage,
} from "../shared/protocol";
import type { AgentInitOptions, AgentReplies, AgentRequest, AgentStatus, AgentToMain, LogLevel } from "../shared/agentIpc";

const READY_TIMEOUT_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_RESTARTS = 3;
const RESTART_DELAY_MS = 1_500;

interface Pending {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // 没人在等的时候也要有兜底，否则 ready 被拒绝会变成未处理的 Promise 拒绝。
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

export class AgentProcess {
  /** 传输层（本机子进程 / 远程 socket），二者只实现同一接口。 */
  private link: AgentLink | null = null;
  private ready: Deferred<void> = deferred();
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  /** 为 true 时子进程退出不算崩溃（主动停止 / 退出应用）。 */
  private stopping = false;
  private restarts = 0;
  private options: AgentInitOptions | null = null;
  private lastError = "";

  readonly onEvent = new Set<(event: AgentEvent) => void>();
  readonly onLog = new Set<(level: LogLevel, message: string) => void>();
  /** 编排者定时任务变化（REQ-443 P3）：宿主是调度者，主进程订阅它做持久化。 */
  readonly onSuperSchedulesChanged = new Set<(superSchedules: Record<string, SuperScheduleItem[]>) => void>();
  /** 审批队列入队（DSH-REQ-480）：宿主把要用户裁决的事交给主进程，由主进程 POST 到 hub。 */
  readonly onApprovalQueueItem = new Set<(item: ApprovalQueueItem) => void>();
  /**
   * 直答自动完结（DSK-REQ-491）：用户在会话里已直接答了入过队的对话框，主进程去 hub
   * 把同来源 pending 项落成 decided（decidedBy=会话内直答）。
   */
  readonly onApprovalAutoDecide = new Set<(req: { sessionFile: string; dialogId: string; choice: string }) => void>();
  /**
   * 取消自动撤回（DSK-REQ-502）：用户关闭了已入队的对话框，主进程去 hub 把同来源
   * pending 项 withdraw（不入队失败/已不存在都静默——对话框已关闭，无需回压）。
   */
  readonly onApprovalAutoWithdraw = new Set<
    (req: { sessionFile: string; dialogId: string; reason: string }) => void
  >();
  readonly onStatus = new Set<(status: AgentStatus) => void>();

  /**
   * @param makeLink 传输工厂：默认本机 utilityProcess；远程模式注入 socket 实现。
   */
  constructor(private readonly makeLink: AgentLinkFactory = localLink(path.join(__dirname, "agent.js"))) {}

  /** 拉起子进程并等它就绪；失败时 reject，原因可直接展示给用户。 */
  async start(options: AgentInitOptions): Promise<void> {
    this.options = options;
    this.stopping = false;
    this.restarts = 0;
    await this.spawn(options);
  }

  /** 启动参数变了（工作目录、持久化、扩展开关）：停掉旧进程，按新参数重来。 */
  async restart(options: AgentInitOptions): Promise<void> {
    this.options = options;
    await this.stop();
    this.stopping = false;
    this.restarts = 0;
    await this.spawn(options);
  }

  /** 正常退出：先让子进程有序收尾（等会话落盘），超时再强杀。 */
  async shutdown(): Promise<void> {
    this.stopping = true;
    await this.stop();
  }

  private spawn(options: AgentInitOptions): Promise<void> {
    const ready = deferred<void>();
    this.ready = ready;
    this.lastError = "";
    let settled = false;
    const settle = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) ready.reject(err);
      else {
        ready.resolve();
        this.notifyStatus("ready");
      }
    };
    const timer = setTimeout(() => {
      settle(
        new Error(
          `Agent 子进程 ${READY_TIMEOUT_MS / 1000} 秒内未就绪${this.lastError ? `：${this.lastError}` : ""}`,
        ),
      );
    }, READY_TIMEOUT_MS);

    const link = this.makeLink(options);
    this.link = link;
    let sideFailed = false;
    link.onStdio((level, text) => this.emitLog(level, text));
    link.onMessage((message) => this.receive(message));
    link.onClose((err) => {
      // stop() 已把这个通道从 current 上摘掉：属于正常替换，不走崩溃逻辑。
      if (this.link !== link) return;
      clearTimeout(timer);
      this.link = null;
      if (sideFailed) return;
      const error = new Error(this.lastError || err.message);
      this.failPending(error);
      settle(error);
      this.onCrash();
    });

    // 建立通道（本地 = 子进程 spawn；远程 = TCP 连上并鉴权）。
    link.open().then(
      () => {
        if (this.link !== link) return;
        // 启动握手：init 完成后才回响应，期间主进程照常处理窗口。
        this.post({ id: this.nextId++, cmd: "init", options }).then(
          () => settle(null),
          (err: Error) => settle(err),
        );
      },
      (err: Error) => {
        sideFailed = true;
        clearTimeout(timer);
        if (this.link === link) this.link = null;
        settle(err);
        this.failPending(err);
      },
    );

    return ready.promise;
  }

  private onCrash() {
    if (this.stopping || !this.options) return;
    if (this.restarts >= MAX_RESTARTS) {
      this.notifyStatus("crashed");
      return;
    }
    this.restarts += 1;
    this.notifyStatus("restarting");
    const options = this.options;
    setTimeout(() => {
      if (!this.stopping) void this.spawn(options).catch(() => undefined);
    }, RESTART_DELAY_MS);
  }

  private async stop(): Promise<void> {
    this.stopping = true;
    const link = this.link;
    if (!link) return;
    // 先摘掉引用：之后的 close 回调不再算崩溃。
    this.link = null;
    try {
      await Promise.race([
        this.post({ id: this.nextId++, cmd: "shutdown" }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), SHUTDOWN_TIMEOUT_MS)),
      ]);
    } catch {
      // 通道可能已经不在了（远程断线 / 子进程已退）
    }
    link.close();
    this.failPending(new Error("Agent 通道已停止"));
  }

  private receive(message: AgentToMain) {
    if ("kind" in message) {
      if (message.kind === "event") for (const fn of this.onEvent) fn(message.event);
      else if (message.kind === "superSchedulesChanged") {
        for (const fn of this.onSuperSchedulesChanged) fn(message.superSchedules);
      } else if (message.kind === "approvalQueueItem") {
        for (const fn of this.onApprovalQueueItem) fn(message.item);
      } else if (message.kind === "approvalAutoDecide") {
        const { sessionFile, dialogId, choice } = message;
        for (const fn of this.onApprovalAutoDecide) fn({ sessionFile, dialogId, choice });
      } else if (message.kind === "approvalAutoWithdraw") {
        const { sessionFile, dialogId, reason } = message;
        for (const fn of this.onApprovalAutoWithdraw) fn({ sessionFile, dialogId, reason });
      } else this.emitLog(message.level, message.message);
      return;
    }
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.ok) waiter.resolve(message.data);
    else waiter.reject(new Error(message.error));
  }

  private post(req: AgentRequest): Promise<unknown> {
    const link = this.link;
    if (!link) return Promise.reject(new Error("Agent 通道未运行"));
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(req.id, { resolve, reject });
      try {
        link.post(req);
      } catch (err) {
        this.pending.delete(req.id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** 是否为远程连接（配置读写走对端）。 */
  isRemote(): boolean {
    return typeof this.link?.control === "function";
  }

  /** 发一条控制帧给对端（仅远程）；本地模式抛错。 */
  async control(message: Record<string, unknown>): Promise<Record<string, unknown>> {
    const link = this.link;
    if (!link?.control) throw new Error("当前是本机连接，没有可用的远端控制通道");
    return link.control(message);
  }

  /**
   * 原样下发一条命令（serve 转发远程客户端请求用）：id 由本进程分配，
   * 调用方不必也不该自己造 id（否则会和本地请求的 id 空间撞车）。
   */
  async sendCommand<T>(payload: Record<string, unknown> & { cmd: string }): Promise<T> {
    return this.send<T>((id) => ({ ...payload, id }) as AgentRequest);
  }

  /** 所有请求都等子进程就绪后再发，调用方不必关心启动时序。 */
  private async send<T>(make: (id: number) => AgentRequest): Promise<T> {
    await this.ready.promise;
    return (await this.post(make(this.nextId++))) as T;
  }

  state() {
    return this.send<SessionState>((id) => ({ id, cmd: "state" }));
  }

  /** 把消息（含图片）转给本组编排者（DSH-REQ-479）：渲染层「发到编排者」目标切换用。 */
  promptSuper(text: string, images: WireImage[] | undefined, groupPath: string) {
    return this.send<PromptOutcome>((id) => ({ id, cmd: "promptSuper", text, ...(images ? { images } : {}), groupPath }));
  }

  prompt(text: string, streamingBehavior?: "steer" | "followUp", images?: WireImage[], target?: "fork") {
    return this.send<PromptOutcome>((id) => ({
      id,
      cmd: "prompt",
      text,
      ...(streamingBehavior ? { streamingBehavior } : {}),
      ...(images?.length ? { images } : {}),
      ...(target ? { target } : {}),
    }));
  }

  abort(target?: "fork") {
    return this.send<void>((id) => ({ id, cmd: "abort", ...(target ? { target } : {}) }));
  }

  // ---- fork 旁路会话（REQ-445） ----------------------------------------

  forkCreate() {
    return this.send<ForkSessionInfo>((id) => ({ id, cmd: "forkCreate" }));
  }

  forkSync() {
    return this.send<ForkSessionInfo>((id) => ({ id, cmd: "forkSync" }));
  }

  forkClose() {
    return this.send<void>((id) => ({ id, cmd: "forkClose" }));
  }

  forkState() {
    return this.send<SessionState>((id) => ({ id, cmd: "forkState" }));
  }

  /** cwd（REQ-409）：新会话工作目录 = 所属分组路径，由渲染层传入。 */
  newSession(cwd?: string) {
    return this.send<NewSessionResult>((id) => ({ id, cmd: "newSession", ...(cwd ? { cwd } : {}) }));
  }

  /** 调整会话常驻池参数（设置页保存后推送，不重启 Agent）。 */
  setPoolConfig(poolSize: number, idleSuspendMs: number, idleExemptFiles: string[] = [], hotPoolSize = 0) {
    return this.send<void>((id) => ({ id, cmd: "setPoolConfig", poolSize, hotPoolSize, idleSuspendMs, idleExemptFiles }));
  }

  /** 同步 super agent 映射（REQ-443）：宿主靠它判定某会话是不是 super agent。 */
  setSuperAgents(superAgents: Record<string, string>) {
    return this.send<void>((id) => ({ id, cmd: "setSuperAgents", superAgents }));
  }

  /** 在分组目录里新建 super agent 会话（宿主会给它的运行时注入跨会话工具）。 */
  newSuperAgent(cwd: string) {
    return this.send<NewSessionResult>((id) => ({ id, cmd: "newSuperAgent", cwd }));
  }

  /** 向指定（非激活）会话派一条消息（DSK-REQ-504 飞书桥）：source=feishu 时做来源标记。 */
  promptSession(sessionFile: string, text: string, source?: "feishu") {
    return this.send<PromptSessionResult>((id) => ({
      id,
      cmd: "promptSession",
      sessionFile,
      text,
      ...(source ? { source } : {}),
    }));
  }

  /** 后台新建会话（DSK-REQ-504 飞书桥）：入池绑扩展，不接成界面当前会话。 */
  createBackgroundSession(cwd?: string, name?: string) {
    return this.send<BackgroundSessionResult>((id) => ({
      id,
      cmd: "createBackgroundSession",
      ...(cwd ? { cwd } : {}),
      ...(name ? { name } : {}),
    }));
  }

  /** 同步桥关注的后台会话清单（DSK-REQ-504）：清单内事件也转发主进程。 */
  setWatchedSessions(files: string[]) {
    return this.send<void>((id) => ({ id, cmd: "setWatchedSessions", files }));
  }

  /** super agent 运行参数（REQ-443 P2）：即时生效，不重启。 */
  setSuperConfig(superAgent: SuperAgentConfig) {
    return this.send<void>((id) => ({ id, cmd: "setSuperConfig", superAgent }));
  }

  /** 同步编排者定时任务（REQ-443 P3）：启动时与外部改动后下发。 */
  setSuperSchedules(superSchedules: Record<string, SuperScheduleItem[]>) {
    return this.send<void>((id) => ({ id, cmd: "setSuperSchedules", superSchedules }));
  }

  /** 分组状态摘要（REQ-443 P2）：纯查询，不触发模型。 */
  superGroupStatus(cwd: string) {
    return this.send<SuperGroupStatus>((id) => ({ id, cmd: "superGroupStatus", cwd }));
  }

  /** 往前翻页拿更早的消息（REQ-346 首屏只渲染最近一页）。 */
  earlierMessages(fromEnd: number, count: number) {
    return this.send<EarlierMessagesResult>((id) => ({ id, cmd: "earlierMessages", fromEnd, count }));
  }

  userMessages() {
    return this.send<{ entryId: string; text: string }[]>((id) => ({ id, cmd: "userMessages" }));
  }
  navigateToMessage(entryId: string) {
    return this.send<{ editorText: string | null }>((id) => ({ id, cmd: "navigateToMessage", entryId }));
  }

  switchSession(sessionPath: string) {
    return this.send<void>((id) => ({ id, cmd: "switchSession", sessionPath }));
  }

  sessions() {
    return this.send<SessionSummary[]>((id) => ({ id, cmd: "sessions" }));
  }

  /** 历史会话（REQ-346 修复轮二）：只扫现有分组的目录，不再全局扫描。 */
  sessionsAll(cwds: string[]) {
    return this.send<SessionSummary[]>((id) => ({ id, cmd: "sessionsAll", cwds }));
  }

  /** 斜杠命令联想用的命令列表。 */
  commands() {
    return this.send<SlashCommand[]>((id) => ({ id, cmd: "commands" }));
  }

  /**
   * 重载扩展 / skill / prompt 模板 / 上下文文件（REQ-458）。
   * pi 的 `/reload` 只做在 TUI 里，桌面端经这条命令落到 `session.reload()`。
   */
  reload() {
    return this.send<SlashCommand[]>((id) => ({ id, cmd: "reload" }));
  }

  /**
   * 手动压缩当前会话上下文（pi 的 `/compact`，REQ-458 同族；DSK-REQ-505 起受理即回、
   * 后台执行——压缩含 LLM 摘要调用，不能占串行命令队列堵死切会话）。
   * pi 同样只把这条命令做在 TUI 里，桌面端落到 `session.compact()`。
   */
  compact(customInstructions?: string) {
    return this.send<CompactStartAck>((id) => ({ id, cmd: "compact", customInstructions }));
  }

  /** 切换模型用的可选列表。 */
  models() {
    return this.send<ModelInfo[]>((id) => ({ id, cmd: "models" }));
  }

  stats() {
    return this.send<SessionStats>((id) => ({ id, cmd: "stats" }));
  }

  setModel(provider: string, modelId: string, persist?: boolean) {
    return this.send<void>((id) => ({ id, cmd: "setModel", provider, modelId, persist }));
  }

  setThinkingLevel(level: string) {
    return this.send<{ level: string; levels: string[] }>((id) => ({ id, cmd: "setThinkingLevel", level }));
  }

  respondExtensionUi(response: ExtensionUiResponse) {
    return this.send<void>((id) => ({ id, cmd: "extensionUiResponse", response }));
  }

  /** 审批队列裁决回写（DSH-REQ-480）：替用户作答某个会话里还挂着的对话框（宿主校验归属与选项）。 */
  answerDialog(sessionFile: string, dialogId: string, choice: string) {
    return this.send<AgentReplies["answerDialog"]>((id) => ({ id, cmd: "answerDialog", sessionFile, dialogId, choice }));
  }

  private failPending(err: Error) {
    for (const waiter of this.pending.values()) waiter.reject(err);
    this.pending.clear();
  }

  private emitLog(level: LogLevel, text: string) {
    const message = text.trim();
    if (!message) return;
    if (level === "error") this.lastError = message;
    for (const fn of this.onLog) fn(level, message);
  }

  private notifyStatus(status: AgentStatus) {
    for (const fn of this.onStatus) fn(status);
  }
}
