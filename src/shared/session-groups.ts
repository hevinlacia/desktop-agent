/**
 * 会话分组与会话开关（纯函数）。
 *
 * 模型（REQ-341）：
 * - 分组 = 一个工作目录。会话在磁盘上本来就按 cwd 分目录存放，这里只是把它显式化管理。
 * - 每个分组记一份「打开的会话」清单（session 文件路径），持久化在 config.json，
 *   所以关掉应用再打开，那几条会话仍然在（前提：文件还在）。
 * - 不在「打开」清单里的会话 = 已关闭 → 进「历史会话」，按最后活跃时间倒序、分页展示。
 */
import type { SessionGroup } from "./protocol";

/** 历史会话一页条数（用户口径：一页只展示最近的 30 个）。 */
export const HISTORY_PAGE_SIZE = 30;

export interface GroupState {
  groups: SessionGroup[];
  activeGroupId: string | null;
  /** groupId → 打开的会话路径（最近的在前）。 */
  openSessions: Record<string, string[]>;
}

/** 取目录展示名：取最后一段，去掉空的尾斜杠。根目录返回 "/"。 */
export function labelForPath(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, "");
  if (!trimmed) return path.startsWith("/") ? "/" : path;
  const parts = trimmed.split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

/** 造一个分组 id：路径 + 时间戳，够稳且可读（不引第三方 uuid）。 */
export function newGroupId(path: string, now = Date.now()): string {
  const slug = labelForPath(path).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `${slug || "group"}-${now.toString(36)}`;
}

function samePath(a: string, b: string): boolean {
  return a.replace(/[/\\]+$/, "") === b.replace(/[/\\]+$/, "");
}

/**
 * 迁移 + 兜底：老配置只有 cwd，没有分组 → 用它种一个分组；
 * activeGroupId 丢了或指向不存在的分组 → 指到第一个。
 */
export function ensureGroups(state: GroupState, cwd: string): GroupState {
  const groups = [...state.groups];
  if (groups.length === 0) {
    groups.push({ id: newGroupId(cwd, 0), path: cwd, label: labelForPath(cwd) });
  }
  const active = groups.some((g) => g.id === state.activeGroupId)
    ? (state.activeGroupId as string)
    : groups[0]!.id;
  return { ...state, groups, activeGroupId: active };
}

export function activeGroup(state: GroupState): SessionGroup | undefined {
  return state.groups.find((g) => g.id === state.activeGroupId);
}

/** 新建分组；目录已存在于某个分组时直接复用（返回 existingId）。 */
export function addGroup(
  state: GroupState,
  path: string,
  now = Date.now(),
): { state: GroupState; group: SessionGroup; existing: boolean } {
  const found = state.groups.find((g) => samePath(g.path, path));
  if (found) return { state: { ...state, activeGroupId: found.id }, group: found, existing: true };
  const group: SessionGroup = { id: newGroupId(path, now), path, label: labelForPath(path) };
  return {
    state: { groups: [...state.groups, group], activeGroupId: group.id, openSessions: state.openSessions },
    group,
    existing: false,
  };
}

export function removeGroup(state: GroupState, groupId: string): GroupState {
  const groups = state.groups.filter((g) => g.id !== groupId);
  const openSessions = { ...state.openSessions };
  delete openSessions[groupId];
  const activeGroupId =
    state.activeGroupId === groupId ? (groups[0]?.id ?? null) : state.activeGroupId;
  return { groups, activeGroupId, openSessions };
}

/** 重命名分组：只改 label（id 与 path 不变——id 是 openSessions 的 key，改了会丢清单）。 */
export function renameGroup(state: GroupState, groupId: string, label: string): GroupState {
  const trimmed = label.trim();
  if (!trimmed) return state;
  const hit = state.groups.find((g) => g.id === groupId);
  if (!hit || hit.label === trimmed) return state;
  return {
    ...state,
    groups: state.groups.map((g) => (g.id === groupId ? { ...g, label: trimmed } : g)),
  };
}

export function setActiveGroup(state: GroupState, groupId: string): GroupState {
  if (!state.groups.some((g) => g.id === groupId)) return state;
  return { ...state, activeGroupId: groupId };
}

/** 打开一个会话：清单里没有才置顶追加（新会话在最上）；已打开的不挪位置——切换不改展示顺序，否则点击后行跳走、像没点上。 */
export function openSession(state: GroupState, groupId: string, sessionPath: string): GroupState {
  const current = state.openSessions[groupId] ?? [];
  if (current.includes(sessionPath)) return state;
  const next = [sessionPath, ...current];
  return { ...state, openSessions: { ...state.openSessions, [groupId]: next } };
}

/** 关闭一个会话：从清单移除（文件不删，之后可在历史会话里找回）。 */
export function closeSession(state: GroupState, groupId: string, sessionPath: string): GroupState {
  const current = state.openSessions[groupId] ?? [];
  return {
    ...state,
    openSessions: { ...state.openSessions, [groupId]: current.filter((p) => p !== sessionPath) },
  };
}

/**
 * 手动拖动排序（DSK-REQ-493）：把 fromPath 移到 toPath 的前/后。
 *
 * 语义：直接重排 openSessions[groupId] 数组。这份顺序本来随 config 持久化
 * （重启自动恢复），手动排序后「关掉当前会话切到清单第一条」的兜底也跟着
 * 用户排的顺序走（排最前 = 最重要 = 兜底优先），与手动排序的意图一致。
 * 展示层的 super agent 顶置（pinSuperAgentFirst）不受影响：数组里 super 的
 * 位置可能被拖动改变，但展示永远把它 pin 到最前。
 * 无变化（from/to 不在清单里、两者相同、分组不存在）返回原 state，
 * 调用方据此跳过持久化（与 renameGroup 的判定约定一致）。
 */
export function reorderOpenSession(
  state: GroupState,
  groupId: string,
  fromPath: string,
  toPath: string,
  place: "before" | "after" = "before",
): GroupState {
  const current = state.openSessions[groupId] ?? [];
  if (fromPath === toPath) return state;
  const from = current.indexOf(fromPath);
  const to = current.indexOf(toPath);
  if (from < 0 || to < 0) return state;
  const next = [...current];
  // 先移除再定位插入点：from 在 to 前面时移除会让 to 的下标前移，重新 indexOf 免去手工修正。
  next.splice(from, 1);
  const insertAt = next.indexOf(toPath) + (place === "after" ? 1 : 0);
  next.splice(insertAt, 0, fromPath);
  return { ...state, openSessions: { ...state.openSessions, [groupId]: next } };
}

/** 记忆上限：只记最近这么多个会话的归属（LRU 由写入顺序保证）。 */
export const SESSION_GROUP_MEMORY_MAX = 200;

/** 记录一个会话的归属分组（REQ-408）：超出上限丢最早记的那批。 */
export function rememberSessionGroup(
  memory: Record<string, string> | undefined,
  sessionPath: string,
  groupId: string,
): Record<string, string> {
  const next: Record<string, string> = { ...(memory ?? {}) };
  // 重插到末尾 = 最近使用
  delete next[sessionPath];
  next[sessionPath] = groupId;
  const keys = Object.keys(next);
  if (keys.length > SESSION_GROUP_MEMORY_MAX) {
    for (const key of keys.slice(0, keys.length - SESSION_GROUP_MEMORY_MAX)) delete next[key];
  }
  return next;
}

/**
 * 分组上次激活的会话（DSH-REQ-475）：切分组时优先回到这条会话。
 *
 * 与 openSessions 的顺序解耦：那份顺序是「打开顺序」，还承担「关掉当前会话后切到哪个」的
 * 兜底语义（REQ-459 注记），重排它会让回落行为变得不可预期——所以记忆单独存一份映射。
 */

/** 写记忆：groupId → 最近激活的会话路径（覆盖写；分组数量有限，不做 LRU）。 */
export function rememberGroupLastSession(
  map: Record<string, string> | undefined,
  groupId: string,
  sessionPath: string,
): Record<string, string> {
  return { ...(map ?? {}), [groupId]: sessionPath };
}

/** 清除某分组的记忆（删分组 / 记忆会话被关闭时用）；无该键返回原引用，调用方可据此跳过落盘。 */
export function clearGroupLastSession(
  map: Record<string, string> | undefined,
  groupId: string,
): Record<string, string> {
  if (!map || !(groupId in map)) return map ?? {};
  const next = { ...map };
  delete next[groupId];
  return next;
}

/**
 * 读记忆：仅当记忆的会话仍在该分组的打开清单里才返回（用户口径：除非之前打开的会话被
 * 关闭了，那就回落默认——返回 undefined 让调用方走清单第一条）。脏指向在这里被拦下。
 */
export function lastActiveSessionFor(
  map: Record<string, string> | undefined,
  groupId: string | null | undefined,
  openPaths: readonly string[],
): string | undefined {
  if (!groupId || !map) return undefined;
  const last = map[groupId];
  return last && openPaths.includes(last) ? last : undefined;
}

/**
 * 决定一个会话应该归到哪个分组（REQ-408）。优先级：
 * 1. 它现在已经登记在某个分组的打开清单里 → 就在那儿；
 * 2. 归属记忆里记过分组且该分组仍存在 → 用它（用户关掉再恢复时回到原组）；
 * 3. cwd 前缀匹配（老会话只有这条）；
 * 4. 都没有 → undefined（调用方决定新建组还是留在激活组）。
 */
export function resolveGroupForSession(
  state: GroupState,
  sessionPath: string,
  sessionCwd: string | undefined,
  memory: Record<string, string> | undefined,
): SessionGroup | undefined {
  for (const group of state.groups) {
    if ((state.openSessions[group.id] ?? []).includes(sessionPath)) return group;
  }
  const remembered = memory?.[sessionPath];
  if (remembered) {
    const hit = state.groups.find((g) => g.id === remembered);
    if (hit) return hit;
  }
  return matchGroupForCwd(state.groups, sessionCwd);
}

/** 把某分组里指向已不存在文件的会话剔掉（应用启动对账用）。 */
export function pruneMissing(
  state: GroupState,
  groupId: string,
  exists: (path: string) => boolean,
): GroupState {
  const current = state.openSessions[groupId] ?? [];
  const next = current.filter(exists);
  if (next.length === current.length) return state;
  return { ...state, openSessions: { ...state.openSessions, [groupId]: next } };
}

/** 会话 cwd → 所属分组（REQ-375）：cwd 前缀最长匹配（最具体的目录赢）；无命中返回 undefined。 */
export function matchGroupForCwd(groups: SessionGroup[], cwd?: string): SessionGroup | undefined {
  if (!cwd) return undefined;
  let best: SessionGroup | undefined;
  let bestLen = -1;
  for (const g of groups) {
    const prefix = g.path.replace(/\/+$/, "");
    if (!prefix) continue;
    if (cwd === prefix || cwd.startsWith(prefix + "/")) {
      if (prefix.length > bestLen) {
        best = g;
        bestLen = prefix.length;
      }
    }
  }
  return best;
}

/**
 * 分组级 super agent（REQ-443）。
 *
 * 模型：一个分组（= 工作目录）最多一个常驻 super agent 会话，身份唯一真源是 config
 * 里的 `groupId → sessionPath` 映射（不靠会话名：用户随时能改名）。这里只放纯函数，
 * 读写 config 与建会话由调用方负责。
 */
export type SuperAgentMap = Record<string, string>;

/** 该分组的 super agent 会话路径；没有返回 null。 */
export function superAgentFor(
  superAgents: SuperAgentMap | undefined,
  groupId: string | null | undefined,
): string | null {
  if (!groupId) return null;
  const hit = superAgents?.[groupId];
  return hit && hit.trim() ? hit : null;
}

/** 会话文件属于哪个分组的 super agent（身份判定/入口高亮用）；不是 super 返回 null。 */
export function groupIdForSuperAgent(
  superAgents: SuperAgentMap | undefined,
  sessionPath: string | null | undefined,
): string | null {
  if (!sessionPath || !superAgents) return null;
  for (const [groupId, path] of Object.entries(superAgents)) {
    if (path === sessionPath) return groupId;
  }
  return null;
}

/**
 * 把 super agent 会话顶到分组列表最前（REQ-459）。
 *
 * 它是分组里的常驻编排入口，用户随时要点开看分组状态/派活，所以不该被后面新开的会话挤下去。
 * 只调整展示顺序，**不动 config 里的 openSessions**：那份顺序还负责"关掉当前会话后切到哪个"
 * 之类的兜底语义，跟着显示顺序一起变会让行为变得看不懂。
 */
export function pinSuperAgentFirst(
  paths: readonly string[],
  superPath: string | null | undefined,
): string[] {
  if (!superPath) return [...paths];
  const idx = paths.indexOf(superPath);
  // 不在列表里（没打开 / 已关闭）就原样返回，绝不凭空插一行。
  if (idx <= 0) return [...paths];
  return [superPath, ...paths.slice(0, idx), ...paths.slice(idx + 1)];
}

/**
 * 设置分组的 super agent。同一分组只会有一条：已有就覆盖（调用方应先做「已存在」判断，
 * 界面上有 super agent 的分组不再提供新建入口，宿主侧也会拦）。
 */
export function setSuperAgent(
  superAgents: SuperAgentMap | undefined,
  groupId: string,
  sessionPath: string,
): SuperAgentMap {
  return { ...(superAgents ?? {}), [groupId]: sessionPath };
}

export function clearSuperAgent(superAgents: SuperAgentMap | undefined, groupId: string): SuperAgentMap {
  if (!superAgents?.[groupId]) return superAgents ?? {};
  const next = { ...superAgents };
  delete next[groupId];
  return next;
}

/**
 * 对账：分组已删除，或 super agent 的会话文件已不存在 → 清掉那条映射。
 * 返回原对象（引用不变）表示无需写入，调用方可据此跳过持久化。
 */
export function pruneSuperAgents(
  superAgents: SuperAgentMap | undefined,
  groupIds: Iterable<string>,
  exists: (path: string) => boolean,
): SuperAgentMap {
  if (!superAgents) return {};
  const keep = new Set(groupIds);
  let changed = false;
  const next: SuperAgentMap = {};
  for (const [groupId, path] of Object.entries(superAgents)) {
    if (!keep.has(groupId) || !path || !exists(path)) {
      changed = true;
      continue;
    }
    next[groupId] = path;
  }
  return changed ? next : superAgents;
}

/** 历史会话候选：排除已打开的；给 cwdPrefix 时只留该目录（含子目录）下的会话（REQ-368 分组联动）。 */
export function historySessions<T extends { path: string; modifiedMs?: number; cwd?: string }>(
  all: T[],
  openPaths: string[],
  cwdPrefix?: string,
): T[] {
  const opened = new Set(openPaths);
  const prefix = cwdPrefix?.replace(/\/+$/, "");
  return all
    .filter((s) => !opened.has(s.path))
    .filter((s) => {
      if (!prefix) return true;
      // cwd 缺失视为不属于该目录（排除）；精确等于或在该目录子树下都算。
      return s.cwd !== undefined && (s.cwd === prefix || s.cwd.startsWith(prefix + "/"));
    })
    .sort((a, b) => (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0));
}

/**
 * 会话搜索：匹配 name / sessionId / 文件名片段，大小写不敏感；query 空 = 原样返回（同一数组）。
 * 「打开的会话」与「历史会话」共用（REQ-344 ①）：前者把路径解析成展示名后当 name 传入。
 */
export interface SessionSearchable {
  path: string;
  sessionId?: string;
  /** 展示名；兼容 SessionSummary 的 null（无名字时退文件名匹配）。 */
  name?: string | null;
}

export function filterSessions<T extends SessionSearchable>(list: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return list;
  return list.filter((s) => matchesSession(s, q));
}

function matchesSession(s: SessionSearchable, q: string): boolean {
  const file = s.path.split(/[\\/]/).pop() ?? s.path;
  return (
    (s.name ?? "").toLowerCase().includes(q) ||
    (s.sessionId ?? "").toLowerCase().includes(q) ||
    file.toLowerCase().includes(q)
  );
}

export interface HistoryPage<T> {
  items: T[];
  /** 还能继续加载的剩余条数。 */
  remaining: number;
  /** 已经展示到的位置（下次从这里继续）。 */
  shown: number;
}

/** 历史会话分页：`visible` 是「这一屏展示多少条」，默认一页 30，点一次加一页。 */
export function historyPage<T>(sorted: T[], visible: number, pageSize = HISTORY_PAGE_SIZE): HistoryPage<T> {
  const count = Math.max(pageSize, visible);
  const items = sorted.slice(0, count);
  return { items, remaining: Math.max(0, sorted.length - items.length), shown: items.length };
}

/** 行级运行状态（与 useAgentStore.sessionStatuses 同形）。 */
export type SessionRunState = {
  running: boolean;
  permission: boolean;
  /** 待答对话框类型（REQ-422）：question = 向用户提问，permission = 危险操作授权。 */
  pendingKind?: "question" | "permission" | null;
};

/**
 * 分组聚合状态（REQ-360）：组内任一会话等待授权 → "permission"；
 * 否则任一运行中 → "running"；全部停止（或无状态）→ null。
 * permission 短路返回：最高优先级确定后不必再看剩余会话。
 */
export function groupRunState(
  paths: string[],
  statuses: Record<string, SessionRunState>,
): "question" | "permission" | "running" | null {
  // 优先级（REQ-422）：提问 > 授权 > 运行中。提问是唯一「用户不答就卡死」的状态，
  // 组行用蓝色点把它顶到最前面，用户扫一眼侧栏就知道该去哪个组。
  let running = false;
  let permission = false;
  for (const p of paths) {
    const s = statuses[p];
    if (!s) continue;
    if (s.pendingKind === "question") return "question";
    if (s.permission) permission = true;
    if (s.running) running = true;
  }
  if (permission) return "permission";
  return running ? "running" : null;
}
