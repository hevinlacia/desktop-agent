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
