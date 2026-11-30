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
