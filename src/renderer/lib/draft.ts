/**
 * 输入框草稿的回填逻辑（纯函数，便于单测）。
 *
 * 场景：运行中排队的消息点「撤回」后要回到输入框让用户改，而不是凭空消失。
 * 此时输入框里可能已经有新打的字（用户可能又写了一条），两边都不能丢。
 */

/** 把撤回的内容并回草稿：草稿为空就用撤回内容，已有内容则另起一行接在后面。 */
export function mergeRecalledText(draft: string, recalled: string): string {
  // 撤回的是纯图片消息（没有文字）：草稿原样保留。
  if (!recalled) return draft;
  // 草稿只有空白（用户敲了几个空格又删剩的）视为空，直接用撤回内容。
  if (!draft.trim()) return recalled;
  return `${draft.replace(/\s+$/, "")}\n${recalled}`;
}
