import { describe, expect, it } from "vitest";
import {
  ALLOW_ONCE_LABEL,
  ALLOW_SESSION_LABEL,
  autoAnswerChoice,
  classifyAutoAnswer,
  DENY_LABEL,
  EMPTY_POLICY,
  extractCommand,
  isGateWarningNotice,
  isPermissionDialog,
  isQuestionDialog,
  parseApprovalPolicy,
  summarizeDialogForAgent,
  type ApprovalPolicy,
  type DialogSummary,
} from "./approval-policy";

/** permission-gate 真实弹窗形状（title 前缀 + 三种固定选项）。 */
function permDialog(command: string, prefix = ""): DialogSummary {
  return {
    kind: "select",
    title: `${prefix}⚠️ 高危命令确认（详见上方 warning）：${command}`,
    options: [ALLOW_ONCE_LABEL, ALLOW_SESSION_LABEL, DENY_LABEL],
  };
}

const policyWith = (allow: ApprovalPolicy["allow"], deny: ApprovalPolicy["deny"] = []): ApprovalPolicy => ({
  version: 1,
  allow,
  deny,
});

describe("isPermissionDialog", () => {
  it("permission-gate 的 select 判定为权限确认（含子 agent 申诉前缀）", () => {
    expect(isPermissionDialog(permDialog("rm -rf node_modules"))).toBe(true);
    expect(isPermissionDialog(permDialog("pkill -f dev", "[perm-appeal:abc] "))).toBe(true);
  });

  it("ask_user 的 select / confirm 不算权限确认（代答它等于替用户表达意图）", () => {
    expect(isPermissionDialog({ kind: "select", title: "选哪个方案", options: ["A", "B"] })).toBe(false);
    expect(isPermissionDialog({ kind: "confirm", title: "继续吗", message: "" })).toBe(false);
  });
});

describe("isQuestionDialog（DSK-REQ-491：哪些对话框进审批队列）", () => {
  it("ask_user 的 select（带/不带 customLabel）/ input / editor 都算提问", () => {
    expect(isQuestionDialog({ kind: "select", title: "选哪个方案", options: ["A", "B"] })).toBe(true);
    expect(
      isQuestionDialog({ kind: "select", title: "选哪个方案", options: ["A"], customLabel: "自定义回答" }),
    ).toBe(true);
    expect(isQuestionDialog({ kind: "input", title: "发布备注" })).toBe(true);
    expect(isQuestionDialog({ kind: "editor", title: "写一段说明" })).toBe(true);
  });

  it("权限确认的 select 不是提问（它已走权限入队通道）", () => {
    expect(isQuestionDialog(permDialog("rm -rf node_modules"))).toBe(false);
  });

  it("notify / confirm 不入队（通知无答案、confirm 不是提问形态）", () => {
    expect(isQuestionDialog({ kind: "notify", message: "后台任务完成" })).toBe(false);
    expect(isQuestionDialog({ kind: "confirm", title: "继续吗", message: "" })).toBe(false);
  });
});

describe("extractCommand", () => {
  it("剥掉申诉标记并取标题里最后一段命令原文", () => {
    expect(extractCommand(permDialog("rm -rf dist", "[perm-appeal:1a2b] "))).toBe("rm -rf dist");
  });

  it("没有冒号时退回整条标题（fail-closed 由后续判定兜底）", () => {
    expect(extractCommand({ kind: "select", title: "无分隔标题" })).toBe("无分隔标题");
  });
});

describe("parseApprovalPolicy", () => {
  it("空/形状不对/版本不符一律退化成空策略（= 全上报）", () => {
    expect(parseApprovalPolicy(null)).toEqual(EMPTY_POLICY);
    expect(parseApprovalPolicy([])).toEqual(EMPTY_POLICY);
    expect(parseApprovalPolicy({ version: 2, allow: [{ commandPattern: "x", note: "y" }] })).toEqual(EMPTY_POLICY);
    expect(parseApprovalPolicy("nope")).toEqual(EMPTY_POLICY);
  });

  it("只收 commandPattern 非空的规则；note 缺省补说明", () => {
    const policy = parseApprovalPolicy({
      version: 1,
      allow: [{ commandPattern: "rm -rf dist" }, { note: "缺 pattern" }, 42],
      deny: [{ commandPattern: "docker prune", note: "别清镜像" }],
    });
    expect(policy.allow).toEqual([{ note: "(无说明)", commandPattern: "rm -rf dist" }]);
    expect(policy.deny).toEqual([{ note: "别清镜像", commandPattern: "docker prune" }]);
  });
});

describe("isGateWarningNotice（DSK-REQ-492：哪条 notify 是权限确认的拦截说明）", () => {
  it("permission-gate 前缀（中英文冒号、前后空白）都算", () => {
    expect(isGateWarningNotice("permission-gate: 命令命中高危规则：\n命令：rm -rf dist")).toBe(true);
    expect(isGateWarningNotice("  permission-gate：命令命中高危规则：")).toBe(true);
  });

  it("其它 warning / 提到 permission-gate 但不在开头——都不算（不拿别家 warning 当命令原文）", () => {
    expect(isGateWarningNotice("auto-title 失败：模型不可用")).toBe(false);
    expect(isGateWarningNotice("已由 permission-gate: 放行")).toBe(false);
    expect(isGateWarningNotice("")).toBe(false);
  });
});

describe("classifyAutoAnswer", () => {
  it("白名单为空（默认）→ 全上报", () => {
    expect(classifyAutoAnswer(permDialog("rm -rf dist"), EMPTY_POLICY).kind).toBe("escalate");
  });

  it("命中白名单 → allow，并带上规则说明", () => {
    const policy = policyWith([{ note: "清构建产物", commandPattern: "^rm -rf (dist|node_modules)$" }]);
    const verdict = classifyAutoAnswer(permDialog("rm -rf dist"), policy);
    expect(verdict).toMatchObject({ kind: "allow", matched: "^rm -rf (dist|node_modules)$" });
  });

  it("硬黑名单优先于白名单：sudo / git push / 库写 / 凭证路径即使配了 allow 也上报", () => {
    const allowAll = policyWith([{ note: "放行一切", commandPattern: "." }]);
    for (const command of [
      "sudo systemctl restart nginx",
      "git push origin main",
      "mysql -e 'delete from t where 1=1'",
      "cat ~/.ssh/id_rsa",
      "dd of=/dev/sda",
    ]) {
      expect(classifyAutoAnswer(permDialog(command), allowAll).kind, command).toBe("escalate");
    }
  });

  it("策略黑名单命中 → deny（明确拒绝，不落回报用户）", () => {
    const policy = policyWith([], [{ note: "别删镜像", commandPattern: "docker image prune" }]);
    expect(classifyAutoAnswer(permDialog("docker image prune -a"), policy).kind).toBe("deny");
  });

  it("未命中任何规则 → escalate", () => {
    const policy = policyWith([{ note: "清构建产物", commandPattern: "^rm -rf dist$" }]);
    expect(classifyAutoAnswer(permDialog("rm -rf src"), policy).kind).toBe("escalate");
  });

  it("非法正则视为不命中（不能因为写错正则就放行）", () => {
    const policy = policyWith([{ note: "坏正则", commandPattern: "([" }]);
    expect(classifyAutoAnswer(permDialog("rm -rf dist"), policy).kind).toBe("escalate");
  });

  it("非权限问卷（提问/输入）一律上报", () => {
    expect(
      classifyAutoAnswer({ kind: "input", title: "发布版本号？" }, policyWith([{ note: "x", commandPattern: "." }])).kind,
    ).toBe("escalate");
  });
});

describe("autoAnswerChoice", () => {
  it("默认只给「仅本次允许」，不会默认放行整个会话", () => {
    const policy = policyWith([{ note: "清构建产物", commandPattern: "rm -rf dist" }]);
    expect(autoAnswerChoice(policy, permDialog("rm -rf dist"))).toBe(ALLOW_ONCE_LABEL);
  });

  it("规则显式点名且选项里存在时才用它", () => {
    const policy = policyWith([
      { note: "会话放行 dev 服务", commandPattern: "systemctl --user restart dev", choice: ALLOW_SESSION_LABEL },
    ]);
    expect(autoAnswerChoice(policy, permDialog("systemctl --user restart dev"))).toBe(ALLOW_SESSION_LABEL);
    const narrow = policyWith([{ note: "不存在的选项", commandPattern: "rm -rf dist", choice: "随便放行" }]);
    expect(autoAnswerChoice(narrow, permDialog("rm -rf dist"))).toBe(ALLOW_ONCE_LABEL);
  });
});

describe("summarizeDialogForAgent", () => {
  it("给出会话/对话框/类型/选项，并截断超长标题", () => {
    const text = summarizeDialogForAgent({
      sessionLabel: "修 REQ-1",
      sessionId: "0123456789abcdef",
      dialogId: "ui-7",
      summary: permDialog(`rm -rf ${"x".repeat(400)}`),
    });
    expect(text).toContain("会话「修 REQ-1」(id=01234567)");
    expect(text).toContain("对话框 ui-7");
    expect(text).toContain("类型: permission");
    expect(text).toContain("选项: ");
    expect(text.length).toBeLessThan(700);
  });
});
