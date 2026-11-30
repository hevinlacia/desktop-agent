/**
 * 分组会话的轻量扫描（REQ-346 修复轮二）。
 *
 * pi 的 SessionManager.list/listAll 会对每个文件**全量逐行读取并 parse**（O(总字节)），
 * 1929 个文件几百 MB 时单次 12-16s。这里改为只读**头部 64KB + 尾部 256KB**：
 * - 头部拿 header 的 sessionId/cwd/timestamp；
 * - 尾部拿**最后一次** `session_info` 的名字——会话命名是 append 的（pi 自动命名、
 *   `/name`、扩展绑需求都会在末尾追加一条），只读头部会永远停在最早的旧名字；
 * 活跃时间用 stat mtime 近似（append-only 文件 mtime ≈ 最后活跃），并发扫描。
 * 完整原文始终留给 pi 自己按需读。
 */
import { open, readdir, stat } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import type { SessionSummary } from "@shared/protocol";

/** pi 的会话目录命名（dist/core/session-manager.js getDefaultSessionDirPath）：/ \ : 换成 -，再用 -- 包裹。 */
export function sessionDirPath(agentDir: string, cwd: string): string {
  const safePath = `--${resolvePath(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(resolvePath(agentDir), "sessions", safePath);
}

export interface SessionHead {
  sessionId: string;
  cwd: string;
  name?: string;
  startedAtMs?: number;
}

/**
 * 解析头部文本：第一个 `type:"session"` 行是 header，随后最近的 `session_info` 行提供名字。
 * `tail` 是文件尾部的第一段：其中的命名优先于头部——命名是 append 的。
 * `tail.cut` 表示这块不是从文件开头读的（首行可能是半行，要丢掉）。
 */
export function parseSessionHead(
  headText: string,
  tail?: { text: string; cut: boolean },
): SessionHead | null {
  let head: SessionHead | null = null;
  for (const line of headText.split("\n")) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    if (!head) {
      if (entry.type !== "session") return null;
      const sessionId = typeof entry.id === "string" ? entry.id : "";
      const cwd = typeof entry.cwd === "string" ? entry.cwd : "";
      if (!sessionId || !cwd) return null;
      const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
      head = { sessionId, cwd, ...(Number.isNaN(ts) ? {} : { startedAtMs: ts }) };
      continue;
    }
    if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
      head = { ...head, name: entry.name.trim() };
      break;
    }
  }
  if (!head) return null;
  const tailName = lastSessionName(tail?.text, tail?.cut ?? true);
  if (tailName) head = { ...head, name: tailName };
  return head;
}

/**
 * 尾部文本里**最后一个**命名。
 * `cut=true`（默认）：这块不是从文件开头读的，首行可能是半行，丢弃。
 * 只在 `type === "session_info"` 且 name 非空的条目上取值（正文里提到 session_info 的字样不算）。
 */
export function lastSessionName(tailText: string | undefined, cut = true): string | undefined {
  if (!tailText) return undefined;
  const lines = tailText.split("\n");
  if (cut) lines.shift();
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.type !== "session_info") continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (name) return name;
  }
  return undefined;
}

const SCAN_HEAD_BYTES = 64 * 1024;
const SCAN_CONCURRENCY = 16;

/** 扫描一组分组目录：只读头部 + mtime，按最后活跃倒序，跨目录按路径去重。 */
export async function scanGroupSessionDirs(agentDir: string, cwds: string[]): Promise<SessionSummary[]> {
  const dirs = [...new Set(cwds.map((c) => sessionDirPath(agentDir, c)))];
  const perDir = await Promise.all(dirs.map((dir) => scanDir(dir)));
  const byPath = new Map<string, SessionSummary>();
  for (const list of perDir) {
    for (const s of list) byPath.set(s.path, s);
  }
  return [...byPath.values()].sort((a, b) => b.modifiedMs - a.modifiedMs);
}

/** 尾部读取字节数：命名是 append 的，多数情况最后一条就在末尾附近。 */
const SCAN_TAIL_BYTES = 256 * 1024;

async function scanDir(dir: string): Promise<SessionSummary[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return []; // 分组还没有会话目录：正常
  }
  const files = names.filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f));
  const results = await mapLimit(files, SCAN_CONCURRENCY, async (path) => {
    try {
      const stats = await stat(path);
      // 小于头部窗口的文件一次读全，tail 就是同一块内容（不再重复截断）。
      const tailCut = stats.size > SCAN_HEAD_BYTES;
      const tailPosition = tailCut ? Math.max(0, stats.size - SCAN_TAIL_BYTES) : 0;
      const [head, tail] = await Promise.all([
        readHead(path, SCAN_HEAD_BYTES, 0),
        tailCut ? readHead(path, SCAN_TAIL_BYTES, tailPosition) : Promise.resolve(""),
      ]);
      const parsed = head ? parseSessionHead(head, { text: tail, cut: tailCut }) : null;
      if (!parsed) return null;
      const summary: SessionSummary = {
        path,
        sessionId: parsed.sessionId,
        cwd: parsed.cwd,
        name: parsed.name ?? null,
        modifiedMs: Math.round(stats.mtimeMs),
        sizeBytes: stats.size,
        messageCount: 0, // 轻量扫描不数消息；渲染层不消费这个字段
      };
      return summary;
    } catch {
      return null;
    }
  });
  return results.filter((s): s is SessionSummary => s !== null);
}

async function readHead(path: string, bytes: number, position: number): Promise<string> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, position);
    return buf.toString("utf8", 0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}
