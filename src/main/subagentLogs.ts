/**
 * 子 agent 日志的定位与读取（REQ-397，主进程）。
 *
 * 定位策略：subagent 扩展落盘时文件名带 `<stamp>-<pid>-<agent>-<rand>`，
 * 同目录的 `.meta.json` 里有 `agent` / `cwd` / `startedAt`。工具调用卡片只知道
 * 「工具名 + 入参 + 开始时间戳」，所以用 meta.json 的 `startedAt` 与工具事件
 * `startedAt` 做**最近邻**匹配（同一 agent 名、时间差在窗口内），并行派发时会有多条命中，
 * 全部返回交给 UI 选择/顺序展示。
 *
 * 只读：不写任何文件，不改日志。
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseSubagentTranscript, type SubagentTranscript } from "../shared/subagent";

/** 匹配窗口：工具事件时间戳与 meta.startedAt 的允许偏差（扩展紧邻 spawn 写 meta，通常 <1s）。 */
const MATCH_WINDOW_MS = 15_000;

export interface SubagentLogMeta {
  agent?: string;
  model?: string;
  cwd?: string;
  task?: string;
  startedAt?: string;
  endedAt?: string;
  status?: string;
}

export interface SubagentLogMatch {
  /** stdout.jsonl 的绝对路径（读对话用）。 */
  stdoutPath: string;
  /** 同名 stderr 日志（存在时给个入口）。 */
  stderrPath: string | null;
  metaPath: string;
  meta: SubagentLogMeta;
  /** 与工具事件时间戳的偏差（ms），越小越可信。 */
  deltaMs: number;
}

/** 日志根目录（扩展的默认落盘位置）。 */
export function subagentLogRoot(): string {
  return path.join(os.homedir(), ".pi", "agent", "subagent-logs");
}

/** UTC 日期目录（扩展用 `toISOString().slice(0,10)`），前后各多看一天以覆盖跨零点。 */
function dayDirs(nowMs: number): string[] {
  const days: string[] = [];
  for (const offset of [0, -1, 1]) {
    days.push(new Date(nowMs + offset * 86_400_000).toISOString().slice(0, 10));
  }
  return days;
}

/** 在指定目录里找 meta.json 文件（不递归，扩展就是平铺的）。 */
async function metaFilesIn(dir: string): Promise<string[]> {
  try {
    const names = await fs.readdir(dir);
    return names.filter((n) => n.endsWith(".meta.json")).map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

async function readMeta(file: string): Promise<SubagentLogMeta | null> {
  try {
    const raw = await fs.readFile(file, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as SubagentLogMeta) : null;
  } catch {
    return null;
  }
}

/**
 * 给一次 subagent 工具调用找出它对应的日志（按 startedAt 最近邻 + agent 名过滤）。
 * `agent` 为空时不过滤名字（并行/未知都返回，交给 UI）。
 */
export async function findSubagentLogs(opts: {
  agent?: string | null;
  startedAtMs: number;
  windowMs?: number;
}): Promise<SubagentLogMatch[]> {
  const windowMs = opts.windowMs ?? MATCH_WINDOW_MS;
  const root = subagentLogRoot();
  const matches: SubagentLogMatch[] = [];
  for (const day of dayDirs(opts.startedAtMs)) {
    for (const metaPath of await metaFilesIn(path.join(root, day))) {
      const meta = await readMeta(metaPath);
      if (!meta) continue;
      if (opts.agent && meta.agent !== opts.agent) continue;
      const started = meta.startedAt ? Date.parse(meta.startedAt) : Number.NaN;
      if (!Number.isFinite(started)) continue;
      const deltaMs = Math.abs(started - opts.startedAtMs);
      if (deltaMs > windowMs) continue;
      const base = metaPath.replace(/\.meta\.json$/, "");
      matches.push({
        stdoutPath: `${base}.stdout.jsonl`,
        stderrPath: `${base}.stderr.log`,
        metaPath,
        meta,
        deltaMs,
      });
    }
  }
  matches.sort((a, b) => a.deltaMs - b.deltaMs);
  return matches;
}

/** 读一条日志并还原成对话条目（文件不存在时 ok=false）。 */
export async function readSubagentTranscript(
  stdoutPath: string,
): Promise<{ ok: boolean; path: string; transcript: SubagentTranscript; error?: string }> {
  try {
    const raw = await fs.readFile(stdoutPath, "utf8");
    return {
      ok: true,
      path: stdoutPath,
      transcript: parseSubagentTranscript(raw.split("\n")),
    };
  } catch (err) {
    return {
      ok: false,
      path: stdoutPath,
      transcript: { entries: [], finished: false, turns: 0, toolCalls: 0 },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
