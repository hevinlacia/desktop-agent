import { describe, expect, it } from "vitest";
import type { AgentEvent, FeishuConfig } from "../shared/protocol";
import {
  buildDispatchText,
  buildStreamCard,
  checkWhitelist,
  clampReply,
  extractText,
  feedEvent,
  MAX_REPLY_CHARS,
  newReplyBuffer,
  resolveChatSession,
  SeenEvents,
  StreamPreview,
  STREAM_PATCH_MIN_MS,
  type FeishuIncoming,
} from "./feishuLogic";

const CFG: FeishuConfig = {
  enabled: true,
  allowedOpenIds: ["ou_owner"],
  allowedChatIds: ["oc_group_ok"],
  chatSessions: { oc_chat_alive: "/sessions/alive.jsonl", oc_chat_dead: "/sessions/gone.jsonl" },
};

function msg(overrides: Partial<FeishuIncoming> = {}): FeishuIncoming {
  return {
    eventId: "ev_1",
    messageId: "om_1",
    chatId: "oc_dm",
    chatType: "p2p",
    messageType: "text",
    senderOpenId: "ou_owner",
    content: '{"text":"你好"}',
    ...overrides,
  };
}

describe("checkWhitelist（DSK-REQ-504）", () => {
  it("私聊：发件人在白名单即放行", () => {
    expect(checkWhitelist(msg(), CFG)).toEqual({ ok: true });
  });

  it("私聊：发件人不在白名单/缺 open_id 拒绝", () => {
    expect(checkWhitelist(msg({ senderOpenId: "ou_stranger" }), CFG).ok).toBe(false);
    expect(checkWhitelist(msg({ senderOpenId: null }), CFG).ok).toBe(false);
  });

  it("群聊：群与发件人双白名单，缺一即拒", () => {
    expect(checkWhitelist(msg({ chatId: "oc_group_ok", chatType: "group" }), CFG)).toEqual({ ok: true });
    expect(checkWhitelist(msg({ chatId: "oc_group_bad", chatType: "group" }), CFG).ok).toBe(false);
    const stranger = checkWhitelist(msg({ chatId: "oc_group_ok", chatType: "group", senderOpenId: "ou_x" }), CFG);
    expect(stranger.ok).toBe(false);
  });

  it("安全默认：白名单为空 = 拒绝一切", () => {
    const empty: FeishuConfig = { ...CFG, allowedOpenIds: [], allowedChatIds: [] };
    expect(checkWhitelist(msg(), empty).ok).toBe(false);
  });
});

describe("extractText", () => {
  it("解析 text 内容并剥离 @ 提及（群聊 @机器人）", () => {
    expect(extractText(msg({ content: '{"text":"@_user_1 帮我查下构建"}' }))).toBe("帮我查下构建");
    expect(extractText(msg())).toBe("你好");
  });

  it("非文本消息 / 脏 JSON / 缺 text 字段返回 null", () => {
    expect(extractText(msg({ messageType: "image", content: '{"image_key":"img_v2"}' }))).toBeNull();
    expect(extractText(msg({ content: "not-json" }))).toBeNull();
    expect(extractText(msg({ content: '{"foo":1}' }))).toBeNull();
  });
});

describe("resolveChatSession", () => {
  it("映射存在且文件在 → 返回会话文件", () => {
    expect(resolveChatSession("oc_chat_alive", CFG, () => true)).toBe("/sessions/alive.jsonl");
  });

  it("没映射过 / 文件已不存在 → null（需新建）", () => {
    expect(resolveChatSession("oc_new", CFG, () => true)).toBeNull();
    expect(resolveChatSession("oc_chat_dead", CFG, () => false)).toBeNull();
  });
});

describe("clampReply", () => {
  it("不超限原样返回（含 trim）", () => {
    expect(clampReply("  hi  ")).toBe("hi");
  });

  it("超限截断并标注", () => {
    const long = "x".repeat(MAX_REPLY_CHARS + 100);
    const out = clampReply(long);
    expect(out.length).toBeLessThan(long.length);
    expect(out).toContain("过长已截断");
  });
});

describe("回复缓冲状态机（feedEvent）", () => {
  const SID = "s1";
  const started: AgentEvent = { type: "runStarted", sessionId: SID };
  const emptyAssistant: AgentEvent = {
    type: "messageCommitted",
    sessionId: SID,
    message: { role: "assistant", blocks: [], timestamp: 1 },
  };
  const textAssistant: AgentEvent = {
    type: "messageCommitted",
    sessionId: SID,
    message: { role: "assistant", blocks: [{ type: "text", text: "答案" }], timestamp: 2 },
  };
  const settled: AgentEvent = { type: "runSettled", sessionId: SID, aborted: false };

  it("runStarted 清空 → messageCommitted 取 assistant 文本 → runSettled 结算", () => {
    const buffer = newReplyBuffer();
    expect(feedEvent(buffer, started)).toBeNull();
    expect(feedEvent(buffer, emptyAssistant)).toBeNull(); // pi 的空首条要跳过
    expect(feedEvent(buffer, textAssistant)).toBeNull();
    expect(feedEvent(buffer, settled)).toBe("答案");
  });

  it("无文本输出结算为空串（区别于未结算的 null）；aborted 标记透传", () => {
    const buffer = newReplyBuffer();
    feedEvent(buffer, started);
    expect(feedEvent(buffer, { type: "runSettled", sessionId: SID, aborted: true })).toBe("");
    expect(buffer.aborted).toBe(true);
  });

  it("多轮 assistant 文本：后到的权威值覆盖", () => {
    const buffer = newReplyBuffer();
    feedEvent(buffer, started);
    feedEvent(buffer, textAssistant);
    const second: AgentEvent = {
      type: "messageCommitted",
      sessionId: SID,
      message: { role: "assistant", blocks: [{ type: "text", text: "更正：答案2" }], timestamp: 3 },
    };
    feedEvent(buffer, second);
    expect(feedEvent(buffer, settled)).toBe("更正：答案2");
  });

  it("非 assistant 消息不进缓冲", () => {
    const buffer = newReplyBuffer();
    feedEvent(buffer, started);
    feedEvent(buffer, {
      type: "messageCommitted",
      sessionId: SID,
      message: { role: "user", text: "问题", images: 0, timestamp: 1 },
    });
    expect(feedEvent(buffer, settled)).toBe("");
  });
});

describe("SeenEvents", () => {
  it("重复 id 返回 true；无 id 永远视为新事件", () => {
    const seen = new SeenEvents();
    expect(seen.checkAndAdd("a")).toBe(false);
    expect(seen.checkAndAdd("a")).toBe(true);
    expect(seen.checkAndAdd(undefined)).toBe(false);
    expect(seen.checkAndAdd(undefined)).toBe(false);
  });

  it("容量淘汰最早的", () => {
    const seen = new SeenEvents(2);
    seen.checkAndAdd("a");
    seen.checkAndAdd("b");
    expect(seen.checkAndAdd("c")).toBe(false); // 挤掉 a
    expect(seen.checkAndAdd("b")).toBe(true); // b 仍在窗口内
    expect(seen.checkAndAdd("a")).toBe(false); // a 已被淘汰，重新视为新事件
  });
});

describe("buildDispatchText（P2 飞书发送者前缀）", () => {
  it("有名字时加前缀", () => {
    expect(buildDispatchText("杨海文", "ping")).toBe("[飞书·杨海文] ping");
    expect(buildDispatchText("  杨海文 ", "ping")).toBe("[飞书·杨海文] ping");
  });

  it("无名字（null/空白）不加前缀，文本原样", () => {
    expect(buildDispatchText(null, "ping")).toBe("ping");
    expect(buildDispatchText("   ", "ping")).toBe("ping");
  });
});

describe("流式卡片预览（StreamPreview，P2）", () => {
  it("textDelta 按 contentIndex 追加，render 按 index 序拼接", () => {
    const p = new StreamPreview();
    p.appendDelta(1, "世界");
    p.appendDelta(0, "你好");
    expect(p.render()).toBe("你好\n\n世界");
  });

  it("blockEnd 权威覆盖对应块", () => {
    const p = new StreamPreview();
    p.appendDelta(0, "拼接错误的内");
    p.applyBlockEnd(0, "权威全文");
    expect(p.render()).toBe("权威全文");
  });

  it("节流：窗口内不重复允许，超窗口后允许；空内容不允许", () => {
    const p = new StreamPreview();
    expect(p.shouldPatch(1000)).toBe(false); // 无内容
    p.appendDelta(0, "hi");
    p.markPatched(1000);
    expect(p.shouldPatch(1000 + STREAM_PATCH_MIN_MS - 1)).toBe(false);
    expect(p.shouldPatch(1000 + STREAM_PATCH_MIN_MS)).toBe(true);
  });

  it("render 超长截断并标注", () => {
    const p = new StreamPreview();
    p.appendDelta(0, "x".repeat(4000));
    expect(p.render().length).toBeLessThan(4000);
    expect(p.render()).toContain("预览已截断");
  });
});

describe("buildStreamCard", () => {
  it("空文本用省略号占位，running 时带生成中提示；非 running 不带", () => {
    const running = JSON.parse(buildStreamCard("", true)) as { elements: { content: string }[] };
    expect(running.elements[0]?.content).toContain("生成中");
    const done = JSON.parse(buildStreamCard("结果", false)) as { elements: { content: string }[] };
    expect(done.elements[0]?.content).toBe("结果");
  });
});
