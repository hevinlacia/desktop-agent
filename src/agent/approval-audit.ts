/**
 * 跨会话代答审计（DSH-REQ-476）：一次裁决一行 JSONL，落本机数据目录。
 *
 * 为什么必须有审计：super agent 代用户点「允许」等于一次授权委托，事后必须能回答
 * 「谁在什么时候、凭什么、对哪条命令放的行」。写法与 permission-gate 的申诉审计一致
 * （追加 + 超限轮转 + 写失败静默）——写审计失败绝不影响裁决本身，但会在返回文本里标注。
 *
 * 落点：`~/.local/share/desktop-agent/approvals.jsonl`（测试可注入路径）。
 */
import fs from "node:fs";
import path from "node:path";

/** 单文件上限（10MB）；超过后轮转为 `.1`（只保留一代，够回看近期）。 */
export const AUDIT_MAX_BYTES = 10 * 1024 * 1024;

export type AuditAuthority = "user" | "policy" | "denied";

export interface ApprovalAuditEntry {
  ts: string;
  /** 发起对话框的会话（不是 super agent 自己的会话）。 */
  sessionId: string;
  sessionFile: string | null;
  /** 会话名（人读用；可能为空）。 */
  sessionLabel: string | null;
  dialogId: string;
  dialogKind: string;
  title: string;
  command: string | null;
  /** 谁授权：user = 用户经 ask_user 明确给出的答案；policy = 白名单自动放行。 */
  authority: AuditAuthority;
  /** policy 放行的规则说明；user 授权时为 null。 */
  rule: string | null;
  /** 回写的选项原文。 */
  choice: string | null;
  /** 裁决者会话路径（super agent）；理论上不会为空。 */
  actorSessionFile: string | null;
}

export function approvalAuditPath(): string {
  const override = (process.env.DESKTOP_AGENT_APPROVAL_AUDIT ?? "").trim();
  if (override) return override;
  return path.join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".local", "share", "desktop-agent", "approvals.jsonl");
}

/** 追加一行审计；返回 false 表示写失败（调用方据此在返回文本里提示）。 */
export function appendApprovalAudit(entry: ApprovalAuditEntry, target = approvalAuditPath()): boolean {
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      if (fs.statSync(target).size > AUDIT_MAX_BYTES) fs.renameSync(target, `${target}.1`);
    } catch {
      // 首次写入前不存在属正常
    }
    fs.appendFileSync(target, `${JSON.stringify(entry)}\n`);
    return true;
  } catch {
    return false;
  }
}
