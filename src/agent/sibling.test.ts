import { describe, expect, it } from "vitest";
import {
  ageLabel,
  clampTailLimit,
  clipText,
  describeSiblingRow,
  matchSiblingRef,
  normalizeId,
  patrolDue,
  isWithinGroup,
  orderSiblingRows,
  renderSiblingRows,
  SIBLING_TAIL_DEFAULT,
  SIBLING_TAIL_MAX,
  SIBLING_TEXT_MAX,
  tailSlice,
  type SiblingRow,
} from "./sibling";

const row = (over: Partial<SiblingRow> = {}): SiblingRow => ({
  path: "/s/20261203_abc.jsonl",
  sessionId: "01a23bbb-5576-7739-9726-aa4e7f23b62a",
  name: "修 WMS 出库单",
  cwd: "/home/u/Developer/wms",
  modifiedMs: 1_000_000,
  messageCount: 12,
  running: false,
  pendingKind: null,
  ...over,
});

describe("clipText / clampTailLimit（REQ-443 token 预算）", () => {
  it("短文本原样（折叠空白）", () => {
    expect(clipText("  a\n b  ")).toBe("a b");
  });

  it("超长保留尾部并加省略号", () => {
    const long = "x".repeat(SIBLING_TEXT_MAX + 50);
    const out = clipText(long);
    expect(out.startsWith("…")).toBe(true);
    expect(out.length).toBe(SIBLING_TEXT_MAX + 1);
    expect(out.endsWith("x")).toBe(true);
  });

  it("limit 夹取：非法回默认，超上限夹到 40", () => {
    expect(clampTailLimit(undefined)).toBe(SIBLING_TAIL_DEFAULT);
    expect(clampTailLimit(0)).toBe(SIBLING_TAIL_DEFAULT);
    expect(clampTailLimit(3)).toBe(3);
    expect(clampTailLimit(999)).toBe(SIBLING_TAIL_MAX);
  });
});

describe("tailSlice", () => {
  it("从尾部取一页，标明还能不能往前读", () => {
    const items = [1, 2, 3, 4, 5];
    expect(tailSlice(items, 2)).toEqual({ items: [4, 5], hasMore: true });
    expect(tailSlice(items, 10)).toEqual({ items, hasMore: false });
    expect(tailSlice(items, 2, 2)).toEqual({ items: [2, 3], hasMore: true });
    expect(tailSlice([], 5)).toEqual({ items: [], hasMore: false });
  });
});

describe("matchSiblingRef", () => {
  const rows = [
    row(),
    row({ path: "/s/b.jsonl", sessionId: "99999999-1111-2222-3333-444444444444", name: "跑回归" }),
    row({ path: "/s/c.jsonl", sessionId: "abcdef01-0000-0000-0000-000000000000", name: "回归修复" }),
    // 与前一个 id 共享前缀：用来验证「前缀命中多条 → 报候选而不是瞎猜」
    row({ path: "/s/d.jsonl", sessionId: "01a23bbc-0000-0000-0000-000000000000", name: "巡检" }),
  ];

  it("完整路径优先命中", () => {
    expect(matchSiblingRef("/s/b.jsonl", rows)).toMatchObject({ ok: true });
  });

  it("sessionId 前缀唯一 → 命中；多条 → 报候选", () => {
    const one = matchSiblingRef("01a23bbb", rows);
    expect(one.ok && one.row.sessionId).toBe("01a23bbb-5576-7739-9726-aa4e7f23b62a");
    expect(normalizeId("session-01a23bbb")).toBe("01a23bbb");
    const many = matchSiblingRef("01a23bb", rows);
    expect(many.ok).toBe(false);
    expect(many.ok === false && many.candidates).toHaveLength(2);
    // 唯一前缀（只剩一个命中）照常解析
    expect(matchSiblingRef("9999", rows)).toMatchObject({ ok: true });
  });

  it("名字：精确优先，再唯一子串；多条不瞎猜", () => {
    expect(matchSiblingRef("跑回归", rows)).toMatchObject({ ok: true });
    expect(matchSiblingRef("跑回", rows)).toMatchObject({ ok: true });
    const amb = matchSiblingRef("回归", rows);
    expect(amb.ok).toBe(false);
    expect(amb.ok === false && amb.candidates).toHaveLength(2);
  });

  it("空 ref / 找不到 → 明确报错", () => {
    expect(matchSiblingRef("   ", rows).ok).toBe(false);
    const miss = matchSiblingRef("不存在的会话", rows);
    expect(miss.ok).toBe(false);
    expect(miss.ok === false && miss.error).toContain("没找到会话");
  });
});

describe("patrolDue（定时巡检到点判断）", () => {
  const MIN = 60_000;
  it("从没巡检过视为到点", () => {
    expect(patrolDue(0, Date.now(), 30 * MIN)).toBe(true);
  });
  it("没到间隔不巡检；到了就巡检", () => {
    const now = 10_000_000;
    expect(patrolDue(now - 29 * MIN, now, 30 * MIN)).toBe(false);
    expect(patrolDue(now - 30 * MIN, now, 30 * MIN)).toBe(true);
  });
  it("间隔非法（<=0）永不巡检", () => {
    expect(patrolDue(0, Date.now(), 0)).toBe(false);
    expect(patrolDue(0, Date.now(), -1)).toBe(false);
  });
});

describe("isWithinGroup（super agent 新建会话的目录边界）", () => {
  it("分组目录本身与子目录放行", () => {
    expect(isWithinGroup("/home/u/tools", "/home/u/tools")).toBe(true);
    expect(isWithinGroup("/home/u/tools/", "/home/u/tools/sub/dir/")).toBe(true);
  });

  it("兄弟目录 / 上级 / 前缀相似目录一律拒绝", () => {
    expect(isWithinGroup("/home/u/tools", "/home/u/tools-other")).toBe(false);
    expect(isWithinGroup("/home/u/tools", "/home/u")).toBe(false);
    expect(isWithinGroup("/home/u/tools", "/etc")).toBe(false);
    expect(isWithinGroup("", "/home/u")).toBe(false);
  });
});

describe("行排序与渲染", () => {
  it("卡住的排最前：等回答 > 等授权 > 运行中 > 空闲", () => {
    const rows = [
      row({ path: "/s/idle", modifiedMs: 9_000 }),
      row({ path: "/s/run", running: true, modifiedMs: 8_000 }),
      row({ path: "/s/perm", pendingKind: "permission", modifiedMs: 7_000 }),
      row({ path: "/s/q", pendingKind: "question", modifiedMs: 1_000 }),
    ];
    expect(orderSiblingRows(rows).map((r) => r.path)).toEqual(["/s/q", "/s/perm", "/s/run", "/s/idle"]);
    // 排除当前会话
    expect(orderSiblingRows(rows, "/s/q").map((r) => r.path)).toEqual(["/s/perm", "/s/run", "/s/idle"]);
  });

  it("渲染带状态与相对时间，超上限告知剩余条数", () => {
    const now = 1_000_000 + 5 * 60_000;
    const text = describeSiblingRow(row({ pendingKind: "permission" }), now);
    expect(text).toContain("等授权");
    expect(text).toContain("最近活跃 5 分钟前");
    expect(text).toContain("id=01a23bbb");
    expect(renderSiblingRows([], now)).toContain("没有其它会话");
    const many = Array.from({ length: 4 }, (_, i) => row({ path: `/s/${i}.jsonl` }));
    expect(renderSiblingRows(many, now, 2)).toContain("还有 2 个会话未列出");
  });

  it("ageLabel 粗粒度", () => {
    const now = 1_000_000_000;
    expect(ageLabel(now - 20_000, now)).toBe("刚刚");
    expect(ageLabel(now - 3 * 3600_000, now)).toBe("3 小时前");
    expect(ageLabel(now - 2 * 86_400_000, now)).toBe("2 天前");
    expect(ageLabel(0, now)).toBe("未知");
  });
});
