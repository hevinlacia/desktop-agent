import { describe, expect, it } from "vitest";
import { formatBytes, isTransientStreamError } from "./utils";

describe("isTransientStreamError（REQ-370 断流重发按钮）", () => {
  it("命中已知的瞬态断流文案", () => {
    expect(isTransientStreamError("OpenAI Responses stream ended before a terminal response event")).toBe(true);
    expect(isTransientStreamError("fetch failed: socket hang up")).toBe(true);
    expect(isTransientStreamError("request terminated")).toBe(true);
    expect(isTransientStreamError("upstream timed out")).toBe(true);
  });

  it("不命中确定性错误与非错误 notice", () => {
    expect(isTransientStreamError("命令未找到: foo")).toBe(false);
    expect(isTransientStreamError("invalid api key")).toBe(false);
    expect(isTransientStreamError(null)).toBe(false);
    expect(isTransientStreamError("")).toBe(false);
  });
});

describe("formatBytes（REQ-467 上线附件大小展示）", () => {
  it("字节/KB/MB 三档紧凑展示", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(8169)).toBe("8.0 KB");
    expect(formatBytes(1024 * 1024 + 50_000)).toBe("1.0 MB");
  });

  it("非有限数与负数返回空串", () => {
    expect(formatBytes(-1)).toBe("");
    expect(formatBytes(Number.NaN)).toBe("");
  });
});
