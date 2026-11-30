import { describe, expect, it } from "vitest";
import { isTransientStreamError } from "./utils";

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
