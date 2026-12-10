import { describe, expect, it } from "vitest";
import type { PanelRosterEntry } from "@shared/protocol";
import {
  markRosterUsed,
  normalizeManualEmail,
  RECENT_LIMIT,
  rosterOption,
  splitRosterByUsage,
} from "./roster";

function entry(email: string, name = email, lastUsedAt?: string): PanelRosterEntry {
  return { name, email, lastUsedAt };
}

describe("splitRosterByUsage", () => {
  it("最近使用按 lastUsedAt 倒序取前 10，其余保持名单原顺序", () => {
    const used = Array.from({ length: 12 }, (_, i) =>
      entry(`u${i}@x.com`, `用户${i}`, `2026-12-${String(i + 1).padStart(2, "0")}T00:00:00Z`),
    );
    const manual = [entry("never1@x.com"), entry("never2@x.com")];
    const { recent, rest } = splitRosterByUsage([...manual, ...used]);
    expect(recent).toHaveLength(RECENT_LIMIT);
    expect(recent[0]?.email).toBe("u11@x.com");
    expect(recent[9]?.email).toBe("u2@x.com");
    expect(rest.map((e) => e.email)).toEqual([
      "never1@x.com",
      "never2@x.com",
      "u0@x.com",
      "u1@x.com",
    ]);
  });

  it("没人用过 = 全部落 rest（渲染层退化成平铺名单）", () => {
    const entries = [entry("a@x.com"), entry("b@x.com")];
    const { recent, rest } = splitRosterByUsage(entries);
    expect(recent).toEqual([]);
    expect(rest).toEqual(entries);
  });

  it("不超过 10 条时不产生「全部名单」分组", () => {
    const entries = [entry("a@x.com", "A", "2026-12-01T00:00:00Z"), entry("b@x.com")];
    const { recent, rest } = splitRosterByUsage(entries);
    expect(recent.map((e) => e.email)).toEqual(["a@x.com"]);
    expect(rest.map((e) => e.email)).toEqual(["b@x.com"]);
  });
});

describe("rosterOption", () => {
  it("有中文名时带上邮箱，只有邮箱时直接展示邮箱", () => {
    expect(rosterOption(entry("zhang@x.com", "张三")).label).toBe("张三（zhang@x.com）");
    expect(rosterOption(entry("li@x.com", "li@x.com")).label).toBe("li@x.com");
    expect(rosterOption(entry("li@x.com", "")).label).toBe("li@x.com");
  });
});

describe("markRosterUsed", () => {
  const now = "2026-12-10T00:00:00Z";

  it("已存在的邮箱只更新时间，保留中文名与条目数", () => {
    const before = [entry("zhang@x.com", "张三", "2026-12-01T00:00:00Z"), entry("li@x.com", "李四")];
    const after = markRosterUsed(before, "Zhang@x.com", now);
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual({ ...before[0], lastUsedAt: now });
    expect(after[1]).toEqual(before[1]);
  });

  it("名单外邮箱就地补一条（名回落邮箱，与 hub 口径一致）", () => {
    const after = markRosterUsed([], "new@x.com", now);
    expect(after).toEqual([{ name: "new@x.com", email: "new@x.com", lastUsedAt: now }]);
  });

  it("多邮箱逗号分隔 / 空值不改动", () => {
    const after = markRosterUsed([], "a@x.com, b@x.com", now);
    expect(after.map((e) => e.email)).toEqual(["a@x.com", "b@x.com"]);
    const untouched = [entry("a@x.com")];
    expect(markRosterUsed(untouched, "   ", now)).toBe(untouched);
  });

  it("补进来的条目立刻能排到「最近使用」首位", () => {
    const entries = [entry("old@x.com", "旧人", "2026-01-01T00:00:00Z")];
    const { recent } = splitRosterByUsage(markRosterUsed(entries, "new@x.com", now));
    expect(recent.map((e) => e.email)).toEqual(["new@x.com", "old@x.com"]);
  });
});

describe("normalizeManualEmail", () => {
  it("单邮箱 / 多邮箱（逗号、分号、空白分隔）统一成「, 」连接", () => {
    expect(normalizeManualEmail("  a@x.com ")).toBe("a@x.com");
    expect(normalizeManualEmail("a@x.com, b@x.com")).toBe("a@x.com, b@x.com");
    expect(normalizeManualEmail("a@x.com;b@x.com")).toBe("a@x.com, b@x.com");
    expect(normalizeManualEmail("a@x.com\nb@x.com")).toBe("a@x.com, b@x.com");
  });

  it("不像邮箱的一律拒绝（调用方提示重填，不做猜测）", () => {
    expect(normalizeManualEmail("")).toBeNull();
    expect(normalizeManualEmail("   ")).toBeNull();
    expect(normalizeManualEmail("张三")).toBeNull();
    expect(normalizeManualEmail("a@x")).toBeNull();
    expect(normalizeManualEmail("a@x.com, 张三")).toBeNull();
  });
});
