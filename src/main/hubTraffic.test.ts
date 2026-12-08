import { describe, expect, it } from "vitest";
import {
  TRAFFIC_RETENTION_MS,
  TRAFFIC_WINDOW_MS,
  hubTrafficSummary,
  noteHubResponse,
  recordHubTraffic,
  resetHubTrafficForTest,
  summarizeHubTraffic,
  wireResponseBytes,
  type HubTrafficEvent,
} from "./hubTraffic";

const ev = (over: Partial<HubTrafficEvent>): HubTrafficEvent => ({
  ts: 1_000,
  kind: "panel",
  downBytes: 0,
  upBytes: 0,
  ...over,
});

describe("wireResponseBytes", () => {
  it("content-length 合法就优先（gzip 后的线速字节数）", () => {
    expect(wireResponseBytes(130_849, 439_142)).toBe(130_849);
    expect(wireResponseBytes(0, 439_142)).toBe(0);
  });

  it("无头/非法 → 退化为已读 body 字节（解压口径兜底）", () => {
    expect(wireResponseBytes(null, 439_142)).toBe(439_142);
    expect(wireResponseBytes(Number.NaN, 439_142)).toBe(439_142);
    expect(wireResponseBytes(-5, 439_142)).toBe(439_142);
  });

  it("两者都没有 → 0（只记次数，不造数）", () => {
    expect(wireResponseBytes(null, 0)).toBe(0);
    expect(wireResponseBytes(null, -1)).toBe(0);
  });
});

describe("recordHubTraffic", () => {
  it("追加并裁掉保留窗口外的旧样本", () => {
    const now = 10 * 60_000;
    const old = ev({ ts: now - TRAFFIC_RETENTION_MS - 1 });
    const fresh = ev({ ts: now - 1_000 });
    const kept = recordHubTraffic([old, fresh], ev({ ts: now }), now);
    expect(kept).toEqual([fresh, ev({ ts: now })]);
  });

  it("窗口边缘样本保留（>= cutoff）", () => {
    const now = 10 * 60_000;
    const edge = ev({ ts: now - TRAFFIC_RETENTION_MS });
    expect(recordHubTraffic([], edge, now)).toEqual([edge]);
  });
});

describe("summarizeHubTraffic", () => {
  const now = 10 * 60_000;
  const base = [
    ev({ ts: now - 1_000, kind: "panel", downBytes: 100, upBytes: 10 }),
    ev({ ts: now - 2_000, kind: "probe", downBytes: 90 }),
    ev({ ts: now - 3_000, kind: "panel", downBytes: 40 }),
  ];

  it("窗口内求和 + 类目拆分 + 次数", () => {
    const s = summarizeHubTraffic(base, now);
    expect(s.downBytes).toBe(230);
    expect(s.upBytes).toBe(10);
    expect(s.requests).toBe(3);
    expect(s.windowMs).toBe(TRAFFIC_WINDOW_MS);
    expect(s.kinds.panel).toEqual({ downBytes: 140, requests: 2 });
    expect(s.kinds.probe).toEqual({ downBytes: 90, requests: 1 });
  });

  it("窗口外的样本不计入", () => {
    const s = summarizeHubTraffic([...base, ev({ ts: now - TRAFFIC_WINDOW_MS - 1, downBytes: 999 })], now);
    expect(s.downBytes).toBe(230);
    expect(s.requests).toBe(3);
  });

  it("窗口边缘样本计入（>= cutoff）", () => {
    const s = summarizeHubTraffic([ev({ ts: now - TRAFFIC_WINDOW_MS, downBytes: 7 })], now);
    expect(s.downBytes).toBe(7);
  });

  it("空窗口 → 全 0 但结构完整", () => {
    const s = summarizeHubTraffic([], now);
    expect(s.requests).toBe(0);
    expect(s.kinds.panel).toEqual({ downBytes: 0, requests: 0 });
    expect(s.kinds.probe).toEqual({ downBytes: 0, requests: 0 });
  });
});

describe("noteHubResponse（单例打点）", () => {
  it("content-length 在头里就按线速计", () => {
    resetHubTrafficForTest();
    const headers = new Headers({ "content-length": "90" });
    noteHubResponse({ kind: "probe", response: { headers }, now: 10 * 60_000 });
    expect(hubTrafficSummary(10 * 60_000).downBytes).toBe(90);
  });

  it("无头桩对象安全（记 0 只计次数），bodyBytes 兜底可用", () => {
    resetHubTrafficForTest();
    noteHubResponse({ kind: "panel", response: undefined, now: 10 * 60_000 });
    noteHubResponse({ kind: "panel", response: null, bodyBytes: 55, now: 10 * 60_000 });
    const s = hubTrafficSummary(10 * 60_000);
    expect(s.requests).toBe(2);
    expect(s.downBytes).toBe(55);
    expect(s.kinds.panel.requests).toBe(2);
  });

  it("窗口滚动：老样本自动出局", () => {
    resetHubTrafficForTest();
    noteHubResponse({ kind: "panel", response: null, bodyBytes: 100, now: 0 });
    noteHubResponse({ kind: "panel", response: null, bodyBytes: 1, now: TRAFFIC_WINDOW_MS });
    // 汇总时刻挪过边界（+1ms）：老样本（ts=0）严格落在窗口外，避免恰好压在 cutoff 上。
    const s = hubTrafficSummary(TRAFFIC_WINDOW_MS + 1);
    expect(s.requests).toBe(1);
    expect(s.downBytes).toBe(1);
  });
});
