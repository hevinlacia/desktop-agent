import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendApprovalAudit, AUDIT_MAX_BYTES, type ApprovalAuditEntry } from "./approval-audit";

function entry(over: Partial<ApprovalAuditEntry> = {}): ApprovalAuditEntry {
  return {
    ts: "2026-12-08T00:00:00.000Z",
    sessionId: "0123456789abcdef",
    sessionFile: "/tmp/session.jsonl",
    sessionLabel: "修 REQ-1",
    dialogId: "ui-7",
    dialogKind: "select",
    title: "⚠️ 高危命令确认：rm -rf dist",
    command: "rm -rf dist",
    authority: "user",
    rule: null,
    choice: "Allow once（仅本次允许）",
    actorSessionFile: "/tmp/super.jsonl",
    ...over,
  };
}

describe("appendApprovalAudit", () => {
  let dir: string;
  let target: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "approval-audit-"));
    target = path.join(dir, "nested", "approvals.jsonl");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("目录不存在也能写，按 JSONL 一行一条", () => {
    expect(appendApprovalAudit(entry(), target)).toBe(true);
    expect(appendApprovalAudit(entry({ dialogId: "ui-8", authority: "policy", rule: "命中白名单：清构建产物" }), target)).toBe(true);
    const lines = fs.readFileSync(target, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ dialogId: "ui-7", authority: "user" });
    expect(JSON.parse(lines[1]!)).toMatchObject({ dialogId: "ui-8", authority: "policy" });
  });

  it("超过上限先轮转成 .1，不留超限大文件", () => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "x".repeat(AUDIT_MAX_BYTES + 1));
    expect(appendApprovalAudit(entry(), target)).toBe(true);
    expect(fs.existsSync(`${target}.1`)).toBe(true);
    const lines = fs.readFileSync(target, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
  });

  it("目标不可写时返回 false（不抛错，裁决不受影响）", () => {
    // 目标是一个已存在的目录 → 追加必失败
    fs.mkdirSync(target, { recursive: true });
    expect(appendApprovalAudit(entry(), target)).toBe(false);
  });
});
