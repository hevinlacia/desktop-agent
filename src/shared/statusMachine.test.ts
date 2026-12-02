import { describe, expect, it } from "vitest";
import {
  ISSUE_STATUSES,
  PANEL_MACHINE_STATUSES,
  SUB_REQ_STATUSES,
  SUSPEND_STATUS,
  WMS_FLOW_STATUSES,
  resolveStatusMachine,
} from "./statusMachine";

describe("resolveStatusMachine（REQ-425）", () => {
  it("category=面板改进 → 面板轻流程（不能出现 WMS 全流程状态）", () => {
    const r = resolveStatusMachine({ category: "面板改进", project: "agent-panel" });
    expect(r.id).toBe("panel");
    expect(r.statuses).toEqual([...PANEL_MACHINE_STATUSES, SUSPEND_STATUS]);
    expect(r.statuses).not.toContain("测试中");
  });

  it("项目配置为 panel 机器时即便 category 是别的也走轻流程", () => {
    const r = resolveStatusMachine({
      category: "需求",
      project: "demo",
      projectMachines: { demo: "panel" },
    });
    expect(r.id).toBe("panel");
    expect(r.reason).toContain("面板轻流程");
  });

  it("category=面板改进 优先于项目机器配置（Panel 数据级不变量）", () => {
    const r = resolveStatusMachine({
      category: "面板改进",
      project: "WMS",
      projectMachines: { WMS: "wms" },
    });
    expect(r.id).toBe("panel");
  });

  it("问题家族 → 轻流程状态", () => {
    for (const category of ["线上问题", "测试问题", "性能问题"]) {
      const r = resolveStatusMachine({ category, project: "WMS" });
      expect(r.id).toBe("issue");
      expect(r.statuses).toEqual([...ISSUE_STATUSES, SUSPEND_STATUS]);
    }
  });

  it("子需求 → 子需求状态机", () => {
    const r = resolveStatusMachine({ category: "需求", isSubReq: true });
    expect(r.id).toBe("sub");
    expect(r.statuses).toEqual([...SUB_REQ_STATUSES, SUSPEND_STATUS]);
  });

  it("默认走 WMS 全流程，且挂起不重复", () => {
    const r = resolveStatusMachine({ category: "需求", project: "WMS" });
    expect(r.id).toBe("wms");
    expect(r.statuses).toEqual([...WMS_FLOW_STATUSES, SUSPEND_STATUS]);
    expect(r.statuses.filter((s) => s === SUSPEND_STATUS)).toHaveLength(1);
  });

  it("未知机器 id 回落 WMS 全流程并说明原因", () => {
    const r = resolveStatusMachine({
      category: "需求",
      project: "demo",
      projectMachines: { demo: "future-machine" },
    });
    expect(r.id).toBe("wms");
    expect(r.reason).toContain("future-machine");
  });
});
