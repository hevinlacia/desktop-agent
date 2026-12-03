/**
 * 队列面板里「子 agent 运行」的归属筛选（REQ-403 遗留问题）。
 *
 * 子 agent 日志（`~/.pi/agent/subagent-logs/`）只写 agent / task / cwd，**没有 sessionId**，
 * 所以它天生无法精确按会话过滤。之前这份列表无视「本会话」筛选全量展示，导致看起来
 * 「这个会话提交了一大堆任务」。这里用 cwd 做近似归属：subagent 继承发起方会话的 cwd，
 * 同目录的会话会互相看到（UI 上要标注是近似口径）。
 */
import type { SubagentRunInfo } from "@shared/protocol";

export type RunScope = "all" | "session";

function normalizeCwd(path: string | undefined | null): string {
  return (path ?? "").trim().replace(/\/+$/, "");
}

/** 这条子 agent 运行是否可能属于 cwd 这个会话（目录近似；cwd 缺失视为不可归属）。 */
export function runMatchesCwd(run: SubagentRunInfo, cwd: string | null | undefined): boolean {
  const target = normalizeCwd(cwd);
  if (!target) return false;
  return normalizeCwd(run.cwd) === target;
}

/** 按面板筛选口径挑出可见的子 agent 运行；`all` = 不筛（本机全部）。 */
export function visibleSubagentRuns(
  runs: readonly SubagentRunInfo[],
  scope: RunScope,
  cwd: string | null | undefined,
): SubagentRunInfo[] {
  if (scope === "all") return [...runs];
  return runs.filter((run) => runMatchesCwd(run, cwd));
}

/** 其中真正在跑的数量（「N 在跑」计数要跟筛选口径一致，否则数字会虚高）。 */
export function runningSubagentCount(runs: readonly SubagentRunInfo[]): number {
  return runs.filter((run) => run.state === "running").length;
}
