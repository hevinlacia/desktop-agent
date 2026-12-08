/**
 * 审批队列的裁决路由（DSH-REQ-480）：hub 落裁决 → 按 `source.kind` 把结果回写给发起方。
 *
 * 为什么要路由：待决项的 SSOT 在 hub，但 hub 碰不到宿主里挂着的对话框，也碰不到 cmdq 子进程的
 * stdin。所以「裁决」与「回写」是两步，而且**先裁决后回写、回写失败不回滚**：
 * - 先落裁决：hub 是唯一记账方，version 乐观锁在这里挡住并发裁决（同一条只会有一个赢家）；
 * - 再回写：三条通道各有各的失败方式（对话框已被答掉 / 任务已退出 / 编排者不存在），
 *   失败如实带回 `delivered:false + deliverError`，让用户看见，而不是悄悄当成成功。
 *
 * 依赖全部注入（不碰 agent / fetch），整条路由可以脱离 Electron 单测。
 */
import type { ApprovalQueueItem } from "../shared/protocol";
import { approvalDeliveryPlan, approvalNotifySuperText } from "@shared/approval-queue";

export interface ApprovalRouterDeps {
  /** 在 hub 落裁决（version 乐观锁）。失败抛错，message 是可直接展示的文案。 */
  decide: (req: { id: string; choice: string; note?: string; version: number }) => Promise<ApprovalQueueItem>;
  /** 让宿主替用户作答一个还挂着的对话框；对话框不在了 / 归属不符时 ok:false 带原因。 */
  answerDialog: (sessionFile: string, dialogId: string, choice: string) => Promise<{ ok: boolean; error?: string }>;
  /** 往 cmdq 任务 stdin 写一行（子 agent 申诉的回写通道）。 */
  steer: (cmdqTaskId: string, input: string) => Promise<{ ok: boolean; error?: string }>;
  /** 把裁决转告分组编排者（找不到 / 编排者卡住时抛错）。 */
  notifySuper: (text: string, groupPath: string) => Promise<unknown>;
}

export interface ApprovalDecideOutcome {
  item: ApprovalQueueItem;
  delivered: boolean;
  deliverError?: string;
}

/**
 * 子 agent 应答帧：runner 把整行原样转进子 agent 的 RPC fifo，形状与 pi 的
 * `extension_ui_response` 一致（与 subagent 扩展自己给的回写示例同款）。
 */
export function appealSteerInput(dialogId: string, choice: string): string {
  return JSON.stringify({ type: "extension_ui_response", id: dialogId, value: choice });
}

/** 回写一条**已裁决**的待决项；任何失败都收敛成 delivered:false，不抛。 */
async function deliverApproval(
  item: ApprovalQueueItem,
  choice: string,
  note: string | undefined,
  deps: ApprovalRouterDeps,
): Promise<{ delivered: boolean; deliverError?: string }> {
  const plan = approvalDeliveryPlan(item);
  try {
    switch (plan.kind) {
      case "answer-dialog": {
        if (!plan.sessionFile || !plan.dialogId) throw new Error("这条待决项缺少会话或对话框编号，无法代答");
        const res = await deps.answerDialog(plan.sessionFile, plan.dialogId, choice);
        if (!res.ok) throw new Error(res.error || "宿主代答失败");
        return { delivered: true };
      }
      case "cmdq-steer": {
        if (!plan.cmdqTaskId || !plan.dialogId) throw new Error("这条待决项缺少 cmdq 任务或对话框编号，无法回写给子 agent");
        const res = await deps.steer(plan.cmdqTaskId, appealSteerInput(plan.dialogId, choice));
        if (!res.ok) throw new Error(res.error || "回写子 agent 失败");
        return { delivered: true };
      }
      case "notify-super": {
        // 缺 groupPath 的 status-advance 也走这里：路由成立，定位不到编排者就如实报回写失败。
        if (!plan.groupPath) throw new Error("这条待决项缺少分组路径，无法定位编排者");
        await deps.notifySuper(approvalNotifySuperText(item, choice, note), plan.groupPath);
        return { delivered: true };
      }
    }
  } catch (err) {
    return { delivered: false, deliverError: err instanceof Error ? err.message : String(err) };
  }
}

/** 裁决 + 回写。hub 落裁决失败（含 409 冲突 / 404）直接抛错——没裁决成功就没有可回写的东西。 */
export async function decideApprovalItem(
  args: { id: string; choice: string; note?: string; version?: number },
  deps: ApprovalRouterDeps,
): Promise<ApprovalDecideOutcome> {
  if (args.version === undefined || !Number.isInteger(args.version) || args.version < 1) {
    throw new Error("缺少待决项版本号（裁决必须基于列表里读到的版本），请刷新后重试");
  }
  const item = await deps.decide({ id: args.id, choice: args.choice, note: args.note, version: args.version });
  // 回写以 hub 落库的 choice 为准（hub 会 trim；万一不一致，记账与回写必须是同一个值）。
  const delivered = await deliverApproval(item, item.choice || args.choice, item.note ?? args.note, deps);
  return { item, ...delivered };
}
