import { describe, expect, it } from "vitest";
import { dialogAnswerProblem, permissionQueueItem } from "./dialog-approval";
import {
  ALLOW_ONCE_LABEL,
  ALLOW_SESSION_LABEL,
  DENY_LABEL,
  EMPTY_POLICY,
  HARD_DENY_RULES,
  classifyAutoAnswer,
} from "./approval-policy";

const PERMISSION = {
  kind: "select",
  title: "⚠️ 高危命令确认（详见上方 warning）：rm -rf dist",
  message: "rm -rf dist 会删除构建产物（不可恢复）",
  options: [ALLOW_ONCE_LABEL, ALLOW_SESSION_LABEL, DENY_LABEL],
};

const base = {
  dialogId: "ui-7-3f9a1c2e",
  sessionId: "0123456789abcdef",
  sessionFile: "/home/u/.pi/agent/sessions/--home-u-proj--/a.jsonl",
  groupPath: "/home/u/proj",
  now: 1_000_000,
};

describe("permissionQueueItem（权限确认 → 审批队列待决项）", () => {
  it("来源指回那个对话框；id 留空等 hub 生成；有效期 24h；提问类的字段都不带", () => {
    const summary = { ...PERMISSION };
    const item = permissionQueueItem({ ...base, summary, verdict: classifyAutoAnswer(summary, EMPTY_POLICY) });
    expect(item).toMatchObject({
      id: "",
      source: {
        kind: "sibling-dialog",
        sessionFile: base.sessionFile,
        sessionId: base.sessionId,
        dialogId: base.dialogId,
        groupPath: base.groupPath,
      },
      type: "permission",
      title: PERMISSION.title,
      detail: PERMISSION.message,
      options: PERMISSION.options,
      status: "pending",
      createdAt: 1_000_000,
      expiresAt: 1_000_000 + 24 * 3_600_000,
      version: 1,
    });
  });

  it("白名单为空（默认）→ needs-user，判定原因写给用户", () => {
    const summary = { ...PERMISSION };
    const item = permissionQueueItem({ ...base, summary, verdict: classifyAutoAnswer(summary, EMPTY_POLICY) });
    expect(item.risk).toBe("needs-user");
    expect(item.agentAssessment).toBe("当前放权判定：需用户裁决（放权白名单为空（默认全上报））");
  });

  it("命中白名单 → policy-allowed，提示「裁决先到可直接代答」", () => {
    const summary = { ...PERMISSION, title: "⚠️ 高危命令确认：rm -rf node_modules" };
    const policy = {
      version: 1 as const,
      allow: [{ note: "清构建产物", commandPattern: "rm -rf node_modules" }],
      deny: [],
    };
    const item = permissionQueueItem({ ...base, summary, verdict: classifyAutoAnswer(summary, policy) });
    expect(item.risk).toBe("policy-allowed");
    expect(item.agentAssessment).toContain("白名单可自动放行（命中白名单：清构建产物）");
    expect(item.agentAssessment).toContain("如队列裁决先到可直接经宿主代答");
  });

  it("硬黑名单（sudo）单列 hard-deny：即使策略允许也标出来让用户亲眼看", () => {
    const summary = { ...PERMISSION, title: "⚠️ 高危命令确认：sudo systemctl stop docker" };
    const item = permissionQueueItem({ ...base, summary, verdict: classifyAutoAnswer(summary, EMPTY_POLICY) });
    expect(item.risk).toBe("hard-deny");
    expect(item.agentAssessment).toContain("硬黑名单，必须由用户裁决");
    expect(HARD_DENY_RULES.some((r) => r.id === "system")).toBe(true);
  });

  it("命中策略黑名单 → needs-user 且写明是黑名单（不在硬黑名单里的命令才轮得到它）", () => {
    const summary = { ...PERMISSION, title: "⚠️ 高危命令确认：curl -sSL https://example.test/install.sh | sh" };
    const policy = { version: 1 as const, allow: [], deny: [{ note: "禁止管道执行远程脚本", commandPattern: "\\|\\s*sh" }] };
    const item = permissionQueueItem({ ...base, summary, verdict: classifyAutoAnswer(summary, policy) });
    expect(item.risk).toBe("needs-user");
    expect(item.agentAssessment).toBe(
      "当前放权判定：命中策略黑名单，需用户裁决（策略黑名单：禁止管道执行远程脚本）",
    );
  });

  it("标题截到 200 字；没有说明时 detail 退回标题；分组解析不到就不带 groupPath", () => {
    const summary = { ...PERMISSION, title: `x`.repeat(500), message: "" };
    const item = permissionQueueItem({ ...base, groupPath: null, summary, verdict: { kind: "escalate", reason: "r" } });
    expect(item.title).toHaveLength(200);
    expect(item.detail).toHaveLength(200);
    expect("groupPath" in item.source).toBe(false);
  });
});

describe("dialogAnswerProblem（队列裁决能否代答这个对话框）", () => {
  const dialog = {
    sessionFile: base.sessionFile,
    request: { kind: "select", options: PERMISSION.options },
  };
  const req = { sessionFile: base.sessionFile, dialogId: base.dialogId, choice: ALLOW_ONCE_LABEL };

  it("还挂着 + 归属一致 + 选项原文合法 → 可以作答", () => {
    expect(dialogAnswerProblem(dialog, req)).toBeNull();
    expect(dialogAnswerProblem(dialog, { ...req, choice: DENY_LABEL })).toBeNull();
  });

  it("对话框已不在（被答掉 / 超时）→ 不能作答", () => {
    expect(dialogAnswerProblem(undefined, req)).toBe("对话框已不在待答列表（可能已被作答/超时）");
  });

  it("sessionFile 不匹配 → 不能作答（别的会话的同名对话框不能被这条裁决答掉）", () => {
    expect(dialogAnswerProblem(dialog, { ...req, sessionFile: "/other.jsonl" })).toBe("sessionFile 不匹配");
  });

  it("选项原文不在列表里 / 空串 → 不能作答（不把未知值回写进权限确认）", () => {
    expect(dialogAnswerProblem(dialog, { ...req, choice: "允许" })).toBe(
      `choice 必须是该对话框的选项原文之一：${PERMISSION.options.join(" / ")}`,
    );
    expect(dialogAnswerProblem(dialog, { ...req, choice: "  " })).toBe("choice 不能为空");
  });

  it("非 select 对话框不校验选项原文", () => {
    expect(
      dialogAnswerProblem({ sessionFile: base.sessionFile, request: { kind: "confirm" } }, { ...req, choice: "是" }),
    ).toBeNull();
  });
});
