/**
 * 思考等级展示辅助（DSK-REQ-487）：纯函数，便于单测。
 *
 * 档位来源是 pi 的 `getAvailableThinkingLevels()`（按从低到高排列），
 * 这里只负责「怎么显示」：中文短标签 + 归一化顺序；不决定档位是否存在。
 */

/** pi 的档位全集，顺序即从低到高（用于兜底排序）。 */
export const THINKING_LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const LEVEL_LABELS: Record<string, string> = {
  off: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};

/** 档位中文短标签；pi 以后新增的档位原样显示，不吞。 */
export function thinkingLevelLabel(level: string): string {
  return LEVEL_LABELS[level] ?? level;
}

/**
 * 按从低到高归一化档位列表（未知档位保持相对位置，排在末尾）。
 * 不排序也能用，但「高在上、低在下」的弹层读起来更顺，且不受 pi 返回顺序变动影响。
 */
export function sortThinkingLevels(levels: readonly string[]): string[] {
  const rank = (level: string) => {
    const i = THINKING_LEVEL_ORDER.indexOf(level as (typeof THINKING_LEVEL_ORDER)[number]);
    return i < 0 ? THINKING_LEVEL_ORDER.length : i;
  };
  return [...levels].sort((a, b) => rank(a) - rank(b));
}

/** 有没有可切换的档位：模型不支持思考时只有 `off` 一档，入口就没必要出现。 */
export function hasThinkingChoice(levels: readonly string[]): boolean {
  return levels.some((level) => level !== "off");
}
