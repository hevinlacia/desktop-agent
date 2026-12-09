/**
 * 队列面板里「子 agent 运行」的归属筛选（REQ-403 遗留问题 → DSK-REQ-490 精确化）。
 *
 * 子 agent 日志（`~/.pi/agent/subagent-logs/`）的 meta 早期只写 agent / task / cwd，
 * **没有 sessionId**，所以那时只能按 cwd 近似归属：subagent 继承发起方会话的 cwd，
 * 同目录的会话会互相看到（正是 DSK-REQ-490 里「本会话看到从未派发过的 explorer」的成因）。
 *
 * DSK-REQ-489 起扩展落盘 meta 带 `rootSessionId`（嵌套链最外层会话；顶层派发 = 派发方自己的会话），
 * 这里据此**精确**归属；只有旧 meta（无 rootSessionId）才回落到 cwd 近似，
 * 并在行数据上带 `attribution: "cwd-fallback"`（UI 标注「按目录近似」）。
 */
import type { SubagentRunInfo } from "@shared/protocol";

export type RunScope = "all" | "session";

/**
 * 一条运行的归属口径：
 * - `session`：meta 的 rootSessionId 精确命中当前会话。
 * - `cwd-fallback`：旧 meta 没有 rootSessionId，只能按同目录近似归属。
 * - `other`：属于别的会话（或完全无法归属）。
 */
export type RunAttribution = "session" | "cwd-fallback" | "other";

/** 带归属标记的运行行（渲染层用来标注「按目录近似」）。 */
export interface AttributedSubagentRun extends SubagentRunInfo {
  attribution: RunAttribution;
}

export interface RunFilterContext {
  scope: RunScope;
  /** 当前会话 id（精确归属判据，来自渲染层 store）。 */
  sessionId?: string | null;
  /** 当前会话 cwd（旧 meta 回落用）。 */
  cwd?: string | null;
}

function normalizeCwd(path: string | undefined | null): string {
  return (path ?? "").trim().replace(/\/+$/, "");
}

/** 这条子 agent 运行是否可能属于 cwd 这个会话（目录近似；cwd 缺失视为不可归属）。 */
export function runMatchesCwd(run: SubagentRunInfo, cwd: string | null | undefined): boolean {
  const target = normalizeCwd(cwd);
  if (!target) return false;
  return normalizeCwd(run.cwd) === target;
}

/**
 * 单条运行的归属判定。
 *
 * meta 有 rootSessionId 时以它为准（精确，**不再看 cwd**）：同目录别的会话的运行
 * 明确归 `other`，否则「本会话」又会被目录近似污染（DSK-REQ-490 的原始症状）。
 * 没有 rootSessionId（旧版扩展落的 meta）才回落到 cwd 近似，且标记成 `cwd-fallback`。
 */
export function attributeRun(
  run: SubagentRunInfo,
  sessionId?: string | null,
  cwd?: string | null,
): RunAttribution {
  const rootSessionId = (run.rootSessionId ?? "").trim();
  const current = (sessionId ?? "").trim();
  if (rootSessionId) return rootSessionId === current ? "session" : "other";
  // 旧 meta：只知道目录，没有会话身份
  return runMatchesCwd(run, cwd) ? "cwd-fallback" : "other";
}

/**
 * 按面板筛选口径挑出可见的子 agent 运行并打上归属标记。
 * `all` = 不筛（本机全部，仍带归属标记供 UI 标注）；`session` = 只留归属当前会话的。
 */
export function visibleSubagentRuns(
  runs: readonly SubagentRunInfo[],
  ctx: RunFilterContext,
): AttributedSubagentRun[] {
  const attributed = runs.map((run) => ({ ...run, attribution: attributeRun(run, ctx.sessionId, ctx.cwd) }));
  if (ctx.scope === "all") return attributed;
  return attributed.filter((run) => run.attribution !== "other");
}

/** 其中真正在跑的数量（「N 在跑」计数要跟筛选口径一致，否则数字会虚高）。 */
export function runningSubagentCount(runs: readonly SubagentRunInfo[]): number {
  return runs.filter((run) => run.state === "running").length;
}
