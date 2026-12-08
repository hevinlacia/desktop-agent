/**
 * edge 节点轻量探测（DSH-REQ-472）：在主进程里量「到 edge 的延迟」与「edge 的下载速度」。
 *
 * 为什么在主进程：渲染进程直连 hub 会被 CSP / CORS 拦掉（上轮实测），
 * 主进程的 fetch 没有这两层限制，且不占用渲染进程的网络与 CPU。
 *
 * 两个探测都很便宜：
 * - 延迟：打 `/health`（免鉴权，响应约 90B），只量到首字节的时间；
 * - 速度：从 SPA 入口页里发现第一个 `/assets/*.js`，整份下载后按字节数/耗时折算 KB/s。
 *
 * URL 拼接、asset 发现、KB/s 换算是纯函数，带单测；网络函数不测（避免 flaky）。
 */
import type { PanelEdgeProbeArgs, PanelEdgeProbeResult } from "../shared/protocol";

/** 延迟探测超时：内网/隧道都远小于这个值，超了就当这条链路不可用。 */
export const LATENCY_TIMEOUT_MS = 5_000;
/** 速度探测超时（含入口页与 asset 两跳；asset 动辄几百 KB，给宽一点）。 */
export const SPEED_TIMEOUT_MS = 8_000;

/**
 * hub 地址规整：非空、能解析、http(s) 才认，末尾斜杠去掉方便拼路径。
 * 非法/空返回 null，调用方据此直接报错（不发请求）。
 */
export function normalizeHubUrl(hubUrl: string): string | null {
  if (!hubUrl) return null;
  try {
    const url = new URL(hubUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return hubUrl.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** 延迟探测地址：`?probe=<时间戳>` 破缓存，避免中间层把 RTT 量成 0。 */
export function healthUrl(base: string, now: number = Date.now()): string {
  return `${base}/health?probe=${now}`;
}

/** SPA 入口页地址（同样带 cache-busting）。 */
export function entryUrl(base: string, now: number = Date.now()): string {
  return `${base}/?probe=${now}`;
}

/** 从入口页 HTML 里发现第一个可下载的 asset 路径（`/assets/<hash>.js`）。 */
export function discoverAssetPath(html: string): string | null {
  const found = /\/assets\/[A-Za-z0-9_-]+\.js/.exec(html);
  return found ? found[0] : null;
}

/**
 * 字节数/耗时 → KB/s。
 * 下限 1ms：极快的内网命中别算出 Infinity；字节数非正返回 null（没测到就是没测到）。
 */
export function toKbytesPerSec(bytes: number, elapsedMs: number): number | null {
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  const seconds = Math.max(elapsedMs, 0) / 1000;
  return bytes / 1024 / Math.max(seconds, 0.001);
}

/** 带超时的 fetch：返回响应与耗时（到响应头，即首字节）。失败/超时返回 null。 */
async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
): Promise<{ res: Response; ms: number } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();
  try {
    const res = await fetch(url, { signal: controller.signal, cache: "no-store" });
    return { res, ms: performance.now() - started };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 失败文案：把底层错误原文带上，便于判断是 DNS / 证书 / 超时还是非 2xx。 */
function failure(err: unknown): { ok: false; error: string } {
  return { ok: false, error: err instanceof Error ? err.message : String(err) };
}

/**
 * 量一次延迟（到首字节，毫秒整数）。
 * 失败/超时/非 2xx 都返回 `{ok:false,error}`，error 里带原文供面板 tooltip 与排障使用。
 */
export async function probeLatency(
  hubUrl: string,
  timeoutMs: number = LATENCY_TIMEOUT_MS,
): Promise<PanelEdgeProbeResult> {
  const base = normalizeHubUrl(hubUrl);
  if (!base) return { ok: false, error: `hub 地址不可用：${hubUrl || "(空)"}` };
  const target = healthUrl(base);
  try {
    const r = await fetchWithTimeout(target, timeoutMs);
    if (!r) return { ok: false, error: `请求超时或失败（${timeoutMs}ms）：${target}` };
    // 90B 的响应，body 不用等：量的是首字节时间，剩下的直接丢掉。
    void r.res.body?.cancel().catch(() => undefined);
    if (!r.res.ok) return { ok: false, error: `HTTP ${r.res.status}：${target}` };
    return { ok: true, latencyMs: Math.max(0, Math.round(r.ms)) };
  } catch (err) {
    return failure(err);
  }
}

/**
 * 量一次下载速度：入口页 → 发现 asset → 整份下载 → 字节数/耗时折算 KB/s。
 * 任一步失败返回 `{ok:false,error}`（渲染层保留上一次成功的数值或整段不渲染）。
 */
export async function probeSpeed(
  hubUrl: string,
  timeoutMs: number = SPEED_TIMEOUT_MS,
): Promise<PanelEdgeProbeResult> {
  const base = normalizeHubUrl(hubUrl);
  if (!base) return { ok: false, error: `hub 地址不可用：${hubUrl || "(空)"}` };
  const entry = entryUrl(base);
  try {
    const page = await fetchWithTimeout(entry, timeoutMs);
    if (!page) return { ok: false, error: `入口页请求超时或失败（${timeoutMs}ms）：${entry}` };
    if (!page.res.ok) {
      void page.res.body?.cancel().catch(() => undefined);
      return { ok: false, error: `HTTP ${page.res.status}：${entry}` };
    }
    const html = await page.res.text();
    const assetPath = discoverAssetPath(html);
    if (!assetPath) return { ok: false, error: `入口页里没找到 /assets/*.js：${entry}` };

    const asset = new URL(assetPath, `${base}/`).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = performance.now();
    try {
      const res = await fetch(`${asset}?probe=${Date.now()}`, {
        signal: controller.signal,
        cache: "no-store",
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => undefined);
        return { ok: false, error: `HTTP ${res.status}：${asset}` };
      }
      const buf = await res.arrayBuffer();
      const kbytesPerSec = toKbytesPerSec(buf.byteLength, performance.now() - started);
      if (kbytesPerSec === null) return { ok: false, error: `asset 为空：${asset}` };
      return { ok: true, kbytesPerSec, bytes: buf.byteLength };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return failure(err);
  }
}

/** 命令入口：按 kind 分发（渲染层只调这一个）。 */
export function probeEdge(args: PanelEdgeProbeArgs): Promise<PanelEdgeProbeResult> {
  return args.kind === "speed" ? probeSpeed(args.hubUrl) : probeLatency(args.hubUrl);
}
