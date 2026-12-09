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
import type { SubagentRunInfo } from "../shared/protocol";

/** 匹配窗口：工具事件时间戳与 meta.startedAt 的允许偏差（扩展紧邻 spawn 写 meta，通常 <1s）。 */
const MATCH_WINDOW_MS = 15_000;
/**
 * 兜底窗口（REQ-401）：历史卡片用的是消息时间戳而不是真实执行时间，偏差可能到分钟级
 * （消息落盘 → 工具开始 → 扩展写 meta）。命中后 UI 会标明"近似匹配"。
 */
const FALLBACK_WINDOW_MS = 10 * 60_000;

export interface SubagentLogMeta {
  agent?: string;
  model?: string;
  cwd?: string;
  task?: string;
  startedAt?: string;
  endedAt?: string;
  status?: string;
  /** 派发途径：`cmdq` = 交给命令队列异步跑（它的对话在 cmdq outputFile 里，不在本地 stdout）。 */
  dispatch?: string;
  cmdqTaskId?: string;
  outputFile?: string;
  /** DSK-REQ-489：派发方身份。非空 = 嵌套派发（subagent 进程再派发的运行）。 */
  dispatchedBy?: string;
  dispatchDepth?: number;
  rootSessionId?: string;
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
  /** 只按 agent 名取最新一条（时间锚不可靠时的最后兜底）。 */
  newestOnly?: boolean;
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
      if (!opts.newestOnly && deltaMs > windowMs) continue;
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

/**
 * 三级定位（REQ-401）：精确窗口 → 宽松窗口 → 同 agent 最新一条。
 *
 * 为什么需要三级：卡片的时间锚有两种来源——真实 `toolExecStart.startedAt`（准），
 * 或消息时间戳（历史/hydrate 丢快照时的兜底，可能差几分钟）。同一会话里可能派发过
 * 多次同名 agent，所以只能"从准到宽"逐级退，并让 UI 知道这次是不是近似匹配。
 */
export async function locateSubagentLog(opts: {
  agent?: string | null;
  startedAtMs: number;
}): Promise<{ match: SubagentLogMatch | null; approximate: boolean }> {
  const exact = await findSubagentLogs(opts);
  if (exact.length > 0) return { match: exact[0]!, approximate: false };
  const loose = await findSubagentLogs({ ...opts, windowMs: FALLBACK_WINDOW_MS });
  if (loose.length > 0) return { match: loose[0]!, approximate: true };
  const newest = await findSubagentLogs({ ...opts, newestOnly: true });
  if (newest.length > 0) {
    newest.sort((a, b) => Date.parse(b.meta.startedAt ?? "") - Date.parse(a.meta.startedAt ?? ""));
    return { match: newest[0]!, approximate: true };
  }
  return { match: null, approximate: false };
}

/** 判定一次运行是否已结束：日志尾部出现 agent_end/agent_settled 即结束。 */
function settledFromTail(tail: string): boolean {
  return /"type"\s*:\s*"agent_(end|settled)"/.test(tail);
}

/** 读文件尾若干字节（日志可能几十 MB，不能整读）。 */
async function readTail(file: string, bytes: number): Promise<{ text: string; size: number } | null> {
  try {
    const stat = await fs.stat(file);
    const start = Math.max(0, stat.size - bytes);
    const handle = await fs.open(file, "r");
    try {
      const buffer = Buffer.alloc(stat.size - start);
      await handle.read(buffer, 0, buffer.length, start);
      return { text: buffer.toString("utf8"), size: stat.size };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/**
 * 列子 agent 运行（REQ-403）：队列视图里与 cmdq 任务并列展示。
 *
 * 数据源是扩展落盘的 `*.meta.json`（agent/task/model/cwd/startedAt）+ 同名 stdout 日志。
 * 状态只能推断：尾部出现 `agent_end`/`agent_settled` = 结束；否则看文件是否还在长。
 */
export async function listSubagentRuns(opts?: {
  hours?: number;
  limit?: number;
  /** 测试注入：日志根目录（缺省 = 真实 subagent-logs）。 */
  root?: string;
}): Promise<{ ok: boolean; runs: SubagentRunInfo[]; error?: string }> {
  const hours = Math.min(Math.max(opts?.hours ?? 24, 1), 24 * 14);
  const limit = Math.min(Math.max(opts?.limit ?? 20, 1), 100);
  const now = Date.now();
  const root = opts?.root ?? subagentLogRoot();
  const runs: SubagentRunInfo[] = [];
  for (const day of dayDirs(now)) {
    for (const metaPath of await metaFilesIn(path.join(root, day))) {
      const meta = await readMeta(metaPath);
      if (!meta?.startedAt) continue;
      // 队列派发的运行归「队列」视图（REQ-404）：这里跳过，否则会被误判成"中断"（本地没有 stdout）。
      if (meta.dispatch === "cmdq") continue;
      const startedAtMs = Date.parse(meta.startedAt);
      if (!Number.isFinite(startedAtMs)) continue;
      if (now - startedAtMs > hours * 3_600_000) continue;
      const base = metaPath.replace(/\.meta\.json$/, "");
      const stdoutPath = `${base}.stdout.jsonl`;
      const tail = await readTail(stdoutPath, 8192);
      const settled = tail ? settledFromTail(tail.text) : false;
      // 8KB 尾部里没有 settle 标记时：文件 2 分钟内还在写 = 运行中，否则视为中断（进程被杀/崩溃）。
      const freshWrite = tail ? now - (await statMtimeMs(stdoutPath)) < 120_000 : false;
      const state: SubagentRunInfo["state"] = settled ? "done" : freshWrite ? "running" : "stalled";
      runs.push({
        id: path.basename(base),
        agent: meta.agent ?? "subagent",
        ...(meta.model ? { model: meta.model } : {}),
        task: meta.task ?? "",
        ...(meta.cwd ? { cwd: meta.cwd } : {}),
        // 嵌套标注只在嵌套派发时带（dispatchedBy 非空）；顶层运行保持无字段
        ...(meta.dispatchedBy
          ? { dispatchedBy: meta.dispatchedBy, ...(typeof meta.dispatchDepth === "number" ? { dispatchDepth: meta.dispatchDepth } : {}) }
          : {}),
        // DSK-REQ-490：根会话 id 透传给渲染层做精确归属（旧 meta 没有这个字段就不带，回落 cwd 近似）
        ...(typeof meta.rootSessionId === "string" && meta.rootSessionId.trim()
          ? { rootSessionId: meta.rootSessionId.trim() }
          : {}),
        startedAtMs,
        state,
        stdoutPath,
        ...(tail ? { sizeBytes: tail.size } : {}),
        ...(settled ? { finishedAtMs: await statMtimeMs(stdoutPath) } : {}),
      });
    }
  }
  runs.sort((a, b) => b.startedAtMs - a.startedAtMs);
  return { ok: true, runs: runs.slice(0, limit) };
}

async function statMtimeMs(file: string): Promise<number> {
  try {
    return (await fs.stat(file)).mtimeMs;
  } catch {
    return 0;
  }
}

/** 反查 meta 时最多回看多少天的日志目录（队列入口只会点近期的运行）。 */
const META_LOOKUP_DAYS = 14;

/**
 * cmdq 派发的运行（DSH-REQ-466）：对话视图拿到的是 cmdq outputFile（.log 结尾，
 * 在 cmdq output 目录），同目录并不存在 meta.json——真 meta 在 subagent-logs 里，
 * 但 meta 自带 outputFile / cmdqTaskId 字段，可精确反查（不猜时间锚）。找不到返回 null。
 */
export async function findMetaForOutputFile(
  outputFile: string,
  root: string = subagentLogRoot(),
): Promise<SubagentLogMeta | null> {
  const cmdqTaskId = path.basename(outputFile).replace(/\.log$/, "");
  for (let i = 0; i < META_LOOKUP_DAYS; i++) {
    const day = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    for (const metaPath of await metaFilesIn(path.join(root, day))) {
      const meta = await readMeta(metaPath);
      if (!meta) continue;
      if (meta.outputFile === outputFile) return meta;
      if (meta.cmdqTaskId && meta.cmdqTaskId === cmdqTaskId) return meta;
    }
  }
  return null;
}

/**
 * 直接按日志路径读一次（队列行点进来时用，跳过时间锚定位）。
 * 路径有两种：本地 stdout 日志（meta 同名同目录，后缀换名即可）与 cmdq
 * outputFile（.log，meta 在 subagent-logs，需按字段反查，DSH-REQ-466）。
 */
export async function readSubagentRun(stdoutPath: string): Promise<{
  ok: boolean;
  logPath: string;
  meta: SubagentLogMeta | null;
  approximate: boolean;
  transcript: SubagentTranscript;
  error?: string;
}> {
  const meta = stdoutPath.endsWith(".stdout.jsonl")
    ? await readMeta(stdoutPath.replace(/\.stdout\.jsonl$/, ".meta.json"))
    : await findMetaForOutputFile(stdoutPath);
  const read = await readSubagentTranscript(stdoutPath);
  return {
    ok: read.ok,
    logPath: stdoutPath,
    meta,
    approximate: false,
    transcript: read.transcript,
    ...(read.error ? { error: read.error } : {}),
  };
}
