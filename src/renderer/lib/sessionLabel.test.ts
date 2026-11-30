import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cachedSessionName, rememberSessionNames, requirementLabel, SESSION_LABEL_ID_CHARS, sessionLabel, usableRequirement } from "./sessionLabel";

const summary = (name: string | null) => ({
  path: "/s/a.jsonl",
  sessionId: "01a22795-9ceb-7664-92cb-c7e90779e0a4",
  cwd: "/s",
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

describe("usableRequirement（归属校验：切换瞬间不能拿上个会话的需求）", () => {
  it("归属匹配才可用", () => {
    expect(usableRequirement([req], "s-1", "s-1")?.id).toBe("REQ-347");
  });

  it("归属不匹配（切会话瞬间）返回 undefined", () => {
    expect(usableRequirement([req], "s-old", "s-new")).toBeUndefined();
  });

  it("没有当前会话或还没拉到需求时返回 undefined", () => {
    expect(usableRequirement([req], null, "s-1")).toBeUndefined();
    expect(usableRequirement([], "s-1", "s-1")).toBeUndefined();
    expect(usableRequirement([req], "s-1", null)).toBeUndefined();
  });
});

describe("cachedSessionName / rememberSessionNames 本地名字缓存（REQ-352）", () => {
  // vitest 是 node 环境：挂一个内存版 localStorage 桩
  const lsStore: Record<string, string> = {};
  beforeAll(() => {
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => lsStore[k] ?? null,
      setItem: (k: string, v: string) => { lsStore[k] = v; },
      removeItem: (k: string) => { delete lsStore[k]; },
      clear: () => { for (const k of Object.keys(lsStore)) delete lsStore[k]; },
    });
  });
  beforeEach(() => {
    for (const k of Object.keys(lsStore)) delete lsStore[k];
  });

  it("remember 后 cached 命中；空名字不覆盖已有名字；新名字覆盖旧名字", () => {
    rememberSessionNames([{ path: "/s/a.jsonl", name: "复盘" }, { path: "/s/b.jsonl", name: "" }]);
    expect(cachedSessionName("/s/a.jsonl")).toBe("复盘");
    expect(cachedSessionName("/s/b.jsonl")).toBeUndefined();
    // 空名字不覆盖
    rememberSessionNames([{ path: "/s/a.jsonl", name: "" }]);
    expect(cachedSessionName("/s/a.jsonl")).toBe("复盘");
    // 新名字覆盖
    rememberSessionNames([{ path: "/s/a.jsonl", name: "复盘（修订）" }]);
    expect(cachedSessionName("/s/a.jsonl")).toBe("复盘（修订）");
  });

  it("跨重启：localStorage 持久化的名字在新模块实例（内存镜像为空）里仍可读", async () => {
    // beforeEach 会清桩存储，这里直接种子数据（等价于上次会话写下的名字）
    lsStore["desktop-agent:session-names"] = JSON.stringify({ "/s/a.jsonl": "复盘（修订）" });
    vi.resetModules();
    const lib = await import("./sessionLabel");
    expect(lib.cachedSessionName("/s/a.jsonl")).toBe("复盘（修订）");
  });
});
