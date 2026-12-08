/**
 * hub 网络出口（DSK-REQ-486）：主进程访问 hub 一律走 Electron `net` 模块。
 *
 * 为什么不用全局 fetch：主进程的 `fetch` 是 Node 内置 undici，只有 HTTP/1.1 + HTTP/2，
 * 没有 h3 客户端（Electron 45 内嵌 Node 24.22，`node:quic` 不存在）。Electron 的
 * `net` 模块走 Chromium 网络栈：服务端（Caddy）通告 `alt-svc: h3` 后自动升级到
 * HTTP/3，UDP 不通时 Chromium 自己回落 h2/h1.1 —— 不需要侧车进程 / curl / node addon。
 *
 * 取舍（实测，2026-12-08）：
 * - `net.fetch` 支持 `AbortSignal`（超时用）与 `cache: "no-store"`（hub 响应没有
 *   Cache-Control，必须显式绕开 Chromium 的启发式缓存，否则需求数据可能读到旧值）；
 * - 与 undici 的差别：Chromium 会走系统代理、用自己的 DNS 与连接池，属于预期行为变化；
 * - 取证坑：Electron 的 `httpVersion` 对 h3 响应也报 `1.1`（Response 上还是 undefined），
 *   **不能**用它证明协议。证明只能靠 `--log-net-log=<file>` 看 `QUIC_SESSION` /
 *   `HTTP3_HEADERS_DECODED`，或看 hub 侧 Caddy 访问日志的 proto。
 *
 * 保留 `DESKTOP_AGENT_HUB_FETCH=node` 开关：退回 undici 出口，用于 A/B 对比与排障
 * （默认走 Chromium）。
 */

type HubFetch = (input: string, init: RequestInit) => Promise<Response>;

let cached: HubFetch | null = null;

/** A/B 开关：只有显式设成 `node` 才退回 undici。 */
function forcedNodeFetch(): boolean {
  return (process.env.DESKTOP_AGENT_HUB_FETCH ?? "").trim().toLowerCase() === "node";
}

/**
 * Chromium 出口；不可用时返回 null。
 * vitest 跑在纯 Node 里，`require("electron")` 拿到的是二进制路径字符串（没有 net），
 * 所以这里必须探测而不是直接 `import { net } from "electron"`。
 */
function chromiumFetch(): HubFetch | null {
  try {
    const electron = require("electron") as typeof import("electron");
    const netFetch = electron?.net?.fetch;
    // `net` 模块依赖 Chromium 网络服务，app ready 之前调用会抛错。
    if (typeof netFetch !== "function" || !electron?.app?.isReady()) return null;
    return (input, init) => netFetch(input, init);
  } catch {
    return null;
  }
}

/** 只缓存成功选中的出口：app ready 之前不缓存 Node 回退，避免永久降级。 */
function pick(): HubFetch {
  if (forcedNodeFetch()) return (cached = globalThis.fetch);
  const chromium = chromiumFetch();
  if (chromium) return (cached = chromium);
  return globalThis.fetch;
}

/**
 * hub 请求出口。默认补 `cache: "no-store"`（调用方显式传入优先）。
 * 与 `fetch` 签名一致，调用方只把 `fetch(` 换成 `hubFetch(` 即可。
 */
export function hubFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const fetcher = cached ?? pick();
  return fetcher(input, init.cache ? init : { ...init, cache: "no-store" });
}

/** 单测用：清掉选中的出口（改环境变量后重新选择）。 */
export function resetHubFetchForTests(): void {
  cached = null;
}
