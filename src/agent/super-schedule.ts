/**
 * super agent 定时任务的调度纯函数（REQ-443 P3）。
 *
 * 触发表达式只支持两类（够用且可解释，不引 cron 库）：
 * - `every:N`   每 N 分钟一次（N ∈ [1, 1440]）
 * - `daily:HH:MM` 每天定点（本地时区，24h 制）
 *
 * 为什么不做完整 cron：表达式会由模型生成，写错一个字段就是永不触发或每秒触发；
 * 两类覆盖「间隔巡检」与「每天定点盘点」两种真实需求，解析器几十行且每条分支可单测。
 *
 * 纯函数不碰时钟与 IO；宿主侧每 30s 用 `dueSchedules` 扫一遍决定派发。
 */
import { clipText } from "./sibling";

export type ScheduleExpr =
  | { kind: "every"; intervalMinutes: number }
  | { kind: "daily"; hour: number; minute: number };

export interface SuperSchedule {
  id: string;
  /** 触发表达式（every:N / daily:HH:MM）。 */
  expr: ScheduleExpr;
  /** 到点注入给编排者的指令（自包含：编排者每轮只看到这一句话）。 */
  task: string;
  enabled: boolean;
  /** 上次触发时间（ms）；0 = 从未触发。 */
  lastRunAt: number;
  /** 可选备注（列表展示）。 */
  note?: string;
}

/** 每 30s 醒一次的宿主扫描节拍（与闲置挂起扫描同数量级，足够分钟级精度）。 */
export const SCHEDULE_TICK_MS = 30_000;
/** 单组定时任务条数上限：防止模型生成几百条把派发队列占满。 */
export const SCHEDULES_MAX = 20;
/** 任务文本长度上限（会进编排者上下文）。 */
export const SCHEDULE_TASK_MAX = 500;
/** id 形态 sched-<13 位毫秒>-<2 位随机>，与 cmdq id 风格一致。 */
export const SCHEDULE_ID_PATTERN = /^sched-\d{13}-[0-9a-z]{2}$/;

/** 解析 `every:N` / `daily:HH:MM`；非法返回 null（调用方给模型报可执行错误）。 */
export function parseScheduleExpr(raw: string | null | undefined): ScheduleExpr | null {
  const s = (raw ?? "").trim().toLowerCase();
  const every = /^every:(\d{1,4})$/.exec(s);
  if (every) {
    const n = Number(every[1]);
    if (!Number.isInteger(n) || n < 1 || n > 1440) return null;
    return { kind: "every", intervalMinutes: n };
  }
  const daily = /^daily:(\d{1,2}):(\d{2})$/.exec(s);
  if (daily) {
    const h = Number(daily[1]);
    const m = Number(daily[2]);
    if (!daily[2] || h > 23 || m > 59 || daily[2].length !== 2) return null;
    return { kind: "daily", hour: h, minute: m };
  }
  return null;
}

export function formatScheduleExpr(expr: ScheduleExpr): string {
  return expr.kind === "every" ? `every:${expr.intervalMinutes}` : `daily:${String(expr.hour).padStart(2, "0")}:${String(expr.minute).padStart(2, "0")}`;
}

/** 分钟数换算一天的本地分钟偏移。 */
function localMinutes(d: Date): number {
  return d.getHours() * 60 + d.getMinutes();
}

/**
 * 表达式在该时刻的下一次触发点（ms）。
 * - every：lastRun + interval；从未跑过（lastRunAt=0）视为「现在到点」。
 * - daily：今天/明天的 HH:MM；整分钟的“到点窗口”由调用方用 lastRun 抑制重复
 *   （每 30s 扫描一次，daily 在 HH:MM 后的第一拍触发一次，然后 lastRun 跳过当天剩余拍）。
 */
export function nextRunAt(expr: ScheduleExpr, lastRunAt: number, now: number): number {
  if (expr.kind === "every") {
    if (lastRunAt <= 0) return now;
    return lastRunAt + expr.intervalMinutes * 60_000;
  }
  const target = new Date(now);
  target.setHours(expr.hour, expr.minute, 0, 0);
  // 严格小于才顺延：now 恰好落在目标分钟（30s 节拍第一拍）时必须算「到点」，
  // 用 <= 会把到点那一拍直接跳到明天，daily 永远不触发（单测抓过）。
  if (target.getTime() < now) target.setDate(target.getDate() + 1);
  return target.getTime();
}

/** 到点判断（宿主每 30s 扫描用）。
 *
 * - every：enabled 且 now ≥ lastRun + interval（从未跑过立即到点）。
 * - daily：enabled 且今天的本地 HH:MM 已过、且今天这个槽还没跑过。
 *   30s 节拍落在 [HH:MM, HH:MM+1) 内任意一刻都算到点（不能复用 nextRunAt：它会把
 *   HH:MM 之后任何时刻顺延到明天，目标分钟内的拍子会全部错过，单测抓过）；
 *   触发后宿主写 lastRunAt=触发时刻，同天后续拍被「今天已跑」抑制。
 */
export function isDue(schedule: SuperSchedule, now: number): boolean {
  if (!schedule.enabled) return false;
  if (schedule.expr.kind === "every") {
    if (schedule.lastRunAt <= 0) return true;
    return now - schedule.lastRunAt >= schedule.expr.intervalMinutes * 60_000;
  }
  const nowMin = localMinutes(new Date(now));
  if (nowMin < schedule.expr.hour * 60 + schedule.expr.minute) return false;
  if (schedule.lastRunAt > 0) {
    const ran = new Date(schedule.lastRunAt);
    if (ran.toDateString() !== new Date(now).toDateString()) return true; // 上次是别的天
    if (localMinutes(ran) >= schedule.expr.hour * 60 + schedule.expr.minute) return false; // 今天已跑
  }
  return true;
}

/** 一批里到点的任务（宿主 tick 用）。 */
export function dueSchedules(schedules: readonly SuperSchedule[], now: number): SuperSchedule[] {
  return schedules.filter((s) => isDue(s, now));
}

/** 触发时注入给编排者的正文：包一层说明，让它知道这是定时任务而不是用户在说话。 */
export function schedulePrompt(schedule: SuperSchedule): string {
  return `（定时任务 ${formatScheduleExpr(schedule.expr)}）${clipText(schedule.task.trim(), SCHEDULE_TASK_MAX)}`;
}

/** 清洗模型/用户传入的任务列表：非法表达式丢弃、文本截断、id 重新签发、上限裁剪。 */
export function sanitizeSchedules(raw: unknown): SuperSchedule[] {
  if (!Array.isArray(raw)) return [];
  const out: SuperSchedule[] = [];
  for (const item of raw.slice(0, SCHEDULES_MAX)) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const expr = parseScheduleExpr(typeof rec.expr === "string" ? rec.expr : null);
    if (!expr) continue;
    const task = typeof rec.task === "string" ? rec.task.trim() : "";
    if (!task) continue;
    const id = typeof rec.id === "string" && SCHEDULE_ID_PATTERN.test(rec.id) ? rec.id : newScheduleId();
    out.push({
      id,
      expr,
      task: clipText(task, SCHEDULE_TASK_MAX),
      enabled: rec.enabled === false ? false : true,
      lastRunAt: typeof rec.lastRunAt === "number" && rec.lastRunAt > 0 ? rec.lastRunAt : 0,
      ...(typeof rec.note === "string" && rec.note.trim() ? { note: clipText(rec.note, 80) } : {}),
    });
  }
  return out;
}

export function newScheduleId(now = Date.now()): string {
  const rand = Math.random().toString(36).slice(2, 4).padEnd(2, "0");
  return `sched-${String(now).slice(0, 13)}-${rand}`;
}

/**
 * 按 id 更新/新增定时任务（编排者 schedule_set 用；同一批内保持 ≤ SCHEDULES_MAX）。
 * 返回 null 表示超上限，调用方报错。
 */
export function upsertSchedule(
  schedules: readonly SuperSchedule[],
  entry: SuperSchedule,
): SuperSchedule[] | null {
  const idx = schedules.findIndex((s) => s.id === entry.id);
  if (idx >= 0) {
    const next = schedules.slice();
    next[idx] = entry;
    return next;
  }
  if (schedules.length >= SCHEDULES_MAX) return null;
  return [...schedules, entry];
}

export function removeSchedule(schedules: readonly SuperSchedule[], id: string): SuperSchedule[] {
  return schedules.filter((s) => s.id !== id);
}
