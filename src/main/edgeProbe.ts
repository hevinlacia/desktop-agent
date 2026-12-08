/**
 * edge 节点轻量探测（DSH-REQ-472）：在主进程里量「到 edge 的延迟」。
 *
 * 为什么在主进程：渲染进程直连 hub 会被 CSP / CORS 拦掉（上轮实测），
 * 主进程的 fetch 没有这两层限制，且不占用渲染进程的网络与 CPU。
 *
 * 探测很便宜：打 `/health`（免鉴权，响应约 90B），只量到首字节的时间。
 * 原有的合成测速（下载 asset 折算 KB/s）已移除——数值因自动解压虚高，
 * 且测速本身就是假流量源头；右下角速度段改为主进程真实流量打点（hubTraffic.ts）。
 * 延迟探测顺手把 /health 的响应字节记进流量，探测本身也入账。
 *
 * URL 拼接是纯函数，带单测；网络函数不测（避免 flaky）。
 */
import type { PanelEdgeProbeArgs, PanelEdgeProbeResult } from "../shared/protocol";
import { noteHubResponse } from "./hubTraffic";
import { hubFetch } from "./hubFetch";

/** 延迟探测超时：内网/隧道都远小于这个值，超了就当这条链路不可用。 */
export const LATENCY_TIMEOUT_MS = 5_000;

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

/** 带超时的 fetch：返回响应与耗时（到响应头，即首字节）。失败/超时返回 null。 */
async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
): Promise<{ res: Response; ms: number } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();
  try {
    const res = await hubFetch(url, { signal: controller.signal, cache: "no-store" });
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
 * 拿到响应（无论状态码）就记一次流量：body 不读，字节数取 content-length，没有就 0。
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
    // 读 body 计入流量（/health 约 90B；HTTP/2 无 content-length，只能读 body）。
    // 延迟已在上面量完（首字节），这里 fire-and-forget：不阻塞结果、不影响 RTT。
    void r.res
      .text()
      .then((body) => noteHubResponse({ kind: "probe", response: r.res, bodyBytes: Buffer.byteLength(body) }))
      .catch(() => undefined);
    if (!r.res.ok) return { ok: false, error: `HTTP ${r.res.status}：${target}` };
    return { ok: true, latencyMs: Math.max(0, Math.round(r.ms)) };
  } catch (err) {
    return failure(err);
  }
}

/** 命令入口：渲染层只调这一个。 */
export function probeEdge(args: PanelEdgeProbeArgs): Promise<PanelEdgeProbeResult> {
  return probeLatency(args.hubUrl);
}
