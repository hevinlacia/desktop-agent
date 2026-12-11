import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvalDecideFailure,
  approvalEnqueueBody,
  candidateHubUrls,
  complianceErrorNote,
  decideApprovalQueue,
  enqueueApprovalQueue,
  fetchApprovalQueue,
  fetchRequirementBranchNames,
  fetchRequirementRoster,
  fetchSessionRequirements,
  setRequirementProductTester,
  isOnRealLan,
  withdrawApprovalQueue,
  normalizeReleaseAttachments,
  sessionRequirementIds,
  summarize,
  summarizeBranchRepos,
  summarizeBranchScope,
  summarizeComplianceBranch,
} from "./panel-client";
import type { ApprovalQueueItem } from "../shared/protocol";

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

// ---- 审批队列（DSH-REQ-480）----------------------------------------------

const HUB = "http://hub.test";
const EDGE = "https://edge.tail260d93.ts.net";

// 候选地址随本机网卡变化（真内网会多一个容器直连）：下面的断言依赖「恰好两个候选」，
// 所以把网卡固定成只有回环。上面 candidateHubUrls 的用例都显式传地址，不受影响。
beforeEach(() => {
  vi.spyOn(os, "networkInterfaces").mockReturnValue({
    lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function queued(over: Partial<ApprovalQueueItem> = {}): ApprovalQueueItem {
  return {
    id: "",
    source: { kind: "sibling-dialog", sessionFile: "/s/a.jsonl", sessionId: "a", dialogId: "ui-7-ab12cd34" },
    type: "permission",
    title: "高危命令确认：rm -rf dist",
    detail: "rm -rf dist",
    options: ["Allow once（仅本次允许）", "Deny（拒绝）"],
    agentAssessment: "需用户裁决",
    risk: "needs-user",
    status: "pending",
    createdAt: 1_796_000_000_000,
    expiresAt: 1_796_000_000_000 + 24 * 3_600_000,
    version: 1,
    ...over,
  };
}

const STORED: ApprovalQueueItem = {
  ...queued(),
  id: "apq-1796000000000-ab",
};

/** 断言用：结果必须是成功态（否则当场失败），顺便把联合类型收窄。 */
function mustOk<T extends { ok: boolean }>(res: T): Extract<T, { ok: true }> {
  if (!res.ok) throw new Error(`expected ok, got ${JSON.stringify(res)}`);
  return res as Extract<T, { ok: true }>;
}

function mustFail<T extends { ok: boolean }>(res: T): Extract<T, { ok: false }> {
  if (res.ok) throw new Error(`expected failure, got ${JSON.stringify(res)}`);
  return res as Extract<T, { ok: false }>;
}

/**
 * 记录每次 POST 的替身：按顺序回预设答复。
 * 契约取 main 的 `PostJson`（`(url, body, timeoutMs) → {status, text}`），
 * 预设答复仍用 payload 写、这里序列化成 text，调用点不必关心两种形态差异。
 */
function postStub(replies: Array<{ status: number; payload: unknown } | Error>) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const post = async (url: string, body: unknown) => {
    calls.push({ url, body });
    const next = replies[calls.length - 1] ?? new Error("多余的请求");
    if (next instanceof Error) throw next;
    return { status: next.status, text: JSON.stringify(next.payload) };
  };
  return { post, calls };
}

describe("approvalEnqueueBody（入队体只挑 hub 认识的字段）", () => {
  it("id/status/version/时间戳都不发；source 只带非空字段；缺省 24h 不带 ttlHours", () => {
    const body = approvalEnqueueBody(queued({ source: { kind: "sibling-dialog", sessionFile: "/s/a.jsonl", dialogId: "ui-7", groupPath: "  " } }));
    expect(Object.keys(body).sort()).toEqual(["agentAssessment", "detail", "options", "risk", "source", "title", "type"]);
    expect(body.source).toEqual({ kind: "sibling-dialog", sessionFile: "/s/a.jsonl", dialogId: "ui-7" });
    expect(body.type).toBe("permission");
  });

  it("有效期不是 24h 时折成整小时带上；空的 agentAssessment / 空白选项不带", () => {
    const item = queued({
      agentAssessment: "  ",
      options: ["允许", " ", "拒绝"],
      createdAt: 0,
      expiresAt: 6 * 3_600_000 + 1_000,
    });
    const body = approvalEnqueueBody(item);
    expect(body.ttlHours).toBe(6);
    expect("agentAssessment" in body).toBe(false);
    expect(body.options).toEqual(["允许", "拒绝"]);
  });

  it("超长字段裁到 hub 上限内，标题空白时兜底（hub 对超限 / 空标题整条 400）", () => {
    const body = approvalEnqueueBody(queued({ title: "x".repeat(500), detail: "y".repeat(30_000), options: Array.from({ length: 40 }, (_, i) => `选项${i}`) }));
    expect((body.title as string).length).toBe(300);
    expect((body.detail as string).length).toBe(20_000);
    expect((body.options as string[]).length).toBe(32);
    expect(approvalEnqueueBody(queued({ title: "   " })).title).toBe("(无标题)");
  });
});

describe("fetchApprovalQueue", () => {
  it("按状态拼查询串；显式候选不可达时回落域名入口；脏行跳过", async () => {
    const calls: string[] = [];
    const res = await fetchApprovalQueue({
      status: "decided",
      configUrl: HUB,
      fetchJson: async (url) => {
        calls.push(url);
        if (url.startsWith(HUB)) throw new Error("ECONNREFUSED");
        return { ok: true, items: [STORED, { junk: true }], count: 2 };
      },
    });
    expect(res.ok).toBe(true);
    expect(res.hubUrl).toBe(EDGE);
    expect(res.items).toEqual([STORED]);
    expect(calls[0]).toBe(`${HUB}/api/approval/queue?status=decided`);
  });

  it("不传状态时不带查询串（hub 缺省 pending）", async () => {
    let seen = "";
    await fetchApprovalQueue({ configUrl: HUB, fetchJson: async (url) => ((seen = url), { items: [] }) });
    expect(seen).toBe(`${HUB}/api/approval/queue`);
  });

  it("全部候选不可达时 ok:false 而不是抛异常", async () => {
    const res = await fetchApprovalQueue({ configUrl: HUB, fetchJson: async () => { throw new Error("boom"); } });
    expect(res.ok).toBe(false);
    expect(res.items).toEqual([]);
    expect(res.error).toContain("不可达");
  });
});

describe("approvalDecideFailure（hub 的 409/404 翻成人话）", () => {
  it("version-conflict 且仍是 pending：提示按最新内容重新裁决", () => {
    const res = approvalDecideFailure(409, {
      ok: false,
      errorCode: "cas-conflict",
      error: "version-conflict：审批项 apq-1 当前 version=3，请求携带 version=1",
      reason: "version-conflict",
      current: { ...STORED, version: 3 },
    });
    expect(res.reason).toBe("version-conflict");
    expect(res.current?.version).toBe(3);
    expect(res.error).toContain("当前第 3 版");
  });

  it("already-decided：说出已被谁裁决成什么；already-withdrawn：已撤回", () => {
    const decided = approvalDecideFailure(409, {
      reason: "already-decided",
      current: { ...STORED, status: "decided", choice: "Deny（拒绝）", decidedBy: "user", version: 2 },
    });
    expect(decided.error).toBe("这条已被裁决：Deny（拒绝）（user）");
    expect(approvalDecideFailure(409, { reason: "version-conflict", current: { ...STORED, status: "decided", choice: "A" } }).error).toBe("这条已被裁决：A");
    expect(approvalDecideFailure(409, { reason: "already-withdrawn", current: { ...STORED, status: "withdrawn", version: 2 } }).error).toContain("已被撤回");
  });

  it("404 / 其它非 2xx / 非 JSON 响应体", () => {
    expect(approvalDecideFailure(404, { error: "approval item not found: apq-9" }).error).toContain("没有这条待决项");
    expect(approvalDecideFailure(500, { error: "io error" }).error).toBe("HTTP 500：io error");
    expect(approvalDecideFailure(502, { error: "<html>bad gateway</html>" }).error).toBe("HTTP 502：<html>bad gateway</html>");
  });
});

describe("decideApprovalQueue", () => {
  it("带上读到的 version 与 decidedBy=user；备注空白不带", async () => {
    const { post, calls } = postStub([{ status: 200, payload: { ok: true, item: { ...STORED, status: "decided", choice: "同意", version: 2 } } }]);
    const res = await decideApprovalQueue({ id: STORED.id, choice: "同意", note: "  ", version: 1, configUrl: HUB, postJson: post });
    expect(mustOk(res).item.status).toBe("decided");
    expect(calls).toEqual([{ url: `${HUB}/api/approval/queue/${STORED.id}/decide`, body: { choice: "同意", decidedBy: "user", version: 1 } }]);
  });

  it("409 是 hub 的明确答复：不换入口重试，带回 current 与人话", async () => {
    const current = { ...STORED, status: "decided" as const, choice: "Deny（拒绝）", decidedBy: "user", version: 2 };
    const { post, calls } = postStub([{ status: 409, payload: { ok: false, error: "already-decided：…", reason: "already-decided", current } }]);
    const res = mustFail(await decideApprovalQueue({ id: STORED.id, choice: "同意", version: 1, configUrl: HUB, postJson: post }));
    expect(res.error).toContain("这条已被裁决：Deny（拒绝）（user）");
    expect(res.reason).toBe("already-decided");
    expect(res.current).toEqual(current);
    expect(calls).toHaveLength(1);
  });

  it("网络错误 / 5xx 才换下一个候选地址（同一次裁决在两个入口各发一遍）", async () => {
    for (const first of [new Error("ECONNREFUSED"), { status: 500, payload: { error: "io" } }]) {
      const { post, calls } = postStub([first, { status: 200, payload: { ok: true, item: STORED } }]);
      const res = mustOk(await decideApprovalQueue({ id: STORED.id, choice: "A", version: 1, configUrl: HUB, postJson: post }));
      expect(res.hubUrl).toBe(EDGE);
      expect(calls.map((c) => c.url.split("/api")[0])).toEqual([HUB, EDGE]);
    }
  });

  it("没带 version（或非法）直接判失败，不发请求——不猜一个值去撞乐观锁", async () => {
    for (const version of [undefined, 0, 1.5, Number.NaN]) {
      const { post, calls } = postStub([]);
      const res = mustFail(
        await decideApprovalQueue({ id: STORED.id, choice: "A", version: version as number, configUrl: HUB, postJson: post }),
      );
      expect(res.error).toContain("缺少待决项版本号");
      expect(calls).toHaveLength(0);
    }
    const { post, calls } = postStub([]);
    expect((await decideApprovalQueue({ id: " ", choice: "A", version: 1, configUrl: HUB, postJson: post })).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("2xx 但条目形状不认识：按失败处理并提示去核对，不诱导重复提交", async () => {
    const { post } = postStub([{ status: 200, payload: { ok: true, item: "garbage" } }]);
    expect(mustFail(await decideApprovalQueue({ id: STORED.id, choice: "A", version: 1, configUrl: HUB, postJson: post })).error).toContain(
      "不要重复提交",
    );
  });
});

describe("withdrawApprovalQueue", () => {
  it("成功：POST withdraw，reason 非空才带；回撤回后的条目", async () => {
    const { post, calls } = postStub([
      { status: 200, payload: { ok: true, item: { ...STORED, status: "withdrawn", version: 2 } } },
    ]);
    const res = await withdrawApprovalQueue({ id: STORED.id, reason: "发起会话内已取消", configUrl: HUB, postJson: post });
    expect(mustOk(res).item.status).toBe("withdrawn");
    expect(calls).toEqual([
      { url: `${HUB}/api/approval/queue/${STORED.id}/withdraw`, body: { reason: "发起会话内已取消" } },
    ]);

    const { post: post2, calls: calls2 } = postStub([{ status: 200, payload: { ok: true, item: { ...STORED, status: "withdrawn", version: 2 } } }]);
    await withdrawApprovalQueue({ id: STORED.id, reason: "  ", configUrl: HUB, postJson: post2 });
    expect(calls2[0]?.body).toEqual({});
  });

  it("空 id 直接判失败，不发请求", async () => {
    const { post, calls } = postStub([]);
    expect((await withdrawApprovalQueue({ id: "  ", configUrl: HUB, postJson: post })).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("非 pending（409 already-decided / already-withdrawn）与 404：hub 明确答复，不换入口重试", async () => {
    const decided = { ...STORED, status: "decided" as const, choice: "A", version: 2 };
    const { post } = postStub([{ status: 409, payload: { ok: false, reason: "already-decided", current: decided } }]);
    const res = mustFail(await withdrawApprovalQueue({ id: STORED.id, configUrl: HUB, postJson: post }));
    expect(res.error).toContain("这条已被裁决");
    expect(res.current).toEqual(decided);

    const { post: post2 } = postStub([{ status: 404, payload: { ok: false, error: "not found" } }]);
    expect(mustFail(await withdrawApprovalQueue({ id: "apq-x", configUrl: HUB, postJson: post2 })).error).toContain("没有这条待决项");
  });

  it("网络错误才换下一个候选地址", async () => {
    const { post, calls } = postStub([new Error("ECONNREFUSED"), { status: 200, payload: { ok: true, item: { ...STORED, status: "withdrawn", version: 2 } } }]);
    const res = mustOk(await withdrawApprovalQueue({ id: STORED.id, configUrl: HUB, postJson: post }));
    expect(res.hubUrl).toBe(EDGE);
    expect(calls.map((c) => c.url.split("/api")[0])).toEqual([HUB, EDGE]);
  });
});

describe("enqueueApprovalQueue", () => {
  it("成功：回 hub 生成的条目与 deduped 标记", async () => {
    const { post, calls } = postStub([{ status: 200, payload: { ok: true, item: STORED, deduped: true } }]);
    const res = await enqueueApprovalQueue({ item: queued(), configUrl: HUB, postJson: post });
    expect(res).toEqual({ ok: true, hubUrl: HUB, item: STORED, deduped: true });
    expect(calls[0]?.url).toBe(`${HUB}/api/approval/queue`);
    expect("id" in (calls[0]?.body as object)).toBe(false);
  });

  it("hub 校验拒绝（400）不重试，带回原因", async () => {
    const { post, calls } = postStub([{ status: 400, payload: { ok: false, error: "unsupported source.kind `status-advance`", httpStatus: 400 } }]);
    const res = await enqueueApprovalQueue({ item: queued(), configUrl: HUB, postJson: post });
    expect(res).toEqual({ ok: false, hubUrl: HUB, error: "HTTP 400：unsupported source.kind `status-advance`" });
    expect(calls).toHaveLength(1);
  });

  it("全部候选不可达：ok:false 带最后尝试的地址", async () => {
    const { post } = postStub([new Error("ECONNREFUSED"), new Error("timeout")]);
    const res = await enqueueApprovalQueue({ item: queued(), configUrl: HUB, postJson: post });
    expect(res.ok).toBe(false);
    expect(res.hubUrl).toBe(EDGE);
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

describe("fetchRequirementRoster（DSK-REQ-494）", () => {
  it("读 config 的 productRoster/testerRoster，过滤无邮箱条目", async () => {
    const seen: string[] = [];
    const roster = await fetchRequirementRoster({
      configUrl: "http://example.test",
      fetchJson: async (url) => {
        seen.push(url);
        return {
          productRoster: [
            { name: "张三", email: "zhang@test.com" },
            { name: "坏条目", email: "  " },
          ],
          testerRoster: [{ name: "李四", email: "li@test.com" }],
        };
      },
    });
    expect(seen[0]).toContain("/api/config");
    expect(roster.ok).toBe(true);
    expect(roster.productRoster).toEqual([{ name: "张三", email: "zhang@test.com" }]);
    expect(roster.testerRoster).toEqual([{ name: "李四", email: "li@test.com" }]);
  });

  it("未配置名单 = 空数组（不算错误）", async () => {
    const roster = await fetchRequirementRoster({
      configUrl: "http://example.test",
      fetchJson: async () => ({}),
    });
    expect(roster).toMatchObject({ ok: true, productRoster: [], testerRoster: [] });
  });
});

describe("setRequirementProductTester（DSK-REQ-494）", () => {
  it("PATCH /api/requirement 携带 reqId + expectProject + 变更字段", async () => {
    const realFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    try {
      const res = await setRequirementProductTester({
        reqId: "REQ-1",
        project: "WMS",
        product: "zhang@test.com",
        configUrl: "http://example.test",
      });
      expect(res.ok).toBe(true);
      const body = JSON.parse(String(calls[0]?.init?.body));
      expect(calls[0]?.url).toContain("/api/requirement");
      expect(String(calls[0]?.init?.method).toUpperCase()).toBe("PATCH");
      expect(body).toEqual({ reqId: "REQ-1", expectProject: "WMS", product: "zhang@test.com" });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("HTTP 非 2xx 返回 ok:false 与错误原文", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, _init?: RequestInit) => {
      void url;
      return new Response(JSON.stringify({ error: "nope" }), { status: 400 });
    }) as typeof fetch;
    try {
      const res = await setRequirementProductTester({
        reqId: "REQ-1",
        tester: "",
        configUrl: "http://example.test",
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("400");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
