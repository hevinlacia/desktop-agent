import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionUiRequest, SlashCommand } from "@shared/protocol";

// store 模块顶层就引用 agentClient（IPC 出口），单测里统一换成内存桩。
const commands: SlashCommand[] = [
  { name: "panel-req-list", description: "绑定需求", source: "extension" },
  { name: "review", description: "模板", source: "prompt" },
];

const sendOutcome = vi.hoisted(() => ({ value: "started" as "started" | "queued" | "handled" }));

vi.mock("@/services/agentClient", () => ({
  agentClient: {
    state: vi.fn(async () => ({
      sessionId: "session-1",
      messages: [],
      running: false,
    })),
    send: vi.fn(async () => sendOutcome.value),
    abort: vi.fn(async () => undefined),
    newSession: vi.fn(async () => ({ sessionFile: "/s/new-session.jsonl" })),
    switchSession: vi.fn(async () => undefined),
    stats: vi.fn(async () => ({ userMessages: 0 })),
    setModel: vi.fn(async () => undefined),
    setThinkingLevel: vi.fn(async () => undefined),
    respondExtensionUi: vi.fn(async () => undefined),
  },
  cachedCommands: vi.fn(async () => commands),
  configClient: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => undefined),
  },
  windowClient: {
    mode: vi.fn(async () => "full" as const),
    hide: vi.fn(async () => undefined),
    switchMode: vi.fn(async () => undefined),
    resize: vi.fn(async () => undefined),
    isMaximized: vi.fn(async () => false),
    toggleMaximize: vi.fn(async () => undefined),
  },
}));

import { useAgentStore } from "./useAgentStore";
import { agentClient } from "@/services/agentClient";

const SID = "session-1";

function selectRequest(id: string): ExtensionUiRequest {
  return {
    kind: "select",
    id,
    title: "选择要绑定的需求",
    options: Array.from({ length: 30 }, (_, i) => `REQ-${i} | 需求 ${i}`),
  };
}

const notices = () => useAgentStore.getState().messages.filter((m) => m.role === "notice");
const userMessages = () => useAgentStore.getState().messages.filter((m) => m.role === "user");

describe("useAgentStore 扩展 UI 对话框（REQ-338）", () => {
  beforeEach(() => {
    useAgentStore.setState({
      sessionId: SID,
      extensionUi: null,
      messages: [],
      running: false,
      commandRunning: false,
    });
    sendOutcome.value = "started";
    vi.mocked(agentClient.send).mockClear();
  });

  it("select 请求进入对话框槽位", () => {
    useAgentStore.getState().applyEvent({
      type: "extensionUi",
      sessionId: SID,
      request: selectRequest("ui-1"),
    });
    expect(useAgentStore.getState().extensionUi?.kind).toBe("select");
    expect(useAgentStore.getState().extensionUi?.id).toBe("ui-1");
  });

  it("notify 永远进消息流，不占对话框槽位（否则绑定提示会静默丢失）", () => {
    useAgentStore.getState().applyEvent({
      type: "extensionUi",
      sessionId: SID,
      request: { kind: "notify", id: "", message: "✅ 已绑定需求 REQ-1", level: "info" },
    });
    expect(useAgentStore.getState().extensionUi).toBeNull();
    expect(notices().at(-1)?.text).toBe("✅ 已绑定需求 REQ-1");
  });

  it("待决 select 期间到达的 notify 既不顶掉对话框也不丢", () => {
    useAgentStore.getState().applyEvent({
      type: "extensionUi",
      sessionId: SID,
      request: selectRequest("ui-1"),
    });
    useAgentStore.getState().applyEvent({
      type: "extensionUi",
      sessionId: SID,
      request: { kind: "notify", id: "", message: "绑定成功", level: "info" },
    });
    const ui = useAgentStore.getState().extensionUi;
    expect(ui?.kind).toBe("select");
    expect(ui?.id).toBe("ui-1");
    expect(notices().at(-1)?.text).toBe("绑定成功");
  });

  it("待决对话框不会被另一个对话框顶掉（锁住的 promise 不结算）", () => {
    useAgentStore.getState().applyEvent({
      type: "extensionUi",
      sessionId: SID,
      request: selectRequest("ui-1"),
    });
    useAgentStore.getState().applyEvent({
      type: "extensionUi",
      sessionId: SID,
      request: { kind: "confirm", id: "ui-2", title: "确认?", message: "x" },
    });
    expect(useAgentStore.getState().extensionUi?.id).toBe("ui-1");
  });

  it("respondUi 的 select 空串作答兜底到第一个选项", async () => {
    useAgentStore.getState().applyEvent({
      type: "extensionUi",
      sessionId: SID,
      request: selectRequest("ui-1"),
    });
    await useAgentStore.getState().respondUi(true, "");
    expect(vi.mocked(agentClient.respondExtensionUi).mock.lastCall?.[0]).toEqual({
      kind: "select",
      id: "ui-1",
      value: "REQ-0 | 需求 0",
    });
    expect(useAgentStore.getState().extensionUi).toBeNull();
  });
});

describe("useAgentStore 发送斜杠命令（REQ-338 复测）", () => {
  beforeEach(() => {
    useAgentStore.setState({
      sessionId: SID,
      extensionUi: null,
      messages: [],
      running: false,
      commandRunning: false,
    });
    vi.mocked(agentClient.send).mockClear();
  });

  it("扩展命令不进对话内容、不显示等待模型响应，执行完自动收尾", async () => {
    sendOutcome.value = "handled";
    await useAgentStore.getState().send("/panel-req-list");
    expect(userMessages()).toHaveLength(0);
    expect(useAgentStore.getState().running).toBe(false);
    expect(useAgentStore.getState().commandRunning).toBe(false);
  });

  it("扩展命令执行期间是「执行命令中」而非「等待模型响应」", async () => {
    sendOutcome.value = "handled";
    let midCommand: { running: boolean; commandRunning: boolean } | null = null;
    vi.mocked(agentClient.send).mockImplementationOnce(async () => {
      const s = useAgentStore.getState();
      midCommand = { running: s.running, commandRunning: s.commandRunning };
      return "handled" as const;
    });
    await useAgentStore.getState().send("/panel-req-list");
    expect(midCommand).toEqual({ running: false, commandRunning: true });
  });

  it("普通消息照旧乐观插入并保持运行态", async () => {
    sendOutcome.value = "started";
    await useAgentStore.getState().send("帮我看看这个报错");
    expect(userMessages()).toHaveLength(1);
    expect(useAgentStore.getState().running).toBe(true);
  });

  it("prompt 模板命令（非 extension）按普通输入对待", async () => {
    sendOutcome.value = "started";
    await useAgentStore.getState().send("/review");
    expect(userMessages()).toHaveLength(1);
  });

  it("命令缓存过期（pi 当成普通输入跑了模型）时补回消息", async () => {
    sendOutcome.value = "started";
    await useAgentStore.getState().send("/panel-req-list");
    expect(userMessages().map((m) => m.role === "user" && m.text)).toEqual(["/panel-req-list"]);
    expect(useAgentStore.getState().running).toBe(true);
  });

  it("模型跑着的时候插一条扩展命令，不能把那次运行收掉", async () => {
    sendOutcome.value = "handled";
    useAgentStore.setState({ running: true, live: [{ contentIndex: 0, kind: "text", text: "半截输出" }] });
    await useAgentStore.getState().send("/panel-req-list");
    const s = useAgentStore.getState();
    expect(s.running).toBe(true);
    expect(s.live).toHaveLength(1);
    expect(s.commandRunning).toBe(false);
    expect(userMessages()).toHaveLength(0);
  });
});

describe("useAgentStore 会话替换跟随（REQ-339）", () => {
  beforeEach(() => {
    useAgentStore.setState({
      sessionId: "old-session",
      extensionUi: null,
      messages: [],
      running: false,
      commandRunning: false,
    });
  });

  it("sessionReplaced 抢在 sessionId 过滤之前生效（否则界面再也收不到新会话事件）", async () => {
    useAgentStore.getState().applyEvent({
      type: "sessionReplaced",
      sessionId: "new-session",
      previousSessionId: "old-session",
    });
    expect(useAgentStore.getState().sessionId).toBe("new-session");
  });

  it("新会话事件不再被当成过期事件丢掉", () => {
    useAgentStore.getState().applyEvent({
      type: "sessionReplaced",
      sessionId: "new-session",
      previousSessionId: "old-session",
    });
    useAgentStore.getState().applyEvent({
      type: "runStarted",
      sessionId: "new-session",
    });
    expect(useAgentStore.getState().running).toBe(true);
  });

  it("会话替换保留刚到的界面提示（如「已恢复会话」）", () => {
    useAgentStore.getState().applyEvent({
      type: "extensionUi",
      sessionId: "old-session",
      request: { kind: "notify", id: "", message: "✅ 已恢复会话 abc", level: "info" },
    });
    useAgentStore.getState().applyEvent({
      type: "sessionReplaced",
      sessionId: "new-session",
      previousSessionId: "old-session",
    });
    const texts = useAgentStore
      .getState()
      .messages.filter((m) => m.role === "notice")
      .map((m) => (m.role === "notice" ? m.text : ""));
    expect(texts).toContain("✅ 已恢复会话 abc");
  });
});

describe("useAgentStore 工具执行快照 hydrate（REQ-350）", () => {
  it("state.toolExecs 重建 toolExec 表：running 带 startedAt、done 带 durationMs/output", async () => {
    const now = Date.now();
    vi.mocked(agentClient.state).mockResolvedValueOnce({
      sessionId: "s-req350",
      sessionFile: "/tmp/s-req350.jsonl",
      sessionName: null,
      cwd: "/tmp",
      model: null,
      defaultModel: null,
      thinkingLevel: "off",
      isStreaming: true,
      isCompacting: false,
      messages: [],
      messagesTotal: 0,
      pendingUi: null,
      toolExecs: [
        {
          toolCallId: "tc-live",
          toolName: "bash",
          args: { command: "sleep 30" },
          phase: "running",
          startedAt: now - 42_000,
        },
        {
          toolCallId: "tc-done",
          toolName: "grep",
          args: { pattern: "x" },
          phase: "done",
          startedAt: now - 5000,
          durationMs: 1200,
          output: "hit 1 line",
        },
      ],
    });
    await useAgentStore.getState().refreshSession();
    const exec = useAgentStore.getState().toolExec;
    expect(exec["tc-live"]).toMatchObject({ phase: "running", startedAt: now - 42_000, output: "" });
    expect(exec["tc-done"]).toMatchObject({ phase: "done", durationMs: 1200, output: "hit 1 line" });
    expect(useAgentStore.getState().running).toBe(true);
  });
});

describe("useAgentStore 输入草稿按会话隔离（REQ-351）", () => {
  it("setDraft 写当前会话槽位；切换会话不清草稿、互不串", async () => {
    useAgentStore.setState({ sessionId: "session-1", drafts: {} });
    useAgentStore.getState().setDraft("A 会话草稿");
    expect(useAgentStore.getState().drafts["session-1"]).toBe("A 会话草稿");

    vi.mocked(agentClient.switchSession).mockResolvedValueOnce(undefined);
    vi.mocked(agentClient.state).mockResolvedValueOnce({
      sessionId: "session-2",
      sessionFile: "/s/b.jsonl",
      sessionName: null,
      cwd: "/s",
      model: null,
      defaultModel: null,
      thinkingLevel: "off",
      isStreaming: false,
      isCompacting: false,
      messages: [],
      messagesTotal: 0,
      pendingUi: null,
      toolExecs: [],
    });
    await useAgentStore.getState().switchSession("/s/b.jsonl");

    // 新会话没有草稿 → 输入框应为空，但 A 的草稿仍在
    expect(useAgentStore.getState().sessionId).toBe("session-2");
    expect(useAgentStore.getState().drafts["session-2"]).toBeUndefined();
    useAgentStore.getState().setDraft("B 会话草稿");
    expect(useAgentStore.getState().drafts).toMatchObject({
      "session-1": "A 会话草稿",
      "session-2": "B 会话草稿",
    });
    // 提交后清的是当前会话的槽位
    useAgentStore.getState().setDraft("");
    expect(useAgentStore.getState().drafts["session-2"]).toBe("");
    expect(useAgentStore.getState().drafts["session-1"]).toBe("A 会话草稿");
  });
});

describe("useAgentStore 切换立即清屏进恢复态（REQ-352 补充轮）", () => {
  it("入口同步清空旧内容并高亮目标；后台加载完成后 hydrate 归位", async () => {
    let resolveSwitch!: () => void;
    vi.mocked(agentClient.switchSession).mockImplementationOnce(
      () => new Promise<void>((r) => { resolveSwitch = r; }),
    );
    useAgentStore.setState({
      sessionId: "s1",
      sessionFile: "/s/a.jsonl",
      messages: [{ role: "user", text: "旧会话内容", images: 0, timestamp: Date.now() }],
      pendingSessionFile: null,
    });
    const p = useAgentStore.getState().switchSession("/s/b.jsonl");
    // 入口同步断言：旧内容已让位、目标已高亮、加载态已置
    const mid = useAgentStore.getState();
    expect(mid.pendingSessionFile).toBe("/s/b.jsonl");
    expect(mid.messages).toEqual([]);
    expect(mid.sessionBusy).toBe("switch");
    resolveSwitch();
    await p;
    expect(useAgentStore.getState().pendingSessionFile).toBeNull();
    expect(useAgentStore.getState().sessionBusy).toBeNull();
  });
});

describe("useAgentStore 权威名字入缓存（REQ-352 补充）", () => {
  const lsStore: Record<string, string> = {};
  beforeAll(() => {
    // node 环境：挂内存版 localStorage 桩（与 sessionLabel.test.ts 同款）
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => lsStore[k] ?? null,
      setItem: (k: string, v: string) => { lsStore[k] = v; },
    });
  });
  it("hydrate 把 pi 的 sessionName 写进本地名字缓存（扫描读不到文件中部名字行的兜底）", async () => {
    vi.mocked(agentClient.state).mockResolvedValueOnce({
      sessionId: "s-name",
      sessionFile: "/s/named.jsonl",
      sessionName: "流水线复盘收集",
      cwd: "/s",
      model: null,
      defaultModel: null,
      thinkingLevel: "off",
      isStreaming: false,
      isCompacting: false,
      messages: [],
      messagesTotal: 0,
      pendingUi: null,
      toolExecs: [],
    });
    await useAgentStore.getState().refreshSession();
    // localStorage 桩在 REQ-352 测试里挂过 globalThis（beforeAll 同文件生效）
    expect(JSON.parse(lsStore["desktop-agent:session-names"] ?? "{}")["/s/named.jsonl"]).toBe("流水线复盘收集");
  });
});

describe("useAgentStore 撤回排队消息回填输入框", () => {
  it("撤回返回被摘掉的那条（调用方回填草稿/附件区），队列里其余消息不动", () => {
    useAgentStore.setState({ queuedBySession: {}, flushing: false });
    const key = "session-1";
    useAgentStore.getState().enqueueQueued(key, "第一条");
    useAgentStore.getState().enqueueQueued(key, "第二条", [{ data: "AAA", mimeType: "image/png" }]);
    const queue = useAgentStore.getState().queuedBySession[key] ?? [];
    const first = queue[0]!;
    const second = queue[1]!;

    const recalled = useAgentStore.getState().recallQueued(key, second.id);
    // 内容原样带回（文字 + 图片原文），否则回填后用户改不了图
    expect(recalled).toMatchObject({ text: "第二条", images: [{ data: "AAA", mimeType: "image/png" }] });
    expect((useAgentStore.getState().queuedBySession[key] ?? []).map((m) => m.id)).toEqual([first.id]);
  });

  it("已经被 drain 提交掉的消息撤回返回 null（不会把已进上下文的内容再塞回输入框）", () => {
    useAgentStore.setState({ queuedBySession: { "session-1": [] }, flushing: false });
    expect(useAgentStore.getState().recallQueued("session-1", "not-exist")).toBeNull();
  });
});
