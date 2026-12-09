/**
 * 跨会话代答的放权策略（DSH-REQ-476 P0）。
 *
 * 解决的断点：super agent 具备跨会话工具（group_sessions / session_ask …），但目标会话
 * 卡在授权/提问时只能回 `blocked`，用户必须切到那个会话去点。要让 super agent 变成
 * 「智能中转站」，就得给它一条**可审计、可配置、默认全上报**的代答通道。
 *
 * 三条硬约束（与全局安全闸门对齐，任何配置都改不了）：
 *   1. fail-closed：策略文件缺失/损坏/未命中 → escalate（上报用户），绝不默认放行；
 *   2. 硬黑名单优先：sudo / 生产与 UAT 写 / DB 写 / git push·merge / secrets 读取等，
 *      即使策略里写了 allow 也不自动放行（写死在代码里，不给提示词和配置文件留口子）；
 *   3. 只处理「权限确认」类对话框；普通提问（ask_user / input / editor）一律 escalate，
 *      因为代答提问等于替用户表达意图。
 *
 * 注意：本模块只决定「super agent 能否**自主**作答」。用户本人经 ask_user 给出的答案由
 * 宿主以 `authorizedBy: "user"` 转达，那条路径不受策略约束（用户口头授权即最高权限），
 * 但仍逐笔记审计。
 */

/** 权限确认对话框的选项文案（permission-gate 约定，逐字对齐）。 */
export const ALLOW_ONCE_LABEL = "Allow once（仅本次允许）";
export const ALLOW_SESSION_LABEL = "Allow this shape for this session（本会话放行同类命令）";
export const DENY_LABEL = "Deny（拒绝）";

/** 一条放行规则：命令文本正则 + 说明；没有任何规则命中就上报。 */
export interface ApprovalRule {
  /** 规则说明，写进审计与提示（人要看懂为什么放行）。 */
  note: string;
  /** JS 正则源（对对话框标题里的命令原文做部分匹配）。非法正则视为不命中。 */
  commandPattern: string;
  /**
   * 命中时自动回写哪个选项，缺省 `Allow once（仅本次允许）`。
   * 刻意不支持默认「本会话放行同类」——把授权面收在单次命令上。
   */
  choice?: string;
}

export interface ApprovalPolicy {
  /** 版本号，仅用于以后迁移；不匹配时按空策略处理。 */
  version: 1;
  allow: ApprovalRule[];
  /** 额外黑名单（与代码内硬黑名单叠加，不能用来抵消硬黑名单）。 */
  deny: ApprovalRule[];
}

export const EMPTY_POLICY: ApprovalPolicy = { version: 1, allow: [], deny: [] };

/**
 * 硬黑名单：命中即 escalate（交人）。写成对象数组而不是可配置项——配置文件被模型改写、
 * 或被「顺手加个规则」放开的后果太大，这部分必须留在代码里。
 */
export const HARD_DENY_RULES: ReadonlyArray<{ id: string; pattern: RegExp; reason: string }> = [
  { id: "sudo", pattern: /\bsudo\b|\bdoas\b|\bpkexec\b/, reason: "提权命令（sudo/doas/pkexec）" },
  { id: "git-push", pattern: /\bgit\s+(push|merge|rebase|reset\s+--hard|clean\s+-[a-z]*f)/, reason: "改写远端或丢工作的 git 操作" },
  { id: "secrets", pattern: /\.ssh\/|\.aws\/|\.gnupg\/|id_rsa|auth\.json|\.env\b|kubeconfig|credentials/i, reason: "敏感凭证路径" },
  { id: "db-write", pattern: /\b(insert\s+into|update\s+\w+\s+set|delete\s+from|alter\s+table|drop\s+(table|database)|truncate\s+table)\b/i, reason: "数据库写操作" },
  { id: "prod-write", pattern: /\b(prod|production|uat)\b.*\b(deploy|release|migrat)/i, reason: "生产/UAT 写操作" },
  { id: "disk", pattern: /\bmkfs|\bdd\s+of=\/dev\/|>\s*\/dev\/(sd|nvme)/, reason: "磁盘直写/格式化" },
  { id: "system", pattern: /\b(systemctl|service)\s+(stop|disable|mask)\b/, reason: "停用系统服务" },
];

export type ApprovalVerdict =
  | { kind: "allow"; reason: string; matched: string }
  | { kind: "deny"; reason: string; matched: string }
  | { kind: "escalate"; reason: string };

/** 对话框摘要（宿主把 pi 的 ExtensionUiRequest 压成这几个字段再判断）。 */
export interface DialogSummary {
  kind: string;
  title?: string;
  message?: string;
  options?: string[];
  /** REQ-412：宿主从 options 里搊出来的「自定义回答」项文案；有它 = 允许自由文本作答。 */
  customLabel?: string;
}

/** 是否是 permission-gate 的权限确认（select + 含三种固定选项）。 */
export function isPermissionDialog(summary: DialogSummary): boolean {
  const options = summary.options ?? [];
  return (
    summary.kind === "select" &&
    (options.includes(ALLOW_ONCE_LABEL) || options.includes(DENY_LABEL))
  );
}

/**
 * 是否是应该进审批队列的提问（DSK-REQ-491）：非权限确认的 select（ask_user）/ 输入 / 编辑。
 * notify 是纯通知、confirm 不经 ask_user（没有回答文本），都不入队。
 */
export function isQuestionDialog(summary: DialogSummary): boolean {
  if (isPermissionDialog(summary)) return false;
  // batch（DSK-REQ-495）：批量提问与单问同走审批队列（收起/稍后答的持久层）。
  return (
    summary.kind === "select" || summary.kind === "input" || summary.kind === "editor" || summary.kind === "batch"
  );
}

/**
 * 从标题里还原命令文本。
 * permission-gate 的标题形如 `⚠️ 高危命令确认（详见上方 warning）：<命令预览>`；
 * 子 agent 语境会多一个 `[perm-appeal:id] ` 前缀。命令预览本身可能已被截断（120 字），
 * 所以策略匹配天然是「近似」的——这也是一条不自动放行的理由。
 */
export function extractCommand(summary: DialogSummary): string {
  const raw = `${summary.title ?? ""}`.replace(/\[perm-appeal:[^\]]*\]\s*/g, "").trim();
  const idx = Math.max(raw.lastIndexOf("："), raw.lastIndexOf(":"));
  return idx >= 0 ? raw.slice(idx + 1).trim() : raw;
}

function safeMatch(rule: ApprovalRule, text: string): boolean {
  if (!rule.commandPattern) return false;
  try {
    return new RegExp(rule.commandPattern, "i").test(text);
  } catch {
    return false; // 非法正则不是「命中」，fail-closed
  }
}

/** 解析策略文件内容；任何形状问题都退化成空策略（= 全上报），不抛错、不放行。 */
export function parseApprovalPolicy(raw: unknown): ApprovalPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return EMPTY_POLICY;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== undefined && obj.version !== 1) return EMPTY_POLICY;
  const readRules = (value: unknown): ApprovalRule[] => {
    if (!Array.isArray(value)) return [];
    const out: ApprovalRule[] = [];
    for (const item of value) {
      if (!item || typeof item !== "object") continue;
      const rule = item as Record<string, unknown>;
      if (typeof rule.commandPattern !== "string" || !rule.commandPattern.trim()) continue;
      out.push({
        note: typeof rule.note === "string" && rule.note.trim() ? rule.note.trim() : "(无说明)",
        commandPattern: rule.commandPattern.trim(),
        ...(typeof rule.choice === "string" && rule.choice.trim() ? { choice: rule.choice.trim() } : {}),
      });
    }
    return out;
  };
  return { version: 1, allow: readRules(obj.allow), deny: readRules(obj.deny) };
}

/**
 * 判定 super agent 能否**自主**回写这个对话框。
 *
 * @param summary 对话框摘要
 * @param policy  已解析的策略（空 allow = 全上报，这是默认值）
 */
export function classifyAutoAnswer(summary: DialogSummary, policy: ApprovalPolicy): ApprovalVerdict {
  if (!isPermissionDialog(summary)) {
    return { kind: "escalate", reason: "不是权限确认（提问/输入类），代答等于替用户表达意图" };
  }
  const command = extractCommand(summary);
  if (!command) return { kind: "escalate", reason: "标题里没有命令原文，无法按策略判定" };

  for (const hard of HARD_DENY_RULES) {
    if (hard.pattern.test(command)) {
      return { kind: "escalate", reason: `硬黑名单：${hard.reason}（${hard.id}）`, };
    }
  }
  for (const rule of policy.deny) {
    if (safeMatch(rule, command)) {
      return { kind: "deny", reason: `策略黑名单：${rule.note}`, matched: rule.commandPattern };
    }
  }
  if (policy.allow.length === 0) {
    return { kind: "escalate", reason: "放权白名单为空（默认全上报）" };
  }
  for (const rule of policy.allow) {
    if (safeMatch(rule, command)) {
      return { kind: "allow", reason: `命中白名单：${rule.note}`, matched: rule.commandPattern };
    }
  }
  return { kind: "escalate", reason: "未命中任何白名单规则" };
}

/** 规则里指定（或默认）的自动回写选项；只允许单次放行，PromoteToSession 需人工。 */
export function autoAnswerChoice(policy: ApprovalPolicy, summary: DialogSummary): string {
  const command = extractCommand(summary);
  for (const rule of policy.allow) {
    if (safeMatch(rule, command)) {
      const choices = summary.options ?? [];
      if (rule.choice && choices.includes(rule.choice)) return rule.choice;
      return ALLOW_ONCE_LABEL;
    }
  }
  return ALLOW_ONCE_LABEL;
}

/**
 * 这条 `notify` 是不是 permission-gate 的拦截说明（DSK-REQ-492）。
 *
 * permission-gate 的流程是「先 notify 出命中的规则原因 + 命令原文，再弹 select」，弹窗本身只带
 * 120 字命令预览。入队时要把那条 notify 当 detail 带上，用户才看得到「为什么拦它」；别的扩展
 * 也可能发 warning，所以只认这个前缀，不泛泛地拿「最近一条 warning」当命令原文。
 */
export function isGateWarningNotice(message: string): boolean {
  return /^permission-gate[:：]/.test(message.trim());
}

/** 把待答对话框压成给 super agent 看的一行摘要（模型上下文预算）。 */
export function summarizeDialogForAgent(input: {
  sessionLabel: string;
  sessionId: string;
  dialogId: string;
  summary: DialogSummary;
}): string {
  const { summary } = input;
  const type = isPermissionDialog(summary) ? "permission" : "question";
  const options = (summary.options ?? []).join(" / ") || "(无选项)";
  const title = (summary.title ?? "").replace(/\s+/g, " ").trim();
  const body = (summary.message ?? "").replace(/\s+/g, " ").trim();
  return [
    `- 会话「${input.sessionLabel}」(id=${input.sessionId.slice(0, 8)}) 待答对话框 ${input.dialogId}`,
    `  类型: ${type}`,
    `  标题: ${title.length > 160 ? `${title.slice(0, 157)}...` : title}`,
    ...(body ? [`  说明: ${body.length > 200 ? `${body.slice(0, 197)}...` : body}`] : []),
    `  选项: ${options}`,
  ].join("\n");
}
