import { describe, expect, it } from "vitest";
import { requirementLabel, SESSION_LABEL_ID_CHARS, sessionLabel } from "./sessionLabel";

const summary = (name: string | null) => ({
  path: "/s/a.jsonl",
  sessionId: "01a22795-9ceb-7664-92cb-c7e90779e0a4",
  name,
  modifiedMs: 0,
  sizeBytes: 0,
  messageCount: 0,
});

const req = { id: "REQ-347", title: "订单分析拣货区域通道头表冗余", status: "人工核查" };

describe("sessionLabel", () => {
  it("有 pi 会话名时优先用它（自动命名 / 扩展写的都算）", () => {
    expect(sessionLabel(summary("REQ-347 通道头表冗余"), "/s/a.jsonl", req)).toBe("REQ-347 通道头表冗余");
  });

  it("没有名字但有绑定需求：用需求做标题（不是一串 id 前缀）", () => {
    expect(sessionLabel(summary(null), "/s/a.jsonl", req)).toBe("REQ-347 订单分析拣货区域通道头表冗余");
  });

  it("名字与需求都没有：退到 id 前缀（13 位，能区分同分钟会话）", () => {
    expect(sessionLabel(summary(null), "/s/a.jsonl")).toBe("01a22795-9ceb");
    expect(SESSION_LABEL_ID_CHARS).toBe(13);
  });

  it("名单里没有这条（刚新建没扫到）：从文件名取 id 段", () => {
    expect(sessionLabel(undefined, "/x/2026-11-29T13-54-06-187Z_01a22795-9ceb-7664.jsonl")).toBe("01a22795-9ceb");
  });
});

describe("requirementLabel", () => {
  it("id + 标题；没标题时只给 id", () => {
    expect(requirementLabel(req)).toBe("REQ-347 订单分析拣货区域通道头表冗余");
    expect(requirementLabel({ ...req, title: "" })).toBe("REQ-347");
    expect(requirementLabel(undefined)).toBe("");
  });
});
