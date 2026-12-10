import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isPanelTab,
  readGlobalTab,
  readSessionTab,
  resolvePanelTab,
  writeGlobalTab,
  writeSessionTab,
} from "./panelTabMemory";

const GLOBAL_KEY = "desktop-agent:req-panel-tab";
const SESSION_KEY = "desktop-agent:req-panel-tab-by-session";

// vitest 是 node 环境：挂一个内存版 localStorage 桩（与 sessionLabel.test.ts 同款）
const lsStore: Record<string, string> = {};
beforeAll(() => {
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => lsStore[k] ?? null,
    setItem: (k: string, v: string) => {
      lsStore[k] = v;
    },
    removeItem: (k: string) => {
      delete lsStore[k];
    },
    clear: () => {
      for (const k of Object.keys(lsStore)) delete lsStore[k];
    },
  });
});
beforeEach(() => {
  for (const k of Object.keys(lsStore)) delete lsStore[k];
});

describe("resolvePanelTab（切会话恢复）", () => {
  it("会话记忆优先于全局兜底", () => {
    lsStore[GLOBAL_KEY] = "queue";
    lsStore[SESSION_KEY] = JSON.stringify({
      "s-super": { tab: "approval", at: 1 },
      "s-plain": { tab: "queue", at: 2 },
    });
    expect(resolvePanelTab("s-super")).toBe("approval");
    expect(resolvePanelTab("s-plain")).toBe("queue");
  });

  it("没记过的会话回落全局兜底（升级前行为不变）", () => {
    lsStore[GLOBAL_KEY] = "approval";
    expect(resolvePanelTab("s-new")).toBe("approval");
  });

  it("全新安装（无任何记忆）回「需求」", () => {
    expect(resolvePanelTab("s-new")).toBe("req");
  });

  it("sessionId 为空时返回 null（保持现状，不在启动瞬间乱跳）", () => {
    lsStore[GLOBAL_KEY] = "queue";
    expect(resolvePanelTab(null)).toBeNull();
  });
});

describe("readGlobalTab / writeGlobalTab（全局兜底键，REQ-402/DSH-REQ-480 兼容）", () => {
  it("旧键合法值直接用", () => {
    lsStore[GLOBAL_KEY] = "queue";
    expect(readGlobalTab()).toBe("queue");
  });

  it("脏值（非法枚举）回「需求」", () => {
    lsStore[GLOBAL_KEY] = "bogus";
    expect(readGlobalTab()).toBe("req");
  });

  it("writeGlobalTab 覆盖旧值", () => {
    writeGlobalTab("approval");
    expect(lsStore[GLOBAL_KEY]).toBe("approval");
    expect(readGlobalTab()).toBe("approval");
  });
});

describe("readSessionTab / writeSessionTab（每会话记忆）", () => {
  it("写入后可读回；另一个会话不受影响", () => {
    writeSessionTab("s-a", "queue");
    writeSessionTab("s-b", "approval");
    expect(readSessionTab("s-a")).toBe("queue");
    expect(readSessionTab("s-b")).toBe("approval");
    expect(readSessionTab("s-c")).toBeNull();
  });

  it("sessionId 为空时不写不读", () => {
    writeSessionTab("", "queue");
    expect(readSessionTab(null)).toBeNull();
    expect(lsStore[SESSION_KEY]).toBeUndefined();
  });

  it("脏 JSON / 非法 tab / 缺 tab 字段一律回 null", () => {
    lsStore[SESSION_KEY] = "not json";
    expect(readSessionTab("s-a")).toBeNull();
    lsStore[SESSION_KEY] = JSON.stringify({ "s-a": { tab: "bogus", at: 1 } });
    expect(readSessionTab("s-a")).toBeNull();
    lsStore[SESSION_KEY] = JSON.stringify({ "s-a": { at: 1 } });
    expect(readSessionTab("s-a")).toBeNull();
  });

  it("重复写覆盖同会话旧值并刷新时间戳", () => {
    writeSessionTab("s-a", "queue");
    writeSessionTab("s-a", "approval");
    expect(readSessionTab("s-a")).toBe("approval");
  });

  it("超上限剪枝丢最久没动的会话", () => {
    // 先造一个最旧的条目（at 明显更小），再写满 60 条
    lsStore[SESSION_KEY] = JSON.stringify({ "s-old": { tab: "queue", at: 1 } });
    for (let i = 0; i < 60; i += 1) {
      const lib = Date.now() + i;
      // writeSessionTab 用 Date.now()，这里改桩不可行——直接手动铺数据再触发一次写入剪枝
      const store = JSON.parse(lsStore[SESSION_KEY]) as Record<string, unknown>;
      store[`s-${i}`] = { tab: "req", at: lib };
      lsStore[SESSION_KEY] = JSON.stringify(store);
    }
    writeSessionTab("s-fresh", "approval");
    const pruned = JSON.parse(lsStore[SESSION_KEY]) as Record<string, unknown>;
    expect(Object.keys(pruned)).toHaveLength(60);
    expect(pruned["s-old"]).toBeUndefined();
    expect(pruned["s-fresh"]).toBeDefined();
    expect(pruned["s-59"]).toBeDefined();
  });
});

describe("isPanelTab", () => {
  it("只认三个合法枚举值", () => {
    expect(isPanelTab("req")).toBe(true);
    expect(isPanelTab("queue")).toBe(true);
    expect(isPanelTab("approval")).toBe(true);
    expect(isPanelTab("bogus")).toBe(false);
    expect(isPanelTab(null)).toBe(false);
    expect(isPanelTab(1)).toBe(false);
  });
});
