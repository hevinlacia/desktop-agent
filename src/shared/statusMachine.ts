/**
 * 需求状态机解析（REQ-425）。
 *
 * 背景：Panel 的 `/api/requirement/status-flow` 返回的 `statuses` 只按「子需求 / 问题家族 /
 * 常规需求」三分支给（`REQ_FLOW_STATUSES` / `SUB_REQ_STATUSES` / `ISSUE_STATUSES`），
 * **没有考虑 `config.projectStateMachines` 与 `category=面板改进` 的轻流程**，
 * 而写状态时（Panel 的 `ensure_status_for_requirement`）是认这两条的 —— 于是桌面端
 * 状态弹窗会给「面板改进」需求列出 WMS 全流程（需求澄清→…→已完成），点了必被服务端拒绝。
 *
 * 这里在客户端复刻 Panel 的选择规则（`src/util.rs ensure_status_for_requirement` 同源），
 * 保证弹窗列出的状态一定可通过：
 *
 *   panel 轻流程  ← category == 面板改进，或 projectStateMachines[project] == "panel"
 *   问题家族      ← category ∈ {线上问题, 测试问题, 性能问题}
 *   子需求        ← isSubReq
 *   其余          ← WMS 全流程
 *
 * 注意：状态列表是与 Panel 共享的常量，改 Panel 侧定义时要同步这里（有单测兜住行为）。
 * 根治方案是 Panel 的 status-flow 直接按项目机器返回（已另开需求跟进）。
 */

/** 面板轻流程（Panel `PANEL_STATUSES`）：待核实 → 修复中 → 待审查 → 已合并。 */
export const PANEL_MACHINE_STATUSES = ["待核实", "修复中", "待审查", "已合并", "已关闭"];

/** WMS 全流程（Panel `REQ_FLOW_STATUSES`）。经验总结 2026-12 已退役（PANEL-REQ-458）。 */
export const WMS_FLOW_STATUSES = [
  "需求澄清",
  "开发中",
  "自测中",
  "测试中",
  "人工核查",
  "发布就绪",
  "已完成",
];

/** 问题家族轻流程（Panel `ISSUE_STATUSES`）：线上问题 / 测试问题 / 性能问题。经验总结已退役。 */
export const ISSUE_STATUSES = ["排查中", "已定位", "已修复", "已关闭"];

/** 子需求独立状态机（Panel `SUB_REQ_STATUSES`）。 */
export const SUB_REQ_STATUSES = [
  "需求创建",
  "开发中",
  "自测中",
  "测试中",
  "发布就绪",
  "已合入",
  "已发布",
  "已取消",
];

/** 流水外标记状态：任何机器都可以挂起/恢复（Panel 侧一致）。 */
export const SUSPEND_STATUS = "挂起";

/** 问题家族 category（与 Panel `is_issue_category` 对齐）。 */
export const ISSUE_CATEGORIES = ["线上问题", "测试问题", "性能问题"];

/** Panel 的「面板轻流程」category 硬连线值。 */
export const PANEL_CATEGORY = "面板改进";

export type StatusMachineId = "panel" | "issue" | "sub" | "wms";

export interface StatusMachineResolution {
  id: StatusMachineId;
  /** 该机器允许的状态（含挂起；顺序与 Panel 一致，便于按流程渲染）。 */
  statuses: string[];
  /** 判定依据，用于 tooltip/日志（如「category=面板改进 → 面板轻流程」）。 */
  reason: string;
}

/**
 * 解析某需求应使用哪个状态机。
 *
 * @param projectMachines Panel `/api/config` 的 `projectStateMachines`（项目 → 机器 id）
 */
export function resolveStatusMachine(input: {
  category?: string | null;
  project?: string | null;
  isSubReq?: boolean;
  projectMachines?: Record<string, string> | null;
}): StatusMachineResolution {
  const category = (input.category ?? "").trim();
  const project = (input.project ?? "").trim();
  const machine = project ? (input.projectMachines?.[project] ?? "").trim() : "";
  const withSuspend = (statuses: string[]) =>
    statuses.includes(SUSPEND_STATUS) ? statuses : [...statuses, SUSPEND_STATUS];

  if (category === PANEL_CATEGORY) {
    return {
      id: "panel",
      statuses: withSuspend(PANEL_MACHINE_STATUSES),
      reason: `category=${PANEL_CATEGORY} → 面板轻流程`,
    };
  }
  if (machine === "panel") {
    return {
      id: "panel",
      statuses: withSuspend(PANEL_MACHINE_STATUSES),
      reason: `项目「${project}」配置为面板轻流程`,
    };
  }
  if (input.isSubReq) {
    return {
      id: "sub",
      statuses: withSuspend(SUB_REQ_STATUSES),
      reason: "子需求 → 独立轻量状态机",
    };
  }
  if (ISSUE_CATEGORIES.includes(category)) {
    return {
      id: "issue",
      statuses: withSuspend(ISSUE_STATUSES),
      reason: `category=${category} → 问题家族轻流程`,
    };
  }
  return {
    id: "wms",
    statuses: withSuspend(WMS_FLOW_STATUSES),
    reason: machine && machine !== "wms" ? `未识别状态机 ${machine} → 回落 WMS 全流程` : "默认 WMS 全流程",
  };
}
