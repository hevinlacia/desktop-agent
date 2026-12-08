import { describe, expect, it } from "vitest";
import { shouldPreempt } from "./dispatch";

describe("shouldPreempt", () => {
  it("扩展对话框回答、审批队列代答与中止绕过串行队列（否则自己等自己）", () => {
    expect(shouldPreempt("extensionUiResponse")).toBe(true);
    expect(shouldPreempt("abort")).toBe(true);
    // DSH-REQ-480：审批队列的裁决回写也是对正在等的对话框作答，排到 prompt 后面同样轮不到。
    expect(shouldPreempt("answerDialog")).toBe(true);
  });

  it("其余命令保持串行保序", () => {
    for (const cmd of ["init", "prompt", "state", "newSession", "switchSession", "shutdown"] as const) {
      expect(shouldPreempt(cmd)).toBe(false);
    }
  });
});
