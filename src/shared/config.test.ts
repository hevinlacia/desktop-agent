import { describe, expect, it } from "vitest";
import { defaultConfig, resolveConfig } from "./config";
import { normalizeAccelerator } from "./accelerator";

const HOME = "/home/someone";

describe("resolveConfig", () => {
  it("文件缺失或不是对象时给默认值", () => {
    expect(resolveConfig(null, HOME)).toEqual(defaultConfig(HOME));
    expect(resolveConfig("oops", HOME)).toEqual(defaultConfig(HOME));
  });

  it("groupLastSession（DSH-REQ-475）：合法映射保留，非法形状回空表，未知键仍丢弃", () => {
    expect(resolveConfig({ groupLastSession: { wms: "/s/a.jsonl" } }, HOME).groupLastSession).toEqual({
      wms: "/s/a.jsonl",
    });
    expect(resolveConfig({ groupLastSession: "junk" }, HOME).groupLastSession).toEqual({});
    // 白名单登记的意义：不登记这个字段会被 resolveConfig 整个丢掉，写盘后读回即丢
    expect(resolveConfig({ groupLastSession: { wms: 42 } }, HOME).groupLastSession).toEqual({});
  });

  it("旧版 Tauri 配置里的 piBinary / piArgs 被丢弃，其余字段沿用", () => {
    const cfg = resolveConfig({ cwd: "/tmp", piBinary: "/x/pi", piArgs: ["--model", "a"], fullWidth: 900 }, HOME);
    expect(cfg).toMatchObject({ cwd: "/tmp", fullWidth: 900 });
    expect(cfg).not.toHaveProperty("piBinary");
    expect(cfg).not.toHaveProperty("piArgs");
  });

  it("非法值回退默认值，布尔缺失时保持默认开启", () => {
    const cfg = resolveConfig(
      { cwd: "   ", toggleShortcut: 42, fullWidth: -1, fullHeight: Number.NaN, persistSession: "yes" },
      HOME,
    );
    expect(cfg).toEqual(defaultConfig(HOME));
  });

  it("toggleShortcut 清空 = 关闭全局快捷键，不能被回退成默认值", () => {
    expect(resolveConfig({ toggleShortcut: "" }, HOME).toggleShortcut).toBe("");
    expect(resolveConfig({ toggleShortcut: "  " }, HOME).toggleShortcut).toBe("");
    expect(resolveConfig({ toggleShortcut: " Super+Space " }, HOME).toggleShortcut).toBe("Super+Space");
    // 完全没写这个字段时才是默认值
    expect(resolveConfig({}, HOME).toggleShortcut).toBe(defaultConfig(HOME).toggleShortcut);
  });

  it("旧版 lastModel 字段被忽略（REQ-356：模型语义移交 pi settings，配置不再存模型）", () => {
    expect("lastModel" in resolveConfig({ lastModel: { provider: "p", id: "m" } }, HOME)).toBe(false);
    expect("lastModel" in defaultConfig(HOME)).toBe(false);
  });

  it("工作目录开头的 ~ 展开为家目录，其余路径原样保留", () => {
    expect(resolveConfig({ cwd: "~" }, HOME).cwd).toBe(HOME);
    expect(resolveConfig({ cwd: "~/Developer/tools" }, HOME).cwd).toBe(`${HOME}/Developer/tools`);
    expect(resolveConfig({ cwd: "/tmp/a~b" }, HOME).cwd).toBe("/tmp/a~b");
    expect(resolveConfig({ cwd: "~other/x" }, HOME).cwd).toBe("~other/x");
  });

  it("尺寸低于下限时回退", () => {
    const cfg = resolveConfig({ fullHeight: 50 }, HOME);
    expect(cfg.fullHeight).toBe(defaultConfig(HOME).fullHeight);
  });
});

describe("normalizeAccelerator", () => {
  it("旧配置的 KWin 写法 Meta 映射为 Electron 的 Super", () => {
    expect(normalizeAccelerator("Meta+Space")).toBe("Super+Space");
    expect(normalizeAccelerator(" meta + Shift + A ")).toBe("Super+Shift+A");
  });

  it("已是 Electron 写法时原样返回", () => {
    expect(normalizeAccelerator("CommandOrControl+Alt+A")).toBe("CommandOrControl+Alt+A");
  });
});

describe("会话常驻池配置（REQ-346）", () => {
  it("缺省时池大小=10、闲置挂起=10 分钟、热池名额=0（关闭）", () => {
    const cfg = resolveConfig(null, "/home/u");
    expect(cfg.sessionPoolSize).toBe(10);
    expect(cfg.sessionIdleSuspendMinutes).toBe(10);
    expect(cfg.sessionHotPoolSize).toBe(0);
  });

  it("合法值原样保留；非法/越界回默认或夹取", () => {
    const ok = resolveConfig({ sessionPoolSize: 20, sessionIdleSuspendMinutes: 30 }, "/home/u");
    expect(ok.sessionPoolSize).toBe(20);
    expect(ok.sessionIdleSuspendMinutes).toBe(30);

    const small = resolveConfig({ sessionPoolSize: 0 }, "/home/u");
    expect(small.sessionPoolSize).toBe(10); // 低于下限 → 默认 10（num 语义：越界用 fallback）

    const zero = resolveConfig({ sessionIdleSuspendMinutes: 0 }, "/home/u");
    expect(zero.sessionIdleSuspendMinutes).toBe(0); // 0 = 不挂起，合法

    const junk = resolveConfig({ sessionPoolSize: "很多", sessionIdleSuspendMinutes: -5 }, "/home/u");
    expect(junk.sessionPoolSize).toBe(10);
    expect(junk.sessionIdleSuspendMinutes).toBe(10);
  });

  it("热池名额（DSH-REQ-483）：0 = 关闭合法，越界回默认，负数回默认", () => {
    const ok = resolveConfig({ sessionHotPoolSize: 3 }, "/home/u");
    expect(ok.sessionHotPoolSize).toBe(3);

    const zero = resolveConfig({ sessionHotPoolSize: 0 }, "/home/u");
    expect(zero.sessionHotPoolSize).toBe(0); // 0 = 关闭，合法

    const junk = resolveConfig({ sessionHotPoolSize: -1 }, "/home/u");
    expect(junk.sessionHotPoolSize).toBe(0); // 负数越界 → 默认 0
  });
});

describe("super agent 运行参数（REQ-443 P2）", () => {
  it("缺省：巡检关闭、30 分钟、并发 3", () => {
    const cfg = resolveConfig({}, "/home/u");
    expect(cfg.superAgent).toEqual({ patrolEnabled: false, patrolIntervalMinutes: 30, maxConcurrent: 3 });
    expect(cfg.superAgents).toEqual({});
  });

  it("越界/脏值逐项回退默认（不改写用户值）", () => {
    const cfg = resolveConfig(
      { superAgent: { patrolEnabled: true, patrolIntervalMinutes: 1, maxConcurrent: 99 } },
      "/home/u",
    );
    expect(cfg.superAgent.patrolEnabled).toBe(true);
    expect(cfg.superAgent.patrolIntervalMinutes).toBe(30); // 越界（<5）→ 回默认 30
    expect(cfg.superAgent.maxConcurrent).toBe(3); // 越界（>8）→ 回默认 3
    const ok = resolveConfig({ superAgent: { patrolIntervalMinutes: 5, maxConcurrent: 0 } }, "/home/u");
    expect(ok.superAgent.patrolIntervalMinutes).toBe(5);
    expect(ok.superAgent.maxConcurrent).toBe(0);
    const junk = resolveConfig({ superAgent: "开" }, "/home/u");
    expect(junk.superAgent.patrolEnabled).toBe(false);
    expect(junk.superAgent.maxConcurrent).toBe(3);
  });

  it("superAgents 只收 string→非空字符串（失效映射由应用侧对账清）", () => {
    const cfg = resolveConfig({ superAgents: { a: "/s/a.jsonl", b: "", c: 5 } }, "/home/u");
    expect(cfg.superAgents).toEqual({ a: "/s/a.jsonl" });
  });
});

describe("飞书桥配置（DSK-REQ-504）", () => {
  it("缺省：关闭、白名单空、映射空（安全默认：不配 = 不启用不响应）", () => {
    const cfg = resolveConfig(null, "/home/u");
    expect(cfg.feishu).toEqual({ enabled: false, allowedOpenIds: [], allowedChatIds: [], chatSessions: {} });
  });

  it("白名单只留非空字符串且去首尾空白；映射只留 string→非空字符串", () => {
    const cfg = resolveConfig(
      {
        feishu: {
          enabled: true,
          allowedOpenIds: ["ou_xxx", "  ", 42, " ou_yyy "],
          allowedChatIds: ["oc_1", ""],
          chatSessions: { oc_1: "/s/a.jsonl", bad: "", num: 7 },
          cwd: "~/work",
        },
      },
      "/home/u",
    );
    expect(cfg.feishu.enabled).toBe(true);
    expect(cfg.feishu.allowedOpenIds).toEqual(["ou_xxx", "ou_yyy"]);
    expect(cfg.feishu.allowedChatIds).toEqual(["oc_1"]);
    expect(cfg.feishu.chatSessions).toEqual({ oc_1: "/s/a.jsonl" });
    expect(cfg.feishu.cwd).toBe("/home/u/work");
  });

  it("feishu 节不是对象或 cwd 为空时逐项回默认", () => {
    expect(resolveConfig({ feishu: "开" }, "/home/u").feishu.enabled).toBe(false);
    expect(resolveConfig({ feishu: { cwd: "   " } }, "/home/u").feishu.cwd).toBeUndefined();
  });

  it("targetGroupId（P2 路由编排者）：合法保留，空/缺失回 undefined", () => {
    expect(resolveConfig({ feishu: { targetGroupId: "developer-mxk6qoo3" } }, "/home/u").feishu.targetGroupId).toBe(
      "developer-mxk6qoo3",
    );
    expect(resolveConfig({ feishu: { targetGroupId: "  " } }, "/home/u").feishu.targetGroupId).toBeUndefined();
    expect(resolveConfig({}, "/home/u").feishu.targetGroupId).toBeUndefined();
  });

  it("senderNames（P2 发送者名）：只留 string→非空字符串", () => {
    const cfg = resolveConfig(
      { feishu: { senderNames: { ou_a: "杨海文", bad: "", n: 5 } } },
      "/home/u",
    );
    expect(cfg.feishu.senderNames).toEqual({ ou_a: "杨海文" });
    expect(resolveConfig({}, "/home/u").feishu.senderNames).toEqual({});
  });
});
