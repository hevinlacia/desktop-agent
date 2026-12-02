/**
 * 分组目录 → Agent Panel 项目名的匹配（REQ-394）。
 *
 * 背景：分组是「工作目录」（`/home/hevin/Developer/company/云仓/WMS`），
 * 需求属于「项目」（hub 里 `project: "WMS"`），两者没有显式映射表。
 * 用目录路径的最后几段去对项目名，取**最靠后（最深）**的命中：
 * 这样 `.../云仓/WMS` 命中 WMS 而不是父目录名，避免多个项目共用一个父目录时选错。
 */

/** 归一化：小写、去掉分隔符与下划线，保留中文与字母数字（`agent-panel` / `AgentPanel` 视为同一个）。 */
export function normalizeProjectKey(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * 在项目名列表里找分组目录对应的项目。
 * 规则：路径逐段归一化后与项目名归一化结果比较，命中越深优先级越高；无命中返回 null。
 */
export function matchProjectForPath(path: string, projects: readonly string[]): string | null {
  const segments = path
    .split(/[\\/]+/)
    .filter(Boolean)
    .map(normalizeProjectKey)
    .filter((s) => s.length > 0);
  if (segments.length === 0) return null;
  let best: { project: string; depth: number } | null = null;
  for (const project of projects) {
    const key = normalizeProjectKey(project);
    if (!key) continue;
    const depth = segments.lastIndexOf(key);
    if (depth < 0) continue;
    if (!best || depth > best.depth) best = { project, depth };
  }
  return best?.project ?? null;
}
