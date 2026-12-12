import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, ExtensionUiRequest, SlashCommand } from "@shared/protocol";

// store 模块顶层就引用 agentClient（IPC 出口），单测里统一换成内存桩。
const commands: SlashCommand[] = [
  { name: "panel-req-list", description: "绑定需求", source: "extension" },
  { name: "review", description: "模板", source: "prompt" },
];

const sendOutcome = vi.hoisted(() => ({ value: "started" as "started" | "queued" | "handled" }));

// fork 视图（REQ-445）：mock 里要能改 fork 快照，所以走 vi.hoisted 提前建好。
const { FORK_INFO, forkState } = vi.hoisted(() => {
  const info = {
    sessionFile: "/s/fork-1.jsonl",
    sessionId: "fork-1",
    sourceSessionFile: "/s/session-1.jsonl",
    sourceSessionId: "session-1",
    createdAtMs: 1,
  };
  const forkState = (sessionId: string) => ({
    sessionId,
    sessionFile: `/s/${sessionId}.jsonl`,
    sessionName: "fork: 主会话",
    cwd: "/w",
    model: null,
    defaultModel: null,
    thinkingLevel: "off",
    thinkingLevels: ["off"],
    isStreaming: false,
    isCompacting: false,
    messages: [{ role: "user" as const, text: "fork 里的问题", images: 0, timestamp: 2 }],
    messagesTotal: 1,
    pendingUi: null,
    toolExecs: [],
  });
  return { FORK_INFO: info, forkState };
});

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
    // 桌面端内置命令 /reload（REQ-458）；/compact 受理即回（DSK-REQ-505）
    reload: vi.fn(async () => commands),
    compact: vi.fn(async () => ({ started: true as const })),
    stats: vi.fn(async () => ({ userMessages: 0 })),
    setModel: vi.fn(async () => undefined),
    setThinkingLevel: vi.fn(async (level: string) => ({ level, levels: ["off", "low", "medium", "high"] })),
    respondExtensionUi: vi.fn(async () => undefined),
    // fork 旁路会话（REQ-445）
    forkCreate: vi.fn(async () => FORK_INFO),
    forkSync: vi.fn(async () => ({ ...FORK_INFO, sessionId: "fork-2", createdAtMs: 2 })),
    forkClose: vi.fn(async () => undefined),
    forkState: vi.fn(async () => forkState("fork-1")),
  },
  cachedCommands: vi.fn(async () => commands),
  setCommandsCache: vi.fn(),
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

describe("useAgentStore 桌面端内置命令 /reload（REQ-458）", () => {
  beforeEach(() => {
    useAgentStore.setState({
      sessionId: SID,
      extensionUi: null,
      messages: [],
      running: false,
      compacting: false,
      commandRunning: false,
      fork: null,
    });
    vi.mocked(agentClient.send).mockClear();
    vi.mocked(agentClient.reload).mockClear();
    vi.mocked(agentClient.reload).mockImplementation(async () => commands as never);
  });

  it("不把 /reload 当对话内容发给模型，改走宿主 reload 并回报结果", async () => {
    await useAgentStore.getState().send("/reload");
    expect(vi.mocked(agentClient.send)).not.toHaveBeenCalled();
    expect(vi.mocked(agentClient.reload)).toHaveBeenCalledTimes(1);
    expect(userMessages()).toHaveLength(0);
    expect(notices().at(-1)?.text).toContain("已重载");
    expect(useAgentStore.getState().commandRunning).toBe(false);
  });

  it("带尾随空格/参数也认（联想补全会插一个空格）", async () => {
    await useAgentStore.getState().send("/reload ");
    expect(vi.mocked(agentClient.reload)).toHaveBeenCalledTimes(1);
  });

  it("本轮还在跑时不发请求，只提示", async () => {
    useAgentStore.setState({ running: true });
    await useAgentStore.getState().send("/reload");
    expect(vi.mocked(agentClient.reload)).not.toHaveBeenCalled();
    expect(notices().at(-1)?.text).toContain("等结束再 /reload");
  });

  it("重载失败时把原因作为错误提示上屏，命令态收尾", async () => {
    vi.mocked(agentClient.reload).mockRejectedValueOnce(new Error("reload 失败：扩展语法错误"));
    await useAgentStore.getState().send("/reload");
    expect(useAgentStore.getState().commandRunning).toBe(false);
    expect(notices().at(-1)?.text).toContain("扩展语法错误");
  });
});

describe("useAgentStore 切换窗口期丢弃内容事件（DSK-REQ-505）", () => {
  const userMsg = (text: string) => ({ role: "user" as const, text, images: 0, timestamp: Date.now() });
  const textList = () => useAgentStore.getState().messages.filter((m) => "text" in m).map((m) => m.text);

  beforeEach(() => {
    useAgentStore.setState({
      sessionId: "s1",
      sessionFile: "/s/a.jsonl",
      messages: [],
      sessionBusy: "switch",
      pendingSessionFile: "/s/b.jsonl",
      compacting: false,
    });
  });

  it("窗口期旧会话（仍等于 current）的迟到事件不进已清空的视图", () => {
    // 切换清屏不清 sessionId，旧过滤会放行旧会话事件；压缩场景下这里曾堆进
    // 中止残留消息与压缩提示（串会话、失败路径永久残留）。
    useAgentStore.getState().applyEvent({ type: "messageCommitted", sessionId: "s1", message: userMsg("旧会话迟到消息") });
    useAgentStore.getState().applyEvent({ type: "compaction", sessionId: "s1", phase: "start" });
    const s = useAgentStore.getState();
    expect(s.messages).toEqual([]);
    expect(s.compacting).toBe(false);
  });

  it("窗口期目标会话的事件也丢弃（内容由 hydrate 权威带入），窗口结束恢复既有过滤", () => {
    useAgentStore.getState().applyEvent({ type: "messageCommitted", sessionId: "s2", message: userMsg("目标会话窗口期事件") });
    expect(useAgentStore.getState().messages).toEqual([]);
    useAgentStore.setState({ sessionBusy: null, pendingSessionFile: null, sessionId: "s2" });
    useAgentStore.getState().applyEvent({ type: "messageCommitted", sessionId: "s2", message: userMsg("新会话消息") });
    expect(textList()).toContain("新会话消息");
    // 窗口结束后旧会话 id 的事件仍被既有 sessionId 过滤丢弃
    useAgentStore.getState().applyEvent({ type: "messageCommitted", sessionId: "s1", message: userMsg("旧会话事件") });
    expect(textList()).not.toContain("旧会话事件");
  });
});

describe("useAgentStore /compact 异步化（DSK-REQ-505）", () => {
  beforeEach(() => {
    useAgentStore.setState({
      sessionId: SID,
      sessionFile: "/s/a.jsonl",
      messages: [],
      running: false,
      compacting: false,
      commandRunning: false,
      fork: null,
      queuedBySession: {},
      flushing: false,
    });
    vi.mocked(agentClient.send).mockClear();
    vi.mocked(agentClient.compact).mockClear();
    vi.mocked(agentClient.compact).mockResolvedValue({ started: true });
  });

  it("/compact 受理即回不再等压缩结果，完成数字由 compaction_end 事件带上屏", async () => {
    await useAgentStore.getState().send("/compact");
    expect(vi.mocked(agentClient.compact)).toHaveBeenCalledTimes(1);
    expect(notices().at(-1)?.text).toContain("开始压缩上下文");
    useAgentStore.getState().applyEvent({
      type: "compaction",
      sessionId: SID,
      phase: "end",
      reason: "manual",
      summary: "摘要内容",
      tokensBefore: 30741,
      tokensAfter: 5200,
    });
    const texts = notices().map((m) => m.text).join("\n");
    expect(texts).toContain("上下文已压缩（压缩前 30741 → 5200 tokens）");
    expect(useAgentStore.getState().compacting).toBe(false);
  });

  it("压缩期间拦普通发送，只提示不发请求", async () => {
    useAgentStore.setState({ compacting: true });
    await useAgentStore.getState().send("帮我看看这个");
    expect(vi.mocked(agentClient.send)).not.toHaveBeenCalled();
    expect(notices().at(-1)?.text).toContain("正在压缩上下文");
  });

  it("压缩期间排队消息不排空（pi 会当场拒绝、消息会丢），结束事件后续排", async () => {
    useAgentStore.setState({
      compacting: true,
      queuedBySession: {
        "/s/a.jsonl": [{ id: "q1", text: "排队消息", images: [], enqueuedAt: Date.now() - 10_000 }],
      },
    });
    await useAgentStore.getState().drainQueued("/s/a.jsonl");
    expect(vi.mocked(agentClient.send)).not.toHaveBeenCalled();
    expect(useAgentStore.getState().queuedBySession["/s/a.jsonl"]).toHaveLength(1);
    // compaction_end 复位 compacting 并触发续排：排队消息送出、队列清空
    vi.mocked(agentClient.send).mockResolvedValue("started" as never);
    useAgentStore.getState().applyEvent({ type: "compaction", sessionId: SID, phase: "end", reason: "manual" });
    await new Promise((r) => setTimeout(r, 0));
    expect(vi.mocked(agentClient.send)).toHaveBeenCalled();
    expect(useAgentStore.getState().queuedBySession["/s/a.jsonl"]).toHaveLength(0);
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
      thinkingLevels: ["off"],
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
      thinkingLevels: ["off"],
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
      thinkingLevels: ["off"],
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

describe("useAgentStore Fork 提问视图（REQ-445）", () => {
  const MAIN_MSG = { role: "user" as const, text: "主会话的问题", images: 0, timestamp: 1 };
  /** user 消息文本（assistant 消息是 blocks，测试里不关心）。 */
  const texts = (msgs: ChatMessage[]) => msgs.map((m) => (m.role === "user" ? m.text : ""));

  beforeEach(() => {
    vi.mocked(agentClient.forkCreate).mockClear();
    vi.mocked(agentClient.forkSync).mockClear();
    vi.mocked(agentClient.forkState).mockClear();
    vi.mocked(agentClient.forkState).mockResolvedValue(forkState("fork-1") as never);
    vi.mocked(agentClient.send).mockClear();
    sendOutcome.value = "started";
    // 收起后会向宿主对齐一次（refreshSession）：主会话此刻的权威内容就是这条消息。
    vi.mocked(agentClient.state).mockResolvedValue({
      sessionId: "session-1",
      sessionFile: "/s/session-1.jsonl",
      sessionName: "主会话",
      cwd: "/w",
      model: null,
      defaultModel: null,
      thinkingLevel: "off",
      thinkingLevels: ["off"],
      isStreaming: false,
      isCompacting: false,
      messages: [MAIN_MSG],
      messagesTotal: 1,
      pendingUi: null,
      toolExecs: [],
    } as never);
    useAgentStore.setState({
      sessionId: "session-1",
      sessionFile: "/s/session-1.jsonl",
      sessionName: "主会话",
      messages: [MAIN_MSG],
      live: [],
      running: false,
      fork: null,
      mainSnapshot: null,
      drafts: {},
    });
  });

  it("展开：对话区换成 fork 快照，主会话现场进 mainSnapshot", async () => {
    await useAgentStore.getState().toggleFork();
    const s = useAgentStore.getState();
    expect(agentClient.forkCreate).toHaveBeenCalledTimes(1);
    expect(s.fork?.open).toBe(true);
    expect(s.sessionId).toBe("fork-1");
    expect(texts(s.messages)).toEqual(["fork 里的问题"]);
    // 主会话现场原样存下：收起就是靠它恢复
    expect(s.mainSnapshot?.sessionId).toBe("session-1");
    expect(texts(s.mainSnapshot?.messages ?? [])).toEqual(["主会话的问题"]);
  });

  it("收起：主会话现场原样放回，fork 会话信息保留（再展开复用同一个）", async () => {
    await useAgentStore.getState().toggleFork();
    await useAgentStore.getState().toggleFork();
    const s = useAgentStore.getState();
    expect(s.fork?.open).toBe(false);
    expect(s.sessionId).toBe("session-1");
    expect(texts(s.messages)).toEqual(["主会话的问题"]);
    expect(s.mainSnapshot).toBeNull();
    // 复用：第二次展开不再 fork 一次（问答还在那个会话里）
    await useAgentStore.getState().toggleFork();
    expect(agentClient.forkCreate).toHaveBeenCalledTimes(1);
    expect(useAgentStore.getState().sessionId).toBe("fork-1");
  });

  it("同步到最新：换成新 fork 快照（问答被丢弃）", async () => {
    await useAgentStore.getState().toggleFork();
    vi.mocked(agentClient.forkState).mockResolvedValue(forkState("fork-2") as never);
    await useAgentStore.getState().syncFork();
    const s = useAgentStore.getState();
    expect(agentClient.forkSync).toHaveBeenCalledTimes(1);
    expect(s.fork?.info.sessionId).toBe("fork-2");
    expect(s.sessionId).toBe("fork-2");
    expect(s.fork?.busy).toBeNull();
  });

  it("fork 展开时发送打到旁路会话（target=fork），主会话不受影响", async () => {
    await useAgentStore.getState().toggleFork();
    await useAgentStore.getState().send("旁路问题");
    expect(agentClient.send).toHaveBeenCalledWith(
      "旁路问题",
      expect.objectContaining({ target: "fork" }),
    );
  });

  it("fork 展开时中止只中止旁路会话", async () => {
    await useAgentStore.getState().toggleFork();
    await useAgentStore.getState().abort();
    expect(agentClient.abort).toHaveBeenCalledWith({ target: "fork" });
  });

  it("切会话前先本地收起 fork（否则会把旁路消息错当目标会话）", async () => {
    await useAgentStore.getState().toggleFork();
    await useAgentStore.getState().switchSession("/s/other.jsonl");
    expect(useAgentStore.getState().fork?.open).toBe(false);
  });
});

describe("useAgentStore 上下文指标跟着会话走（REQ-453）", () => {
  const bigStats = {
    userMessages: 10,
    assistantMessages: 10,
    toolCalls: 5,
    totalMessages: 20,
    tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0, totalTokens: 6 },
    costTotal: 0,
    contextUsage: { tokens: 250_000, contextWindow: 1_024_000, percent: 24.4 },
  };

  beforeEach(() => {
    vi.mocked(agentClient.switchSession).mockResolvedValue(undefined as never);
    vi.mocked(agentClient.state).mockResolvedValue({
      sessionId: "session-2",
      sessionFile: "/s/session-2.jsonl",
      sessionName: "短会话",
      cwd: "/w",
      model: null,
      defaultModel: null,
      thinkingLevel: "off",
      thinkingLevels: ["off"],
      isStreaming: false,
      isCompacting: false,
      messages: [],
      messagesTotal: 0,
      pendingUi: null,
      toolExecs: [],
    } as never);
  });

  it("切会话时清掉旧会话的 stats（不显示错的百分比）", async () => {
    useAgentStore.setState({
      sessionId: "session-1",
      sessionFile: "/s/session-1.jsonl",
      stats: bigStats as never,
      sessionBusy: null,
      pendingSessionFile: null,
    });
    const switching = useAgentStore.getState().switchSession("/s/session-2.jsonl");
    // 切会话的即时重置块必须把指标一起清掉（否则切换瞬间还是旧会话的数字）
    await Promise.resolve();
    expect(useAgentStore.getState().stats?.contextUsage?.percent).not.toBe(24.4);
    await switching;
  });

  it("切会话成功后按新会话刷新指标（refreshStats 被打到）", async () => {
    vi.mocked(agentClient.stats).mockClear();
    vi.mocked(agentClient.stats).mockResolvedValue({ contextUsage: { tokens: 0, contextWindow: 1_024_000, percent: 0 } } as never);
    useAgentStore.setState({ sessionId: "session-1", sessionFile: "/s/session-1.jsonl", sessionBusy: null });
    await useAgentStore.getState().switchSession("/s/session-2.jsonl");
    await Promise.resolve();
    expect(agentClient.stats).toHaveBeenCalled();
    expect(useAgentStore.getState().stats?.contextUsage?.percent).toBe(0);
  });
});
