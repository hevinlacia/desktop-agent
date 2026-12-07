import { describe, expect, it } from "vitest";
import {
  dueSchedules,
  formatScheduleExpr,
  isDue,
  SCHEDULE_ID_PATTERN,
  nextRunAt,
  parseScheduleExpr,
  removeSchedule,
  sanitizeSchedules,
  schedulePrompt,
  SCHEDULES_MAX,
  SCHEDULE_TASK_MAX,
  upsertSchedule,
  type SuperSchedule,
} from "./super-schedule";
import { clipText } from "./sibling";

const sched = (over: Partial<SuperSchedule> = {}): SuperSchedule => ({
  id: "sched-1700000000000-ab",
  expr: { kind: "every", intervalMinutes: 30 },
  task: "看一眼组内状态",
  enabled: true,
  lastRunAt: 0,
  ...over,
});

describe("parseScheduleExpr", () => {
  it("every：1~1440 分钟合法，越界/非整数拒绝", () => {
    expect(parseScheduleExpr("every:30")).toEqual({ kind: "every", intervalMinutes: 30 });
    expect(parseScheduleExpr("EVERY:5")).toEqual({ kind: "every", intervalMinutes: 5 });
    expect(parseScheduleExpr("every:0")).toBeNull();
    expect(parseScheduleExpr("every:1441")).toBeNull();
    expect(parseScheduleExpr("every:1.5")).toBeNull();
  });

  it("daily：HH:MM 合法（补零校验），越界拒绝", () => {
    expect(parseScheduleExpr("daily:09:30")).toEqual({ kind: "daily", hour: 9, minute: 30 });
    expect(parseScheduleExpr("daily:23:59")).toEqual({ kind: "daily", hour: 23, minute: 59 });
    expect(parseScheduleExpr("daily:9:30")).toEqual({ kind: "daily", hour: 9, minute: 30 }); // 小时可 1 位，分钟必须两位
    expect(parseScheduleExpr("daily:24:00")).toBeNull();
    expect(parseScheduleExpr("daily:09:5")).toBeNull();
  });

  it("其它一律拒绝", () => {
    expect(parseScheduleExpr("cron:0 9 * * *")).toBeNull();
    expect(parseScheduleExpr("every")).toBeNull();
    expect(parseScheduleExpr("")).toBeNull();
    expect(parseScheduleExpr(null)).toBeNull();
  });

  it("format 往返一致", () => {
    const e = parseScheduleExpr("daily:09:05")!;
    expect(formatScheduleExpr(e)).toBe("daily:09:05");
    expect(formatScheduleExpr({ kind: "every", intervalMinutes: 7 })).toBe("every:7");
  });
});

describe("isDue / nextRunAt", () => {
  const MIN = 60_000;

  it("every：从未跑过立即到点；跑过按间隔", () => {
    const now = 10_000_000;
    expect(isDue(sched({ expr: { kind: "every", intervalMinutes: 30 } }), now)).toBe(true);
    expect(isDue(sched({ lastRunAt: now - 29 * MIN, expr: { kind: "every", intervalMinutes: 30 } }), now)).toBe(false);
    expect(isDue(sched({ lastRunAt: now - 30 * MIN, expr: { kind: "every", intervalMinutes: 30 } }), now)).toBe(true);
    expect(nextRunAt({ kind: "every", intervalMinutes: 30 }, now - 10 * MIN, now)).toBe(now + 20 * MIN);
  });

  it("every：disabled 永不到点", () => {
    expect(isDue(sched({ enabled: false }), 10_000_000)).toBe(false);
  });

  it("daily：到点后的第一拍触发一次，当天剩余拍不重复", () => {
    // 2026-12-07 08:00 本地
    const at = (h: number, m: number, extraMs = 0) =>
      new Date(2026, 11, 7, h, m, 0, extraMs).getTime();
    const s = sched({ expr: { kind: "daily", hour: 8, minute: 30 } });
    // 从未跑过：08:29 不到点；目标分钟起（08:30 及之后任意拍）都到点——
    // 覆盖「应用在目标分钟后才启动」的场景（如 08:31:30 开机，今天这轮补跑一次）。
    expect(isDue({ ...s, lastRunAt: 0 }, at(8, 29))).toBe(false);
    expect(isDue({ ...s, lastRunAt: 0 }, at(8, 30))).toBe(true);
    expect(isDue({ ...s, lastRunAt: 0 }, at(8, 31, 500))).toBe(true);
    // 08:31:30 跑过 → 当天 08:32 不再触发（今天槽已消费）
    const ranAt = at(8, 31, 500);
    expect(isDue({ ...s, lastRunAt: ranAt }, at(8, 32))).toBe(false);
    // 第二天：昨天跑过不影响今天——08:30 到点（08:29 仍不到点）
    expect(isDue({ ...s, lastRunAt: ranAt }, at(8, 29) + 86_400_000)).toBe(false);
    expect(isDue({ ...s, lastRunAt: ranAt }, at(8, 30) + 86_400_000)).toBe(true);
  });

  it("dueSchedules 只返回到点的", () => {
    const now = 5_000_000;
    const list = [sched({ id: "a", lastRunAt: now }), sched({ id: "b", lastRunAt: 0 }), sched({ id: "c", enabled: false })];
    expect(dueSchedules(list, now).map((s) => s.id)).toEqual(["b"]);
  });
});

describe("sanitizeSchedules / upsert / remove", () => {
  it("脏数据逐条丢弃：非法表达式、空任务；文本截断", () => {
    const out = sanitizeSchedules([
      { expr: "every:10", task: "  干活  " },
      { expr: "cron:0 9 * * *", task: "不该出现" },
      { expr: "daily:07:00", task: "" },
      { expr: "every:60", task: "x".repeat(SCHEDULE_TASK_MAX + 99), enabled: false, note: "备注" },
    ]);
    // cron 表达式丢弃；daily + 空任务丢弃（空任务没意义）；其余保留
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ expr: { kind: "every", intervalMinutes: 10 }, task: "干活", enabled: true });
    expect(out[1]).toMatchObject({ expr: { kind: "every", intervalMinutes: 60 }, enabled: false, note: "备注" });
    expect(out[1]!.task.length).toBeLessThanOrEqual(SCHEDULE_TASK_MAX + 1); // clipText 保留 500+省略号
    for (const s of out) expect(s.id).toMatch(/^sched-\d{13}-[0-9a-z]{2}$/);
  });

  it("合法 id 保留，非法 id 重签；上限裁剪", () => {
    const good = "sched-1700000000000-xy";
    const out = sanitizeSchedules([{ id: good, expr: "every:5", task: "t" }, { id: "bad", expr: "every:6", task: "t2" }]);
    expect(out[0]!.id).toBe(good);
    expect(out[1]!.id).not.toBe("bad");
    expect(SCHEDULE_ID_PATTERN.test(out[1]!.id)).toBe(true);
    const many = Array.from({ length: SCHEDULES_MAX + 5 }, (_, i) => ({ expr: `every:${i + 1}`, task: `t${i}` }));
    expect(sanitizeSchedules(many)).toHaveLength(SCHEDULES_MAX);
  });

  it("upsert：同 id 覆盖，新 id 追加，超上限返回 null", () => {
    const base = [sched({ id: "a" })];
    expect(upsertSchedule(base, sched({ id: "a", task: "改了" }))![0]!.task).toBe("改了");
    expect(upsertSchedule(base, sched({ id: "b" }))).toHaveLength(2);
    const full = Array.from({ length: SCHEDULES_MAX }, (_, i) => sched({ id: `sched-1700000000000-${String(i).padStart(2, "0").slice(0, 2)}` }));
    expect(upsertSchedule(full, sched({ id: "sched-1700000000000-zz" }))).toBeNull();
    // 同 id 更新不受上限影响
    expect(upsertSchedule(full, sched({ id: full[0]!.id, task: "x" }))).toHaveLength(SCHEDULES_MAX);
  });

  it("remove / schedulePrompt", () => {
    const base = [sched({ id: "a" }), sched({ id: "b" })];
    expect(removeSchedule(base, "a").map((s) => s.id)).toEqual(["b"]);
    const text = schedulePrompt(sched({ expr: { kind: "daily", hour: 7, minute: 5 }, task: "盘一下" }));
    expect(text.startsWith("（定时任务 daily:07:05）")).toBe(true);
    expect(text.endsWith("盘一下")).toBe(true);
    expect(schedulePrompt(sched({ task: "y".repeat(900) })).length).toBeLessThanOrEqual(30 + SCHEDULE_TASK_MAX + 2);
    expect(clipText("ab", 5)).toBe("ab");
  });
});
