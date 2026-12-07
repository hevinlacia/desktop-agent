/**
 * 差异视图关键字查找的纯匹配逻辑（DSH-REQ-463）。
 *
 * 高亮走 CSS Custom Highlight API（不改 DOM、不打断 shiki token 的 span 结构），
 * 这里只负责在一个单元（一个代码单元格）的文本块序列上做子串匹配，
 * 并把命中位置映射回 (文本块下标, 偏移)，渲染层用它们拼 Range。
 *
 * 为什么按「文本块序列」匹配：代码单元格里的文本被 shiki token 切成多个 span/text 节点，
 * 相邻节点之间的字符在视觉上是连续的（如 `sub` + `mit`），跨块命中合法；
 * 单元格之间（行号 | 代码）不允许跨，所以调用方逐单元格调用本函数。
 */

export interface SearchHitRange {
  /** 命中起点：文本块下标 + 块内偏移。 */
  startChunk: number;
  startOffset: number;
  /** 命中终点（不含）：与起点同构；跨块时 endChunk > startChunk。 */
  endChunk: number;
  endOffset: number;
}

/**
 * 在文本块序列里找 query 的全部命中（相邻块直接拼接，不做分隔）。
 * 默认大小写不敏感（toLowerCase 折叠）；命中不重叠（同编辑器行为）。
 */
export function findSearchHits(chunks: readonly string[], query: string, caseSensitive = false): SearchHitRange[] {
  if (!query) return [];
  const starts: number[] = [];
  let offset = 0;
  for (const chunk of chunks) {
    starts.push(offset);
    offset += chunk.length;
  }
  const haystack = chunks.join("");
  const needle = caseSensitive ? query : query.toLowerCase();
  const hay = caseSensitive ? haystack : haystack.toLowerCase();
  if (!needle) return [];
  const hits: SearchHitRange[] = [];
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    hits.push(locateHit(starts, at, at + needle.length));
    from = at + needle.length;
  }
  return hits;
}

/** 把全文偏移区间 [start, end) 映射回文本块坐标。 */
function locateHit(starts: readonly number[], start: number, end: number): SearchHitRange {
  let startChunk = 0;
  let endChunk = 0;
  for (let i = 0; i < starts.length; i++) {
    const at = starts[i];
    if (at === undefined) break;
    if (at <= start) startChunk = i;
    if (at < end) endChunk = i;
  }
  const startBase = starts[startChunk] ?? 0;
  const endBase = starts[endChunk] ?? 0;
  return {
    startChunk,
    startOffset: start - startBase,
    endChunk,
    endOffset: end - endBase,
  };
}
