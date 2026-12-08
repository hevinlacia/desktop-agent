/**
 * edge 节点探测与真实流量的渲染侧映射（DSH-REQ-472）。
 *
 * 探测与流量统计都在主进程（`src/main/edgeProbe.ts` / `src/main/hubTraffic.ts`）：
 * 渲染进程直连 hub 会撞 CSP / CORS。这里只留渲染层要用的东西——
 * 采样周期、历史条数、延迟分档（选颜色/文案）、流量文案。
 * 调度与可见性交给 RequirementPanel 里的 hook，单测不需要网络也不需要 React。
 */

/** 延迟探测周期：30s（探测量极小，够快反映抖动）。 */
export const EDGE_LATENCY_POLL_MS = 30_000;
/** 真实流量与延迟同拍采样（读主进程内存里的环形缓冲，几乎零开销）。 */
export const EDGE_TRAFFIC_POLL_MS = 30_000;
/** tooltip 里最多回放多少条延迟样本。 */
export const EDGE_HISTORY_LIMIT = 10;

/** 延迟分档：决定渲染颜色（offline 同时决定文案「离线」）。 */
export type LatencyTone = "ok" | "warn" | "bad" | "dim" | "offline";

/** 连续失败满几次才显示「离线」：单次失败大概率是抖动（隧道瞬断/hub 忙），别立刻翻脸。 */
export const OFFLINE_AFTER_FAILS = 2;

/**
 * 延迟展示（纯映射，文案与色调一起算，「离线」判定只此一处）：
 * - 连续失败 ≥2 次 → 「离线」红；
 * - 没有数值（第一次还没探到）→ 「…」灰；
 * - 刚失败 1 次 → 保留上次成功值，灰色降饱和（存疑：不报喜也不报丧）；
 * - 连通 → ≤80ms ok / ≤200ms warn / 其余 bad。
 */
export function latencyDisplay(
  latencyMs: number | null,
  failStreak: number,
): { text: string; tone: LatencyTone } {
  if (failStreak >= OFFLINE_AFTER_FAILS) return { text: "离线", tone: "offline" };
  if (latencyMs === null) return { text: "…", tone: "dim" };
  if (failStreak > 0) return { text: `${latencyMs}ms`, tone: "dim" };
  if (latencyMs <= 80) return { text: `${latencyMs}ms`, tone: "ok" };
  if (latencyMs <= 200) return { text: `${latencyMs}ms`, tone: "warn" };
  return { text: `${latencyMs}ms`, tone: "bad" };
}

/** 流量文案：<1KB 用 B；<1MB 用 KB 取整；≥1MB 一位小数。非法/非正 → "0B"。 */
export function formatTraffic(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0B";
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)}KB`;
  return `${(kb / 1024).toFixed(1)}MB`;
}
