/**
 * 右侧栏视图记忆（需求 / 队列 / 审批）——按会话记。
 *
 * 用户场景：super agent（编排者）会话关注「审批」，普通需求会话关注「队列」；
 * 每个会话记住自己上次选中的 tab，切会话自动恢复，不再全局串台。
 *
 * 读取优先级（resolvePanelTab）：
 * 1. 会话记忆：该会话上次亲手选过的 tab（per-session map，本文件维护）
 * 2. 全局兜底：REQ-402/DSH-REQ-480 的旧全局键继续维护——从没在该会话切过 tab 时，
 *    沿用「最近一次用户手选」的升级前行为；全新安装回落「需求」
 * 3. sessionId 还没有（启动瞬间）：null = 保持现状
 *
 * 存储：localStorage（跨重启保留；纯 UI 偏好，丢了也只是回到默认视图）。
 * 从 RequirementPanel 抽出来带单测（同 reqPanel.ts / diffViewMemory.ts 先例）。
 */

export type PanelTab = "req" | "queue" | "approval";

export const PANEL_TABS: readonly PanelTab[] = ["req", "queue", "approval"];

/** 旧全局键（REQ-402/DSH-REQ-480）：作兜底继续写，没记过的会话沿用最近一次全局选择。 */
const GLOBAL_KEY = "desktop-agent:req-panel-tab";
/** 每会话记忆键：sessionId → { tab, at }。 */
const SESSION_KEY = "desktop-agent:req-panel-tab-by-session";
/** 最多记多少个会话（超出丢最久没动的），防 localStorage 无限长。 */
const MAX_SESSION_ENTRIES = 60;

export function isPanelTab(value: unknown): value is PanelTab {
  return typeof value === "string" && (PANEL_TABS as readonly string[]).includes(value);
}

function readMap(key: string): Record<string, unknown> {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeMap(key: string, value: Record<string, unknown>): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    /* 隐私模式/配额满：记忆失效不影响功能 */
  }
}

/** 全局兜底 tab（旧键存的是裸字符串，脏值一律回「需求」）。 */
export function readGlobalTab(): PanelTab {
  try {
    const saved = globalThis.localStorage?.getItem(GLOBAL_KEY);
    return isPanelTab(saved) ? saved : "req";
  } catch {
    return "req";
  }
}

/** 写全局兜底（每次手选都更新；与有没有会话上下文无关）。 */
export function writeGlobalTab(tab: PanelTab): void {
  try {
    globalThis.localStorage?.setItem(GLOBAL_KEY, tab);
  } catch {
    /* 同上 */
  }
}

/** 该会话上次选中的 tab；没记过 / 值脏 → null。 */
export function readSessionTab(sessionId: string | null): PanelTab | null {
  if (!sessionId) return null;
  const entry = readMap(SESSION_KEY)[sessionId];
  return entry !== null &&
    typeof entry === "object" &&
    isPanelTab((entry as { tab?: unknown }).tab)
    ? ((entry as { tab: PanelTab }).tab)
    : null;
}

/** 记住该会话选中的 tab（顺带剪枝：超上限丢最久没动的）。 */
export function writeSessionTab(sessionId: string, tab: PanelTab): void {
  if (!sessionId) return;
  const store = readMap(SESSION_KEY) as Record<string, { tab?: unknown; at?: unknown }>;
  store[sessionId] = { tab, at: Date.now() };
  const ids = Object.keys(store);
  if (ids.length > MAX_SESSION_ENTRIES) {
    ids
      .sort((a, b) => (Number(store[a]?.at) || 0) - (Number(store[b]?.at) || 0))
      .slice(0, ids.length - MAX_SESSION_ENTRIES)
      .forEach((id) => delete store[id]);
  }
  writeMap(SESSION_KEY, store as Record<string, unknown>);
}

/**
 * 切会话该显示哪个 tab：会话记忆优先，其次全局兜底（最近一次手选，全新安装即「需求」）。
 * sessionId 为空时返回 null（保持现状，别在启动瞬间乱跳）。
 */
export function resolvePanelTab(sessionId: string | null): PanelTab | null {
  if (!sessionId) return null;
  return readSessionTab(sessionId) ?? readGlobalTab();
}
