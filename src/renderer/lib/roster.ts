/**
 * 需求栏产品/测试下拉的名单纯函数（DSK-REQ-500）。
 *
 * 名单来自 hub config（`productRoster`/`testerRoster`），hub 在每次绑定需求时自动
 * 记入邮箱（去重）并刷新 `lastUsedAt`。桌面端只做展示层排序：
 * 「最近使用」前 10 条置顶，其余按名单原顺序归入「全部名单」。
 */
import type { PanelRosterEntry } from "@shared/protocol";

/** 「最近使用」置顶条数。 */
export const RECENT_LIMIT = 10;

/** 下拉选项（value = 写进需求 meta 的邮箱）。 */
export interface RosterOption {
  value: string;
  label: string;
}

/** 展示名：有中文名时「名（邮箱）」，否则纯邮箱（只填邮箱也够用，名字后补）。 */
export function rosterOption(entry: PanelRosterEntry): RosterOption {
  return {
    value: entry.email,
    label: entry.name && entry.name !== entry.email ? `${entry.name}（${entry.email}）` : entry.email,
  };
}

/**
 * 名单分组：最近使用（lastUsedAt 倒序取前 N）+ 其余保持名单原顺序。
 *
 * 名单长度 ≤ N 时 `rest` 为空（渲染层据此决定是否分 optgroup）；
 * 用过的条目超过 N 时，第 N+1 条之后按名单顺序落进 `rest`。
 */
export function splitRosterByUsage(entries: PanelRosterEntry[]): {
  recent: PanelRosterEntry[];
  rest: PanelRosterEntry[];
} {
  const recent = entries
    .filter((e) => e.lastUsedAt)
    .sort((a, b) => (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? ""))
    .slice(0, RECENT_LIMIT);
  const used = new Set(recent.map((e) => e.email.toLowerCase()));
  return { recent, rest: entries.filter((e) => !used.has(e.email.toLowerCase())) };
}

/**
 * 本地把刚绑定的邮箱标成「刚用过」：hub 的真值是 PATCH 后自动刷新的 `lastUsedAt`，
 * 这里先在内存名单里对齐，避免为了看到它跳到首位而等下一次拉名单。
 * 邮箱大小写不敏感；名单里没有的邮箱（如名单外手填）就地补一条。
 */
export function markRosterUsed(entries: PanelRosterEntry[], raw: string, now: string): PanelRosterEntry[] {
  const emails = raw
    .split(/[,，;；]/)
    .map((e) => e.trim())
    .filter(Boolean);
  if (emails.length === 0) return entries;
  const next = entries.map((entry) =>
    emails.some((email) => email.toLowerCase() === entry.email.toLowerCase())
      ? { ...entry, lastUsedAt: now }
      : entry,
  );
  for (const email of emails) {
    if (!next.some((entry) => entry.email.toLowerCase() === email.toLowerCase())) {
      next.push({ name: email, email, lastUsedAt: now });
    }
  }
  return next;
}

/** 下拉里「手填邮箱」哨兵值（DSK-REQ-500）：选中后原地切成输入框，不当作邮箱写库。 */
export const MANUAL_ROSTER_VALUE = "__manual__";

/**
 * 手填邮箱归一：支持逗号/分号/空白分隔多个（与 hub meta `product`/`tester` 多值口径一致），
 * 统一用「, 」连接。任一项不是邮箱形态就返回 null（调用方提示重填），不做宽松猜测。
 */
export function normalizeManualEmail(raw: string): string | null {
  const parts = raw
    .split(/[,，;；\s]+/)
    .map((v) => v.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  if (!parts.every((p) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p))) return null;
  return parts.join(", ");
}
