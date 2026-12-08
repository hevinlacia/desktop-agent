/**
 * cmdq 命令队列访问层（主进程，REQ-402）。
 *
 * 为什么放主进程：worker 在本机 127.0.0.1:7332（agent 提交长任务的地方），渲染进程是 sandbox；
 * 而且「读输出文件尾部」需要 fs 权限。
 *
 * 只读为主；写只有 cancel（用户在面板上显式点「取消」）与 steer（审批队列给子 agent 回写裁决，DSH-REQ-480）。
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

const STEER_TIMEOUT_MS = 8_000;

/**
 * 向运行中任务的 stdin 写一行（worker 的 `POST /api/cmdq/steer`，REQ-457）。
 *
 * 用途是审批队列的裁决回写（DSH-REQ-480）：子 agent 跑在 cmdq 任务里，它挂着的申诉对话框只能靠
 * 一行应答帧喂进任务 stdin、由 runner 转进子 agent。worker 只转发不解析内容，
 * 所以任务不在运行 / 没保留 stdin / 进程已退出都在这里如实报回（带 worker 的原因文案）。
 * 直连本机 worker，不经 hub。失败不抛。
 */
export async function steerCmdqTask(opts: { id: string; input: string }): Promise<{ ok: boolean; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STEER_TIMEOUT_MS);
  try {
    const res = await fetch(`${cmdqBaseUrl()}/api/cmdq/steer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ id: opts.id, input: opts.input }),
      signal: controller.signal,
    });
    const text = await res.text();
    let payload: unknown = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON 响应：按原文报回 */
    }
    const detail = isRecord(payload) && typeof payload.error === "string" ? payload.error : text.slice(0, 300);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}：${detail}` };
    // worker 的拒绝（任务不在运行 / 没保留 stdin / 进程已退出）是 409 + 统一错误体，上面已按状态码拦下；
    // 2xx 但 `ok:false`（与 cancel 同款的防御性判断）同样按失败算，不把「没写进去」报成成功。
    if (isRecord(payload) && payload.ok === false) {
      return { ok: false, error: detail || "worker 拒绝了这次注入" };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `本机 worker 不可达（${cmdqBaseUrl()}）：${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
  }
}

// ---- 并发池配置（REQ-435：桌面端设置页直接调，不必开浏览器进 Panel 设置页） ----

/** 并发池配置（读本机 worker 的 `/api/config`）。 */
export interface CmdqPoolConfig {
  ok: boolean;
  /** 普通任务同时运行上限（cmdqConcurrency，1~8，默认 1 = 串行）。 */
  concurrency: number;
  /** 未完成任务上限（cmdqQueueLimit，1~100，默认 10）。 */
  queueLimit: number;
  /** 子 agent 独立并发槽（cmdqSubagentConcurrency，0~8；0 = 与普通任务共用槽）。 */
  subagentConcurrency: number;
  error?: string;
}

/** 默认值与本机 worker / hub 保持一致（worker 未就绪时 UI 也有值可显示）。 */
const POOL_DEFAULTS = { concurrency: 1, queueLimit: 10, subagentConcurrency: 3 };

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.round(value), min), max);
}

/** 读并发池配置：本机 worker 的 config.json（worker 未就绪时返回默认值 + error）。 */
export async function fetchCmdqPoolConfig(): Promise<CmdqPoolConfig> {
  try {
    const payload = await fetchJson(`${cmdqBaseUrl()}/api/config`);
    if (!isRecord(payload)) throw new Error("worker 回了非对象响应");
    return {
      ok: true,
      concurrency: clampInt(num(payload.cmdqConcurrency) ?? POOL_DEFAULTS.concurrency, 1, 8, 1),
      queueLimit: clampInt(num(payload.cmdqQueueLimit) ?? POOL_DEFAULTS.queueLimit, 1, 100, 10),
      subagentConcurrency: clampInt(
        num(payload.cmdqSubagentConcurrency) ?? POOL_DEFAULTS.subagentConcurrency,
        0,
        8,
        3,
      ),
    };
  } catch (err) {
    return {
      ok: false,
      ...POOL_DEFAULTS,
      error: `本机 worker 不可达（${cmdqBaseUrl()}）：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * 写并发池配置到本机 worker（写入即生效：worker 收到会 kick 调度器重新填槽）。
 *
 * 注意来源优先级：hub 心跳下发的值会覆盖 `concurrency`/`queueLimit`（配置 SSOT 在 hub），
 * 所以调用方还要同时写 hub（见主进程 handler）；`subagentConcurrency` 在 hub 未发版时
 * 由本机 config 兜底，因此写本机就已经生效。
 */
export async function saveCmdqPoolConfig(cfg: {
  concurrency: number;
  queueLimit: number;
  subagentConcurrency: number;
}): Promise<{ ok: boolean; error?: string }> {
  const body = {
    cmdqConcurrency: clampInt(cfg.concurrency, 1, 8, 1),
    cmdqQueueLimit: clampInt(cfg.queueLimit, 1, 100, 10),
    cmdqSubagentConcurrency: clampInt(cfg.subagentConcurrency, 0, 8, 3),
  };
  try {
    await fetchJson(`${cmdqBaseUrl()}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `本机 worker 写入失败（${cmdqBaseUrl()}）：${err instanceof Error ? err.message : String(err)}` };
  }
}
