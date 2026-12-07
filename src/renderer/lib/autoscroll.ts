/**
 * 思考窗口吸底跟随的判定纯函数（REQ-357）。
 *
 * 独立成文件是为了在 vitest node 环境（无 DOM）下单测阈值语义；
 * ThinkingBlock 只做 React 接线：onScroll 更新跟随标记，内容增长时按判定决定是否滚到底。
 */

/** 吸底判定容差：距底部 ≤24px 视为贴底（吸收像素舍入与平滑滚动的中间态）。 */
export const AT_BOTTOM_THRESHOLD_PX = 24;

/**
 * 滚动容器是否贴底。
 * - 内容不超高（无滚动条）恒为贴底；
 * - 距底 ≤threshold 视为贴底。
 */
export function isAtBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  threshold: number = AT_BOTTOM_THRESHOLD_PX,
): boolean {
  if (scrollHeight <= clientHeight) return true;
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

/** 对话流「贴底跟随」的判定容差（REQ-455）：距底 ≤80px 视为用户想看最新内容。 */
export const FOLLOW_BOTTOM_THRESHOLD_PX = 80;

/**
 * 对话流滚动事件 → 新的跟随意图（REQ-455）。
 *
 * 关键点：**只有真实用户滚动才能改变跟随意图**。程序化滚动（贴底时自己 scrollTop =
 * scrollHeight）同样会派发 scroll 事件，如果一并当成用户意图，配合「内容刚长了一大块」
 * 就会被误判成「用户上翻」，跟随从此永久关闭——这正是「原本置底、输出后却不跟了」的根因。
 *
 * 返回 null = 本次滚动不改变意图（调用方保持原值）。
 */
export function nextFollowState(opts: {
  /** 这次滚动是不是我们自己滚的（程序化抑制窗口内）。 */
  programmatic: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  threshold?: number;
}): boolean | null {
  if (opts.programmatic) return null;
  return isAtBottom(opts.scrollTop, opts.scrollHeight, opts.clientHeight, opts.threshold ?? FOLLOW_BOTTOM_THRESHOLD_PX);
}
