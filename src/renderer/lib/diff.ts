/**
 * 需求代码差异的展示工具（纯函数，便于单测）。
 *
 * Panel 给的是每个仓库一整段 unified diff（`panel_requirement_diff` 的 `repos[].diff`），
 * 界面按文件拆分查看，所以这里做两件事：
 * 1. 把 `diff --git a/x b/x` 分段切出来，按文件路径索引；
 * 2. 给每一行标类型（新增/删除/上下文/文件头），渲染层据此上色。
 */

export type DiffLineKind = "add" | "del" | "ctx" | "meta";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

/** 单文件 diff 的起止（不看内容，只切段）。 */
const FILE_HEADER = /^diff --git /;

/**
 * 把整段 patch 按文件切开，key 是**新路径**（删除文件回退到旧路径，去 a/ b/ 前缀）。
 * 不解析 hunk 头之外的内容，够用且不会误判正文里的 "diff --git"。
 */
export function splitPatchByFile(patch: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!patch) return out;
  const lines = patch.split("\n");
  let current: { key: string; lines: string[] } | null = null;
  const flush = () => {
    if (current) out.set(current.key, current.lines.join("\n"));
    current = null;
  };
  for (const line of lines) {
    if (FILE_HEADER.test(line)) {
      flush();
      current = { key: pathFromHeader(line), lines: [line] };
      continue;
    }
    // 紧跟在 diff --git 后的 +++/--- 行给出更可靠的路径（重命名时尤其明显）。
    if (current && /^\+\+\+ /.test(line)) {
      const next = line.slice(4).replace(/^b\//, "").trim();
      if (next && next !== "/dev/null") current.key = next;
    }
    current?.lines.push(line);
  }
  flush();
  return out;
}

/** 从 `diff --git a/x b/y` 猜一个路径（后续 +++ 行会覆盖）。 */
function pathFromHeader(line: string): string {
  const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
  return match?.[2] ?? line.replace(/^diff --git /, "").trim();
}

/** 取某文件的 diff 段；缺失时返回空串（界面显示「无差异内容」）。 */
export function filePatch(patch: string | undefined, path: string): string {
  const map = splitPatchByFile(patch);
  if (map.has(path)) return map.get(path) ?? "";
  // 兜底：路径可能带前后缀差异（如 Panel 侧改写），退化成包含匹配。
  for (const [key, value] of map) {
    if (key.endsWith(path) || path.endsWith(key)) return value;
  }
  return "";
}

/** 给一段 diff 标注每行类型。 */
export function annotateDiff(patch: string): DiffLine[] {
  if (!patch) return [];
  const lines = patch.split("\n");
  let inHunk = false;
  return lines.map((text) => {
    if (FILE_HEADER.test(text)) {
      inHunk = false;
      return { kind: "meta", text };
    }
    if (/^@@/.test(text)) {
      inHunk = true;
      return { kind: "meta", text };
    }
    if (!inHunk) return { kind: "meta", text };
    if (text.startsWith("+")) return { kind: "add", text };
    if (text.startsWith("-")) return { kind: "del", text };
    return { kind: "ctx", text };
  });
}

/** 汇总一行统计文案：`12 个文件 +34 −12`。 */
export function diffStatLabel(files: number, additions: number, deletions: number): string {
  return `${files} 个文件 +${additions} −${deletions}`;
}
