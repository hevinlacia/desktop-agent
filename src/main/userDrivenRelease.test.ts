import { describe, expect, it } from "vitest";
import { planUserDrivenRelease, type UserDrivenDetail } from "./userDrivenRelease";

/** 判定字段的默认值：自动标记且依据本次关闭的会话。 */
function auto(reqId: string, sessionId = "sess-1", userDriven = true): UserDrivenDetail {
  return { reqId, userDriven, userDrivenSource: "auto", userDrivenSessionId: sessionId };
}

describe("planUserDrivenRelease 关闭会话解除「亲自控制」", () => {
  it("auto 标记且依据这个会话 → 解除（保持绑定顺序并去重）", () => {
    const details = [auto("REQ-2"), auto("REQ-1"), auto("REQ-3")];
    expect(planUserDrivenRelease(["REQ-1", "REQ-2", "REQ-1"], details, "sess-1")).toEqual([
      "REQ-1",
      "REQ-2",
    ]);
  });

  it("manual 标记不解除（人勾的只有人能取消）", () => {
    const details: UserDrivenDetail[] = [
      { reqId: "REQ-1", userDriven: true, userDrivenSource: "manual", userDrivenSessionId: "sess-1" },
    ];
    expect(planUserDrivenRelease(["REQ-1"], details, "sess-1")).toEqual([]);
  });

  it("依据别的会话的标记不解除（关别人的会话不该动它）", () => {
    const details = [auto("REQ-1", "sess-other")];
    expect(planUserDrivenRelease(["REQ-1"], details, "sess-1")).toEqual([]);
  });

  it("未标记 / 取不到详情的需求不解除", () => {
    const details: UserDrivenDetail[] = [
      { reqId: "REQ-1", userDriven: false, userDrivenSource: "auto", userDrivenSessionId: "sess-1" },
      { reqId: "REQ-2" },
    ];
    expect(planUserDrivenRelease(["REQ-1", "REQ-2", "REQ-3"], details, "sess-1")).toEqual([]);
    expect(planUserDrivenRelease(["REQ-1"], details, "")).toEqual([]);
  });
});
