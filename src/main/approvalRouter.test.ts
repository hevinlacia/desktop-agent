import { describe, expect, it } from "vitest";
import { appealSteerInput, decideApprovalItem, type ApprovalRouterDeps } from "./approvalRouter";
import type { ApprovalQueueItem } from "../shared/protocol";

function stored(source: ApprovalQueueItem["source"], over: Partial<ApprovalQueueItem> = {}): ApprovalQueueItem {
  return {
    id: "apq-1796000000000-ab",
    source,
    type: "question",
    title: "要不要直接改生产配置",
    detail: "背景",
    options: ["同意", "拒绝"],
    status: "decided",
    choice: "同意",
    decidedBy: "user",
    createdAt: 1_796_000_000_000,
    expiresAt: 1_796_000_000_000 + 24 * 3_600_000,
    version: 2,
    ...over,
  };
}

const SIBLING = stored({
  kind: "sibling-dialog",
  sessionFile: "/s/a.jsonl",
  sessionId: "a",
  dialogId: "ui-7-ab12cd34",
  groupPath: "/home/u/proj",
});
const APPEAL = stored({ kind: "subagent-appeal", cmdqTaskId: "cmdq-1", dialogId: "d-9", appealId: "ap-1" });
const ORCH = stored({ kind: "orchestrator-decision", sessionId: "s1", groupPath: "/home/u/proj" });

/** 全部通道可用的替身，并记下每条通道收到什么。 */
function rig(item: ApprovalQueueItem, over: Partial<ApprovalRouterDeps> = {}) {
  const log = {
    decide: [] as unknown[],
    answerDialog: [] as unknown[],
    steer: [] as unknown[],
    notifySuper: [] as unknown[],
  };
  const deps: ApprovalRouterDeps = {
    decide: async (req) => {
      log.decide.push(req);
      // hub 落库时会把请求里的 choice 记到条目上
      return { ...item, choice: req.choice };
    },
    answerDialog: async (...args) => {
      log.answerDialog.push(args);
      return { ok: true };
    },
    steer: async (...args) => {
      log.steer.push(args);
      return { ok: true };
    },
    notifySuper: async (...args) => {
      log.notifySuper.push(args);
      return "started";
    },
    ...over,
  };
  return { deps, log };
}

describe("decideApprovalItem：先在 hub 落裁决，再按 source.kind 回写", () => {
  it("sibling-dialog → 让宿主代答那个对话框（会话文件 + 对话框 id + 选项原文）", async () => {
    const { deps, log } = rig(SIBLING);
    const res = await decideApprovalItem({ id: SIBLING.id, choice: "同意", note: "只改灰度", version: 1 }, deps);
    expect(res).toEqual({ item: SIBLING, delivered: true });
    expect(log.decide).toEqual([{ id: SIBLING.id, choice: "同意", note: "只改灰度", version: 1 }]);
    expect(log.answerDialog).toEqual([["/s/a.jsonl", "ui-7-ab12cd34", "同意"]]);
    expect(log.steer).toHaveLength(0);
    expect(log.notifySuper).toHaveLength(0);
  });

  it("权限类（DSK-REQ-492）：点 Allow once → 选项原文逐字送达子会话，备注只留在 hub 记录", async () => {
    const PERM = stored(SIBLING.source, {
      type: "permission",
      title: "⚠️ 高危命令确认（详见上方 warning）：git push origin main",
      detail: "permission-gate: 命令命中高危规则：\n命令：git push origin main",
      options: ["Allow once（仅本次允许）", "Allow this shape for this session（本会话放行同类命令）", "Deny（拒绝）"],
      risk: "hard-deny",
      choice: "Allow once（仅本次允许）",
    });
    const { deps, log } = rig(PERM);
    const res = await decideApprovalItem(
      { id: PERM.id, choice: "Allow once（仅本次允许）", note: "只推这一条", version: 1 },
      deps,
    );
    expect(res.delivered).toBe(true);
    // 逐字送达：差一个字 permission-gate 就不认（未知文本会被读成放行）
    expect(log.answerDialog).toEqual([["/s/a.jsonl", "ui-7-ab12cd34", "Allow once（仅本次允许）"]]);
    expect(log.steer).toHaveLength(0);
    // 备注只记在 hub 裁决里：回写只有 choice，不让备注混进应答帧
    expect(log.decide[0]).toMatchObject({ note: "只推这一条" });
  });

  it("subagent-appeal → 往 cmdq 任务 stdin 写 extension_ui_response 应答帧", async () => {
    const { deps, log } = rig(APPEAL);
    const res = await decideApprovalItem({ id: APPEAL.id, choice: "Allow once（仅本次允许）", version: 1 }, deps);
    expect(res.delivered).toBe(true);
    expect(log.answerDialog).toHaveLength(0);
    expect(log.steer).toHaveLength(1);
    const [taskId, input] = log.steer[0] as [string, string];
    expect(taskId).toBe("cmdq-1");
    expect(JSON.parse(input)).toEqual({ type: "extension_ui_response", id: "d-9", value: "Allow once（仅本次允许）" });
    // 一行一个 JSON（worker 原样写进 stdin，由 runner 按行转发）
    expect(input).not.toContain("\n");
  });

  it("orchestrator-decision → 把裁决（含标题、备注）转告该分组的编排者", async () => {
    const { deps, log } = rig(ORCH);
    const res = await decideApprovalItem({ id: ORCH.id, choice: "拒绝", note: "先补测试", version: 1 }, deps);
    expect(res.delivered).toBe(true);
    const [text, groupPath] = log.notifySuper[0] as [string, string];
    expect(groupPath).toBe("/home/u/proj");
    expect(text).toContain("要不要直接改生产配置");
    expect(text).toContain("裁决：拒绝（先补测试）");
    expect(log.answerDialog).toHaveLength(0);
    expect(log.steer).toHaveLength(0);
  });

  it("回写用的是 hub 落库的那个 choice，不是请求里的原文（hub 会 trim）", async () => {
    const { deps, log } = rig({ ...SIBLING, choice: "Deny（拒绝）" }, { decide: async () => ({ ...SIBLING, choice: "Deny（拒绝）" }) });
    await decideApprovalItem({ id: SIBLING.id, choice: "x", version: 1 }, deps);
    expect(log.answerDialog).toEqual([["/s/a.jsonl", "ui-7-ab12cd34", "Deny（拒绝）"]]);
  });
});

describe("decideApprovalItem：回写失败不回滚裁决，如实带回原因", () => {
  it("status-advance 缺 groupPath：路由仍是转告编排者，但定位不到就报回写失败", async () => {
    const { deps, log } = rig(stored({ kind: "status-advance" }));
    const res = await decideApprovalItem({ id: "apq-1", choice: "同意", version: 1 }, deps);
    expect(res.delivered).toBe(false);
    expect(res.deliverError).toContain("缺少分组路径");
    expect(log.notifySuper).toHaveLength(0);
  });

  it("宿主代答被拒（对话框已被答掉 / 归属不符）", async () => {
    const { deps, log } = rig(SIBLING, { answerDialog: async () => ({ ok: false, error: "对话框已不在待答列表（可能已被作答/超时）" }) });
    const res = await decideApprovalItem({ id: SIBLING.id, choice: "同意", version: 1 }, deps);
    expect(res.item.status).toBe("decided");
    expect(res).toMatchObject({ delivered: false, deliverError: "对话框已不在待答列表（可能已被作答/超时）" });
    expect(log.decide).toHaveLength(1);
  });

  it("cmdq steer 被拒（任务已退出等）", async () => {
    const { deps } = rig(APPEAL, { steer: async () => ({ ok: false, error: "HTTP 409：任务状态为 done，仅 running 任务可注入" }) });
    const res = await decideApprovalItem({ id: APPEAL.id, choice: "A", version: 1 }, deps);
    expect(res).toMatchObject({ delivered: false, deliverError: "HTTP 409：任务状态为 done，仅 running 任务可注入" });
  });

  it("编排者不存在 / 卡在对话框上：promptSuper 抛错也算回写失败", async () => {
    const { deps } = rig(ORCH, { notifySuper: async () => { throw new Error("这个分组没有配置编排者"); } });
    const res = await decideApprovalItem({ id: ORCH.id, choice: "同意", version: 1 }, deps);
    expect(res).toMatchObject({ delivered: false, deliverError: "这个分组没有配置编排者" });
    const odd = rig(ORCH, { notifySuper: async () => { throw "裸字符串"; } });
    expect((await decideApprovalItem({ id: ORCH.id, choice: "同意", version: 1 }, odd.deps)).deliverError).toBe("裸字符串");
  });

  it("条目缺定位字段（会话 / 对话框 / 任务 id）时不乱发，直接报缺什么", async () => {
    const noFile = rig(stored({ kind: "sibling-dialog", dialogId: "ui-1" }));
    expect((await decideApprovalItem({ id: "x", choice: "A", version: 1 }, noFile.deps)).deliverError).toContain("缺少会话或对话框编号");
    expect(noFile.log.answerDialog).toHaveLength(0);
    const noTask = rig(stored({ kind: "subagent-appeal", appealId: "ap-1" }));
    expect((await decideApprovalItem({ id: "x", choice: "A", version: 1 }, noTask.deps)).deliverError).toContain("缺少 cmdq 任务或对话框编号");
    expect(noTask.log.steer).toHaveLength(0);
  });
});

describe("decideApprovalItem：hub 没落裁决就不回写", () => {
  it("hub 拒绝（409 / 404 / 不可达）原样抛出，不碰任何回写通道", async () => {
    const { deps, log } = rig(SIBLING, { decide: async () => { throw new Error("这条已被裁决：Deny（拒绝）（user）"); } });
    await expect(decideApprovalItem({ id: SIBLING.id, choice: "同意", version: 1 }, deps)).rejects.toThrow("这条已被裁决");
    expect(log.answerDialog).toHaveLength(0);
    expect(log.steer).toHaveLength(0);
    expect(log.notifySuper).toHaveLength(0);
  });

  it("没带 version：不发裁决请求（乐观锁的基线必须来自列表）", async () => {
    const { deps, log } = rig(SIBLING);
    await expect(decideApprovalItem({ id: SIBLING.id, choice: "同意" }, deps)).rejects.toThrow("缺少待决项版本号");
    expect(log.decide).toHaveLength(0);
  });
});

describe("appealSteerInput", () => {
  it("与 subagent 扩展给用户的回写示例同款：一行 JSON、选项原文放在 value", () => {
    expect(appealSteerInput('ui-1"a', '允许 "quoted"')).toBe(
      '{"type":"extension_ui_response","id":"ui-1\\"a","value":"允许 \\"quoted\\""}',
    );
  });
});
