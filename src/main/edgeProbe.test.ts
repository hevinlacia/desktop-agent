import { describe, expect, it } from "vitest";
import { LATENCY_TIMEOUT_MS, healthUrl, normalizeHubUrl } from "./edgeProbe";

describe("normalizeHubUrl", () => {
  it("去掉末尾斜杠，http(s) 才认", () => {
    expect(normalizeHubUrl("https://edge.tail260d93.ts.net/")).toBe("https://edge.tail260d93.ts.net");
    expect(normalizeHubUrl("https://edge.tail260d93.ts.net///")).toBe("https://edge.tail260d93.ts.net");
    expect(normalizeHubUrl("http://192.168.6.133:8788")).toBe("http://192.168.6.133:8788");
  });

  it("空 / 非法 / 非 http(s) → null（调用方据此跳过请求）", () => {
    expect(normalizeHubUrl("")).toBeNull();
    expect(normalizeHubUrl("not a url")).toBeNull();
    expect(normalizeHubUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeHubUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("探测 URL 拼接", () => {
  it("延迟打 /health 并带 cache-busting", () => {
    expect(healthUrl("https://hub.test", 1700000000000)).toBe(
      "https://hub.test/health?probe=1700000000000",
    );
  });
});

describe("超时参数", () => {
  it("延迟 5s（与面板文案一致）", () => {
    expect(LATENCY_TIMEOUT_MS).toBe(5_000);
  });
});
