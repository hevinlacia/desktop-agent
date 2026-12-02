/**
 * cmdq 命令队列访问层（主进程，REQ-402）。
 *
 * 为什么放主进程：worker 在本机 127.0.0.1:7332（agent 提交长任务的地方），渲染进程是 sandbox；
 * 而且「读输出文件尾部」需要 fs 权限。
 *
 * 只读为主，唯一的写是 cancel（用户在面板上显式点「取消」）。
 */
import fs from "node:fs/promises";

/** worker 地址：默认本机，允许用 env 覆盖（远程/自定义端口）。 */
export function cmdqBaseUrl(): string {
  return (process.env.PANEL_WORKER_URL || "http://127.0.0.1:7332").replace(/\/+$/, "");
}

/** `/api/cmdq/list` 里的任务（只取桌面端要用的字段）。 */
export interface CmdqTask {
  id: string;
  command: string;
  /** queued / running / done / failed / timeout / cancelled。 */
  state: string;
  tag?: string | null;
  note?: string | null;
  /** 提交它的会话（wake 目标）；不是本会话的任务也要能看。 */
  sessionId?: string | null;
  outputFile?: string | null;
  exitCode?: number | null;
  queuedAtMs?: number;
  startedAtMs?: number | null;
  finishedAtMs?: number | null;
  deadlineSec?: number;
  deadlineAtMs?: number;
  pid?: number | null;
  now?: boolean;
  interrupt?: boolean;
}

export interface CmdqListResult {
  ok: boolean;
  /** 正在跑的任务 id（worker 单独给一份）。 */
  running: string[];
  tasks: CmdqTask[];
  error?: string;
}

const LIST_TIMEOUT_MS = 4000;

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function num(v: unknown): number | null | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (v === null) return null;
  return undefined;
}

function normalizeTask(raw: Record<string, unknown>): CmdqTask | null {
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!id) return null;
  const state = typeof raw.state === "string" ? raw.state : typeof raw.status === "string" ? raw.status : "queued";
  return {
    id,
    command: typeof raw.command === "string" ? raw.command : "",
    state,
    tag: typeof raw.tag === "string" ? raw.tag : null,
    note: typeof raw.note === "string" ? raw.note : null,
    sessionId: typeof raw.sessionId === "string" ? raw.sessionId : null,
    outputFile: typeof raw.outputFile === "string" ? raw.outputFile : null,
    exitCode: num(raw.exitCode),
    queuedAtMs: num(raw.queuedAtMs) ?? undefined,
    startedAtMs: num(raw.startedAtMs),
    finishedAtMs: num(raw.finishedAtMs),
    deadlineSec: num(raw.deadlineSec) ?? undefined,
    deadlineAtMs: num(raw.deadlineAtMs) ?? undefined,
    pid: num(raw.pid),
    now: raw.now === true,
    interrupt: raw.interrupt === true,
  };
}

/** 拉任务列表；worker 不可达时返回 ok:false（不抛，UI 显示"队列不可用"）。 */
export async function listCmdqTasks(): Promise<CmdqListResult> {
  try {
    const payload = await fetchJson(`${cmdqBaseUrl()}/api/cmdq/list`);
    if (!isRecord(payload)) return { ok: false, running: [], tasks: [], error: "worker 回了非对象响应" };
    const tasksRaw = Array.isArray(payload.tasks) ? payload.tasks : [];
    const tasks = tasksRaw
      .filter(isRecord)
      .map(normalizeTask)
      .filter((t): t is CmdqTask => t !== null);
    const running = Array.isArray(payload.running)
      ? payload.running.filter((v): v is string => typeof v === "string")
      : [];
    // 新的在前：排队/运行中的任务排最上面（桌面端主要看"现在在跑什么"）。
    tasks.sort((a, b) => (b.queuedAtMs ?? 0) - (a.queuedAtMs ?? 0));
    return { ok: true, running, tasks };
  } catch (err) {
    return {
      ok: false,
      running: [],
      tasks: [],
      error: `队列 worker 不可达（${cmdqBaseUrl()}）：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** 读输出文件尾部（最多 maxBytes，按行切齐）。 */
export async function readCmdqOutput(opts: {
  path: string;
  maxBytes?: number;
}): Promise<{ ok: boolean; text: string; truncated: boolean; error?: string }> {
  const maxBytes = Math.min(Math.max(opts.maxBytes ?? 24_000, 1000), 200_000);
  try {
    const stat = await fs.stat(opts.path);
    const size = stat.size;
    const handle = await fs.open(opts.path, "r");
    try {
      const start = Math.max(0, size - maxBytes);
      const length = size - start;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      let text = buffer.toString("utf8");
      // 从中间截断时丢掉第一行残片
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl >= 0) text = text.slice(nl + 1);
      }
      return { ok: true, text, truncated: start > 0 };
    } finally {
      await handle.close();
    }
  } catch (err) {
    return {
      ok: false,
      text: "",
      truncated: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 取消任务（写操作，只在用户显式点击时调用）。 */
export async function cancelCmdqTask(id: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const payload = await fetchJson(`${cmdqBaseUrl()}/api/cmdq/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    if (isRecord(payload) && payload.ok === false) {
      return { ok: false, error: typeof payload.error === "string" ? payload.error : "cancel 失败" };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
