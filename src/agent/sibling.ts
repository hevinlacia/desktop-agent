/**
 * 跨会话（sibling）操作的纯函数层（REQ-443）。
 *
 * super agent 要管组内其它会话，需要三件纯逻辑：
 * 1. 「怎么找到用户/模型说的那个会话」——ref 解析（路径 / sessionId 前缀 / 名字唯一匹配）；
 * 2. 「读多少」——尾部消息切片与文本截断（这里是 token 预算的唯一闸门）；
 * 3. 「怎么描述」——把会话行拼成一行文本给模型看（摘要优先，禁止全量 dump）。
 *
 * 活体部分（真正去 load runtime、prompt、abort）在 host.ts，依赖 pi SDK，不放这里。
 */
import type { SessionSummary } from "@shared/protocol";

/** 一行会话摘要（侧栏列表 + super agent 工具输出共用同一形状）。 */
export interface SiblingRow {
  path: string;
  sessionId: string;
  name: string | null;
  cwd: string;
  modifiedMs: number;
  messageCount: number;
  /** 池内实时状态：正在跑（流式/压缩）。 */
  running: boolean;
  /** 待答对话框类型；null = 没卡住。 */
  pendingKind: "question" | "permission" | null;
}

/** 单条消息截断上限（字符数）：工具输出是 super agent 的上下文预算，必须硬截。 */
export const SIBLING_TEXT_MAX = 1200;
/** 默认读最近多少条消息；上限 40（再多就该让模型分批读或只看结论）。 */
export const SIBLING_TAIL_DEFAULT = 8;
export const SIBLING_TAIL_MAX = 40;
/** 列表类输出的默认行数上限。 */
export const SIBLING_ROWS_MAX = 20;

/** 文本截断：超出加省略号标记，保留尾部（结论通常在后面）。 */
export function clipText(text: string, max = SIBLING_TEXT_MAX): string {
  const s = text.replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  return `…${s.slice(s.length - max)}`;
}

/** 把 limit 夹到 [1, SIBLING_TAIL_MAX]，非法值回默认。 */
export function clampTailLimit(limit: number | undefined): number {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n) || n <= 0) return SIBLING_TAIL_DEFAULT;
  return Math.min(SIBLING_TAIL_MAX, n);
}

/** 取尾部一页（不修改原数组）；skipFromEnd 供「再往前读」用。 */
export function tailSlice<T>(items: readonly T[], limit: number, skipFromEnd = 0): { items: T[]; hasMore: boolean } {
  const end = Math.max(0, items.length - Math.max(0, Math.floor(skipFromEnd)));
  const start = Math.max(0, end - Math.max(1, Math.floor(limit)));
  return { items: items.slice(start, end), hasMore: start > 0 };
}

/** 一行摘要的紧凑文本（人类与模型都读得懂；不含消息正文）。 */
export function describeSiblingRow(row: SiblingRow, now = Date.now()): string {
  const flags: string[] = [];
  if (row.running) flags.push("运行中");
  if (row.pendingKind === "permission") flags.push("等授权");
  else if (row.pendingKind === "question") flags.push("等回答");
  const state = flags.length ? flags.join("/") : "空闲";
  const name = row.name?.trim() || "(未命名)";
  return [
    `- ${name}`,
    `  id=${row.sessionId.slice(0, 8)}`,
    `  ${state}`,
    `消息 ${row.messageCount}`,
    `最近活跃 ${ageLabel(row.modifiedMs, now)}`,
    `路径 ${row.path}`,
  ].join(" · ");
}

/** 相对时间（只做粗粒度，够模型判断"还活着没有"）。 */
export function ageLabel(modifiedMs: number, now = Date.now()): string {
  if (!Number.isFinite(modifiedMs) || modifiedMs <= 0) return "未知";
  const diff = Math.max(0, now - modifiedMs);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

/** 列表排序：卡住的排最前（super agent 先处理等人/等授权的），再按最近活跃；当前会话排除。 */
export function orderSiblingRows(rows: readonly SiblingRow[], excludePath?: string | null): SiblingRow[] {
  const weight = (r: SiblingRow): number =>
    r.pendingKind === "question" ? 0 : r.pendingKind === "permission" ? 1 : r.running ? 2 : 3;
  return rows
    .filter((r) => (excludePath ? r.path !== excludePath : true))
    .slice()
    .sort((a, b) => weight(a) - weight(b) || b.modifiedMs - a.modifiedMs);
}

/** 会话行 → 展示文本（工具输出主体）；超上限时明确告知还有多少条被截掉。 */
export function renderSiblingRows(rows: readonly SiblingRow[], now = Date.now(), max = SIBLING_ROWS_MAX): string {
  if (rows.length === 0) return "（该分组没有其它会话）";
  const shown = rows.slice(0, max);
  const lines = shown.map((r) => describeSiblingRow(r, now));
  if (rows.length > shown.length) lines.push(`…还有 ${rows.length - shown.length} 个会话未列出（用 filter 收窄或分批读）`);
  return lines.join("\n");
}

export type SiblingMatch =
  | { ok: true; row: SiblingRow }
  | { ok: false; error: string; candidates: Array<{ sessionId: string; name: string | null }> };

/**
 * ref 解析优先级：完整路径 → sessionId（可带 session- 前缀，支持唯一前缀）→ 名字（精确，再唯一子串）。
 * 命中多条一律报候选，不瞎猜（和 `/resume-session` 的口径一致）。
 */
export function matchSiblingRef(ref: string, rows: readonly SiblingRow[]): SiblingMatch {
  const raw = (ref ?? "").trim();
  if (!raw) return { ok: false, error: "ref 为空", candidates: [] };
  const byPath = rows.find((r) => r.path === raw);
  if (byPath) return { ok: true, row: byPath };

  const idQuery = normalizeId(raw);
  if (idQuery) {
    const prefix = rows.filter((r) => normalizeId(r.sessionId).startsWith(idQuery));
    const exact = prefix.filter((r) => normalizeId(r.sessionId) === idQuery);
    if (exact.length === 1) return { ok: true, row: exact[0]! };
    if (exact.length > 1) return ambiguous(exact);
    if (prefix.length === 1) return { ok: true, row: prefix[0]! };
    if (prefix.length > 1) return ambiguous(prefix);
  }

  const nameQuery = raw.toLowerCase();
  const exactName = rows.filter((r) => (r.name ?? "").toLowerCase() === nameQuery);
  if (exactName.length === 1) return { ok: true, row: exactName[0]! };
  if (exactName.length > 1) return ambiguous(exactName);
  const fuzzy = rows.filter((r) => (r.name ?? "").toLowerCase().includes(nameQuery));
  if (fuzzy.length === 1) return { ok: true, row: fuzzy[0]! };
  if (fuzzy.length > 1) return ambiguous(fuzzy);
  return { ok: false, error: `没找到会话：${raw}（用 group_sessions 先看都有哪些）`, candidates: [] };
}

/** id 归一化：去 session- 前缀、去非字母数字、小写（与 pi 的 id 比较口径一致）。 */
export function normalizeId(raw: string | null | undefined): string {
  return (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^session-/, "")
    .replace(/[^0-9a-z]/g, "");
}

function ambiguous(rows: readonly SiblingRow[]): SiblingMatch {
  return {
    ok: false,
    error: `ref 命中 ${rows.length} 个会话，请用更完整的 sessionId 或路径`,
    candidates: rows.slice(0, 8).map((r) => ({ sessionId: r.sessionId, name: r.name })),
  };
}

/**
 * 巡检到点判断（REQ-443 P2）：从没巡检过（lastAt=0）视为到点；间隔按分钟换算成毫秒。
 * 抽成纯函数是为了让「开关关了 / 间隔非法 / 刚巡检过」这三条分支能被单测覆盖。
 */
export function patrolDue(lastAt: number, now: number, intervalMs: number): boolean {
  if (!(intervalMs > 0)) return false;
  return now - lastAt >= intervalMs;
}

/**
 * cwd 是否落在分组目录内（含子目录）。super agent 只允许在自己分组里新建会话，
 * 越界一律拒绝——否则模型一句 `cwd: "/etc"` 就能在任意目录开会话。
 */
export function isWithinGroup(groupPath: string, cwd: string): boolean {
  const root = groupPath.replace(/\/+$/, "");
  const target = cwd.replace(/\/+$/, "");
  if (!root) return false;
  return target === root || target.startsWith(root + "/");
}

/** SessionSummary + 池内状态 → 一行（host 侧拼装用；纯函数便于单测）。 */
export function toSiblingRow(
  summary: SessionSummary,
  state: { running: boolean; pendingKind: "question" | "permission" | null } | undefined,
): SiblingRow {
  return {
    path: summary.path,
    sessionId: summary.sessionId,
    name: summary.name,
    cwd: summary.cwd,
    modifiedMs: summary.modifiedMs,
    messageCount: summary.messageCount,
    running: state?.running ?? false,
    pendingKind: state?.pendingKind ?? null,
  };
}
