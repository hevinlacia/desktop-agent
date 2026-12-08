import { describe, expect, it } from "vitest";
import {
  LATENCY_TIMEOUT_MS,
  SPEED_TIMEOUT_MS,
  discoverAssetPath,
  entryUrl,
  healthUrl,
  normalizeHubUrl,
  toKbytesPerSec,
} from "./edgeProbe";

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

  it("入口页是根路径，同样带 cache-busting", () => {
    expect(entryUrl("https://hub.test", 1700000000000)).toBe("https://hub.test/?probe=1700000000000");
  });
});

describe("discoverAssetPath", () => {
  it("从入口页 HTML 里取第一个 /assets/*.js", () => {
    const html = `<!doctype html><script type="module" crossorigin src="/assets/index-a1B2_c3.js"></script>
      <link rel="stylesheet" href="/assets/index-d4E5.css">`;
    expect(discoverAssetPath(html)).toBe("/assets/index-a1B2_c3.js");
  });

  it("有多个时取第一个（不挑大小的启发式）", () => {
    expect(discoverAssetPath(`<a href="/assets/a.js"></a><a href="/assets/b.js"></a>`)).toBe(
      "/assets/a.js",
    );
  });

  it("没有 asset / 只有 css → null（速度段整段不渲染）", () => {
    expect(discoverAssetPath("<html><body>ok</body></html>")).toBeNull();
    expect(discoverAssetPath(`<link rel="stylesheet" href="/assets/index.css">`)).toBeNull();
  });
});

describe("toKbytesPerSec", () => {
  it("字节数 / 耗时折算 KB/s", () => {
    expect(toKbytesPerSec(1024, 1000)).toBe(1);
    expect(toKbytesPerSec(2048, 1000)).toBe(2);
    expect(toKbytesPerSec(512 * 1024, 2000)).toBe(256);
  });

  it("耗时取下限 1ms：极快命中不会算出 Infinity", () => {
    // 1024 B / 1ms = 1000 KB/s（分母不会变成 0）
    expect(toKbytesPerSec(1024, 0)).toBe(1000);
    expect(Number.isFinite(toKbytesPerSec(1024, 0))).toBe(true);
  });

  it("字节数非正 / 非有限 → null（没测到就是没测到）", () => {
    expect(toKbytesPerSec(0, 100)).toBeNull();
    expect(toKbytesPerSec(-1, 100)).toBeNull();
    expect(toKbytesPerSec(Number.NaN, 100)).toBeNull();
  });
});

describe("超时参数", () => {
  it("延迟 5s / 速度 8s（与面板文案一致）", () => {
    expect(LATENCY_TIMEOUT_MS).toBe(5_000);
    expect(SPEED_TIMEOUT_MS).toBe(8_000);
  });
});
