/**
 * 需求代码差异的展示工具（纯函数，便于单测）。
 *
 * Panel 给的是每个仓库一整段 unified diff（`panel_requirement_diff` 的 `repos[].diff`），
 * 界面按文件拆分查看，所以这里做两件事：
 * 1. 把 `diff --git a/x b/x` 分段切出来，按文件路径索引；
 * 2. 给每一行标类型（新增/删除/上下文/文件头），渲染层据此上色。
 */

export type DiffLineKind = "add" | "del" | "ctx" | "hunk" | "meta";

export interface DiffLine {
  kind: DiffLineKind;
  /** 旧侧行号（add 行为空串；meta/hunk 空）——REQ-380 双列行号渲染。 */
  oldNo: string;
  /** 新侧行号（del 行为空串）。 */
  newNo: string;
  /** 去掉 +/-/前导空格 前缀后的代码文本（meta/hunk 为原文）。 */
  text: string;
}

/** 解析 git 输出中带引号+转义的路径（core.quotepath 非 ASCII 路径转义成 \NNN 八进制，移植自 agent-panel web）。 */
export function unquoteGitPath(raw: string): string {
  const s = raw.trim();
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  const inner = s.slice(1, -1);
  const bytes: number[] = [];
  let pending = "";
  const flushPlain = () => {
    if (pending) {
      for (const b of new TextEncoder().encode(pending)) bytes.push(b);
      pending = "";
    }
  };
  const chars = Array.from(inner);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === "\\" && i + 1 < chars.length) {
      const next = chars[i + 1] ?? "";
      const oct = next + (chars[i + 2] ?? "") + (chars[i + 3] ?? "");
      if (/^[0-7]{3}$/.test(oct)) {
        flushPlain();
        bytes.push(parseInt(oct, 8));
        i += 3;
        continue;
      }
      const escaped: Record<string, number> = {
        a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, "\\": 92,
      };
      const code = next ? escaped[next] : undefined;
      if (code !== undefined) {
        flushPlain();
        bytes.push(code);
        i += 1;
        continue;
      }
    }
    pending += ch;
  }
  flushPlain();
  try {
    return new TextDecoder().decode(Uint8Array.from(bytes));
  } catch {
    return inner;
  }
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

/**
 * 给一段单文件 diff 标注每行类型 + 双列行号（移植自 agent-panel web parseDiffLines，REQ-380）。
 * 文件头（diff --git/index/---/+++）标 meta；@@ hunk 头单独一类（渲染为整行样式）。
 */
export function annotateDiff(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const raw of patch.split("\n")) {
    const hunk = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      out.push({ kind: "hunk", oldNo: "", newNo: "", text: raw });
      continue;
    }
    if (!raw || raw.startsWith("diff --git") || raw.startsWith("index ") || raw.startsWith("--- ") || raw.startsWith("+++ "))
      continue;
    if (raw.startsWith("+")) {
      out.push({ kind: "add", oldNo: "", newNo: String(newNo++), text: raw.slice(1) });
    } else if (raw.startsWith("-")) {
      out.push({ kind: "del", oldNo: String(oldNo++), newNo: "", text: raw.slice(1) });
    } else {
      out.push({ kind: "ctx", oldNo: String(oldNo++), newNo: String(newNo++), text: raw.startsWith(" ") ? raw.slice(1) : raw });
    }
  }
  return out;
}

/** 汇总一行统计文案：`12 个文件 +34 −12`。 */
export function diffStatLabel(files: number, additions: number, deletions: number): string {
  return `${files} 个文件 +${additions} −${deletions}`;
}

/** ===== import 区块折叠（REQ-381，移植自 agent-panel web diff.ts） ===== */

/**
 * import/package 等引入声明行识别：用于把 import 区域折叠成可展开区块。
 * 覆盖 Java/Groovy(package/import)、TS/JS(import/require)、Python(import/from)、
 * Go(import 块)、Rust(use)、C(#include)、C#(using) 等常见形态。
 */
const IMPORT_START_RE =
  /^\s*(?:import\s|package\s+[\w.]+|from\s+[\w.]+\s+import\b|using\s+[A-Za-z_]|#include\b|use\s+[A-Za-z_]|extern\s+crate\b|@import\b|(?:const|let|var)\s+\w+.*=\s*require\s*\()/;
/** import 起始行之后的延续行（多行 import 列表成员、收尾的 } from "x" / from "x" / ) 等）。 */
const IMPORT_CONT_RE =
  /^\s*(?:}\s*(?:from\s.+)?[;,]?\s*|\)\s*;?\s*|from\s+['"][^'"]*['"];?\s*|[\w$]+(?:\s*,\s*[\w$]+)*\s*,?\s*|["'][^"']*["'],?\s*)$/;

export function isImportLikeLine(text: string, inRun: boolean): boolean {
  if (IMPORT_START_RE.test(text)) return true;
  return inRun && text.trim().length > 0 && IMPORT_CONT_RE.test(text);
}

/** 连续 import 行达到该长度才折叠，避免把零星一两行 import 也折起来。 */
export const IMPORT_COLLAPSE_MIN_LINES = 3;

export interface ImportBlock {
  id: string;
  /** 解析后 diff 行下标范围（含两端） */
  from: number;
  to: number;
  adds: number;
  dels: number;
}

/** 找出文件 diff 中可折叠的连续 import 区块（跨 add/del/ctx 行类型）。 */
export function buildImportBlocks(
  lines: DiffLine[],
  minRun = IMPORT_COLLAPSE_MIN_LINES,
): ImportBlock[] {
  const blocks: ImportBlock[] = [];
  let start = -1;
  let adds = 0;
  let dels = 0;
  const flush = (endExclusive: number) => {
    if (start >= 0 && endExclusive - start >= minRun) {
      blocks.push({ id: `imp-${start}`, from: start, to: endExclusive - 1, adds, dels });
    }
    start = -1;
    adds = 0;
    dels = 0;
  };
  lines.forEach((line, i) => {
    const inRun = start >= 0;
    if (line.kind !== "hunk" && line.kind !== "meta" && isImportLikeLine(line.text, inRun)) {
      if (!inRun) start = i;
      if (line.kind === "add") adds += 1;
      else if (line.kind === "del") dels += 1;
      return;
    }
    flush(i);
  });
  flush(lines.length);
  return blocks;
}
