import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@shared/protocol";
import { latestThinkingMessageIndex, thinkingExpanded } from "./chatView";

const user = (t: string, ts: number): ChatMessage => ({ role: "user", text: t, images: 0, timestamp: ts });
const assistant = (ts: number): ChatMessage => ({ role: "assistant", blocks: [], timestamp: ts });
/** 带思考块的 assistant。 */
const thinking = (ts: number): ChatMessage => ({
  role: "assistant",
  blocks: [{ type: "thinking", thinking: "推理…" }],
  timestamp: ts,
});
const notice = (ts: number): ChatMessage => ({ role: "notice", text: "提示", timestamp: ts });

describe("latestThinkingMessageIndex（REQ-452 最新思考默认展开）", () => {
  it("取最后一条带思考块的消息", () => {
    const msgs = [user("问", 1), thinking(2), user("再问", 3), thinking(4)];
    expect(latestThinkingMessageIndex(msgs)).toBe(3);
  });

  it("收尾那条只有正文（没有思考块）时，往前找真正带思考的那条", () => {
    // 实测场景：一轮里 pi 写出多条 assistant，最后一条是收尾正文，思考在前一条。
    const msgs = [thinking(1), assistant(2), assistant(3)];
    expect(latestThinkingMessageIndex(msgs)).toBe(0);
  });

  it("末尾的 user/notice 不算最新（只是提问后还没回）", () => {
    const msgs = [thinking(1), user("问", 2), notice(3)];
    expect(latestThinkingMessageIndex(msgs)).toBe(0);
  });

  it("没有任何思考块时返回 -1", () => {
    expect(latestThinkingMessageIndex([])).toBe(-1);
    expect(latestThinkingMessageIndex([user("问", 1), assistant(2)])).toBe(-1);
  });
});

describe("thinkingExpanded（REQ-452）", () => {
  it("流式中默认展开", () => {
    expect(thinkingExpanded({ streaming: true, userOpen: null })).toBe(true);
  });
  it("最新一条消息默认展开（即使已跑完）", () => {
    expect(thinkingExpanded({ defaultOpen: true, userOpen: null })).toBe(true);
  });
  it("非最新、非流式默认折叠", () => {
    expect(thinkingExpanded({ userOpen: null })).toBe(false);
  });
  it("用户手动折叠后以手动为准（流式也不强开）", () => {
    expect(thinkingExpanded({ streaming: true, userOpen: false })).toBe(false);
  });
  it("用户手动展开历史思考块后保持展开", () => {
    expect(thinkingExpanded({ userOpen: true })).toBe(true);
  });
});
