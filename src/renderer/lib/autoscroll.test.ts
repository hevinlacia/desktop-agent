import { describe, expect, it } from "vitest";
import { AT_BOTTOM_THRESHOLD_PX, isAtBottom, nextFollowState } from "./autoscroll";

describe("isAtBottom（REQ-357 思考窗口吸底判定）", () => {
  const H = 288; // max-h-72 容器高度

  it("内容不超高（无滚动条）恒为贴底", () => {
    expect(isAtBottom(0, 100, H)).toBe(true);
    expect(isAtBottom(0, H, H)).toBe(true);
  });

  it("贴底与阈值内都算贴底", () => {
    const bottom = 1000 - H;
    expect(isAtBottom(bottom, 1000, H)).toBe(true);
    expect(isAtBottom(bottom - AT_BOTTOM_THRESHOLD_PX, 1000, H)).toBe(true);
    expect(isAtBottom(bottom - 1, 1000, H)).toBe(true);
  });

  it("超过阈值＝用户上滚，不吸底", () => {
    const bottom = 1000 - H;
    expect(isAtBottom(bottom - AT_BOTTOM_THRESHOLD_PX - 1, 1000, H)).toBe(false);
    expect(isAtBottom(0, 1000, H)).toBe(false);
  });

  it("threshold 可自定义", () => {
    const bottom = 1000 - H;
    expect(isAtBottom(bottom - 100, 1000, H, 100)).toBe(true);
    expect(isAtBottom(bottom - 101, 1000, H, 100)).toBe(false);
  });
});

describe("对话流贴底跟随（REQ-455）", () => {
  const base = { scrollTop: 1000, scrollHeight: 2000, clientHeight: 600 };

  it("程序化滚动不改变跟随意图（内容增长被误判成上翻的根因）", () => {
    expect(nextFollowState({ programmatic: true, ...base, scrollTop: 300 })).toBeNull();
  });

  it("用户真实上翻（距底远超阈值）→ 关闭跟随", () => {
    expect(nextFollowState({ programmatic: false, ...base })).toBe(false);
  });

  it("用户滚回贴底 → 恢复跟随", () => {
    expect(nextFollowState({ programmatic: false, ...base, scrollTop: 1400 })).toBe(true);
  });

  it("内容不超高时恒为贴底", () => {
    expect(nextFollowState({ programmatic: false, scrollTop: 0, scrollHeight: 500, clientHeight: 600 })).toBe(true);
  });
});
