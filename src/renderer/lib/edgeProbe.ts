/**
 * edge 节点轻量探测的渲染侧映射（DSH-REQ-472）。
 *
 * 探测本身在主进程（`src/main/edgeProbe.ts`）：渲染进程直连 hub 会撞 CSP / CORS。
 * 这里只留渲染层要用的东西——采样周期、历史条数、延迟分档（选颜色/文案）、速度文案。
 * 调度与可见性交给 RequirementPanel 里的 hook，单测不需要网络也不需要 React。
 */

/** 延迟探测周期：30s（探测量极小，够快反映抖动）。 */
export const EDGE_LATENCY_POLL_MS = 30_000;
/** 速度探测周期：5min（要下一份 asset，别太频繁，也别占用户带宽）。 */
export const EDGE_SPEED_POLL_MS = 300_000;
/** tooltip 里最多回放多少条延迟样本。 */
export const EDGE_HISTORY_LIMIT = 10;

/** 延迟分档：决定渲染颜色（offline 同时决定文案「离线」）。 */
export type LatencyTone = "ok" | "warn" | "bad" | "offline";

/**
 * 延迟分档（纯映射，渲染层只用它选颜色/文案）：
 * - 连续失败 ≥3 次或没有数值 → offline；
 * - ≤80ms 且刚才是连通的 → ok；≤200ms → warn；其余 → bad。
 *
 * 刚失败过（failStreak 1~2）时同样的 RTT 降到 warn：链路不稳，别报喜。
 */
export function latencyTone(ms: number | null, failStreak: number): LatencyTone {
  if (ms === null || failStreak >= 3) return "offline";
  if (ms <= 80 && failStreak === 0) return "ok";
  if (ms <= 200) return "warn";
  return "bad";
}

/** 速度文案：<1024 用 KB/s 取整，≥1024 折 MB/s 保留一位小数。 */
export function formatSpeed(kbytesPerSec: number): string {
  if (!Number.isFinite(kbytesPerSec) || kbytesPerSec <= 0) return "";
  if (kbytesPerSec < 1024) return `${Math.round(kbytesPerSec)}KB/s`;
  return `${(kbytesPerSec / 1024).toFixed(1)}MB/s`;
}
