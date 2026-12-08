/**
 * super agent 的跨会话工具集（REQ-443）。
 *
 * 只有**分组 super agent 会话**的运行时会被注入这些工具（`createAgentSessionFromServices({ customTools })`），
 * 普通会话不注入——否则任何一个会话都能反过来指挥别的会话。
 *
 * 设计约束（与 REQ-443 technical-plan §5/§8 对应）：
 * - 输出是模型上下文预算的唯一闸门：列表默认最多 20 行、消息默认 8 条、单条 1200 字，全部硬截断；
 * - `session_ask` **不等完成**：只回报「受理 / 排队」+ 目标当前状态，进度靠 `session_read` 轮询
 *   （等完成会让工具自身超时，也把 super agent 卡在一个会话上）；
 * - 权限门禁**不代答**：目标会话卡在授权/提问时，工具照实回 `blocked`，由 super agent 汇报给用户；
 * - 所有跨会话动作必须指向**本分组目录内**的会话（越界拒绝）。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type {
  ApprovalQueueRisk,
  ApprovalQueueType,
  PromptOutcome,
  SuperScheduleItem,
} from "@shared/protocol";
import { approvalTypeLabel } from "@shared/approval-queue";
import {
  clampTailLimit,
  clipText,
  matchSiblingRef,
  orderSiblingRows,
  renderSiblingRows,
  SIBLING_ROWS_MAX,
  type SiblingRow,
} from "./sibling";

/** 一条会话消息的精简视图（工具输出用，不带 rendering 需要的块结构）。 */
export interface SiblingMessageView {
  entryId: string;
  role: string;
  /** 角色为 assistant 时可能是多段文本；已拼好并截断。 */
  text: string;
  timestamp: number;
  /** 该条用户消息是 super agent 注入的。 */
  injected?: boolean;
}

/** 宿主提供给工具的跨会话能力（活体实现在 host.ts，这里只依赖接口）。 */
export interface PendingDialogView {
  dialogId: string;
  kind: string;
  title: string;
  message: string | null;
  options: string[];
  /** permission-gate 的权限确认（select + 三种固定选项）。 */
  isPermission: boolean;
  /** 权限确认时从标题还原的命令原文（可能被截断）。 */
  command: string | null;
}

export type AnswerDialogResult =
  | {
      status: "answered";
      choice: string;
      authority: "user" | "policy";
      rule: string | null;
      auditWritten: boolean;
    }
  | { status: "needs-user"; reason: string; suggestedChoice: string; options: string[] }
  | { status: "error"; reason: string };

/** 审批队列条目的类型 / 风险档（与 hub `/api/approval/queue` 的受控枚举一致）。 */
export const APPROVAL_PUSH_TYPES: readonly ApprovalQueueType[] = ["permission", "question", "status-advance", "acceptance"];
export const APPROVAL_PUSH_RISKS: readonly ApprovalQueueRisk[] = ["hard-deny", "needs-user", "policy-allowed"];

/** approval_push 的入参（编排者视角；来源、状态、时间戳由宿主补）。 */
export interface ApprovalPushFields {
  type: ApprovalQueueType;
  title: string;
  detail: string;
  options?: string[];
  agentAssessment?: string;
  risk?: ApprovalQueueRisk;
}

export interface SiblingApi {
  /** 当前 super agent 管辖的分组目录（= 它自己会话的 cwd）。 */
  groupPath: string;
  /** 本 super agent 自己的 sessionId（列表要排除自己）。 */
  selfId: () => string;
  listSiblings: () => Promise<SiblingRow[]>;
  readSibling: (row: SiblingRow, limit: number, skipFromEnd: number) => Promise<{ items: SiblingMessageView[]; hasMore: boolean; total: number }>;
  askSibling: (
    row: SiblingRow,
    text: string,
  ) => Promise<{
    accepted: PromptOutcome | "blocked" | "busy";
    blocked?: "question" | "permission";
    running: boolean;
    pendingKind: "question" | "permission" | null;
  }>;
  /** 该会话当前待答的对话框（含权限确认解析结果）。 */
  listSiblingDialogs: (row: SiblingRow) => PendingDialogView[];
  /** 代答一个对话框；宿主内部做策略判定与审计，不允许时返回 needs-user。 */
  answerSiblingDialog: (
    row: SiblingRow,
    dialogId: string,
    opts: { choice?: string; authorizedByUser?: boolean },
  ) => AnswerDialogResult;
  /** 放权策略概览（路径 + 规则数），用于告诉模型「为什么不能自动放行」。 */
  approvalPolicySummary: () => { path: string; allowCount: number; denyCount: number };
  abortSibling: (row: SiblingRow) => Promise<{ ok: boolean; error?: string }>;
  /** 在分组目录里新建普通 agent 会话（可选立刻派活）。cwd 越界由宿主拒绝。 */
  spawnSession: (opts: { cwd?: string; name?: string; task?: string }) => Promise<{
    sessionId: string;
    sessionFile: string;
    cwd: string;
    dispatched: boolean;
  }>;
  /** 编排者的定时任务（REQ-443 P3）：宿主持有并到点注入，增删改查走这四个回调。 */
  listSchedules: () => SuperScheduleItem[];
  upsertSchedule: (entry: SuperScheduleItem) => { ok: true } | { ok: false; error: string };
  removeSchedule: (id: string) => { removed: boolean };
  /**
   * 把一件事放进用户的审批队列（DSH-REQ-480，approval_push）：宿主补上来源（编排者自己的会话 + 分组）
   * 后转交主进程入队到 hub。受理即回；用户裁决后主进程另行转告编排者。
   */
  enqueueApproval: (fields: ApprovalPushFields) => { ok: boolean; error?: string };
}

function textResult(text: string): { content: Array<{ type: "text"; text: string }>; details: Record<string, never> } {
  return { content: [{ type: "text", text }], details: {} };
}

function describeState(state: { running: boolean; pendingKind: "question" | "permission" | null }): string {
  if (state.pendingKind === "permission") return "卡在授权（等用户点确认，我不代答）";
  if (state.pendingKind === "question") return "卡在提问（等用户回答，我不代答）";
  return state.running ? "运行中" : "空闲";
}

export function createSuperAgentTools(api: SiblingApi): ToolDefinition[] {
  const resolve = async (ref: string): Promise<{ row: SiblingRow } | { error: string }> => {
    const rows = await api.listSiblings();
    const hit = matchSiblingRef(ref, rows);
    if (hit.ok) return { row: hit.row };
    const cands = hit.candidates.length
      ? `\n候选：\n${hit.candidates.map((c) => `- ${c.name ?? "(未命名)"} id=${c.sessionId.slice(0, 8)}`).join("\n")}`
      : "";
    return { error: hit.error + cands };
  };

  const groupSessions: ToolDefinition = {
    name: "group_sessions",
    label: "List group sessions",
    description:
      "列出本分组内其它会话的任务状态（运行中/等授权/等回答/空闲、消息数、最近活跃、会话 id 与路径）。"
      + "先看这里再决定去读/去推进哪个会话；只给摘要，不返回消息正文。",
    promptSnippet: "列出本分组内其它会话的状态摘要",
    promptGuidelines: [
      "先 group_sessions 看到组内有什么，再 session_read 读细节；不要凭想象派活。",
      "卡在「等授权/等回答」的会话优先级最高：那是用户不处理就一直卡住的状态，先汇报给用户。",
    ],
    parameters: Type.Object({
      filter: Type.Optional(
        Type.Unsafe<"all" | "running" | "blocked">(
          Type.String({ description: "all（默认）/ running 只看在跑的 / blocked 只看卡在授权或提问的" }),
        ),
      ),
    }),
    async execute(_id, params) {
      const filter = (params as { filter?: string }).filter ?? "all";
      const rows = await api.listSiblings();
      const picked = orderSiblingRows(
        rows.filter((r) => {
          if (filter === "running") return r.running;
          if (filter === "blocked") return r.pendingKind !== null;
          return true;
        }),
      );
      const body = picked.length
        ? renderSiblingRows(picked, Date.now(), SIBLING_ROWS_MAX)
        : `没有符合 filter=${filter} 的会话（本组共 ${rows.length} 个其它会话）。`;
      return textResult(`分组：${api.groupPath}\n共 ${rows.length} 个其它会话：\n${body}`);
    },
  };

  const sessionRead: ToolDefinition = {
    name: "session_read",
    label: "Read a session",
    description:
      "读本分组内某个会话的最近消息（默认 8 条，最多 40 条，单条截断到 1200 字）。"
      + "ref 可以是 sessionId（可只给前 8 位）、会话名字、或完整会话文件路径。",
    promptSnippet: "读本分组内某个会话的最近消息",
    promptGuidelines: [
      "读完要给用户一句结论（在做什么/卡在哪），不要复述原文。",
      "要更早的内容就传 skipFromEnd 往前翻，不要一次要求几百条。",
    ],
    parameters: Type.Object({
      ref: Type.String({ description: "sessionId（可前缀）/ 会话名字 / 会话文件路径" }),
      limit: Type.Optional(Type.Number({ description: "条数，默认 8，上限 40" })),
      skipFromEnd: Type.Optional(Type.Number({ description: "跳过末尾已读的条数，用于往前翻页" })),
    }),
    async execute(_id, params) {
      const p = params as { ref?: string; limit?: number; skipFromEnd?: number };
      const hit = await resolve(p.ref ?? "");
      if ("error" in hit) return textResult(hit.error);
      const limit = clampTailLimit(p.limit);
      const page = await api.readSibling(hit.row, limit, Math.max(0, Math.floor(p.skipFromEnd ?? 0)));
      const head = [
        `会话：${hit.row.name ?? "(未命名)"}（id=${hit.row.sessionId.slice(0, 8)}，${describeState(hit.row)}）`,
        `路径：${hit.row.path}`,
        `共 ${page.total} 条消息，本次 ${page.items.length} 条${page.hasMore ? "（还有更早的，可传 skipFromEnd 继续往前）" : ""}`,
      ].join("\n");
      const body = page.items
        .map((m) => {
          const who = m.role === "user" ? (m.injected ? "编排者派发" : "用户") : m.role === "assistant" ? "助手" : m.role;
          return `[${who}] ${clipText(m.text)}`;
        })
        .join("\n");
      return textResult(`${head}\n\n${body || "（没有可显示的消息）"}`);
    },
  };

  const sessionAsk: ToolDefinition = {
    name: "session_ask",
    label: "Dispatch a task to a session",
    description:
      "把一条指令派发到本分组内的某个会话（以用户身份进入它的对话，会话继续用它自己的上下文干活）。"
      + "只在**用户要求推进某个会话**时调用；返回受理结果与目标当前状态，不会等到它跑完——"
      + "需要知道结果就在合适的时候用 session_read 再看一眼。",
    promptSnippet: "把任务派发给本分组内的某个会话",
    promptGuidelines: [
      "派活前先把要它做什么写成一句明确、可执行的指令（不要只说「继续」）。",
      "目标会话卡在授权/提问时不要重试派活，先汇报用户去处理。",
      "派活后一次会话里不要反复追问，等它跑一段再 session_read。",
    ],
    parameters: Type.Object({
      ref: Type.String({ description: "目标会话：sessionId（可前缀）/ 名字 / 路径" }),
      text: Type.String({ description: "要派发的指令正文（会作为一条用户消息进入该会话）" }),
    }),
    async execute(_id, params) {
      const p = params as { ref?: string; text?: string };
      const body = (p.text ?? "").trim();
      if (!body) return textResult("派发内容为空：把要它做的事写成一句明确指令再调用。");
      const hit = await resolve(p.ref ?? "");
      if ("error" in hit) return textResult(hit.error);
      const result = await api.askSibling(hit.row, body);
      if (result.accepted === "busy") {
        return textResult(
          "没派发：同时运行中的会话已达并发上限。等其中一些跑完再派（可以先 group_sessions 看谁在跑），"
            + "并把「因并发上限暂缓」这件事告诉用户。",
        );
      }
      if (result.accepted === "blocked") {
        const why = result.blocked === "permission" ? "等用户授权（危险操作确认）" : "等用户回答问题";
        return textResult(
          `没派发：「${hit.row.name ?? "(未命名)"}」正卡在${why}，须由用户处理，我不代答，也不会硬塞指令。\n`
            + `把这个情况汇报给用户（说明是哪个会话、卡在什么上），等用户处理完再派。`,
        );
      }
      const accepted =
        result.accepted === "queued"
          ? "已排队（目标正在跑，指令排在当前轮之后）"
          : result.accepted === "handled"
            ? "已被它自己的扩展命令直接处理（没进模型）"
            : "已开跑";
      return textResult(
        `已派发到「${hit.row.name ?? "(未命名)"}」（id=${hit.row.sessionId.slice(0, 8)}）：${accepted}；当前状态：${describeState(result)}。\n`
          + `我不等它跑完。要看进展稍后 session_read 读一次，有结论再汇报给用户。`,
      );
    },
  };

  const sessionSpawn: ToolDefinition = {
    name: "session_spawn",
    label: "Spawn a session in this group",
    description:
      "在**本分组**里新建一个普通 agent 会话（会出现在侧栏该分组下），可选立刻给它派一条任务。"
      + "适合「这事开个新会话去做」的场合：新会话有自己的上下文，不污染已有会话；"
      + "用户同意代他开新会话时再用（cwd 只能在本分组目录内，越界会被拒）。",
    promptSnippet: "在本分组新建一个普通 agent 会话并按需派活",
    promptGuidelines: [
      "开新会话是会产生可见副作用的动作：用户明确说「开个新会话做 X」或同意后再用，不要自己开会话。",
      "name 给一句能看懂的短标题（≤30 字），用户在侧栏要能认出来。",
      "task 写成一条自包含的指令：新会话没有当前对话的上下文。",
    ],
    parameters: Type.Object({
      name: Type.Optional(Type.String({ description: "新会话标题（侧栏展示，≤30 字）" })),
      task: Type.Optional(Type.String({ description: "立刻派给它的任务（自包含，新会话看不到我们这边的上下文）" })),
      cwd: Type.Optional(Type.String({ description: "子目录（默认 = 分组目录本身；只能落在分组目录内）" })),
    }),
    async execute(_id, params) {
      const p = params as { name?: string; task?: string; cwd?: string };
      const created = await api.spawnSession({
        ...(p.name?.trim() ? { name: p.name.trim().slice(0, 30) } : {}),
        ...(p.task?.trim() ? { task: p.task.trim() } : {}),
        ...(p.cwd?.trim() ? { cwd: p.cwd.trim() } : {}),
      });
      return textResult(
        `已在分组内新建会话「${p.name?.trim() || "(未命名)"}」（id=${created.sessionId.slice(0, 8)}，cwd=${created.cwd}）`
          + `${created.dispatched ? "，任务已派发（不等到完成，稍后可 session_read 看进展）" : "，还没派任务"}。\n`
          + `侧栏会立刻出现这一行；用户想接手就直接点它。`,
      );
    },
  };

  const scheduleList: ToolDefinition = {
    name: "schedule_list",
    label: "List schedules",
    description: "列出我（编排者）的定时任务：表达式、指令、启用状态、上次触发时间。",
    promptSnippet: "列出我的定时任务",
    parameters: Type.Object({}),
    async execute() {
      const list = api.listSchedules();
      if (list.length === 0) return textResult("（还没有定时任务）");
      return textResult(
        list
          .map(
            (s) =>
              `- ${s.id} · ${s.expr}${s.enabled ? "" : "（已停用）"} · 上次触发 ${s.lastRunAt > 0 ? new Date(s.lastRunAt).toLocaleString() : "从未"}${s.note ? ` · ${s.note}` : ""}\n  任务：${s.task}`,
          )
          .join("\n"),
      );
    },
  };

  const scheduleSet: ToolDefinition = {
    name: "schedule_set",
    label: "Set a schedule",
    description:
      "创建或更新一条定时任务：到点时宿主会自动把 task 注入到我的对话（source=定时任务），我按它行动。"
      + "表达式两种：`every:N`（每 N 分钟，1~1440）或 `daily:HH:MM`（每天本地时间定点）。"
      + "只帮用户建他明确同意的定时任务（会说「每天…」「每隔…提醒我」这类）；"
      + "带 id 更新已有条目，不带 id 新建。上限 20 条。",
    promptSnippet: "创建/更新定时任务（宿主到点注入）",
    promptGuidelines: [
      "task 必须自包含：到点时只看这一句话，看不到创建时的对话上下文。",
      "定时任务每轮都是真实模型调用：创建前向用户确认频率与内容，不要自作主张。",
    ],
    parameters: Type.Object({
      expr: Type.String({ description: "every:N（分钟 1~1440）或 daily:HH:MM（本地时区，24h 制）" }),
      task: Type.String({ description: "到点注入给我的指令（自包含，≤500 字）" }),
      id: Type.Optional(Type.String({ description: "更新已有任务时传它的 id；新建省略" })),
      enabled: Type.Optional(Type.Boolean({ description: "默认 true；false = 暂停（保留条目）" })),
      note: Type.Optional(Type.String({ description: "备注（列表展示用，≤80 字）" })),
    }),
    async execute(_id, params) {
      const p = params as {
        expr?: string;
        task?: string;
        id?: string;
        enabled?: boolean;
        note?: string;
      };
      const body = (p.task ?? "").trim();
      if (!body) return textResult("task 为空：写清到点要做什么（自包含，到点时只看这句话）。");
      // 表达式先验（错误信息给可执行示例）
      const { parseScheduleExpr } = await import("./super-schedule");
      const expr = parseScheduleExpr(p.expr);
      if (!expr) {
        return textResult(
          `表达式不合法：${p.expr}。只支持两种：every:N（N=分钟数 1~1440，如 every:30）或 daily:HH:MM（本地时区 24h 制，如 daily:09:30）。`,
        );
      }
      const existing = api.listSchedules();
      const current = p.id ? existing.find((s) => s.id === p.id) : undefined;
      if (p.id && !current) return textResult(`找不到定时任务 ${p.id}：用 schedule_list 先看有哪些。`);
      const entry: SuperScheduleItem = {
        id: current?.id ?? `sched-${String(Date.now()).slice(0, 13)}-${Math.random().toString(36).slice(2, 4).padEnd(2, "0")}`,
        expr: p.expr!.trim().toLowerCase(),
        task: body.slice(0, 500),
        enabled: p.enabled === false ? false : true,
        lastRunAt: current?.lastRunAt ?? 0,
        ...(p.note?.trim() ? { note: p.note.trim().slice(0, 80) } : {}),
      };
      const result = api.upsertSchedule(entry);
      if (!result.ok) return textResult(`保存失败：${result.error}`);
      return textResult(
        `已${current ? "更新" : "创建"}定时任务 ${entry.id}（${entry.expr}${entry.enabled ? "" : "，已停用"}）：${entry.task}`,
      );
    },
  };

  const scheduleRemove: ToolDefinition = {
    name: "schedule_remove",
    label: "Remove a schedule",
    description: "删除一条定时任务（用户明确要求取消某个定时任务时用）。",
    promptSnippet: "删除定时任务",
    parameters: Type.Object({
      id: Type.String({ description: "要删除的任务 id（schedule_list 里看）" }),
    }),
    async execute(_id, params) {
      const p = params as { id?: string };
      if (!p.id) return textResult("缺少任务 id：用 schedule_list 先看有哪些。");
      const { removed } = api.removeSchedule(p.id);
      return textResult(removed ? `已删除定时任务 ${p.id}` : `没找到定时任务 ${p.id}`);
    },
  };

  const sessionAbort: ToolDefinition = {
    name: "session_abort",
    label: "Abort a session run",
    description: "中止本分组内某个会话正在跑的这一轮（用户说「停掉它」时用）。只能中止已加载的会话。",
    promptSnippet: "中止本分组内某个会话的运行",
    promptGuidelines: ["中止是不可逆动作：只在用户明确要求停掉某个会话时调用，并在汇报里说明停了哪个会话。"],
    parameters: Type.Object({
      ref: Type.String({ description: "目标会话：sessionId（可前缀）/ 名字 / 路径" }),
    }),
    async execute(_id, params) {
      const p = params as { ref?: string };
      const hit = await resolve(p.ref ?? "");
      if ("error" in hit) return textResult(hit.error);
      const result = await api.abortSibling(hit.row);
      if (!result.ok) return textResult(`没中止：「${hit.row.name ?? "(未命名)"}」${result.error ?? "原因未知"}`);
      return textResult(`已中止「${hit.row.name ?? "(未命名)"}」（id=${hit.row.sessionId.slice(0, 8)}）的当前轮。`);
    },
  };

  const sessionAnswer: ToolDefinition = {
    name: "session_answer",
    label: "Answer a sibling session's pending dialog",
    description:
      "处理本分组内某个会话正在等你处理的对话框（授权确认 / 提问）。"
      + "不传 dialogId 时先列出待答项；传了 dialogId 才作答。"
      + "代答**必须**有用户明确结论（authorizedBy=user）；白名单为空时不能自行放行（默认全上报）。",
    promptSnippet: "列出/转达兄弟会话的待答对话框",
    promptGuidelines: [
      "先不传 dialogId 调一次，拿到待答项与选项原文；多个待答时逐个向用户汇报。",
      "只有用户明确说了「允许/拒绝」才能传 authorizedBy=user 代答；拿不准就继续问，不要自己拍板。",
      "代答后告诉用户你代他们做了什么（哪个会话、哪条命令、选了什么）。",
      "返回 needs-user 说明不能自动放行：把 reason 如实转达给用户，别重试。",
    ],
    parameters: Type.Object({
      ref: Type.String({ description: "目标会话：sessionId（可前缀）/ 名字 / 路径" }),
      dialogId: Type.Optional(Type.String({ description: "要作答的对话框 id（不传 = 只列出待答项）" })),
      choice: Type.Optional(Type.String({ description: "回写的选项原文（逐字照拄选项列表）" })),
      authorizedBy: Type.Optional(
        Type.Unsafe<"user">(
          Type.String({ description: "传 user = 用户已明确给出该结论（只允许这个值）" }),
        ),
      ),
      reason: Type.Optional(Type.String({ description: "向用户转达的一句依据（审计用，不参与判定）" })),
    }),
    async execute(_id, params) {
      const p = params as { ref?: string; dialogId?: string; choice?: string; authorizedBy?: string; reason?: string };
      const hit = await resolve(p.ref ?? "");
      if ("error" in hit) return textResult(hit.error);
      const label = hit.row.name ?? "(未命名)";
      const pendings = api.listSiblingDialogs(hit.row);
      if (pendings.length === 0) {
        return textResult(`「${label}」（id=${hit.row.sessionId.slice(0, 8)}）现在没有待答对话框。`);
      }
      if (!p.dialogId) {
        const lines = pendings.map((d) =>
          [
            `- dialogId: ${d.dialogId}`,
            `  类型: ${d.isPermission ? "permission（危险命令确认）" : `${d.kind}（提问/输入）`}`,
            `  标题: ${d.title.replace(/\s+/g, " ").slice(0, 200)}`,
            ...(d.command ? [`  命令: ${d.command.slice(0, 200)}`] : []),
            ...(d.message ? [`  说明: ${d.message.replace(/\s+/g, " ").slice(0, 200)}`] : []),
            `  选项: ${d.options.join(" / ") || "(无选项)"}`,
          ].join("\n"),
        );
        return textResult(
          `「${label}」有 ${pendings.length} 个待答对话框：\n${lines.join("\n")}\n\n`
            + `先向用户汇报并拿到结论，再用 session_answer(ref=…, dialogId=…, choice=\"<选项原文>\", authorizedBy=user) 转达。`,
        );
      }
      const target = pendings.find((d) => d.dialogId === p.dialogId);
      if (!target) {
        return textResult(
          `没找到对话框 ${p.dialogId}（可能已作答/已超时）。当前待答：${pendings.map((d) => d.dialogId).join(" / ")}`,
        );
      }
      const byUser = p.authorizedBy === "user";
      const result = api.answerSiblingDialog(hit.row, p.dialogId, {
        ...(p.choice ? { choice: p.choice } : {}),
        ...(byUser ? { authorizedByUser: true } : {}),
      });
      if (result.status === "error") return textResult(`没作答：${result.reason}`);
      if (result.status === "needs-user") {
        const policy = api.approvalPolicySummary();
        return textResult(
          `不能自动放行：${result.reason}\n`
            + `放权策略：${policy.path}（白名单 ${policy.allowCount} 条 / 黑名单 ${policy.denyCount} 条；为空 = 全上报）。\n`
            + `把这句话如实转达给用户，并向用户要结论；拿到后带 authorizedBy=user 重试。可选：${result.options.join(" / ")}`,
        );
      }
      return textResult(
        `已代答「${label}」的 ${target.isPermission ? "授权确认" : "提问"}：${result.choice}\n`
          + `授权来源：${result.authority === "user" ? "用户（你转达）" : `白名单自动放行（${result.rule ?? ""}）`}`
          + `${result.auditWritten ? "" : "；⚠️ 审计写入失败"}\n`
          + `在汇报里说明这次代答（哪个会话、什么命令/问题、选了什么）。`,
      );
    },
  };

  const approvalPush: ToolDefinition = {
    name: "approval_push",
    label: "Push a decision to the approval queue",
    description:
      "把一件你必须让用户拍板的事放进用户的**审批队列**（桌面端右栏「审批」），用户裁决后你会收到一条转告。"
      + "适用：需要授权的危险动作（permission）、拿不准的取舍（question）、需求状态推进的确权（status-advance）、"
      + "验收结论（acceptance）。这是异步的：入队后接着做不依赖它的事，不要原地等，也不要再用 ask_user 问同一件事。",
    promptSnippet: "把待裁决事项放进用户的审批队列",
    promptGuidelines: [
      "不确定的判断 / 验收 / 状态推进请示入队，不要自己拍板。",
      "status-advance 必须先完成逐条核验（base.md 假账防线）再入队，把核验证据写进 agentAssessment：逐项列核对了什么、结果如何；没核验就入队等于让用户替你背书。",
      "title 一句话说清要裁决什么；options 给 2~4 个选项原文、推荐项放第一个，并在 agentAssessment 里写明推荐理由。",
      "同一件事只入队一次；收到裁决后按裁决执行，并把结果汇报给用户。",
    ],
    parameters: Type.Object({
      type: Type.Unsafe<ApprovalQueueType>(
        Type.String({
          description: "permission（授权）| question（请示）| status-advance（状态推进）| acceptance（验收）",
        }),
      ),
      title: Type.String({ description: "一句话说清要裁决什么（≤200 字）" }),
      detail: Type.String({ description: "背景与依据：要做什么、为什么需要裁决、影响范围" }),
      options: Type.Optional(
        Type.Array(Type.String({ description: "选项原文" }), {
          description: "可点的选项原文（2~4 个，推荐项在前）；不传 = 只有「同意 / 拒绝」",
        }),
      ),
      agentAssessment: Type.Optional(
        Type.String({ description: "你的判断与核验证据（status-advance 必填）：结论 + 依据" }),
      ),
      risk: Type.Optional(
        Type.Unsafe<ApprovalQueueRisk>(
          Type.String({ description: "hard-deny（硬黑名单：sudo/生产写/git push…）| needs-user | policy-allowed" }),
        ),
      ),
    }),
    async execute(_id, params) {
      const p = params as {
        type?: string;
        title?: string;
        detail?: string;
        options?: string[];
        agentAssessment?: string;
        risk?: string;
      };
      const type = p.type as ApprovalQueueType;
      if (!APPROVAL_PUSH_TYPES.includes(type)) {
        return textResult(`type 不合法：${p.type ?? "(空)"}。只能是 ${APPROVAL_PUSH_TYPES.join(" | ")}。`);
      }
      const title = (p.title ?? "").trim();
      if (!title) return textResult("title 为空：用一句话写清要用户裁决什么。");
      const detail = (p.detail ?? "").trim();
      if (!detail) {
        return textResult("detail 为空：写明背景与依据（要做什么、为什么需要裁决）。只给标题，用户没法判断。");
      }
      // 用户在队列里是「点选项即裁决」：没有选项就点不了，所以缺省给一对通用选项。
      const options = (p.options ?? []).map((o) => String(o).trim()).filter(Boolean).slice(0, 8);
      const assessment = (p.agentAssessment ?? "").trim();
      if (type === "status-advance" && !assessment) {
        return textResult(
          "status-advance 必须带 agentAssessment：先完成逐条核验，再把核对了什么、结果如何写进去（假账防线）。",
        );
      }
      const risk = p.risk as ApprovalQueueRisk | undefined;
      const result = api.enqueueApproval({
        type,
        title: title.slice(0, 200),
        detail,
        options: options.length >= 2 ? options : ["同意", "拒绝"],
        ...(assessment ? { agentAssessment: assessment } : {}),
        ...(risk && APPROVAL_PUSH_RISKS.includes(risk) ? { risk } : {}),
      });
      if (!result.ok) return textResult(`没入队：${result.error ?? "原因未知"}`);
      return textResult(
        `已入队（${approvalTypeLabel(type)}）：${title.slice(0, 200)}\n`
          + `用户裁决后你会收到通知。这期间不要重复入队，也不要再用 ask_user 问同一件事；先做不依赖它的部分。`,
      );
    },
  };

  return [
    groupSessions,
    sessionRead,
    sessionAsk,
    sessionAnswer,
    approvalPush,
    sessionSpawn,
    scheduleList,
    scheduleSet,
    scheduleRemove,
    sessionAbort,
  ];
}
