import { describe, expect, it } from "vitest";
import {
  addGroup,
  closeSession,
  ensureGroups,
  filterSessions,
  groupRunState,
  historyPage,
  historySessions,
  HISTORY_PAGE_SIZE,
  labelForPath,
  openSession,
  pruneMissing,
  reorderOpenSession,
  rememberSessionGroup,
  rememberGroupLastSession,
  clearGroupLastSession,
  lastActiveSessionFor,
  removeGroup,
  clearSuperAgent,
  groupIdForSuperAgent,
  pinSuperAgentFirst,
  pruneSuperAgents,
  setSuperAgent,
  superAgentFor,
  resolveGroupForSession,
  SESSION_GROUP_MEMORY_MAX,
  renameGroup,
  setActiveGroup,
  type GroupState,
} from "./session-groups";

const base = (): GroupState => ({
  groups: [
    { id: "wms-1", path: "/home/u/Developer/company/云仓-WMS", label: "云仓-WMS" },
    { id: "tools-1", path: "/home/u/Developer/tools", label: "tools" },
  ],
  activeGroupId: "wms-1",
  openSessions: { "wms-1": ["/s/a.jsonl", "/s/b.jsonl"] },
});

describe("labelForPath", () => {
  it("取最后一段，忽略尾斜杠", () => {
    expect(labelForPath("/home/u/Developer/tools/")).toBe("tools");
    expect(labelForPath("/home/u")).toBe("u");
    expect(labelForPath("/")).toBe("/");
  });
});

describe("ensureGroups", () => {
  it("老配置（无分组）用 cwd 种一个分组并设为激活", () => {
    const state = ensureGroups({ groups: [], activeGroupId: null, openSessions: {} }, "/home/u");
    expect(state.groups).toHaveLength(1);
    expect(state.groups[0]!.path).toBe("/home/u");
    expect(state.activeGroupId).toBe(state.groups[0]!.id);
  });

  it("激活分组丢了就回落到第一个", () => {
    const state = ensureGroups({ ...base(), activeGroupId: "gone" }, "/home/u");
    expect(state.activeGroupId).toBe("wms-1");
  });
});

describe("addGroup", () => {
  it("新目录生成新分组并切过去", () => {
    const { state, group, existing } = addGroup(base(), "/home/u/Developer/tools/desktop-agent");
    expect(existing).toBe(false);
    expect(group.label).toBe("desktop-agent");
    expect(state.activeGroupId).toBe(group.id);
    expect(state.groups).toHaveLength(3);
  });

  it("目录已存在则复用，不重复建", () => {
    const { state, group, existing } = addGroup(base(), "/home/u/Developer/tools/");
    expect(existing).toBe(true);
    expect(group.id).toBe("tools-1");
    expect(state.groups).toHaveLength(2);
    expect(state.activeGroupId).toBe("tools-1");
  });
});

describe("removeGroup / setActiveGroup", () => {
  it("删当前分组后落到剩下的第一个，并清掉它的会话清单", () => {
    const next = removeGroup(base(), "wms-1");
    expect(next.groups.map((g) => g.id)).toEqual(["tools-1"]);
    expect(next.activeGroupId).toBe("tools-1");
    expect(next.openSessions["wms-1"]).toBeUndefined();
  });

  it("切到不存在的分组不生效", () => {
    const state = base();
    expect(setActiveGroup(state, "nope")).toBe(state);
  });
});

describe("openSession / closeSession", () => {
  it("新会话置顶追加", () => {
    const state = openSession(base(), "wms-1", "/s/c.jsonl");
    expect(state.openSessions["wms-1"]).toEqual(["/s/c.jsonl", "/s/a.jsonl", "/s/b.jsonl"]);
  });

  it("打开已打开的会话：顺序不变且返回原引用（openInApp 靠它跳过 persist）", () => {
    const state = base();
    expect(openSession(state, "wms-1", "/s/b.jsonl")).toBe(state);
  });

  it("关闭只从清单移除，不影响其它分组", () => {
    const state = closeSession(base(), "wms-1", "/s/a.jsonl");
    expect(state.openSessions["wms-1"]).toEqual(["/s/b.jsonl"]);
  });

  it("关闭不存在的会话是无操作", () => {
    const state = base();
    expect(closeSession(state, "wms-1", "/s/zzz.jsonl").openSessions["wms-1"]).toEqual([
      "/s/a.jsonl",
      "/s/b.jsonl",
    ]);
  });
});

describe("reorderOpenSession（DSK-REQ-493 手动拖动排序）", () => {
  it("before：把 A 移到 B 前面", () => {
    const state = reorderOpenSession(base(), "wms-1", "/s/b.jsonl", "/s/a.jsonl", "before");
    expect(state.openSessions["wms-1"]).toEqual(["/s/b.jsonl", "/s/a.jsonl"]);
  });

  it("after：从前往后移动时插入点自动修正（移除后重新定位）", () => {
    const state = reorderOpenSession(base(), "wms-1", "/s/a.jsonl", "/s/b.jsonl", "after");
    expect(state.openSessions["wms-1"]).toEqual(["/s/b.jsonl", "/s/a.jsonl"]);
  });

  it("长清单：中间移动不影响其他成员的相对顺序", () => {
    const st: GroupState = {
      ...base(),
      openSessions: { "wms-1": ["/s/a.jsonl", "/s/b.jsonl", "/s/c.jsonl", "/s/d.jsonl"] },
    };
    const state = reorderOpenSession(st, "wms-1", "/s/a.jsonl", "/s/d.jsonl", "before");
    expect(state.openSessions["wms-1"]).toEqual(["/s/b.jsonl", "/s/c.jsonl", "/s/a.jsonl", "/s/d.jsonl"]);
  });

  it("只动目标分组，其他分组清单不变", () => {
    const st: GroupState = {
      ...base(),
      openSessions: { "wms-1": ["/s/a.jsonl", "/s/b.jsonl"], "tools-1": ["/t/x.jsonl"] },
    };
    const state = reorderOpenSession(st, "wms-1", "/s/a.jsonl", "/s/b.jsonl", "after");
    expect(state.openSessions["tools-1"]).toEqual(["/t/x.jsonl"]);
  });

  it("from/to 相同、不在清单里：返回原引用（调用方靠它跳过 persist）", () => {
    const state = base();
    expect(reorderOpenSession(state, "wms-1", "/s/a.jsonl", "/s/a.jsonl", "before")).toBe(state);
    expect(reorderOpenSession(state, "wms-1", "/s/zzz.jsonl", "/s/a.jsonl")).toBe(state);
    expect(reorderOpenSession(state, "wms-1", "/s/a.jsonl", "/s/zzz.jsonl")).toBe(state);
    expect(reorderOpenSession(state, "no-such-group", "/s/a.jsonl", "/s/b.jsonl")).toBe(state);
  });

  it("数组里 super agent 的位置可被拖动（展示层 pinSuperAgentFirst 顶置不受影响）", () => {
    const st: GroupState = {
      ...base(),
      openSessions: { "wms-1": ["/s/super.jsonl", "/s/a.jsonl", "/s/b.jsonl"] },
    };
    // 用户把会话拖到 super 行下半沿：数组里排在 super 后面（= 普通会话第一），展示仍 super 在顶。
    const state = reorderOpenSession(st, "wms-1", "/s/b.jsonl", "/s/super.jsonl", "after");
    expect(state.openSessions["wms-1"]).toEqual(["/s/super.jsonl", "/s/b.jsonl", "/s/a.jsonl"]);
    expect(pinSuperAgentFirst(state.openSessions["wms-1"]!, "/s/super.jsonl")).toEqual([
      "/s/super.jsonl",
      "/s/b.jsonl",
      "/s/a.jsonl",
    ]);
  });
});

describe("pruneMissing", () => {
  it("文件没了的会话从清单剔除", () => {
    const state = pruneMissing(base(), "wms-1", (p) => p === "/s/a.jsonl");
    expect(state.openSessions["wms-1"]).toEqual(["/s/a.jsonl"]);
  });

  it("都在时返回原对象（不制造无谓重渲染）", () => {
    const state = base();
    expect(pruneMissing(state, "wms-1", () => true)).toBe(state);
  });
});

describe("renameGroup", () => {
  it("只改 label，id 与 path 不变（id 是 openSessions 的 key）", () => {
    const next = renameGroup(base(), "wms-1", "  云仓新名字  ");
    const hit = next.groups.find((g) => g.id === "wms-1");
    expect(hit?.label).toBe("云仓新名字");
    expect(hit?.path).toBe("/home/u/Developer/company/云仓-WMS");
    expect(next.openSessions).toEqual(base().openSessions);
  });

  it("空白 label 与同名重命名都不产生新状态", () => {
    const state = base();
    expect(renameGroup(state, "wms-1", "   ")).toBe(state);
    expect(renameGroup(state, "wms-1", "云仓-WMS")).toBe(state);
    expect(renameGroup(state, "不存在", "x")).toBe(state);
  });
});

describe("filterSessions", () => {
  const list = [
    { path: "/s/2026-11-27T02-34-10-457Z_aaa.jsonl", name: "修复登录超时", sessionId: "session-aaa" },
    { path: "/s/2026-11-27T03-00-00-000Z_bbb.jsonl", name: "REQ-344 搜索框", sessionId: "session-bbb" },
    { path: "/other/2026-11-26_ccc.jsonl", sessionId: "session-ccc" },
  ];

  it("空查询 / 纯空白原样返回同一数组", () => {
    expect(filterSessions(list, "")).toBe(list);
    expect(filterSessions(list, "  ")).toBe(list);
  });

  it("按 name 匹配，大小写不敏感", () => {
    expect(filterSessions(list, "搜索框")).toHaveLength(1);
    expect(filterSessions(list, "req-344")).toHaveLength(1);
  });

  it("按 sessionId 片段匹配", () => {
    expect(filterSessions(list, "ccc")).toHaveLength(1);
    expect(filterSessions(list, "SESSION-CCC")).toHaveLength(1);
  });

  it("无 name 时按文件名匹配", () => {
    expect(filterSessions(list, "2026-11-26")).toHaveLength(1);
  });

  it("无命中返回空数组；先 trim 再比", () => {
    expect(filterSessions(list, "不存在的东西")).toEqual([]);
    expect(filterSessions(list, " 搜索框 ")).toHaveLength(1);
  });
});

describe("historySessions", () => {
  it("排除已打开的，按最后活跃倒序", () => {
    const all = [
      { path: "/s/a.jsonl", modifiedMs: 100 },
      { path: "/s/b.jsonl", modifiedMs: 300 },
      { path: "/s/c.jsonl", modifiedMs: 200 },
      { path: "/s/d.jsonl", modifiedMs: 400 },
    ];
    const history = historySessions(all, ["/s/b.jsonl"]);
    expect(history.map((s) => s.path)).toEqual(["/s/d.jsonl", "/s/c.jsonl", "/s/a.jsonl"]);
  });

  it("cwdPrefix：只留该目录（含子目录）下的会话；cwd 缺失排除；目录尾斜杠归一（REQ-368）", () => {
    const all = [
      { path: "/s/wms1.jsonl", cwd: "/home/x/云仓/WMS", modifiedMs: 100 },
      { path: "/s/wms2.jsonl", cwd: "/home/x/云仓/WMS/backend/repo", modifiedMs: 200 },
      { path: "/s/wms3.jsonl", cwd: "/home/x/云仓/WMS-other", modifiedMs: 300 }, // 前缀碰巧但非子树
      { path: "/s/dev.jsonl", cwd: "/home/x/Developer", modifiedMs: 400 },
      { path: "/s/nocwd.jsonl", modifiedMs: 500 }, // cwd 缺失
    ];
    const history = historySessions(all, [], "/home/x/云仓/WMS/");
    expect(history.map((s) => s.path)).toEqual(["/s/wms2.jsonl", "/s/wms1.jsonl"]);
  });
});

describe("historyPage", () => {
  const many = Array.from({ length: 95 }, (_, i) => ({ path: `/s/${i}.jsonl`, modifiedMs: 1000 - i }));

  it("默认一页 30 条，并报告剩余", () => {
    const page = historyPage(many, HISTORY_PAGE_SIZE);
    expect(page.items).toHaveLength(30);
    expect(page.remaining).toBe(65);
    expect(page.shown).toBe(30);
  });

  it("点一次「加载更多」加一页（30 → 60 → 90）", () => {
    expect(historyPage(many, 60).items).toHaveLength(60);
    const third = historyPage(many, 90);
    expect(third.items).toHaveLength(90);
    expect(third.remaining).toBe(5);
  });

  it("不足一页时全部展示且没有剩余", () => {
    const page = historyPage(many.slice(0, 3), HISTORY_PAGE_SIZE);
    expect(page.items).toHaveLength(3);
    expect(page.remaining).toBe(0);
  });
});

describe("groupRunState（REQ-360 分组聚合状态）", () => {
  const st = (running: boolean, permission: boolean) => ({ running, permission });

  it("permission 短路：组内任一等待授权即返回 permission，即使还有 running", () => {
    const statuses = {
      "/s/a": st(false, false),
      "/s/b": st(true, false),
      "/s/c": st(false, true),
    };
    expect(groupRunState(["/s/a", "/s/b", "/s/c"], statuses)).toBe("permission");
  });

  it("仅运行中 → running", () => {
    expect(groupRunState(["/s/a", "/s/b"], { "/s/a": st(false, false), "/s/b": st(true, false) })).toBe("running");
  });

  it("全部停止/无状态 → null", () => {
    expect(groupRunState(["/s/a"], { "/s/a": st(false, false) })).toBeNull();
    expect(groupRunState(["/s/a"], {})).toBeNull();
    expect(groupRunState([], {})).toBeNull();
  });

  it("空组恒为 null（不会误显示）", () => {
    expect(groupRunState([], { "/s/a": st(true, true) })).toBeNull();
  });
});

describe("resolveGroupForSession（REQ-408）", () => {
  const groups = [
    { id: "tools", label: "tools", path: "/home/hevin/Developer/tools" },
    { id: "wms", label: "WMS", path: "/home/hevin/Developer/company/云仓/WMS" },
  ];
  const state = { groups, activeGroupId: "tools", openSessions: { tools: [] as string[], wms: [] as string[] } };

  it("已登记在某组 → 用它（即使 cwd 指向别的组）", () => {
    const st = { ...state, openSessions: { tools: [], wms: ["/s/a.jsonl"] } };
    // cwd 是 app 目录（tools 前缀），但已登记在 WMS
    expect(resolveGroupForSession(st, "/s/a.jsonl", "/home/hevin/Developer/tools/desktop-agent", {})?.id).toBe("wms");
  });

  it("没登记但记忆里有 → 按记忆回到原组", () => {
    expect(
      resolveGroupForSession(state, "/s/b.jsonl", "/home/hevin/Developer/tools/desktop-agent", { "/s/b.jsonl": "wms" })?.id,
    ).toBe("wms");
  });

  it("记忆指向已删除的分组时退回 cwd 匹配", () => {
    expect(
      resolveGroupForSession(state, "/s/c.jsonl", "/home/hevin/Developer/company/云仓/WMS/x", { "/s/c.jsonl": "gone" })?.id,
    ).toBe("wms");
  });

  it("既没登记也没记忆 → 按 cwd 前缀", () => {
    expect(resolveGroupForSession(state, "/s/d.jsonl", "/home/hevin/Developer/tools/x", {})?.id).toBe("tools");
  });

  it("都没有 → undefined", () => {
    expect(resolveGroupForSession(state, "/s/e.jsonl", "/tmp/elsewhere", {})).toBeUndefined();
  });
});

describe("rememberSessionGroup（REQ-408）", () => {
  it("写入并覆盖旧值", () => {
    const m1 = rememberSessionGroup(undefined, "/s/a.jsonl", "wms");
    expect(m1).toEqual({ "/s/a.jsonl": "wms" });
    const m2 = rememberSessionGroup(m1, "/s/a.jsonl", "tools");
    expect(m2["/s/a.jsonl"]).toBe("tools");
    expect(Object.keys(m2)).toHaveLength(1);
  });

  it("超过上限丢最早的", () => {
    let m: Record<string, string> = {};
    for (let i = 0; i < SESSION_GROUP_MEMORY_MAX + 5; i++) m = rememberSessionGroup(m, `/s/${i}.jsonl`, "wms");
    expect(Object.keys(m)).toHaveLength(SESSION_GROUP_MEMORY_MAX);
    expect(m["/s/0.jsonl"]).toBeUndefined();
    expect(m[`/s/${SESSION_GROUP_MEMORY_MAX + 4}.jsonl`]).toBe("wms");
  });
});

describe("super agent 映射（REQ-443）", () => {
  it("同组唯一：写入即覆盖，不产生第二条", () => {
    const m1 = setSuperAgent(undefined, "wms-1", "/s/super-a.jsonl");
    expect(superAgentFor(m1, "wms-1")).toBe("/s/super-a.jsonl");
    const m2 = setSuperAgent(m1, "wms-1", "/s/super-b.jsonl");
    expect(Object.keys(m2)).toEqual(["wms-1"]);
    expect(superAgentFor(m2, "wms-1")).toBe("/s/super-b.jsonl");
  });

  it("没有 super agent 时返回 null（分组头据此显示「+ Super」）", () => {
    expect(superAgentFor(undefined, "wms-1")).toBeNull();
    expect(superAgentFor({}, "wms-1")).toBeNull();
    expect(superAgentFor({ "wms-1": "  " }, "wms-1")).toBeNull();
    expect(superAgentFor({ "wms-1": "/s/a.jsonl" }, null)).toBeNull();
  });

  it("按会话路径反查分组（身份判定）", () => {
    const m = { "wms-1": "/s/a.jsonl", tools: "/s/b.jsonl" };
    expect(groupIdForSuperAgent(m, "/s/b.jsonl")).toBe("tools");
    expect(groupIdForSuperAgent(m, "/s/c.jsonl")).toBeNull();
    expect(groupIdForSuperAgent(m, null)).toBeNull();
  });

  it("super agent 顶到最前，其余顺序不变，且不改动原数组（REQ-459）", () => {
    const paths = ["/s/1.jsonl", "/s/2.jsonl", "/s/super.jsonl", "/s/3.jsonl"];
    expect(pinSuperAgentFirst(paths, "/s/super.jsonl")).toEqual([
      "/s/super.jsonl",
      "/s/1.jsonl",
      "/s/2.jsonl",
      "/s/3.jsonl",
    ]);
    // 原数组（= config.openSessions 的那份顺序）不动
    expect(paths).toEqual(["/s/1.jsonl", "/s/2.jsonl", "/s/super.jsonl", "/s/3.jsonl"]);
  });

  it("没有 super / 已在首位 / 不在列表里时原样返回", () => {
    const paths = ["/s/1.jsonl", "/s/2.jsonl"];
    expect(pinSuperAgentFirst(paths, null)).toEqual(paths);
    expect(pinSuperAgentFirst(["/s/super.jsonl", "/s/1.jsonl"], "/s/super.jsonl")).toEqual([
      "/s/super.jsonl",
      "/s/1.jsonl",
    ]);
    // 没打开（不在清单）不凭空插入
    expect(pinSuperAgentFirst(paths, "/s/super.jsonl")).toEqual(paths);
    expect(pinSuperAgentFirst([], "/s/super.jsonl")).toEqual([]);
  });

  it("清空单组映射，其他组不受影响", () => {
    const m = { "wms-1": "/s/a.jsonl", tools: "/s/b.jsonl" };
    expect(clearSuperAgent(m, "wms-1")).toEqual({ tools: "/s/b.jsonl" });
    // 本来就没有：引用不变（调用方据此跳过持久化）
    expect(clearSuperAgent(m, "nope")).toBe(m);
  });

  it("对账：分组已删 / 会话文件已消失的条目被清掉", () => {
    const m = { "wms-1": "/s/a.jsonl", tools: "/s/gone.jsonl", dead: "/s/x.jsonl" };
    const next = pruneSuperAgents(m, ["wms-1", "tools"], (p) => p === "/s/a.jsonl");
    expect(next).toEqual({ "wms-1": "/s/a.jsonl" });
    // 全部有效：引用不变，不触发无意义写盘
    const keep = { "wms-1": "/s/a.jsonl" };
    expect(pruneSuperAgents(keep, ["wms-1"], () => true)).toBe(keep);
    expect(pruneSuperAgents(undefined, [], () => true)).toEqual({});
  });
});

describe("分组上次激活会话（DSH-REQ-475）", () => {
  it("rememberGroupLastSession：覆盖写，undefined 入参当空表", () => {
    expect(rememberGroupLastSession(undefined, "wms", "/s/a.jsonl")).toEqual({ wms: "/s/a.jsonl" });
    const m = rememberGroupLastSession({ wms: "/s/a.jsonl" }, "wms", "/s/b.jsonl");
    expect(m).toEqual({ wms: "/s/b.jsonl" });
    // 其他组不受影响
    expect(rememberGroupLastSession({ wms: "/s/a.jsonl", tools: "/s/c.jsonl" }, "wms", "/s/b.jsonl")).toEqual({
      wms: "/s/b.jsonl",
      tools: "/s/c.jsonl",
    });
  });

  it("clearGroupLastSession：只清目标组，无键时引用不变", () => {
    const m = { wms: "/s/a.jsonl", tools: "/s/b.jsonl" };
    expect(clearGroupLastSession(m, "wms")).toEqual({ tools: "/s/b.jsonl" });
    expect(clearGroupLastSession(m, "nope")).toBe(m);
    expect(clearGroupLastSession(undefined, "wms")).toEqual({});
  });

  it("lastActiveSessionFor：记忆仍在打开清单里才返回", () => {
    const m = { wms: "/s/a.jsonl" };
    expect(lastActiveSessionFor(m, "wms", ["/s/b.jsonl", "/s/a.jsonl"])).toBe("/s/a.jsonl");
    // 记忆的会话已被关闭（不在清单）→ undefined，调用方回落清单第一条
    expect(lastActiveSessionFor(m, "wms", ["/s/b.jsonl"])).toBeUndefined();
    // 无记忆 / 无组 / 脏 map
    expect(lastActiveSessionFor(undefined, "wms", ["/s/a.jsonl"])).toBeUndefined();
    expect(lastActiveSessionFor(m, null, ["/s/a.jsonl"])).toBeUndefined();
    expect(lastActiveSessionFor(m, "tools", ["/s/a.jsonl"])).toBeUndefined();
  });
});
