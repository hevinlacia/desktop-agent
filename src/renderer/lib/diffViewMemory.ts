/**
 * 代码差异视图的位置记忆（REQ-406）。
 *
 * 用户场景：在「对话」和「代码差异」之间来回切（点侧栏需求卡片的差异按钮 / 关闭回对话），
 * 每次都回到第一个文件、滚到顶部，等于每次都要重新找到刚才看的那个 hunk。
 *
 * 记忆粒度：**按需求 id** 记（同一个需求的 diff 在轮次之间也有意义），字段：
 * - repo / file：上次看的是哪个仓库的哪个文件
 * - scrollTop：右侧差异区滚动位置
 *
 * 存储：localStorage（跨重启保留；纯 UI 偏好，丢了也只是回到默认视图）。
 * 校验：恢复时必须确认"这个仓库/文件在当前这次 diff 里仍然存在"，否则回落默认值——
 * 轮次切换/文件被删时不能把界面卡在一个不存在的文件上。
 */
export interface DiffViewMemory {
  repo?: string;
  file?: string;
  scrollTop?: number;
  /** 记录时间：只用于排查，不做过期策略（文件存在就用）。 */
  at?: number;
}

const STORAGE_KEY = "desktop-agent:diff-view-memory";
/** 最多记多少个需求，防止 localStorage 无限长（超出丢最久没看的）。 */
const MAX_ENTRIES = 40;

type Store = Record<string, DiffViewMemory>;

function readStore(): Store {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Store) : {};
  } catch {
    return {};
  }
}

function writeStore(store: Store): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    /* 隐私模式/配额满：记忆失效不影响功能 */
  }
}

export function readDiffViewMemory(reqId: string): DiffViewMemory | null {
  return readStore()[reqId] ?? null;
}

/** 合并写：只覆盖传入的字段（滚动位置和文件选择各自更新，不互相清空）。 */
export function writeDiffViewMemory(reqId: string, patch: DiffViewMemory): void {
  const store = readStore();
  const prev = store[reqId] ?? {};
  store[reqId] = { ...prev, ...patch, at: Date.now() };
  const ids = Object.keys(store);
  if (ids.length > MAX_ENTRIES) {
    ids
      .sort((a, b) => (store[a]?.at ?? 0) - (store[b]?.at ?? 0))
      .slice(0, ids.length - MAX_ENTRIES)
      .forEach((id) => delete store[id]);
  }
  writeStore(store);
}

export interface RestoreTarget {
  repoName: string | null;
  filePath: string | null;
  scrollTop: number;
}

/**
 * 决定打开差异视图时应该停在哪（纯函数，便于单测）。
 *
 * 优先级：记忆里的 repo/file 仍然存在 → 用它；否则第一个有文件的仓库的第一个文件。
 */
export function resolveRestoreTarget(
  memory: DiffViewMemory | null,
  repos: ReadonlyArray<{ repoName: string; files: ReadonlyArray<{ path: string }> }>,
): RestoreTarget {
  const repoWithFiles = repos.find((r) => r.files.length > 0) ?? repos[0];
  const fallback: RestoreTarget = {
    repoName: repoWithFiles?.repoName ?? null,
    filePath: repoWithFiles?.files[0]?.path ?? null,
    scrollTop: 0,
  };
  if (!memory) return fallback;

  const rememberedRepo =
    (memory.repo ? repos.find((r) => r.repoName === memory.repo) : undefined) ??
    // repo 名不可靠时（重命名/轮次变化）只要文件还在就仍然有意义：全局找同名文件
    (memory.file ? repos.find((r) => r.files.some((f) => f.path === memory.file)) : undefined) ??
    repoWithFiles;

  const rememberedFile = memory.file
    ? (rememberedRepo?.files.find((f) => f.path === memory.file)?.path ?? null)
    : null;

  return {
    repoName: rememberedRepo?.repoName ?? fallback.repoName,
    filePath: rememberedFile ?? rememberedRepo?.files[0]?.path ?? fallback.filePath,
    scrollTop: Math.max(0, memory.scrollTop ?? 0),
  };
}

/* ---------- 差异区字号偏好（DSH-REQ-463，全局记忆，不按需求分） ---------- */

export const DIFF_FONT_SIZE_MIN = 9;
export const DIFF_FONT_SIZE_MAX = 20;
export const DIFF_FONT_SIZE_DEFAULT = 11;

const FONT_SIZE_KEY = "desktop-agent:diff-font-size";

/** 夹取到允许区间（四舍五入到整数；非法值回落默认）。 */
export function clampDiffFontSize(size: number): number {
  if (!Number.isFinite(size)) return DIFF_FONT_SIZE_DEFAULT;
  return Math.min(DIFF_FONT_SIZE_MAX, Math.max(DIFF_FONT_SIZE_MIN, Math.round(size)));
}

export function readDiffFontSize(): number {
  try {
    const raw = globalThis.localStorage?.getItem(FONT_SIZE_KEY);
    if (!raw) return DIFF_FONT_SIZE_DEFAULT;
    return clampDiffFontSize(Number(raw));
  } catch {
    return DIFF_FONT_SIZE_DEFAULT;
  }
}

export function writeDiffFontSize(size: number): void {
  try {
    globalThis.localStorage?.setItem(FONT_SIZE_KEY, String(clampDiffFontSize(size)));
  } catch {
    /* 隐私模式/配额满：字号记忆失效不影响功能 */
  }
}
