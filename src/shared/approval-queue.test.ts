import { describe, expect, it } from "vitest";
import {
  approvalDeliveryPlan,
  approvalIsExpired,
  approvalNotifySuperText,
  approvalPendingIndex,
  approvalSessionHit,
  approvalStatusLabel,
  approvalTypeLabel,
  EMPTY_APPROVAL_PENDING,
  normalizeApprovalItem,
  normalizeApprovalItems,
} from "./approval-queue";
import type { ApprovalQueueItem } from "./protocol";

function item(over: Partial<ApprovalQueueItem> = {}): ApprovalQueueItem {
  return {
    id: "apq-1796000000000-ab",
    source: { kind: "orchestrator-decision", sessionId: "s1", groupPath: "/home/u/proj" },
    type: "question",
    title: "要不要直接改生产配置",
    detail: "背景……",
    options: ["同意", "拒绝"],
    status: "pending",
    createdAt: 1_796_000_000_000,
    expiresAt: 1_796_000_000_000 + 24 * 3_600_000,
    version: 1,
    ...over,
  };
}

describe("approvalDeliveryPlan（source.kind → 回写通道）", () => {
  it("sibling-dialog → 让宿主代答那个对话框", () => {
    expect(
      approvalDeliveryPlan(
        item({ source: { kind: "sibling-dialog", sessionFile: "/s/a.jsonl", sessionId: "a", dialogId: "ui-7-ab12cd34" } }),
      ),
    ).toEqual({ kind: "answer-dialog", sessionFile: "/s/a.jsonl", dialogId: "ui-7-ab12cd34" });
  });

  it("subagent-appeal → 往 cmdq 任务 stdin 写应答帧", () => {
    expect(
      approvalDeliveryPlan(
        item({ source: { kind: "subagent-appeal", cmdqTaskId: "cmdq-1", dialogId: "d-9", appealId: "ap-1" } }),
      ),
    ).toEqual({ kind: "cmdq-steer", cmdqTaskId: "cmdq-1", dialogId: "d-9" });
  });

  it("orchestrator-decision → 转告分组编排者", () => {
    expect(approvalDeliveryPlan(item())).toEqual({ kind: "notify-super", groupPath: "/home/u/proj" });
  });

  it("status-advance 缺 groupPath 时路由仍是 notify-super（定位失败由主进程容错）", () => {
    const plan = approvalDeliveryPlan(item({ type: "status-advance", source: { kind: "status-advance" } }));
    expect(plan).toEqual({ kind: "notify-super", groupPath: null });
  });

  it("缺字段时不丢路由，留空交给主进程报回写失败", () => {
    expect(approvalDeliveryPlan(item({ source: { kind: "sibling-dialog" } }))).toEqual({
      kind: "answer-dialog",
      sessionFile: "",
      dialogId: "",
    });
    expect(approvalDeliveryPlan(item({ source: { kind: "subagent-appeal" } }))).toEqual({
      kind: "cmdq-steer",
      cmdqTaskId: "",
      dialogId: "",
    });
  });
});

describe("approvalNotifySuperText", () => {
  it("带标题、编号、类型与裁决；备注有时一并带上", () => {
    const text = approvalNotifySuperText(item(), "同意", "只改灰度");
    expect(text).toContain("要不要直接改生产配置");
    expect(text).toContain("apq-1796000000000-ab");
    expect(text).toContain("类型：提问");
    expect(text).toContain("裁决：同意（只改灰度）");
    expect(text).toContain("请按这个裁决继续执行对应动作，并把结果汇报给用户");
    // 备注是空白 = 没备注，裁决行不带括号
    expect(approvalNotifySuperText(item(), "拒绝", "  ")).toContain("- 裁决：拒绝\n");
  });
});

describe("normalizeApprovalItem(s)", () => {
  it("hub 的一条原样穿过，可选字段缺省不带", () => {
    const raw = {
      id: "apq-1",
      source: { kind: "sibling-dialog", sessionFile: "/s.jsonl", sessionId: "s", dialogId: "ui-1", groupPath: "/g" },
      type: "permission",
      title: "高危命令确认：rm -rf dist",
      detail: "d",
      options: ["Allow once（仅本次允许）", "Deny（拒绝）"],
      agentAssessment: "需用户裁决",
      risk: "needs-user",
      status: "pending",
      createdAt: 5,
      expiresAt: 6,
      version: 1,
    };
    const parsed = normalizeApprovalItem(raw);
    expect(parsed).toEqual(raw);
    expect(normalizeApprovalItems({ ok: true, items: [raw, { junk: true }, null] })).toEqual([raw]);
  });

  it("宿主刚产出的项 id 是空串（等 hub 生成），不能当脏行丢掉", () => {
    expect(normalizeApprovalItem({ id: "", type: "permission", title: "t" })?.source).toEqual({
      kind: "orchestrator-decision",
    });
  });

  it("枚举演进不丢行：未知 kind / type / status / risk 退回安全值，risk 未知则不带", () => {
    const parsed = normalizeApprovalItem({
      id: "x",
      source: { kind: "some-future-kind", groupPath: "/g" },
      type: "brand-new",
      title: "t",
      status: "expired-soon",
      risk: "yolo",
      options: "not-an-array",
    });
    expect(parsed).toMatchObject({
      source: { kind: "orchestrator-decision", groupPath: "/g" },
      type: "question",
      status: "pending",
      options: [],
      detail: "",
      createdAt: 0,
      version: 1,
    });
    expect(parsed && "risk" in parsed).toBe(false);
  });

  it("缺 id / 标题的脏行丢弃；非对象响应给空列表", () => {
    expect(normalizeApprovalItem({ type: "question", title: "t" })).toBeNull();
    expect(normalizeApprovalItem({ id: "x", type: "question" })).toBeNull();
    expect(normalizeApprovalItems(null)).toEqual([]);
    expect(normalizeApprovalItems({ items: "nope" })).toEqual([]);
  });
});

describe("展示用标签与过期判定", () => {
  it("类型 / 状态有中文名，未知值原样返回", () => {
    expect(approvalTypeLabel("permission")).toBe("授权");
    expect(approvalTypeLabel("question")).toBe("提问");
    expect(approvalTypeLabel("status-advance")).toBe("状态推进");
    expect(approvalTypeLabel("acceptance")).toBe("验收");
    expect(approvalTypeLabel("mystery")).toBe("mystery");
    expect(approvalStatusLabel("withdrawn")).toBe("已撤回");
    expect(approvalStatusLabel("pending")).toBe("待裁决");
  });

  it("过了 expiresAt 才算过期；没有有效期（0）不算", () => {
    expect(approvalIsExpired({ expiresAt: 100 }, 99)).toBe(false);
    expect(approvalIsExpired({ expiresAt: 100 }, 100)).toBe(true);
    expect(approvalIsExpired({ expiresAt: 0 }, 9_999_999)).toBe(false);
  });
});

describe("待裁决会话定位（DSK-REQ-497）", () => {
  const sid = "01a25de4-8704-75f4-8aa3-28e8088cf38f";
  const file = "/home/u/.pi/agent/sessions/proj/20261210T0259_".concat(sid, ".jsonl");

  it("只数 pending；sessionFile 同时收绝对路径与 basename", () => {
    const idx = approvalPendingIndex([
      { status: "pending", source: { kind: "sibling-dialog", sessionFile: file } },
      { status: "decided", source: { kind: "sibling-dialog", sessionFile: file } },
      { status: "pending", source: { kind: "orchestrator-decision" } },
    ]);
    expect(idx.count).toBe(2);
    expect(idx.paths).toContain(file);
    expect(idx.paths).toContain(file.split("/").pop());
    expect(idx.sessionIds).toEqual([]);
  });

  it("subagent-appeal 的 sessionId 收进 sessionIds；空白串忽略", () => {
    const idx = approvalPendingIndex([
      { status: "pending", source: { kind: "subagent-appeal", cmdqTaskId: "t1", sessionId: sid } },
      { status: "pending", source: { kind: "subagent-appeal", cmdqTaskId: "t2", sessionId: "  " } },
    ]);
    expect(idx.count).toBe(2);
    expect(idx.sessionIds).toEqual([sid]);
  });

  it("行命中：绝对路径 / basename / `<ts>_<sid>.jsonl` 后缀三式；空索引不命中", () => {
    const idx = approvalPendingIndex([
      { status: "pending", source: { kind: "sibling-dialog", sessionFile: file, sessionId: sid } },
    ]);
    expect(approvalSessionHit(file, idx)).toBe(true);
    expect(approvalSessionHit("/some/other/mount/".concat(file.split("/").pop() ?? ""), idx)).toBe(true);
    expect(approvalSessionHit("/x/".concat("20261210T0259_", sid, ".jsonl"), idx)).toBe(true);
    expect(approvalSessionHit("/x/别的会话.jsonl", idx)).toBe(false);
    expect(approvalSessionHit(file, EMPTY_APPROVAL_PENDING)).toBe(false);
  });
});
