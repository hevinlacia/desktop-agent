/**
 * 审批队列与待答对话框的接缝（DSH-REQ-480，纯函数，不碰 IO）。
 *
 * 五件事：
 * 1. `dialogQueueKind`：这个对话框该以哪种类型进审批队列（权限确认 / 提问 / 不入队，DSK-REQ-492）；
 * 2. `permissionQueueItem`：把一个还挂着的权限确认对话框压成审批队列的待决项（宿主自动入队用）；
 * 3. `questionQueueItem`：把一个还挂着的提问对话框（ask_user 等）压成待决项（DSK-REQ-491）——
 *    提问不再走「编排者弹窗转发」，直接进队列；答案可以是选项原文，也可以是自由文本；
 * 4. `pendingDialogNotifyText`：入队之后给编排者的那条提示（已入队 ≠ 请你转发）；
 * 5. `dialogAnswerProblem`：用户在队列里点了选项/输了文本后，宿主能不能替他答这个对话框。
 *
 * 为什么权限确认只能点选项、提问可以自由文本：权限确认的选项是固定的几种，回写一个不在
 * 选项里的值，扩展那边怎么解释是未知的——permission-gate 的实现是「不是 Deny、不是本会话放行
 * → 就是 allow」，一句自由的备注会被静默读成放行；而提问的答案本来就是用户的一句话，自由文本
 * 正是它的原生形态。
 */
import type { ApprovalQueueItem, ApprovalQueueRisk } from "@shared/protocol";
import { askBatchAnswersProblem } from "../shared/ask-batch";
import {
  HARD_DENY_RULES,
  extractCommand,
  isPermissionDialog,
  isQuestionDialog,
  type ApprovalVerdict,
  type DialogSummary,
} from "./approval-policy";

/** 标题上限：hub 侧 title 最多 300 字，权限确认的标题 = 固定前缀 + 命令预览，200 足够。 */
const TITLE_MAX = 200;

/** 默认有效期：与 hub 缺省 ttlHours 一致。 */
const TTL_MS = 24 * 3_600_000;

/** 入队类型：权限确认（点选项即授权）与提问（可以自由文本）。 */
export type DialogQueueType = "permission" | "question";

/**
 * 这个对话框该以哪种类型进审批队列（DSK-REQ-492）。`null` = 不入队。
 *
 * 顺序有意义：权限确认优先——permission-gate 的弹窗形状也是 select，先判权限才不会把
 * 「Allow once / Deny」当成一次普通提问收进自由文本作答通道。
 */
export function dialogQueueKind(summary: DialogSummary): DialogQueueType | null {
  if (isPermissionDialog(summary)) return "permission";
  if (isQuestionDialog(summary)) return "question";
  return null;
}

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
  /**
   * 权限确认前那条 warning 通知的正文（DSK-REQ-492）：permission-gate 把命中的规则原因与
   * **命令原文**发在 `notify` 里，弹窗本身只带 120 字预览。有就写进 detail，用户看命令不用回会话。
   */
  warningText?: string | null;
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
    // 说明分两段：permission-gate 的 warning 正文（规则原因 + 命令原文）在最前，对话框自带的
    // message 跟在后面；两段都没有就退回标题（至少命令预览还在）。
    detail: [input.warningText ?? "", summary.message ?? ""].filter(Boolean).join("\n") || title,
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

/**
 * 入队后给分组编排者的提示文本（DSK-REQ-492）。
 *
 * 三种口径：已入队的权限确认 / 已入队的提问 / 没入队（内存会话等，只能走旧的代答流程）。
 * 前两种一律明确写「你不要转发、不要代答」——编排者收到旧提示会去 ask_user 再问一遍用户，
 * 用户已经在右栏裁决过了，那一轮就成了纯重复劳动（这是 492 要拆掉的断点）。
 */
export function pendingDialogNotifyText(input: {
  queueType: DialogQueueType | null;
  /** `summarizeDialogForAgent` 的产物（谁、哪条会话、哪个对话框、标题/说明/选项）。 */
  digest: string;
  verdict: ApprovalVerdict;
  policyPath: string;
}): string {
  const { queueType, digest, verdict, policyPath } = input;
  if (queueType === "permission") {
    return [
      "[super-pending-dialog] 兄弟会话有权限确认，已自动放进用户审批队列（DSK-REQ-492）",
      digest,
      "",
      "处置（不要自己拍板、也不要代为转达）：",
      "1) 不要用 ask_user 把命令转发给用户、不要代替用户决定放不放行；",
      "2) 用户会在右栏「审批」里看到命令原文与 warning，点 Allow once / Allow this shape / Deny 即裁决，那个会话会自行继续；",
      "3) 你只需要在汇报进度时提一句「该会话在等用户授权」；若用户主动问起，再转述命令与规则原因。",
      `当前放权判定：${verdict.kind === "allow" ? "可自动放行" : `需人裁决（${verdict.reason}）`}。`,
      `策略文件：${policyPath}（allow 为空 = 全上报）。`,
    ].join("\n");
  }
  if (queueType === "question") {
    return [
      "[super-pending-dialog] 兄弟会话有提问，已自动放进用户审批队列（DSK-REQ-491）",
      digest,
      "",
      "处置（不要自己做任何动作）：",
      "1) 不要用 ask_user 转发、不要追问同一件事、更不要 session_answer 代答（答案只能来自用户本人）；",
      "2) 用户会在右栏「审批」里看到这条提问并作答（点选项或自由文本），作答后那个会话会自行继续；",
      "3) 你只需要在汇报进度时提一句「该会话在等用户回答」；若用户主动问起，再把问题原文转述。",
    ].join("\n");
  }
  // 没入队 = 队列够不到它（内存会话没有 sessionFile，裁决回来定位不到对话框）：只能走代答通道。
  return [
    "[super-pending-dialog] 兄弟会话有对话框在等人处理（DSH-REQ-476）",
    digest,
    "",
    "处置（不要自己拍板放行）：",
    "1) 先向用户汇报并拿到明确结论（ask_user）；",
    "2) 用户给了结论 → 用 session_answer(ref=<会话>, dialogId, choice=\"<选项原文>\", authorizedBy=\"user\") 转达；",
    "3) 用户不管或要拒绝 → choice 传 Deny（拒绝）。",
    `当前放权判定：${verdict.kind === "allow" ? "可自动放行" : `需人裁决（${verdict.reason}）`}。`,
    `策略文件：${policyPath}（allow 为空 = 全上报）。`,
  ].join("\n");
}

/** 宿主里一个待答对话框在判定时用得到的字段。 */
export interface AnswerableDialog {
  sessionFile: string | null;
  /** 扩展的原始请求：只有 select 带选项原文；batch（DSK-REQ-495）带 questions。 */
  request: { kind: string; options?: unknown; customLabel?: unknown; questions?: unknown };
  /** 入队时的条目类型（DSK-REQ-491）：question 条目放行自由文本作答。 */
  queueType?: string;
}

/**
 * 弹窗挂起时用户是否就看着这个会话（DSK-REQ-499）。
 *
 * 主会话（当前前台会话）的弹窗 ExtensionUiDialog 直接可答，不再入审批队列、不打扰编排者——
 * 入了队用户直答后必剩一张「会话内自答」死卡，点它只会「裁决失败」。调用方应在延迟器回调
 * 时判定（而非弹窗当下）：用户中途切走了会话，弹窗从视野里消失，还是要入队兜底。
 *
 * `fallbackSessionFile` 对齐宿主既有的 currentFile 空值回落（主会话自身不在池内时
 * currentFile 为空，用主会话文件兜），见 host.ts 同款写法。
 */
export function dialogVisibleToUser(
  sessionFile: string | null,
  currentSessionFile: string | null,
  fallbackSessionFile: string | null,
): boolean {
  if (!sessionFile) return false;
  return sessionFile === (currentSessionFile ?? fallbackSessionFile);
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
 * - 权限确认（无 customLabel 的 select）：choice 必须是选项原文之一——permission-gate 对
 *   任何不在选项里的字符串都返回 allow，未知文本 = 静默放行，所以这里必须严格；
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
  // 批量提问（DSK-REQ-495）：自由文本会被扩展当成坏 JSON 拒掉，必须整包 JSON 且逐题有答。
  if (dialog.request.kind === "batch") {
    const questions = Array.isArray(dialog.request.questions)
      ? (dialog.request.questions as Array<{ question?: unknown }>)
      : [];
    return askBatchAnswersProblem(
      req.choice,
      questions.map((q) => ({
        question: String(q?.question ?? ""),
        options: [],
      })),
    );
  }
  return null;
}
