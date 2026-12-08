/**
 * 会话常驻池的调度纯函数（REQ-346；DSH-REQ-483 冷热分层）。
 *
 * 池的活体逻辑在 host.ts（依赖 pi SDK），这里只放可单测的决策函数：
 * 热池排名、驱逐选择、闲置挂起选择、消息往前分页切片。
 *
 * 冷热分层模型（DSH-REQ-483）：统一排序键 = (优先级 desc, lastUsedAt desc)，
 * 排名前 hotPoolSize 名为热池成员——免闲置挂起，永不过期；掉出排名自动降级冷池。
 * 容量驱逐只从冷池可驱逐集里按 (优先级 asc, lastUsedAt asc) 挑最前端。
 */
import { DEFAULT_SESSION_POOL_SIZE } from "@shared/config";

export interface PoolEntryState {
  lastUsedAt: number;
  /** 正在跑任务（流式/压缩）的会话不能驱逐或挂起。 */
  busy: boolean;
  /**
   * 被 super agent 持有（REQ-443）：已排队或正在派活的会话。
   * 这种会话可能一时不 busy（在排队），但运行时一旦被驱逐，排队中的 prompt 就悬空了，
   * 所以驱逐与闲置挂起都要跳过它。
   */
  held?: boolean;
  /** super agent 会话（DSH-REQ-483）：热池排名优先级高于普通会话，容量驱逐时最后被考虑。 */
  super?: boolean;
}

/**
 * 统一排序键（DSH-REQ-483）：优先级（super > 普通）为主，最近使用为次。
 * 返回负数 = a 排前（更适合占热池/更不适合驱逐）。
 */
function rankCompare(a: PoolEntryState, b: PoolEntryState): number {
  const sa = a.super ? 1 : 0;
  const sb = b.super ? 1 : 0;
  if (sa !== sb) return sb - sa;
  return b.lastUsedAt - a.lastUsedAt;
}

/**
 * 热池成员（DSH-REQ-483）：按统一排序键取前 hotSize 名。
 * 热池成员免闲置挂起、不被容量驱逐；掉出排名（被更活跃/更高优先级的会话挤出前 N）
 * 即自动降级为冷池成员。hotSize <= 0 返回空集（= 关闭，兼容旧行为）。
 */
export function pickHot(
  entries: ReadonlyMap<string, PoolEntryState>,
  hotSize: number,
): Set<string> {
  const hot = new Set<string>();
  const n = Math.floor(hotSize);
  if (n <= 0 || entries.size === 0) return hot;
  const ranked = [...entries.entries()].sort((a, b) => rankCompare(a[1], b[1]));
  for (const [key] of ranked.slice(0, n)) hot.add(key);
  return hot;
}

/**
 * 选一个驱逐目标（DSH-REQ-483 起）：非当前、不忙、非 held、**非热池成员**，
 * 按 (优先级 asc, 最近使用 asc) 取最前端——普通会话先走，同级里最近没用过的先走。
 * 没有可驱逐的（全是当前/忙碌/held/热池）返回 null——允许池暂时超员，忙会话不能杀。
 */
export function pickEvict(
  entries: ReadonlyMap<string, PoolEntryState>,
  currentKey: string | null,
  hot: ReadonlySet<string> = new Set(),
): string | null {
  let victim: string | null = null;
  let victimSuper = 2;
  let victimLastUsed = Number.POSITIVE_INFINITY;
  for (const [key, entry] of entries) {
    if (key === currentKey || entry.busy || entry.held || hot.has(key)) continue;
    const s = entry.super ? 1 : 0;
    if (s < victimSuper || (s === victimSuper && entry.lastUsedAt < victimLastUsed)) {
      victim = key;
      victimSuper = s;
      victimLastUsed = entry.lastUsedAt;
    }
  }
  return victim;
}

/**
 * 选出闲置超时的会话（挂起）：非当前、不忙、距上次使用超过 idleMs。
 * 热池成员（DSH-REQ-483）与豁免集（REQ-352 各分组默认会话软驻留）跳过。
 * 返回按 lastUsedAt 升序（最久未用先挂），调用方逐个 dispose。
 */
export function pickIdle(
  entries: ReadonlyMap<string, PoolEntryState>,
  currentKey: string | null,
  now: number,
  idleMs: number,
  /** 豁免闲置挂起的会话（REQ-352）：各分组的默认会话软驻留，保证切回分组 0ms。 */
  exempt: ReadonlySet<string> = new Set(),
  /** 热池成员（DSH-REQ-483）：免闲置挂起，永不过期。 */
  hot: ReadonlySet<string> = new Set(),
): string[] {
  if (idleMs <= 0) return [];
  const idle: Array<{ key: string; lastUsedAt: number }> = [];
  for (const [key, entry] of entries) {
    if (key === currentKey || entry.busy || entry.held || exempt.has(key) || hot.has(key)) continue;
    if (now - entry.lastUsedAt >= idleMs) idle.push({ key, lastUsedAt: entry.lastUsedAt });
  }
  return idle.sort((a, b) => a.lastUsedAt - b.lastUsedAt).map((e) => e.key);
}

export interface MessagePage<T> {
  items: T[];
  /** 再往前（更早）还有没有。 */
  hasMore: boolean;
}

export const MAX_SESSION_POOL = 50;

/** 池大小夹到 [1, 50]；非法值回默认 10。 */
export function clampPoolSize(v: number, max = MAX_SESSION_POOL): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return DEFAULT_SESSION_POOL_SIZE;
  return Math.min(max, Math.max(1, n));
}

/** 热池名额夹到 [0, poolSize]（DSH-REQ-483）；非法/负值回 0（= 关闭）。 */
export function clampHotPoolSize(v: number, poolSize: number): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n <= 0 || poolSize <= 0) return 0;
  return Math.min(poolSize, n);
}

/**
 * 从尾部往前取一页，跳过末尾已加载的 `skipFromEnd` 条（REQ-346）。
 * `messages` 按时间升序（旧→新）；`count` 是每页条数，`skipFromEnd` 是已加载条数游标。
 */
export function pageSlice<T>(messages: readonly T[], skipFromEnd: number, count: number): MessagePage<T> {
  const total = messages.length;
  const size = Math.max(1, Math.floor(count));
  const skip = Math.max(0, Math.floor(skipFromEnd));
  const end = Math.max(0, total - skip);
  const start = Math.max(0, end - size);
  return { items: messages.slice(start, end), hasMore: start > 0 };
}

export interface NameIndexRow {
  path: string;
  id: string;
  cwd?: string;
  name: string;
  modifiedMs: number;
  messageCount: number;
}

/** 扫描/合并共用的会话行形状（渲染层 SessionSummary 的宿主侧子集）。 */
export interface SessionRow {
  path: string;
  sessionId: string;
  /** 会话自己的 cwd（扫描 header / 名字索引都有）；历史会话分组过滤用（REQ-368）。 */
  cwd: string;
  name: string | null;
  modifiedMs: number;
  sizeBytes: number;
  messageCount: number;
}

/**
 * 权威名字索引行合并进扫描行（REQ-352）：index 有名字覆盖扫描行（含 messageCount），
 * index 独有的行追加（扫描晚于索引建成的 新文件场景由下次扫描覆盖）。
 */
export function mergeNameIndexRows(
  scanRows: SessionRow[],
  indexRows: ReadonlyArray<NameIndexRow>,
): SessionRow[] {
  const merged = scanRows.map((row) => {
    const idx = indexRows.find((r) => r.path === row.path);
    if (!idx) return row;
    return { ...row, name: idx.name || row.name, messageCount: idx.messageCount || row.messageCount };
  });
  const known = new Set(merged.map((r) => r.path));
  for (const idx of indexRows) {
    if (known.has(idx.path)) continue;
    merged.push({
      path: idx.path,
      sessionId: idx.id,
      cwd: idx.cwd ?? "",
      name: idx.name,
      modifiedMs: idx.modifiedMs,
      sizeBytes: 0,
      messageCount: idx.messageCount,
    });
    known.add(idx.path);
  }
  return merged;
}
