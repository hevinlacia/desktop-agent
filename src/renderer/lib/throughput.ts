/**
 * 流式吞吐采样（REQ-392）：把 textDelta/thinkingDelta 的字符量换算成 tokens/s。
 *
 * 为什么估算而不是用真实 usage：pi 的 `usage` 事件只在一条消息**结束时**才给，
 * 流式过程中拿不到真实 output token 数，而「现在跑多快」恰恰是过程中才想看的信息。
 * 因此用滑动窗口统计最近若干秒收到的字符量，按混合语料经验系数折算 token：
 * - CJK / 全角字符 ≈ 1 token/字
 * - 其余（英文、代码、标点）≈ 1 token/4 字符
 * 结果标注 `≈`，消息结束时真实 usage 仍然照常更新（侧栏 token 明细）。
 */

/** 采样窗口：太短抖动大，太长跟不上速度变化。 */
export const RATE_WINDOW_MS = 2500;
/** 窗口内最早样本距 now 不足这个时长时，按这个时长算（避免开头几字符就报出上千 tok/s）。 */
const MIN_SPAN_MS = 600;

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uff01-\uff60]/;

/** 字符 → token 估算（混合语料经验值，足够看趋势）。 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) if (CJK_RE.test(ch)) cjk += 1;
  const rest = Math.max(0, [...text].length - cjk);
  return cjk + rest / 4;
}

export interface RateSample {
  /** 采样时间戳（ms）。 */
  t: number;
  /** 这段文本折算的 token 数。 */
  tokens: number;
}

/** 追加一段样本并裁掉窗口外的旧样本（纯函数，便于单测）。 */
export function pushSample(
  samples: readonly RateSample[],
  tokens: number,
  now: number,
  windowMs = RATE_WINDOW_MS,
): RateSample[] {
  if (tokens <= 0) return samples.slice();
  const kept = samples.filter((s) => now - s.t <= windowMs);
  kept.push({ t: now, tokens });
  return kept;
}

/** 窗口内平均速度（tokens/s）；窗口内没有样本返回 0。 */
export function tokensPerSecond(
  samples: readonly RateSample[],
  now: number,
  windowMs = RATE_WINDOW_MS,
): number {
  const live = samples.filter((s) => now - s.t <= windowMs);
  if (live.length === 0) return 0;
  const tokens = live.reduce((sum, s) => sum + s.tokens, 0);
  const span = Math.max(MIN_SPAN_MS, Math.min(windowMs, now - live[0]!.t));
  return tokens / (span / 1000);
}

/**
 * 进程内单例采样器：delta 事件频率很高，走 store state 会触发大量无意义重渲染，
 * 所以样本放模块级可变数组，UI 用固定间隔轮询（`ThroughputMeter`）。
 */
class StreamMeter {
  private samples: RateSample[] = [];
  private lastActivityAt = 0;

  note(text: string, now = Date.now()): void {
    if (!text) return;
    this.samples = pushSample(this.samples, estimateTokens(text), now);
    this.lastActivityAt = now;
  }

  /** 当前速度；距最后一次输出超过一个窗口即为 0（停下来了就别再显示旧速度）。 */
  rate(now = Date.now()): number {
    if (now - this.lastActivityAt > RATE_WINDOW_MS) return 0;
    return tokensPerSecond(this.samples, now);
  }

  reset(): void {
    this.samples = [];
    this.lastActivityAt = 0;
  }
}

export const streamMeter = new StreamMeter();
