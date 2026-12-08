import { describe, expect, it } from "vitest";
import {
  claimPendingInjections,
  INJECTION_CLOCK_SKEW_MS,
  matchPendingInjection,
  type InjectionCandidate,
  type PendingInjection,
} from "./injection";

const at = (text: string, from: PendingInjection): InjectionCandidate => ({
  text,
  timestamp: from.at + 1_000,
});

describe("matchPendingInjection", () => {
  const pending: PendingInjection = { text: "跑一下单测", kind: "super", at: 1_000_000 };

  it("文本逐字相同且时间不早于派发时刻 → 认领", () => {
    expect(matchPendingInjection(pending, [at("跑一下单测", pending)])).toEqual(at("跑一下单测", pending));
  });

  it("首尾空白不算差异（pi 存的消息可能被包过）", () => {
    const hit = matchPendingInjection(pending, [{ text: "  跑一下单测\n", timestamp: pending.at + 5 }]);
    expect(hit?.timestamp).toBe(pending.at + 5);
  });

  it("早于派发时刻（超出时钟容差）的旧消息不认领：可能是用户之前自己说过同样的话", () => {
    const stale: InjectionCandidate = { text: "跑一下单测", timestamp: pending.at - INJECTION_CLOCK_SKEW_MS - 1 };
    expect(matchPendingInjection(pending, [stale])).toBeNull();
  });

  it("容差内的略微提前仍认领（宿主与子会话时钟差）", () => {
    const near: InjectionCandidate = { text: "跑一下单测", timestamp: pending.at - 500 };
    expect(matchPendingInjection(pending, [near])).toEqual(near);
  });

  it("文本不同/空文本 → 不认领", () => {
    expect(matchPendingInjection(pending, [{ text: "跑一下集成测试", timestamp: pending.at }])).toBeNull();
    expect(matchPendingInjection({ ...pending, text: "   " }, [at("", pending)])).toBeNull();
  });

  it("多条命中取最早的一条（排队期间同文本消息按先后对应）", () => {
    const first: InjectionCandidate = { text: "跑一下单测", timestamp: pending.at + 100 };
    const second: InjectionCandidate = { text: "跑一下单测", timestamp: pending.at + 900 };
    expect(matchPendingInjection(pending, [second, first])).toEqual(first);
  });
});

describe("claimPendingInjections", () => {
  it("同文本两条 pending 各自认领一条候选，不重复使用", () => {
    const a: PendingInjection = { text: "部署 UAT", kind: "super", at: 1_000 };
    const b: PendingInjection = { text: "部署 UAT", kind: "super", at: 2_000 };
    const candidates: InjectionCandidate[] = [
      { text: "部署 UAT", timestamp: 1_500 },
      { text: "部署 UAT", timestamp: 2_500 },
    ];
    const claimed = claimPendingInjections([a, b], candidates);
    expect(claimed).toHaveLength(2);
    expect(claimed[0]!.claimed.timestamp).toBe(1_500);
    expect(claimed[1]!.claimed.timestamp).toBe(2_500);
  });

  it("候选不够时只认领能对上的那些，其余保持待认领", () => {
    const a: PendingInjection = { text: "部署 UAT", kind: "super", at: 1_000 };
    const b: PendingInjection = { text: "部署 UAT", kind: "super", at: 2_000 };
    const claimed = claimPendingInjections([a, b], [{ text: "部署 UAT", timestamp: 1_200 }]);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.pending).toBe(a);
  });

  it("认领结果的 kind 原样带回（定时任务不能被标成派发）", () => {
    const pending: PendingInjection = { text: "巡检", kind: "schedule", at: 5 };
    const claimed = claimPendingInjections([pending], [{ text: "巡检", timestamp: 9 }]);
    expect(claimed[0]!.pending.kind).toBe("schedule");
  });
});
