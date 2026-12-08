import { afterEach, describe, expect, it, vi } from "vitest";
import { hubFetch, resetHubFetchForTests } from "./hubFetch";

/**
 * hubFetch 的出口选择在纯 Node（vitest）里恒等于全局 fetch：Chromium 出口只存在于
 * Electron 主进程。这里守的是两件容易回归的小事：默认 `cache: "no-store"`（hub 响应
 * 没有 Cache-Control，走 Chromium 缓存会读到旧数据）与 A/B 开关不被写坏。
 */
const realFetch = globalThis.fetch;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  globalThis.fetch = realFetch;
  resetHubFetchForTests();
});

describe("hubFetch", () => {
  it("默认补 cache: no-store", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(init);
      return new Response("{}");
    });
    resetHubFetchForTests();
    await hubFetch("https://hub.example/health", { signal: new AbortController().signal });
    expect(seen[0]?.cache).toBe("no-store");
  });

  it("调用方显式 cache 优先", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(init);
      return new Response("{}");
    });
    resetHubFetchForTests();
    await hubFetch("https://hub.example/health", { cache: "no-cache" });
    expect(seen[0]?.cache).toBe("no-cache");
  });

  it("DESKTOP_AGENT_HUB_FETCH=node 时仍走全局 fetch（A/B 开关）", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      return new Response("{}");
    });
    vi.stubEnv("DESKTOP_AGENT_HUB_FETCH", "node");
    resetHubFetchForTests();
    await hubFetch("https://hub.example/api/mode");
    expect(calls).toEqual(["https://hub.example/api/mode"]);
  });
});
