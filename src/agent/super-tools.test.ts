import { describe, expect, it } from "vitest";
import { createSuperAgentTools, type PendingDialogView, type SiblingApi } from "./super-tools";
import type { SiblingRow } from "./sibling";
import { ALLOW_ONCE_LABEL, ALLOW_SESSION_LABEL, DENY_LABEL } from "./approval-policy";

const ROW: SiblingRow = {
  path: "/tmp/sessions/worker.jsonl",
  sessionId: "0123456789abcdef",
  name: "修 REQ-1",
  cwd: "/home/u/proj",
  modifiedMs: Date.now(),
  messageCount: 3,
  running: true,
  pendingKind: "permission",
};

const PENDING: PendingDialogView = {
  dialogId: "ui-7",
  kind: "select",
  title: "⚠️ 高危命令确认（详见上方 warning）：rm -rf dist",
  message: null,
  options: [ALLOW_ONCE_LABEL, ALLOW_SESSION_LABEL, DENY_LABEL],
  isPermission: true,
  command: "rm -rf dist",
};

function makeApi(over: Partial<SiblingApi> = {}): SiblingApi {
  return {
    groupPath: "/home/u/proj",
    selfId: () => "self-id",
    listSiblings: async () => [ROW],
    readSibling: async () => ({ items: [], hasMore: false, total: 0 }),
    askSibling: async () => ({ accepted: "started", running: true, pendingKind: null }),
    abortSibling: async () => ({ ok: true }),
    spawnSession: async () => ({ sessionId: "s", sessionFile: "/tmp/s.jsonl", cwd: "/home/u/proj", dispatched: false }),
    listSchedules: () => [],
    upsertSchedule: () => ({ ok: true }),
    removeSchedule: () => ({ removed: true }),
    listSiblingDialogs: () => [PENDING],
    answerSiblingDialog: () => ({
      status: "answered",
      choice: ALLOW_ONCE_LABEL,
      authority: "user",
      rule: null,
      auditWritten: true,
    }),
    approvalPolicySummary: () => ({ path: "/home/u/.pi/agent/approval-policy.json", allowCount: 0, denyCount: 0 }),
    enqueueApproval: () => ({ ok: true }),
    ...over,
  };
}

function tool(name: string, api: SiblingApi) {
  const found = createSuperAgentTools(api).find((t) => t.name === name);
  if (!found) throw new Error(`没找到工具 ${name}`);
  return found;
}

async function run(name: string, api: SiblingApi, params: Record<string, unknown>) {
  // execute 的完整签名是 5 个参数（id/params/signal/onUpdate/ctx），单测只关心前两个。
  const exec = tool(name, api).execute as unknown as (
    id: string,
    p: unknown,
  ) => Promise<{ content: Array<{ type: string; text?: string }> }>;
  const out = await exec("id", params);
  return out.content.map((c) => c.text ?? "").join("");
}

const choices: string[] = [];

describe("session_answer", () => {
  it("工具集里确实注册了 session_answer（跨会话代答入口）", () => {
    expect(createSuperAgentTools(makeApi()).map((t) => t.name)).toContain("session_answer");
  });

  it("不传 dialogId 时只列待答项，不做任何回写", async () => {
    choices.length = 0;
    let answered = false;
    const api = makeApi({
      answerSiblingDialog: () => {
        answered = true;
        return { status: "error", reason: "不该被调用" };
      },
    });
    const text = await run("session_answer", api, { ref: "01234567" });
    expect(answered).toBe(false);
    expect(text).toContain("ui-7");
    expect(text).toContain("permission（危险命令确认）");
    expect(text).toContain("rm -rf dist");
    expect(text).toContain("authorizedBy=user");
  });

  it("带用户授权与选项原文才回写，并在结果里说明授权来源", async () => {
    choices.length = 0;
    const api = makeApi({
      answerSiblingDialog: (_row, dialogId, opts) => {
        choices.push(`${dialogId}:${opts.choice}:${opts.authorizedByUser}`);
        return { status: "answered", choice: opts.choice ?? "", authority: "user", rule: null, auditWritten: true };
      },
    });
    const text = await run("session_answer", api, {
      ref: "01234567",
      dialogId: "ui-7",
      choice: ALLOW_ONCE_LABEL,
      authorizedBy: "user",
    });
    expect(choices).toEqual([`ui-7:${ALLOW_ONCE_LABEL}:true`]);
    expect(text).toContain("已代答");
    expect(text).toContain("用户（你转达）");
  });

  it("宿主判定不能自动放行时，把 reason 与策略位置如实转达（不重试、不自己拍板）", async () => {
    const api = makeApi({
      answerSiblingDialog: () => ({
        status: "needs-user",
        reason: "放权白名单为空（默认全上报）",
        suggestedChoice: ALLOW_ONCE_LABEL,
        options: PENDING.options,
      }),
    });
    const text = await run("session_answer", api, { ref: "01234567", dialogId: "ui-7" });
    expect(text).toContain("不能自动放行");
    expect(text).toContain("白名单为空");
    expect(text).toContain("approval-policy.json");
  });

  it("对话框不存在于该会话时给出可执行提示", async () => {
    const text = await run("session_answer", makeApi(), { ref: "01234567", dialogId: "ui-404" });
    expect(text).toContain("没找到对话框 ui-404");
    expect(text).toContain("ui-7");
  });
});

describe("approval_push（DSH-REQ-480：把待裁决事项放进用户的审批队列）", () => {
  it("工具集里注册在 session_answer 之后", () => {
    const names = createSuperAgentTools(makeApi()).map((t) => t.name);
    expect(names.indexOf("approval_push")).toBe(names.indexOf("session_answer") + 1);
  });

  it("type / title / detail 缺一不可，并给出可执行的提示", async () => {
    let pushed = 0;
    const api = makeApi({
      enqueueApproval: () => {
        pushed++;
        return { ok: true };
      },
    });
    expect(await run("approval_push", api, { type: "verdict", title: "t", detail: "d" })).toContain("type 不合法");
    expect(await run("approval_push", api, { type: "question", title: "  ", detail: "d" })).toContain("title 为空");
    expect(await run("approval_push", api, { type: "question", title: "t", detail: "" })).toContain("detail 为空");
    expect(pushed).toBe(0);
  });

  it("status-advance 没带核验证据（agentAssessment）不许入队", async () => {
    const api = makeApi({ enqueueApproval: () => ({ ok: true }) });
    const text = await run("approval_push", api, { type: "status-advance", title: "推进到自测中", detail: "d" });
    expect(text).toContain("status-advance 必须带 agentAssessment");
    expect(text).toContain("假账防线");
  });

  it("入参原样交给宿主；没给选项时补「同意 / 拒绝」，非法 risk 丢掉", async () => {
    const seen: unknown[] = [];
    const api = makeApi({
      enqueueApproval: (fields) => {
        seen.push(fields);
        return { ok: true };
      },
    });
    const text = await run("approval_push", api, {
      type: "status-advance",
      title: "推进到自测中",
      detail: "逐条核验见下",
      agentAssessment: "核验：typecheck/test/build 全绿",
      risk: "yolo",
    });
    expect(seen).toEqual([
      {
        type: "status-advance",
        title: "推进到自测中",
        detail: "逐条核验见下",
        options: ["同意", "拒绝"],
        agentAssessment: "核验：typecheck/test/build 全绿",
      },
    ]);
    expect(text).toContain("已入队（状态推进）：推进到自测中");
    expect(text).toContain("用户裁决后你会收到通知");

    await run("approval_push", api, {
      type: "permission",
      title: "允许 git push？",
      detail: "d",
      options: [" 允许 ", "", "拒绝"],
      risk: "hard-deny",
    });
    expect(seen[1]).toMatchObject({ options: ["允许", "拒绝"], risk: "hard-deny" });
  });

  it("宿主拒绝时如实转达，不说已入队", async () => {
    const text = await run("approval_push", makeApi({ enqueueApproval: () => ({ ok: false, error: "队列不可用" }) }), {
      type: "question",
      title: "t",
      detail: "d",
    });
    expect(text).toBe("没入队：队列不可用");
  });
});
