/**
 * 审批队列与待答对话框的接缝（DSH-REQ-480，纯函数，不碰 IO）。
 *
 * 两件事：
 * 1. `permissionQueueItem`：把一个还挂着的权限确认对话框压成审批队列的待决项（宿主自动入队用）；
 * 2. `dialogAnswerProblem`：用户在队列里点了选项后，宿主能不能替他答这个对话框——不能的话原因是什么。
 *
 * 为什么只入队权限确认、不入队提问：提问（ask_user / 输入 / 编辑）的答案就是用户的一句话，
 * 队列的「点选项」承接不了；而且代答提问等于替用户表达意图。权限确认的选项是固定的几种，
 * 点一下就是一次明确的授权/拒绝，正好是队列擅长的形态。
 */
import type { ApprovalQueueItem, ApprovalQueueRisk } from "@shared/protocol";
import {
  HARD_DENY_RULES,
  extractCommand,
  type ApprovalVerdict,
  type DialogSummary,
} from "./approval-policy";

/** 标题上限：hub 侧 title 最多 300 字，权限确认的标题 = 固定前缀 + 命令预览，200 足够。 */
const TITLE_MAX = 200;
/** 默认有效期：与 hub 缺省 ttlHours 一致。 */
const TTL_MS = 24 * 3_600_000;

/**
 * 权限确认对话框 → 审批队列待决项。`id` 留空串，由 hub 生成。
 *
 * `agentAssessment` 把宿主当前的放权判定原样写给用户看（命中哪条规则 / 为什么不能自动放行），
 * `risk` 是它的机器可读档位：白名单可放行 / 需用户裁决 / 硬黑名单。
 */
export function permissionQueueItem(input: {
  dialogId: string;
  sessionId: string;
  sessionFile: string;
  /** 发起会话所属分组（= 该组编排者的 cwd）；解析不到时为 null。 */
  groupPath: string | null;
  summary: DialogSummary;
  verdict: ApprovalVerdict;
  now?: number;
}): ApprovalQueueItem {
  const { summary, verdict } = input;
  const title = (summary.title ?? "").slice(0, TITLE_MAX);
  const now = input.now ?? Date.now();
  // 硬黑名单（sudo / git push / 凭证 / 生产写 …）在策略里是 escalate 的一种，但对用户是「务必亲眼看」的档位。
  const hardDeny = HARD_DENY_RULES.some((rule) => rule.pattern.test(extractCommand(summary)));
  let risk: ApprovalQueueRisk;
  let assessment: string;
  if (verdict.kind === "allow") {
    risk = "policy-allowed";
    assessment = `白名单可自动放行（${verdict.reason}）：如队列裁决先到可直接经宿主代答`;
  } else if (hardDeny) {
    risk = "hard-deny";
    assessment = `硬黑名单，必须由用户裁决（${verdict.reason}）`;
  } else if (verdict.kind === "deny") {
    risk = "needs-user";
    assessment = `命中策略黑名单，需用户裁决（${verdict.reason}）`;
  } else {
    risk = "needs-user";
    assessment = `需用户裁决（${verdict.reason}）`;
  }
  return {
    id: "",
    source: {
      kind: "sibling-dialog",
      sessionFile: input.sessionFile,
      sessionId: input.sessionId,
      dialogId: input.dialogId,
      ...(input.groupPath ? { groupPath: input.groupPath } : {}),
    },
    type: "permission",
    title,
    // 对话框的说明（permission-gate 的 warning 正文）比标题信息量大，有就带上；没有就退回标题。
    detail: [summary.message ?? ""].filter(Boolean).join("\n") || title,
    options: summary.options ?? [],
    agentAssessment: `当前放权判定：${assessment}`,
    risk,
    status: "pending",
    createdAt: now,
    expiresAt: now + TTL_MS,
    version: 1,
  };
}

/** 宿主里一个待答对话框在判定时用得到的字段。 */
export interface AnswerableDialog {
  sessionFile: string | null;
  /** 扩展的原始请求：只有 select 带选项原文。 */
  request: { kind: string; options?: unknown };
}

export interface DialogAnswerRequest {
  sessionFile: string;
  dialogId: string;
  choice: string;
}

/**
 * 队列裁决能否代答这个对话框；返回不能的原因文案，`null` = 可以作答。
 *
 * 三道关：对话框还挂着、归属会话一致、选项原文合法。最后一道是为了权限确认的安全——
 * 回写一个不在选项里的值，扩展那边怎么解释是未知的（可能既不是允许也不是拒绝）。
 */
export function dialogAnswerProblem(
  dialog: AnswerableDialog | undefined,
  req: DialogAnswerRequest,
): string | null {
  if (!dialog) return "对话框已不在待答列表（可能已被作答/超时）";
  if (dialog.sessionFile !== req.sessionFile) return "sessionFile 不匹配";
  if (!req.choice.trim()) return "choice 不能为空";
  if (dialog.request.kind === "select") {
    const options = Array.isArray(dialog.request.options) ? dialog.request.options : [];
    if (options.length > 0 && !options.includes(req.choice)) {
      return `choice 必须是该对话框的选项原文之一：${options.join(" / ")}`;
    }
  }
  return null;
}
