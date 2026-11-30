import { describe, expect, it } from "vitest";
import { formatElapsed } from "./ToolCallCard";

describe("formatElapsed 运行中流逝时间（REQ-350）", () => {
  it("<60s 显示整秒", () => {
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(999)).toBe("0s");
    expect(formatElapsed(42_000)).toBe("42s");
  });
  it("≥60s 显示 m:ss", () => {
    expect(formatElapsed(60_000)).toBe("1:00");
    expect(formatElapsed(83_000)).toBe("1:23");
    expect(formatElapsed(3_600_000)).toBe("60:00");
  });
  it("负值钳到 0（时钟抖动不显示负数）", () => {
    expect(formatElapsed(-5)).toBe("0s");
  });
});
