import type { ChatMessage } from "@shared/protocol";

/**
 * 对话里最后一条「带思考块」的 assistant 消息下标（-1 = 没有）。
 *
 * 为什么不直接取最后一条 assistant（REQ-452 实测踩到）：一轮任务里 pi 会写出多条
 * assistant 消息，收尾那条通常只有正文、没有思考块；按「最后一条 assistant」判定时，
 * 真正最新的那段推理反而落在前一条消息里、永远不展开。这里按「谁带着思考」找。
 */
export function latestThinkingMessageIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "assistant" && m.blocks.some((b) => b.type === "thinking")) return i;
  }
  return -1;
}

/**
 * 思考块是否展开（REQ-452）：
 * - 流式中 → 展开（看推理过程）；
 * - 用户手动点过 → 以手动为准（不放在流式中也不强开）；
 * - 否则「最新一条 assistant 消息」的思考块默认展开，其余折叠。
 */
export function thinkingExpanded(opts: {
  streaming?: boolean;
  defaultOpen?: boolean;
  userOpen: boolean | null;
}): boolean {
  if (opts.userOpen !== null) return opts.userOpen;
  return opts.streaming === true || opts.defaultOpen === true;
}
