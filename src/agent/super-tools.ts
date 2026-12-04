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
import type { PromptOutcome } from "@shared/protocol";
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
  abortSibling: (row: SiblingRow) => Promise<{ ok: boolean; error?: string }>;
  /** 在分组目录里新建普通 agent 会话（可选立刻派活）。cwd 越界由宿主拒绝。 */
  spawnSession: (opts: { cwd?: string; name?: string; task?: string }) => Promise<{
    sessionId: string;
    sessionFile: string;
    cwd: string;
    dispatched: boolean;
  }>;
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
          const who = m.role === "user" ? (m.injected ? "Super 派发" : "用户") : m.role === "assistant" ? "助手" : m.role;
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

  return [groupSessions, sessionRead, sessionAsk, sessionSpawn, sessionAbort];
}
