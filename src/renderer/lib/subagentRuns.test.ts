import { describe, expect, it } from "vitest";
import type { SubagentRunInfo } from "@shared/protocol";
import {
  attributeRun,
  runMatchesCwd,
  runningSubagentCount,
  visibleSubagentRuns,
} from "./subagentRuns";

const SESSION_A = "01a258a5-50d8-7785-a8ae-b45d30e217ac";
const SESSION_B = "01a255dd-3f5c-7785-a8ae-b4595759b42c";
const CWD_TOOLS = "/home/hevin/Developer/tools";

function run(
  id: string,
  cwd: string | undefined,
  state: SubagentRunInfo["state"] = "running",
  rootSessionId?: string,
): SubagentRunInfo {
  return {
    id,
    agent: "code-reviewer",
    task: "审查",
    cwd,
    ...(rootSessionId ? { rootSessionId } : {}),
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

/** DSK-REQ-490 场景：同目录两个会话 + 旧 meta（无 rootSessionId）。 */
const mixed = [
  run("a-exact", CWD_TOOLS, "running", SESSION_A),
  run("b-exact", CWD_TOOLS, "running", SESSION_B),
  run("legacy-same-dir", CWD_TOOLS, "done"),
  run("legacy-other-dir", "/home/hevin/Developer/company/云仓/WMS", "done"),
  // 同目录 + 别的会话的 rootSessionId：必须归 other（不能因 cwd 相同又串显）
  run("b-other-dir", "/home/hevin/Developer/company/云仓/WMS", "running", SESSION_B),
];

describe("visibleSubagentRuns 子 agent 归属筛选", () => {
  it("全部：一条不少（本机所有会话的都在）", () => {
    expect(visibleSubagentRuns(runs, { scope: "all", cwd: "/home/hevin/Developer/tools/desktop-agent" })).toHaveLength(4);
  });

  it("本会话：旧 meta（无 rootSessionId）按同目录回落（末尾斜杠归一化）", () => {
    const visible = visibleSubagentRuns(runs, { scope: "session", cwd: "/home/hevin/Developer/company/云仓/WMS" });
    expect(visible.map((r) => r.id)).toEqual(["wms-1", "wms-2"]);
    expect(visible.every((r) => r.attribution === "cwd-fallback")).toBe(true);
  });

  it("cwd 缺失的运行不能归到任何会话（否则又变成全量展示）", () => {
    expect(runMatchesCwd(run("x", undefined), "/tmp")).toBe(false);
    expect(runMatchesCwd(run("y", "/tmp"), null)).toBe(false);
  });

  it("在跑计数跟着筛选走，不再把别的会话的算进来", () => {
    const visible = visibleSubagentRuns(runs, { scope: "session", cwd: "/home/hevin/Developer/tools/desktop-agent" });
    expect(runningSubagentCount(visible)).toBe(0);
    expect(runningSubagentCount(visibleSubagentRuns(runs, { scope: "all", cwd: null }))).toBe(3);
  });
});

describe("DSK-REQ-490 rootSessionId 精确归属", () => {
  it("本会话：只留 rootSessionId 命中的 + 旧 meta 回落项，同目录别的会话的运行不可见", () => {
    const visible = visibleSubagentRuns(mixed, { scope: "session", sessionId: SESSION_A, cwd: CWD_TOOLS });
    expect(visible.map((r) => r.id)).toEqual(["a-exact", "legacy-same-dir"]);
    expect(visible.map((r) => r.attribution)).toEqual(["session", "cwd-fallback"]);
  });

  it("换个会话：可见集随之互换（同一条精确运行不会两边都显示）", () => {
    const visible = visibleSubagentRuns(mixed, { scope: "session", sessionId: SESSION_B, cwd: CWD_TOOLS });
    expect(visible.map((r) => r.id)).toEqual(["b-exact", "legacy-same-dir", "b-other-dir"]);
    expect(visible.filter((r) => r.attribution === "session").map((r) => r.id)).toEqual(["b-exact", "b-other-dir"]);
  });

  it("精确信息优先：meta 有 rootSessionId 时不再看 cwd（别的目录也照归属）", () => {
    expect(attributeRun(run("x", "/somewhere/else", "running", SESSION_A), SESSION_A, CWD_TOOLS)).toBe("session");
    expect(attributeRun(run("y", CWD_TOOLS, "running", SESSION_B), SESSION_A, CWD_TOOLS)).toBe("other");
  });

  it("旧 meta 回落口径：同目录 = cwd-fallback，别的目录/无 cwd = other", () => {
    expect(attributeRun(run("legacy", CWD_TOOLS), SESSION_A, CWD_TOOLS)).toBe("cwd-fallback");
    expect(attributeRun(run("legacy-away", "/elsewhere"), SESSION_A, CWD_TOOLS)).toBe("other");
    expect(attributeRun(run("legacy-nocwd", undefined), SESSION_A, CWD_TOOLS)).toBe("other");
  });

  it("当前会话未知时不精确匹配：退回旧口径（只会得到 cwd-fallback）", () => {
    expect(attributeRun(run("a", CWD_TOOLS, "running", SESSION_A), null, CWD_TOOLS)).toBe("other");
    const visible = visibleSubagentRuns(mixed, { scope: "session", sessionId: null, cwd: CWD_TOOLS });
    expect(visible.map((r) => r.id)).toEqual(["legacy-same-dir"]);
  });

  it("全部视图不筛，但仍带归属标记（UI 可据此标注）", () => {
    const all = visibleSubagentRuns(mixed, { scope: "all", sessionId: SESSION_A, cwd: CWD_TOOLS });
    expect(all).toHaveLength(mixed.length);
    expect(all.find((r) => r.id === "b-exact")?.attribution).toBe("other");
    expect(all.find((r) => r.id === "legacy-same-dir")?.attribution).toBe("cwd-fallback");
  });
});
