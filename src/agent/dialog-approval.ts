/**
 * 审批队列与待答对话框的接缝（DSH-REQ-480，纯函数，不碰 IO）。
 *
 * 三件事：
 * 1. `permissionQueueItem`：把一个还挂着的权限确认对话框压成审批队列的待决项（宿主自动入队用）；
 * 2. `questionQueueItem`：把一个还挂着的提问对话框（ask_user 等）压成待决项（DSK-REQ-491）——
 *    提问不再走「编排者弹窗转发」，直接进队列；答案可以是选项原文，也可以是自由文本；
 * 3. `dialogAnswerProblem`：用户在队列里点了选项/输了文本后，宿主能不能替他答这个对话框。
 *
 * 为什么权限确认只能点选项、提问可以自由文本：权限确认的选项是固定的几种，回写一个不在
 * 选项里的值，扩展那边怎么解释是未知的（可能既不是允许也不是拒绝）；而提问的答案本来就是
 * 用户的一句话，自由文本正是它的原生形态。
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

/**
 * 提问对话框 → 审批队列待决项（DSK-REQ-491）。`id` 留空串，由 hub 生成。
 *
 * 与权限确认同走 `sibling-dialog` 来源（回写 = 宿主代答那个对话框）；risk 不设——提问没有
 * 授权/拒绝的后果档位，卡片按类型色（提问蓝）展示。
 */
export function questionQueueItem(input: {
  dialogId: string;
  sessionId: string;
  sessionFile: string;
  /** 发起会话所属分组（= 该组编排者的 cwd）；解析不到时为 null。 */
  groupPath: string | null;
  summary: DialogSummary;
  now?: number;
}): ApprovalQueueItem {
  const { summary } = input;
  const title = (summary.title ?? "").slice(0, TITLE_MAX);
  const now = input.now ?? Date.now();
  return {
    id: "",
    source: {
      kind: "sibling-dialog",
      sessionFile: input.sessionFile,
      sessionId: input.sessionId,
      dialogId: input.dialogId,
      ...(input.groupPath ? { groupPath: input.groupPath } : {}),
    },
    type: "question",
    title,
    detail: [summary.message ?? ""].filter(Boolean).join("\n") || title,
    options: summary.options ?? [],
    agentAssessment: "兄弟会话的提问（等这个回答任务才能继续）：点选项或直接输入作答都会回写给它；你在会话里直接答了的话这条会自动完结。",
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
  request: { kind: string; options?: unknown; customLabel?: unknown };
  /** 入队时的条目类型（DSK-REQ-491）：question 条目放行自由文本作答。 */
  queueType?: string;
}

export interface DialogAnswerRequest {
  sessionFile: string;
  dialogId: string;
  choice: string;
}

/**
 * 队列裁决能否代答这个对话框；返回不能的原因文案，`null` = 可以作答。
 *
 * 三道关：对话框还挂着、归属会话一致、答案合法。最后一道分两种：
 * - 权限确认（无 customLabel 的 select）：choice 必须是选项原文之一——回写一个不在选项里的
 *   值，扩展那边怎么解释是未知的（可能既不是允许也不是拒绝）；
 * - 提问（DSK-REQ-491）：question 条目或带 customLabel 的 select（ask_user 的自定义回答）
 *   放行任意非空文本——答案本来就是用户的一句话。
 */
export function dialogAnswerProblem(
  dialog: AnswerableDialog | undefined,
  req: DialogAnswerRequest,
): string | null {
  if (!dialog) return "对话框已不在待答列表（可能已被作答/超时）";
  if (dialog.sessionFile !== req.sessionFile) return "sessionFile 不匹配";
  if (!req.choice.trim()) return "choice 不能为空";
  if (dialog.request.kind === "select") {
    const freeForm = dialog.queueType === "question" || typeof dialog.request.customLabel === "string";
    if (!freeForm) {
      const options = Array.isArray(dialog.request.options) ? dialog.request.options : [];
      if (options.length > 0 && !options.includes(req.choice)) {
        return `choice 必须是该对话框的选项原文之一：${options.join(" / ")}`;
      }
    }
  }
  return null;
}
