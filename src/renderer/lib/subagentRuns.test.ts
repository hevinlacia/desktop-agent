import { describe, expect, it } from "vitest";
import type { SubagentRunInfo } from "@shared/protocol";
import { runMatchesCwd, runningSubagentCount, visibleSubagentRuns } from "./subagentRuns";

function run(id: string, cwd: string | undefined, state: SubagentRunInfo["state"] = "running"): SubagentRunInfo {
  return {
    id,
    agent: "code-reviewer",
    task: "审查",
    cwd,
    startedAtMs: 1,
    state,
    stdoutPath: `/logs/${id}.jsonl`,
  };
}

const runs = [
  run("wms-1", "/home/hevin/Developer/company/云仓/WMS"),
  run("wms-2", "/home/hevin/Developer/company/云仓/WMS/"),
  run("da-1", "/home/hevin/Developer/tools/desktop-agent", "done"),
  run("no-cwd", undefined),
];

describe("visibleSubagentRuns 子 agent 归属筛选", () => {
  it("全部：一条不少（本机所有会话的都在）", () => {
    expect(visibleSubagentRuns(runs, "all", "/home/hevin/Developer/tools/desktop-agent")).toHaveLength(4);
  });

  it("本会话：只留同目录的（末尾斜杠归一化）", () => {
    const visible = visibleSubagentRuns(runs, "session", "/home/hevin/Developer/company/云仓/WMS");
    expect(visible.map((r) => r.id)).toEqual(["wms-1", "wms-2"]);
  });

  it("cwd 缺失的运行不能归到任何会话（否则又变成全量展示）", () => {
    expect(runMatchesCwd(run("x", undefined), "/tmp")).toBe(false);
    expect(runMatchesCwd(run("y", "/tmp"), null)).toBe(false);
  });

  it("在跑计数跟着筛选走，不再把别的会话的算进来", () => {
    const visible = visibleSubagentRuns(runs, "session", "/home/hevin/Developer/tools/desktop-agent");
    expect(runningSubagentCount(visible)).toBe(0);
    expect(runningSubagentCount(visibleSubagentRuns(runs, "all", null))).toBe(3);
  });
});
