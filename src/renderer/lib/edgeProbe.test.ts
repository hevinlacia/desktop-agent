import { describe, expect, it } from "vitest";
import {
  EDGE_HISTORY_LIMIT,
  EDGE_LATENCY_POLL_MS,
  EDGE_TRAFFIC_POLL_MS,
  OFFLINE_AFTER_FAILS,
  formatTraffic,
  latencyDisplay,
} from "./edgeProbe";

describe("latencyDisplay", () => {
  it("连通且够快 → ok（≤80ms）", () => {
    expect(latencyDisplay(0, 0)).toEqual({ text: "0ms", tone: "ok" });
    expect(latencyDisplay(80, 0)).toEqual({ text: "80ms", tone: "ok" });
  });

  it("中等延迟 → warn（81~200ms）", () => {
    expect(latencyDisplay(81, 0)).toEqual({ text: "81ms", tone: "warn" });
    expect(latencyDisplay(200, 0)).toEqual({ text: "200ms", tone: "warn" });
  });

  it("慢 → bad（>200ms）", () => {
    expect(latencyDisplay(201, 0)).toEqual({ text: "201ms", tone: "bad" });
    expect(latencyDisplay(2_000, 0)).toEqual({ text: "2000ms", tone: "bad" });
  });

  it("还没探到第一次 → 「…」灰，不算离线", () => {
    expect(latencyDisplay(null, 0)).toEqual({ text: "…", tone: "dim" });
  });

  it("刚失败 1 次 → 保留上次成功值，灰色存疑（不报喜也不报丧）", () => {
    expect(latencyDisplay(30, 1)).toEqual({ text: "30ms", tone: "dim" });
    expect(latencyDisplay(500, 1)).toEqual({ text: "500ms", tone: "dim" });
  });

  it(`连续失败 ≥${OFFLINE_AFTER_FAILS} 次 → 「离线」红（即使还留着旧值）`, () => {
    expect(latencyDisplay(30, OFFLINE_AFTER_FAILS)).toEqual({
      text: "离线",
      tone: "offline",
    });
    expect(latencyDisplay(null, OFFLINE_AFTER_FAILS)).toEqual({
      text: "离线",
      tone: "offline",
    });
    expect(latencyDisplay(30, 9)).toEqual({ text: "离线", tone: "offline" });
  });

  it("抖动阈值：连续失败满 2 次才算离线（单次失败是抖动，别立刻翻脸）", () => {
    expect(OFFLINE_AFTER_FAILS).toBe(2);
  });
});

describe("formatTraffic", () => {
  it("<1KB 用 B", () => {
    expect(formatTraffic(0)).toBe("0B");
    expect(formatTraffic(90)).toBe("90B");
    expect(formatTraffic(1023)).toBe("1023B");
  });

  it("<1MB 用 KB 取整", () => {
    expect(formatTraffic(1024)).toBe("1KB");
    expect(formatTraffic(130_849)).toBe("128KB");
    expect(formatTraffic(1023 * 1024)).toBe("1023KB");
  });

  it("≥1MB 一位小数", () => {
    expect(formatTraffic(1024 * 1024)).toBe("1.0MB");
    expect(formatTraffic(1.5 * 1024 * 1024)).toBe("1.5MB");
  });

  it("非法数值 → 0B（整段不炸）", () => {
    expect(formatTraffic(-1)).toBe("0B");
    expect(formatTraffic(Number.NaN)).toBe("0B");
  });
});

describe("采样参数（与面板文案一致）", () => {
  it("延迟 30s / 流量同拍 30s / 历史 10 条", () => {
    expect(EDGE_LATENCY_POLL_MS).toBe(30_000);
    expect(EDGE_TRAFFIC_POLL_MS).toBe(30_000);
    expect(EDGE_HISTORY_LIMIT).toBe(10);
  });
});
