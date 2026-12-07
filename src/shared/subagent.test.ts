import { describe, expect, it } from "vitest";
import { parseSubagentTranscript, shortModelName } from "./subagent";

const line = (value: unknown) => JSON.stringify(value);

describe("parseSubagentTranscript（REQ-397）", () => {
  it("解析用户任务 / 思考 / 正文 / 工具调用与结果", () => {
    const lines = [
      line({ type: "message_start", message: { role: "system", content: "sys" } }),
      line({ type: "message_end", message: { role: "user", content: "审查这段 diff" } }),
      line({
        type: "turn_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "先读文件" },
            { type: "text", text: "我来看一下" },
            { type: "toolCall", id: "t1", name: "read", arguments: { path: "/a.ts" } },
          ],
        },
      }),
      line({
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "read",
        result: { content: [{ type: "text", text: "const a = 1;" }] },
      }),
      line({ type: "agent_end" }),
    ];
    const t = parseSubagentTranscript(lines);
    expect(t.entries.map((e) => e.kind)).toEqual(["user", "thinking", "text", "tool"]);
    expect(t.entries[0]!.text).toBe("审查这段 diff");
    expect(t.entries[3]!.toolName).toBe("read");
    expect(t.entries[3]!.toolOutput).toBe("const a = 1;");
    expect(t.finished).toBe(true);
    expect(t.turns).toBe(1);
    expect(t.toolCalls).toBe(1);
  });

  it("忽略 system 消息，不产生条目", () => {
    const t = parseSubagentTranscript([
      line({ type: "message_end", message: { role: "system", content: "sys" } }),
    ]);
    expect(t.entries).toHaveLength(0);
  });

  it("半行/非 JSON 行被跳过而不是整体失败", () => {
    const t = parseSubagentTranscript([
      line({ type: "message_end", message: { role: "user", content: "hi" } }),
      '{"type":"turn_end","message":{"role":"assis',
    ]);
    expect(t.entries).toHaveLength(1);
  });

  it("工具结果先到、调用后到也能回填", () => {
    const t = parseSubagentTranscript([
      line({ type: "tool_execution_end", toolCallId: "x", result: { content: [{ type: "text", text: "结果" }] } }),
      line({
        type: "turn_end",
        message: { role: "assistant", content: [{ type: "toolCall", id: "x", name: "bash", arguments: {} }] },
      }),
    ]);
    expect(t.entries[0]!.toolOutput).toBe("结果");
  });

  it("工具报错标记 toolError", () => {
    const t = parseSubagentTranscript([
      line({
        type: "turn_end",
        message: { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "bash", arguments: {} }] },
      }),
      line({ type: "tool_execution_end", toolCallId: "e1", isError: true, result: { content: [{ type: "text", text: "boom" }] } }),
    ]);
    expect(t.entries[0]!.toolError).toBe(true);
  });

  it("没有 agent_end 时 finished=false（进行中或异常退出）", () => {
    const t = parseSubagentTranscript([line({ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "x" }] } })]);
    expect(t.finished).toBe(false);
  });
});

describe("实际模型统计（DSH-REQ-466）", () => {
  it("从 assistant 消息统计 provider/model，取出现最多者", () => {
    const t = parseSubagentTranscript([
      line({ type: "turn_end", message: { role: "assistant", provider: "llm-provider-router", model: "low-model-auto", content: [{ type: "text", text: "a" }] } }),
      line({ type: "turn_end", message: { role: "assistant", provider: "llm-provider-router", model: "low-model-auto", content: [] } }),
      line({ type: "turn_end", message: { role: "assistant", provider: "llm-provider-router", model: "high-model-auto", content: [] } }),
    ]);
    expect(t.model).toBe("llm-provider-router/low-model-auto");
    expect(t.turns).toBe(3);
  });

  it("没有 provider 时只记模型名；全程无 assistant 消息则缺省", () => {
    const t = parseSubagentTranscript([
      line({ type: "turn_end", message: { role: "assistant", model: "gpt-x", content: [] } }),
    ]);
    expect(t.model).toBe("gpt-x");
    expect(parseSubagentTranscript([line({ type: "agent_end" })]).model).toBeUndefined();
  });
});

describe("shortModelName（DSH-REQ-466）", () => {
  it("去掉 provider 前缀，无前缀原样返回", () => {
    expect(shortModelName("llm-provider-router/high-model-auto")).toBe("high-model-auto");
    expect(shortModelName("low-model-auto")).toBe("low-model-auto");
  });
});
