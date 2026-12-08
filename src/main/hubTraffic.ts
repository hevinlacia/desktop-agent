/**
 * hub 真实流量计数（应用层口径）。
 *
 * 背景：右下角原来显示「合成测速」（每 5min 下载 SPA asset 折算 KB/s），
 * 两个问题：undici 自动解压导致按解压后字节数折算、数值虚高 ~3.4 倍；
 * 测速本身每 5min 制造 ~130KB 假流量。已随本模块移除。
 *
 * 现在的口径：主进程所有 hub 出口在拿到响应时打点。
 * 注意：hub 走 HTTP/2 / HTTP/3（Caddy）时都不发 content-length，所以实际几乎总走「读 body 计字节」分支——
 * 那是自动解压后的载荷大小（比线上字节偏大，gzip 压缩率另计）；有 content-length 时优先用它（线速字节）。
 * 两者都没有就记 0（只计次数）。请求方向只统计显式 body（GET 头部开销不计入）。
 *
 * 语义边界：只统计 desktop-agent 应用自身与 hub 的交互（面板数据 + 探测）；
 * pi 会话里 bash/curl 直连 hub 的流量不在主进程出口上，统计不到。
 */
import type { HubTrafficKind, HubTrafficSummary } from "../shared/protocol";

/** 打点保留窗口：比展示窗口长 3 倍，切窗口/回看不丢样本。 */
export const TRAFFIC_RETENTION_MS = 30 * 60_000;
/** 展示用的滚动窗口宽度。 */
export const TRAFFIC_WINDOW_MS = 10 * 60_000;

/** 一条流量打点。 */
export interface HubTrafficEvent {
  ts: number;
  kind: HubTrafficKind;
  downBytes: number;
  upBytes: number;
}

/**
 * 响应字节数：content-length 优先（合法且 ≥0 才认，那是线速字节）；
 * HTTP/2 / HTTP/3 无此头时退化为已读 body 字节（解压后载荷，偏大但量级正确）；
 * 两者都没有就是 0。
 */
export function wireResponseBytes(contentLength: number | null, bodyBytes: number): number {
  if (contentLength !== null && Number.isFinite(contentLength) && contentLength >= 0) {
    return contentLength;
  }
  return Number.isFinite(bodyBytes) && bodyBytes > 0 ? Math.round(bodyBytes) : 0;
}

/** 追加一条打点并裁掉保留窗口外的旧样本（纯函数，返回新数组）。 */
export function recordHubTraffic(
  events: HubTrafficEvent[],
  event: HubTrafficEvent,
  now: number = Date.now(),
  retentionMs: number = TRAFFIC_RETENTION_MS,
): HubTrafficEvent[] {
  const cutoff = now - retentionMs;
  return [...events, event].filter((e) => e.ts >= cutoff);
}

/** 汇总滚动窗口内的流量：总收发、请求数、按类目拆分（纯函数）。 */
export function summarizeHubTraffic(
  events: HubTrafficEvent[],
  now: number = Date.now(),
  windowMs: number = TRAFFIC_WINDOW_MS,
): HubTrafficSummary {
  const cutoff = now - windowMs;
  const kinds: HubTrafficSummary["kinds"] = {
    panel: { downBytes: 0, requests: 0 },
    probe: { downBytes: 0, requests: 0 },
  };
  let downBytes = 0;
  let upBytes = 0;
  let requests = 0;
  for (const e of events) {
    if (e.ts < cutoff) continue;
    requests += 1;
    downBytes += e.downBytes;
    upBytes += e.upBytes;
    const slot = kinds[e.kind];
    if (slot) {
      slot.downBytes += e.downBytes;
      slot.requests += 1;
    }
  }
  return { windowMs, downBytes, upBytes, requests, kinds };
}

// ---- 模块级单例（主进程打点/查询都走这里；纯函数仅供单测） ----

let events: HubTrafficEvent[] = [];

/** 从响应头解析 content-length；解析不出返回 null。防御式：测试桩/异常响应不炸。 */
function contentLengthOf(headers: Pick<Response, "headers"> | undefined | null): number | null {
  const raw = headers?.headers?.get?.("content-length") ?? null;
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * 请求打点。只在拿到响应时调用——超时/网络错误没流量就是没流量，不造数。
 * 桩对象缺 headers 也安全（记 0，只计次数）。
 */
export function noteHubResponse(opts: {
  kind: HubTrafficKind;
  response?: Pick<Response, "headers"> | null;
  bodyBytes?: number;
  upBytes?: number;
  now?: number;
}): void {
  const now = opts.now ?? Date.now();
  events = recordHubTraffic(events, {
    ts: now,
    kind: opts.kind,
    downBytes: wireResponseBytes(contentLengthOf(opts.response), opts.bodyBytes ?? 0),
    upBytes: opts.upBytes ?? 0,
  }, now);
}

/** 渲染层查询入口：当前滚动窗口的流量汇总。 */
export function hubTrafficSummary(now: number = Date.now()): HubTrafficSummary {
  return summarizeHubTraffic(events, now);
}

/** 测试辅助：清空打点。 */
export function resetHubTrafficForTest(): void {
  events = [];
}
