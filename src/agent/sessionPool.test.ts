import { describe, expect, it } from "vitest";
import {
  clampHotPoolSize,
  mergeNameIndexRows,
  pageSlice,
  pickEvict,
  pickHot,
  pickIdle,
  type PoolEntryState,
} from "./sessionPool";

function entry(lastUsedAt: number, busy = false): PoolEntryState {
  return { lastUsedAt, busy };
}

describe("pickEvict", () => {
  const entries = new Map<string, PoolEntryState>([
    ["a", entry(100)],
    ["b", entry(200)],
    ["c", entry(300)],
  ]);

  it("选最近使用最久的非当前会话", () => {
    expect(pickEvict(entries, "c")).toBe("a");
  });

  it("当前会话永不驱逐", () => {
    expect(pickEvict(entries, "a")).toBe("b");
  });

  it("忙碌会话跳过，全忙/全是当前时返回 null（允许超员）", () => {
    const busy = new Map<string, PoolEntryState>([
      ["a", entry(100, true)],
      ["b", entry(200)],
    ]);
    expect(pickEvict(busy, "b")).toBeNull();
    expect(pickEvict(entries, null)).toBe("a");
  });
});

describe("pickIdle", () => {
  it("只选非当前、不忙且超过 idleMs 的，按最久未用升序", () => {
    const entries = new Map<string, PoolEntryState>([
      ["a", entry(1000)],
      ["b", entry(2000)],
      ["c", entry(3000)],
      ["d", entry(1500, true)],
    ]);
    expect(pickIdle(entries, "c", 10_000, 5_000)).toEqual(["a", "b"]);
  });

  it("idleMs <= 0 表示不挂起，返回空", () => {
    const entries = new Map<string, PoolEntryState>([["a", entry(0)]]);
    expect(pickIdle(entries, null, 1_000_000, 0)).toEqual([]);
    expect(pickIdle(entries, null, 1_000_000, -1)).toEqual([]);
  });
});

describe("pageSlice", () => {
  const msgs = [1, 2, 3, 4, 5, 6, 7];

  it("skip 0 是最近一页（含最新），hasMore 标记更早还有", () => {
    expect(pageSlice(msgs, 0, 3)).toEqual({ items: [5, 6, 7], hasMore: true });
  });

  it("按已加载条数往前翻页，最后不足一页给剩余全部", () => {
    expect(pageSlice(msgs, 3, 3)).toEqual({ items: [2, 3, 4], hasMore: true });
    expect(pageSlice(msgs, 6, 3)).toEqual({ items: [1], hasMore: false });
    expect(pageSlice(msgs, 7, 3)).toEqual({ items: [], hasMore: false });
  });

  it("单页装得下全部时 hasMore=false", () => {
    expect(pageSlice(msgs, 0, 10)).toEqual({ items: msgs, hasMore: false });
  });

  it("count 越界值夹到 >=1，skip 负值当 0", () => {
    expect(pageSlice([1, 2], 0, 0)).toEqual({ items: [2], hasMore: true });
    expect(pageSlice([1, 2], -2, 5)).toEqual({ items: [1, 2], hasMore: false });
  });
});

describe("pickIdle 豁免（REQ-352 分组默认会话软驻留）", () => {
  const mk = (entries: Array<[string, number, boolean?]>) =>
    new Map(entries.map(([k, lastUsedAt, busy]) => [k, { lastUsedAt, busy: busy ?? false }]));

  it("豁免集内的会话即使超时也不被挂起", () => {
    const entries = mk([["a", 0], ["b", 100], ["grp-default", 200]]);
    expect(pickIdle(entries, "c", 10_000, 5_000, new Set(["grp-default"]))).toEqual(["a", "b"]);
  });

  it("豁免集外的照常挂起；busy/current 仍跳过", () => {
    const entries = mk([["a", 0], ["busy", 0, true], ["grp-default", 0]]);
    expect(pickIdle(entries, "cur", 10_000, 5_000, new Set(["grp-default"]))).toEqual(["a"]);
  });

  it("豁免集不改变返回的先后顺序（按 lastUsedAt 升序）", () => {
    const entries = mk([["late", 9_000], ["early", 0]]);
    expect(pickIdle(entries, null, 20_000, 5_000, new Set())).toEqual(["early", "late"]);
  });
});

describe("mergeNameIndexRows 权威名字索引合并（REQ-352）", () => {
  const scanRow = (path: string, name: string, messageCount = 0) => ({
    path, sessionId: path, cwd: "/w", name, modifiedMs: 0, sizeBytes: 0, messageCount,
  });

  it("index 有名字覆盖扫描的空名字", () => {
    const out = mergeNameIndexRows(
      [scanRow("/s/a.jsonl", "")],
      [{ path: "/s/a.jsonl", id: "a", name: "流水线复盘", modifiedMs: 1, messageCount: 9 }],
    );
    expect(out[0]).toMatchObject({ name: "流水线复盘", messageCount: 9 });
  });

  it("扫描已有的名字不被 index 空名字覆盖", () => {
    const out = mergeNameIndexRows(
      [scanRow("/s/a.jsonl", "已有名字")],
      [{ path: "/s/a.jsonl", id: "a", name: "", modifiedMs: 1, messageCount: 3 }],
    );
    expect(out[0]?.name).toBe("已有名字");
  });

  it("index 独有的行追加（扫描晚于索引建成时补齐）", () => {
    const out = mergeNameIndexRows(
      [scanRow("/s/a.jsonl", "A")],
      [
        { path: "/s/a.jsonl", id: "a", name: "A2", modifiedMs: 1, messageCount: 1 },
        { path: "/s/new.jsonl", id: "n", name: "新会话", modifiedMs: 2, messageCount: 5 },
      ],
    );
    expect(out.map((r) => r.path)).toEqual(["/s/a.jsonl", "/s/new.jsonl"]);
    expect(out[1]).toMatchObject({ name: "新会话", messageCount: 5 });
  });
});

describe("super agent 持有的会话（REQ-443 held）", () => {
  const held = (lastUsedAt: number): PoolEntryState => ({ lastUsedAt, busy: false, held: true });

  it("pickEvict：held 的会话不被驱逐（排队中的派活会话不能死）", () => {
    const entries = new Map<string, PoolEntryState>([
      ["held", held(100)],
      ["free", entry(200)],
    ]);
    // held 是最久未用的，本来会被选中；现在应退回 free
    expect(pickEvict(entries, null)).toBe("free");
    expect(pickEvict(new Map([["held", held(100)]]), null)).toBeNull();
  });

  it("pickIdle：held 的会话不被闲置挂起（不忙但要保活）", () => {
    const entries = new Map<string, PoolEntryState>([
      ["held", held(0)],
      ["idle", entry(10)],
    ]);
    expect(pickIdle(entries, null, 1_000_000, 1000)).toEqual(["idle"]);
    expect(pickIdle(new Map([["held", held(0)]]), null, 1_000_000, 1000)).toEqual([]);
  });
});

describe("热池排名 pickHot（DSH-REQ-483 冷热分层）", () => {
  const sup = (lastUsedAt: number, busy = false): PoolEntryState => ({ lastUsedAt, busy, super: true });

  it("super 优先占热池，同级内按最近使用排序", () => {
    const entries = new Map<string, PoolEntryState>([
      ["normal-new", entry(3000)],
      ["super-old", sup(100)],
      ["normal-old", entry(2000)],
      ["super-new", sup(2000)],
    ]);
    expect(pickHot(entries, 2)).toEqual(new Set(["super-new", "super-old"]));
    expect(pickHot(entries, 3)).toEqual(new Set(["super-new", "super-old", "normal-new"]));
  });

  it("没有 super 时纯 LRU 排名；名额多于会话数时全入热池", () => {
    const entries = new Map<string, PoolEntryState>([["a", entry(100)], ["b", entry(200)]]);
    expect(pickHot(entries, 1)).toEqual(new Set(["b"]));
    expect(pickHot(entries, 5)).toEqual(new Set(["a", "b"]));
  });

  it("hotSize <= 0 返回空集（关闭）；空池返回空集", () => {
    const entries = new Map<string, PoolEntryState>([["a", sup(0)]]);
    expect(pickHot(entries, 0)).toEqual(new Set());
    expect(pickHot(entries, -3)).toEqual(new Set());
    expect(pickHot(new Map(), 3)).toEqual(new Set());
  });
});

describe("容量驱逐与热池（DSH-REQ-483）", () => {
  const sup = (lastUsedAt: number, busy = false): PoolEntryState => ({ lastUsedAt, busy, super: true });

  it("热池成员不被直接驱逐：唯一可驱逐的是热池成员时返回 null（暂时超员）", () => {
    const entries = new Map<string, PoolEntryState>([
      ["super-hot", sup(100)], // 热池成员：本身可驱逐但被热池保护
      ["normal-busy", entry(900, true)], // 冷池但忙，杀不得
    ]);
    const hot = pickHot(entries, 1);
    expect(hot).toEqual(new Set(["super-hot"]));
    expect(pickEvict(entries, null, hot)).toBeNull();
  });

  it("掉出热池的会话立即变得可驱逐（降级即进冷池规则）", () => {
    const entries = new Map<string, PoolEntryState>([
      ["super-new", sup(900)],
      ["super-old", sup(100)], // hotSize=1 时掉出排名，降级冷池
    ]);
    const hot = pickHot(entries, 1);
    expect(hot).toEqual(new Set(["super-new"]));
    expect(pickEvict(entries, null, hot)).toBe("super-old");
  });

  it("驱逐排序：普通会话先走，同级里最近没用过的先走", () => {
    const entries = new Map<string, PoolEntryState>([
      ["super-old", sup(100)],
      ["normal-older", entry(200)],
      ["normal-newer", entry(300)],
    ]);
    // hotSize=1：super-old 独占热池；冷池里普通会话按 LRU 驱逐
    const hot = pickHot(entries, 1);
    expect(pickEvict(entries, null, hot)).toBe("normal-older");
    // normal-older 被驱逐后，下一个还是冷池里最久未用的
    const rest = new Map([...entries].filter(([k]) => k !== "normal-older"));
    expect(pickEvict(rest, null, hot)).toBe("normal-newer");
  });

  it("冷池里优先驱逐普通会话，super 冷池成员殿后", () => {
    const entries = new Map<string, PoolEntryState>([
      ["super-hot", sup(500)],
      ["super-cold", sup(100)], // 掉出热池的 super，仍比普通会话晚驱逐
      ["normal", entry(50)],
    ]);
    const hot = pickHot(entries, 1);
    expect(hot).toEqual(new Set(["super-hot"]));
    expect(pickEvict(entries, null, hot)).toBe("normal");
  });

  it("全是热池/忙/当前时返回 null（允许暂时超员）", () => {
    const entries = new Map<string, PoolEntryState>([
      ["a", entry(100)],
      ["b", entry(200)],
    ]);
    expect(pickEvict(entries, null, pickHot(entries, 2))).toBeNull();
  });

  it("pickIdle：热池成员超时也不挂起（永不过期），冷池照常", () => {
    const entries = new Map<string, PoolEntryState>([
      ["hot", sup(0)],
      ["cold", entry(100)],
    ]);
    const hot = pickHot(entries, 2);
    expect(pickIdle(entries, null, 1_000_000, 5_000, new Set(), hot)).toEqual([]);
    const hot1 = pickHot(entries, 1);
    expect(pickIdle(entries, null, 1_000_000, 5_000, new Set(), hot1)).toEqual(["cold"]);
  });
});

describe("clampHotPoolSize（DSH-REQ-483）", () => {
  it("负数/非法回 0（关闭），正数夹到 ≤ poolSize", () => {
    expect(clampHotPoolSize(0, 10)).toBe(0);
    expect(clampHotPoolSize(-1, 10)).toBe(0);
    expect(clampHotPoolSize(Number.NaN, 10)).toBe(0);
    expect(clampHotPoolSize(3, 10)).toBe(3);
    expect(clampHotPoolSize(20, 10)).toBe(10);
    expect(clampHotPoolSize(3, 0)).toBe(0); // poolSize 非法（≤0）时热池直接关闭
  });
});
