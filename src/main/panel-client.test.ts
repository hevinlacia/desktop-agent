import { describe, expect, it } from "vitest";
import {
  candidateHubUrls,
  complianceErrorNote,
  fetchRequirementBranchNames,
  fetchSessionRequirements,
  isOnRealLan,
  normalizeReleaseAttachments,
  sessionRequirementIds,
  summarize,
  summarizeBranchRepos,
  summarizeBranchScope,
  summarizeComplianceBranch,
} from "./panel-client";

describe("isOnRealLan 真假内网判定", () => {
  it("物理在公司网段才算真内网；tailscale 100.x / 家庭网段都是假内网", () => {
    expect(isOnRealLan(["192.168.6.77"])).toBe(true);
    expect(isOnRealLan(["100.115.31.85"])).toBe(false);
    expect(isOnRealLan(["192.168.1.23"])).toBe(false);
    expect(isOnRealLan(["192.168.61.9"])).toBe(false);
    expect(isOnRealLan(["100.64.0.1", "192.168.1.23"])).toBe(false);
    expect(isOnRealLan([])).toBe(false);
  });
});

describe("candidateHubUrls", () => {
  it("假内网（无 192.168.6.x 接口）：显式配置 + edge 域名，不含容器直连", () => {
    expect(candidateHubUrls("http://example.test/", {}, ["100.115.31.85", "192.168.1.23"])).toEqual([
      "http://example.test",
      "https://edge.tail260d93.ts.net",
    ]);
  });

  it("真内网：域名之后追加容器直连", () => {
    expect(candidateHubUrls("", {}, ["192.168.6.77"])).toEqual([
      "https://edge.tail260d93.ts.net",
      "http://192.168.6.133:8788",
    ]);
  });

  it("配置为空时用 env", () => {
    expect(candidateHubUrls("", { AGENT_PANEL_URL: "http://env.test" }, [])[0]).toBe("http://env.test");
  });

  it("配置与 env 都空且假内网时只剩域名入口", () => {
    expect(candidateHubUrls("  ", {}, [])).toEqual(["https://edge.tail260d93.ts.net"]);
  });

  it("去重：配置与内置候选相同时不重复", () => {
    expect(candidateHubUrls("https://edge.tail260d93.ts.net/", {}, [])).toEqual([
      "https://edge.tail260d93.ts.net",
    ]);
    expect(candidateHubUrls("http://192.168.6.133:8788", {}, ["192.168.6.77"])).toEqual([
      "http://192.168.6.133:8788",
      "https://edge.tail260d93.ts.net",
    ]);
  });
});

describe("sessionRequirementIds", () => {
  it("主需求在前，其余去重", () => {
    expect(
      sessionRequirementIds({ primaryReqId: "REQ-339", reqIds: ["REQ-338", "REQ-339"] }),
    ).toEqual(["REQ-339", "REQ-338"]);
  });

  it("没有绑定返回空数组", () => {
    expect(sessionRequirementIds({})).toEqual([]);
    expect(sessionRequirementIds(null)).toEqual([]);
  });
});

describe("summarize", () => {
  it("抽出展示字段，主需求排最前，其余按更新时间降序", () => {
    const list = summarize("REQ-1", [
      { requirement: { id: "REQ-2", title: "旧", status: "已合并", updatedAt: 1 } },
      { requirement: { id: "REQ-1", title: "主", status: "待审查", project: "desktop-agent", updatedAt: 5 } },
      { requirement: { id: "REQ-3", title: "新", status: "修复中", updatedAt: 9 } },
    ]);
    expect(list.map((r) => r.id)).toEqual(["REQ-1", "REQ-3", "REQ-2"]);
    expect(list[0]).toMatchObject({ title: "主", status: "待审查", project: "desktop-agent" });
  });

  it("脏数据被忽略（缺 id / 非对象）", () => {
    expect(summarize(undefined, [{}, { requirement: null }, { requirement: { title: "x" } }])).toEqual([]);
  });
});

describe("fetchSessionRequirements", () => {
  it("显式候选失败会回落域名入口", async () => {
    const calls: string[] = [];
    const bundle = await fetchSessionRequirements({
      sessionId: "s1",
      configUrl: "http://example.test",
      fetchJson: async (url) => {
        calls.push(url);
        if (url.includes("example.test")) throw new Error("ECONNREFUSED");
        if (url.includes("by-session")) return { primaryReqId: "REQ-1", reqIds: [] };
        return { requirement: { id: "REQ-1", title: "t", status: "开发中" } };
      },
    });
    expect(bundle.ok).toBe(true);
    expect(bundle.hubUrl).toBe("https://edge.tail260d93.ts.net");
    expect(bundle.requirements.map((r) => r.id)).toEqual(["REQ-1"]);
    expect(calls.some((u) => u.includes("example.test"))).toBe(true);
  });

  it("没有会话时直接返回可展示错误，不请求", async () => {
    let called = 0;
    const bundle = await fetchSessionRequirements({
      sessionId: null,
      configUrl: "",
      fetchJson: async () => {
        called++;
        return {};
      },
    });
    expect(bundle.ok).toBe(false);
    expect(bundle.error).toContain("会话");
    expect(called).toBe(0);
  });

  it("全部候选不可达时返回 ok:false 而不是抛异常", async () => {
    const bundle = await fetchSessionRequirements({
      sessionId: "s1",
      configUrl: "",
      fetchJson: async () => {
        throw new Error("boom");
      },
    });
    expect(bundle.ok).toBe(false);
    expect(bundle.error).toContain("不可达");
    expect(bundle.requirements).toEqual([]);
  });

  it("会话没有绑定需求时 ok:true + 空列表", async () => {
    const bundle = await fetchSessionRequirements({
      sessionId: "s1",
      configUrl: "http://hub.test",
      fetchJson: async () => ({ ok: true, reqIds: [] }),
    });
    expect(bundle).toMatchObject({ ok: true, hubUrl: "http://hub.test", requirements: [] });
  });
});

describe("normalizeReleaseAttachments（REQ-467：hub 行是对象，主字段 filename）", () => {
  const hubRow = {
    extension: "json",
    filename: "test-cases.json",
    mtime: 1796619125358,
    path: "/srv/agent-panel/data/requirements/x/attachments/test-cases.json",
    relativePath: "attachments/test-cases.json",
    sample: "{...}",
    size: 8169,
    summary: [],
  };

  it("按 hub 契约取 filename，带出扩展名/大小/时间/SQL 统计", () => {
    expect(normalizeReleaseAttachments([hubRow])).toEqual([
      { filename: "test-cases.json", extension: "json", size: 8169, mtime: 1796619125358, summary: [] },
    ]);
    expect(
      normalizeReleaseAttachments([{ ...hubRow, filename: "upd.sql", extension: "sql", summary: ["3 UPDATE", "1 INSERT"] }]),
    ).toEqual([{ filename: "upd.sql", extension: "sql", size: 8169, mtime: 1796619125358, summary: ["3 UPDATE", "1 INSERT"] }]);
  });

  it("旧字段 name 兜底、字符串行兼容；缺名脏行丢弃；非数组返回空", () => {
    expect(normalizeReleaseAttachments([{ name: "legacy.txt" }])).toEqual([
      { filename: "legacy.txt", extension: "", size: null, mtime: null, summary: [] },
    ]);
    expect(normalizeReleaseAttachments(["plain-name.sql"])).toEqual([
      { filename: "plain-name.sql", extension: "", size: null, mtime: null, summary: [] },
    ]);
    expect(normalizeReleaseAttachments([{ extension: "sql" }, 42, null])).toEqual([]);
    expect(normalizeReleaseAttachments(undefined)).toEqual([]);
    expect(normalizeReleaseAttachments("nope")).toEqual([]);
  });
});

describe("summarizeBranchScope 需求分支提取（DSH-REQ-482）", () => {
  it("多仓分支去重升序；脏行丢弃；非登记结构返回空数组（= 未登记）", () => {
    const payload = {
      ok: true,
      round: 1,
      scope: {
        repos: [
          { repoName: "a", branches: ["hevin.yang/feature/X", "hevin.yang/fix/A"] },
          { repoName: "b", branches: ["hevin.yang/fix/A", "  ", 42, null] },
        ],
      },
    };
    expect(summarizeBranchScope(payload)).toEqual(["hevin.yang/feature/X", "hevin.yang/fix/A"]);
    expect(summarizeBranchScope({ scope: { repos: [] } })).toEqual([]);
    expect(summarizeBranchScope({})).toEqual([]);
    expect(summarizeBranchScope(null)).toEqual([]);
    expect(summarizeBranchScope("nope")).toEqual([]);
  });
});

describe("summarizeComplianceBranch 规范分支名提取（DSH-REQ-482）", () => {
  it("branchName 原样透出；空/缺失给规则未配置提示", () => {
    expect(summarizeComplianceBranch({ branchName: "feature/1349119-xxx" })).toEqual({
      name: "feature/1349119-xxx",
    });
    expect(summarizeComplianceBranch({ branchName: null })).toEqual({
      name: null,
      note: "命名规则未配置（adapter complianceBranch）",
    });
    expect(summarizeComplianceBranch({})).toEqual({
      name: null,
      note: "命名规则未配置（adapter complianceBranch）",
    });
    expect(summarizeComplianceBranch("nope")).toEqual({ name: null, note: "响应格式异常" });
  });

  it("complianceErrorNote 从 hub 错误响应提取人话原因", () => {
    expect(complianceErrorNote('{"error":"需求尚未绑定 ONES 且未传入 ones 文本"}')).toBe(
      "需求尚未绑定 ONES 且未传入 ones 文本",
    );
    expect(complianceErrorNote("plain gateway error")).toBe("plain gateway error");
  });
});

describe("fetchRequirementBranchNames（DSH-REQ-482）", () => {
  const base = { reqId: "WMS-REQ-435-x", configUrl: "http://hub.test" };
  const regPayload = {
    scope: {
      repos: [
        { repoName: "yl-cwhsea-wms-log-api", role: "后端", branches: ["hevin.yang/feature/WMS-REQ-435-x"] },
        { repoName: "yl-cwhsea-wms-web", role: "前端", branches: ["hevin.yang/feature/WMS-REQ-435-x"] },
      ],
    },
  };

  it("两端点都成功：返回登记分支唯一值 + 规范分支名", async () => {
    const res = await fetchRequirementBranchNames({
      ...base,
      fetchJson: async (url) => {
        expect(url).toContain("/api/requirement/branch-registration?reqId=WMS-REQ-435-x&round=1");
        return regPayload;
      },
      postJson: async (url, body) => {
        expect(url).toContain("/api/requirement/compliance-branch/preview");
        expect(body).toEqual({ reqId: "WMS-REQ-435-x" });
        return { status: 200, text: JSON.stringify({ branchName: "feature/1348467-xxx" }) };
      },
    });
    expect(res).toEqual({
      ok: true,
      hubUrl: "http://hub.test",
      reqId: "WMS-REQ-435-x",
      reqBranches: ["hevin.yang/feature/WMS-REQ-435-x"],
      repos: [
        { repoName: "yl-cwhsea-wms-log-api", role: "后端" },
        { repoName: "yl-cwhsea-wms-web", role: "前端" },
      ],
      complianceBranch: "feature/1348467-xxx",
      complianceNote: undefined,
      error: undefined,
    });
  });

  it("未绑 ONES（400）不拖累需求分支：规范侧给原因置灰，需求分支照常", async () => {
    const res = await fetchRequirementBranchNames({
      ...base,
      fetchJson: async () => regPayload,
      postJson: async () => ({
        status: 400,
        text: JSON.stringify({ error: "需求尚未绑定 ONES 且未传入 ones 文本" }),
      }),
    });
    expect(res.ok).toBe(true);
    expect(res.reqBranches).toEqual(["hevin.yang/feature/WMS-REQ-435-x"]);
    expect(res.repos).toHaveLength(2);
    expect(res.complianceBranch).toBeNull();
    expect(res.complianceNote).toBe("需求尚未绑定 ONES 且未传入 ones 文本");
  });

  it("需求分支未登记（空 repos）是有效结果，不触发换候选重试", async () => {
    const res = await fetchRequirementBranchNames({
      ...base,
      fetchJson: async () => ({ scope: { repos: [] } }),
      postJson: async () => ({ status: 200, text: JSON.stringify({ branchName: "feature/1-a" }) }),
    });
    expect(res.ok).toBe(true);
    expect(res.reqBranches).toEqual([]);
    expect(res.repos).toEqual([]);
    expect(res.complianceBranch).toBe("feature/1-a");
  });

  it("第一候选网络失败换下一个；确定性答复（400）不重试", async () => {
    const hub2 = "https://edge.tail260d93.ts.net";
    const urls: string[] = [];
    const res = await fetchRequirementBranchNames({
      ...base,
      fetchJson: async (url) => {
        urls.push(url);
        if (url.startsWith("http://hub.test")) throw new Error("boom");
        return regPayload;
      },
      postJson: async (url) => {
        urls.push(url);
        if (url.startsWith("http://hub.test")) throw new Error("boom");
        return { status: 400, text: '{"error":"未绑 ONES"}' };
      },
    });
    expect(res.ok).toBe(true);
    expect(res.reqBranches).toEqual(["hevin.yang/feature/WMS-REQ-435-x"]);
    expect(res.complianceNote).toBe("未绑 ONES");
    // GET 各试了两个候选；POST 只在第一候选打了一次（网络错误会重试，400 不重试）
    expect(urls.filter((u) => u.includes("branch-registration")).length).toBe(2);
    expect(urls.filter((u) => u.includes("compliance-branch/preview")).length).toBe(2);
    void hub2;
  });

  it("hub 完全不可达：ok=false + 最后一次错误", async () => {
    const res = await fetchRequirementBranchNames({
      ...base,
      timeoutMs: 10,
      fetchJson: async () => {
        throw new Error("down");
      },
      postJson: async () => {
        throw new Error("down");
      },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("down");
    expect(res.reqBranches).toEqual([]);
    expect(res.complianceBranch).toBeNull();
  });
});

describe("summarizeBranchRepos 涉及仓库提取（DSH-REQ-484）", () => {
  it("按 repoName 去重保留首个 role；脏行丢弃；非登记结构返回空", () => {
    const payload = {
      scope: {
        repos: [
          { repoName: "a", role: "后端", branches: ["x"] },
          { repoName: "a", role: "前端" },
          { repoName: "  b  ", role: "  " },
          { repoName: "" },
          42,
          { branches: ["no-name"] },
        ],
      },
    };
    expect(summarizeBranchRepos(payload)).toEqual([{ repoName: "a", role: "后端" }, { repoName: "b" }]);
    expect(summarizeBranchRepos({ scope: { repos: [] } })).toEqual([]);
    expect(summarizeBranchRepos({})).toEqual([]);
    expect(summarizeBranchRepos(null)).toEqual([]);
  });
});
