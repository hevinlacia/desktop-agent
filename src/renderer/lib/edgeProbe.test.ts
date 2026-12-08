import { describe, expect, it } from "vitest";
import {
  EDGE_HISTORY_LIMIT,
  EDGE_LATENCY_POLL_MS,
  EDGE_SPEED_POLL_MS,
  formatSpeed,
  latencyTone,
} from "./edgeProbe";

describe("latencyTone", () => {
  it("连通且够快 → ok（≤80ms）", () => {
    expect(latencyTone(0, 0)).toBe("ok");
    expect(latencyTone(80, 0)).toBe("ok");
  });

  it("中等延迟 → warn（81~200ms）", () => {
    expect(latencyTone(81, 0)).toBe("warn");
    expect(latencyTone(200, 0)).toBe("warn");
  });

  it("慢 → bad（>200ms）", () => {
    expect(latencyTone(201, 0)).toBe("bad");
    expect(latencyTone(2_000, 0)).toBe("bad");
  });

  it("刚失败过 1~2 次：同样的 RTT 降一档，别报喜", () => {
    expect(latencyTone(30, 1)).toBe("warn");
    expect(latencyTone(150, 2)).toBe("warn");
  });

  it("连续失败 ≥3 次或没有数值 → offline", () => {
    expect(latencyTone(null, 0)).toBe("offline");
    expect(latencyTone(null, 3)).toBe("offline");
    expect(latencyTone(20, 3)).toBe("offline");
    expect(latencyTone(20, 9)).toBe("offline");
  });
});

describe("formatSpeed", () => {
  it("<1024KB/s 用 KB/s 取整", () => {
    expect(formatSpeed(1)).toBe("1KB/s");
    expect(formatSpeed(48.4)).toBe("48KB/s");
    expect(formatSpeed(1_023.6)).toBe("1024KB/s");
  });

  it("≥1024KB/s 折 MB/s 保留一位小数", () => {
    expect(formatSpeed(1024)).toBe("1.0MB/s");
    expect(formatSpeed(2_560)).toBe("2.5MB/s");
    expect(formatSpeed(10_240)).toBe("10.0MB/s");
  });

  it("非法/非正的数值返回空串（整段不渲染，不显示 0）", () => {
    expect(formatSpeed(0)).toBe("");
    expect(formatSpeed(-5)).toBe("");
    expect(formatSpeed(Number.NaN)).toBe("");
    expect(formatSpeed(Number.POSITIVE_INFINITY)).toBe("");
  });
});


describe("采样参数（与面板文案一致）", () => {
  it("延迟 30s / 速度 5min / 历史 10 条", () => {
    expect(EDGE_LATENCY_POLL_MS).toBe(30_000);
    expect(EDGE_SPEED_POLL_MS).toBe(300_000);
    expect(EDGE_HISTORY_LIMIT).toBe(10);
  });
});
