import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findMetaForOutputFile, listSubagentRuns } from "./subagentLogs";

/**
 * findMetaForOutputFile（DSH-REQ-466）：cmdq 派发的运行只有 outputFile（.log），
 * 真 meta.json 在 subagent-logs 里，靠 meta 自带的 outputFile / cmdqTaskId 反查。
 * 这里用临时目录当日志根，按实现的日期目录口径（UTC，今天往前数）造夹具。
 */
let root: string;

/** 与实现一致的日期目录名（UTC，往前数 offsetDays 天）。 */
const dayDir = (offsetDays: number) =>
  path.join(root, new Date(Date.now() - offsetDays * 86_400_000).toISOString().slice(0, 10));

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "subagent-logs-findmeta-"));

  // 昨天：meta 带 outputFile（精确匹配路径）
  const base1 = path.join(dayDir(1), "stamp1-123-code-reviewer-aaaaaa");
  await fs.mkdir(path.dirname(base1), { recursive: true });
  await fs.writeFile(
    `${base1}.meta.json`,
    JSON.stringify({
      agent: "code-reviewer",
      model: "llm-provider-router/high-model-auto",
      cmdqTaskId: "cmdq-100-aaa",
      outputFile: "/home/x/cmdq/output/cmdq-100-aaa.log",
      startedAt: new Date(Date.now() - 3_600_000).toISOString(),
    }),
  );

  // 今天：meta 只有 cmdqTaskId（按 outputFile 匹配不上，退回按文件名反推的任务 id 兼容）
  const base2 = path.join(dayDir(0), "stamp2-456-tester-bbbbbb");
  await fs.mkdir(path.dirname(base2), { recursive: true });
  await fs.writeFile(
    `${base2}.meta.json`,
    JSON.stringify({
      agent: "tester",
      model: "llm-provider-router/low-model-auto",
      cmdqTaskId: "cmdq-200-bbb",
      startedAt: new Date(Date.now() - 600_000).toISOString(),
    }),
  );
});

describe("嵌套派发标注（DSK-REQ-489）", () => {
  it("listSubagentRuns 透传 meta 里的 dispatchedBy/dispatchDepth（嵌套）并跳过 cmdq 派发", async () => {
    const nestedRoot = await fs.mkdtemp(path.join(os.tmpdir(), "subagent-logs-nested-"));
    try {
      const day = path.join(nestedRoot, new Date().toISOString().slice(0, 10));
      // 嵌套本地运行：dispatchedBy 非空
      const nested = path.join(day, "stamp-111-worker-xxxxxx");
      await fs.mkdir(day, { recursive: true });
      await fs.writeFile(
        `${nested}.meta.json`,
        JSON.stringify({
          agent: "explorer",
          cwd: "/tmp/repo",
          dispatchedBy: "worker",
          dispatchDepth: 1,
          rootSessionId: "root-session-1",
          startedAt: new Date(Date.now() - 120_000).toISOString(),
          task: "嵌套探索",
        }),
      );
      await fs.writeFile(`${nested}.stdout.jsonl`, `{"type":"agent_settled"}\n`);
      // 顶层派发：dispatchedBy 为 null 不带字段
      const direct = path.join(day, "stamp-222-main-yyyyyy");
      await fs.writeFile(
        `${direct}.meta.json`,
        JSON.stringify({
          agent: "worker",
          dispatchedBy: null,
          dispatchDepth: 0,
          startedAt: new Date(Date.now() - 60_000).toISOString(),
          task: "顶层实现",
        }),
      );
      await fs.writeFile(`${direct}.stdout.jsonl`, `{"type":"agent_settled"}\n`);
      // cmdq 派发：即使嵌套也归队列视图，不进本地列表
      const cmdqRun = path.join(day, "stamp-333-worker-zzzzzz");
      await fs.writeFile(
        `${cmdqRun}.meta.json`,
        JSON.stringify({
          agent: "explorer",
          dispatchedBy: "worker",
          dispatchDepth: 1,
          dispatch: "cmdq",
          startedAt: new Date(Date.now() - 30_000).toISOString(),
          task: "嵌套队列运行",
        }),
      );

      const res = await listSubagentRuns({ root: nestedRoot });
      expect(res.ok).toBe(true);
      const byId = new Map(res.runs.map((r) => [r.id, r]));
      const nestedRun = byId.get("stamp-111-worker-xxxxxx");
      expect(nestedRun?.dispatchedBy).toBe("worker");
      expect(nestedRun?.dispatchDepth).toBe(1);
      // DSK-REQ-490：根会话 id 透传给渲染层做精确归属
      expect(nestedRun?.rootSessionId).toBe("root-session-1");
      expect(nestedRun?.state).toBe("done");
      // 顶层运行不带嵌套字段
      const directRun = byId.get("stamp-222-main-yyyyyy");
      expect(directRun?.dispatchedBy).toBeUndefined();
      expect(directRun?.dispatchDepth).toBeUndefined();
      // 旧 meta（`dispatchedBy: null` 的 489 前口径）无 rootSessionId，渲染层据此回落 cwd
      expect(directRun?.rootSessionId).toBeUndefined();
      // cmdq 派发不进本地列表
      expect(byId.has("stamp-333-worker-zzzzzz")).toBe(false);
    } finally {
      await fs.rm(nestedRoot, { recursive: true, force: true });
    }
  });

  it("findMetaForOutputFile 返回派发者字段", async () => {
    const base = path.join(dayDir(0), "stamp4-789-explorer-cccccc");
    await fs.mkdir(path.dirname(base), { recursive: true });
    await fs.writeFile(
      `${base}.meta.json`,
      JSON.stringify({
        agent: "explorer",
        cmdqTaskId: "cmdq-300-ccc",
        dispatchedBy: "worker",
        dispatchDepth: 1,
        rootSessionId: "root-session-9",
        startedAt: new Date(Date.now() - 30_000).toISOString(),
      }),
    );
    const meta = await findMetaForOutputFile("/home/x/cmdq/output/cmdq-300-ccc.log", root);
    expect(meta?.dispatchedBy).toBe("worker");
    expect(meta?.dispatchDepth).toBe(1);
    expect(meta?.rootSessionId).toBe("root-session-9");
  });
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("findMetaForOutputFile（DSH-REQ-466）", () => {
  it("按 meta.outputFile 精确匹配", async () => {
    const meta = await findMetaForOutputFile("/home/x/cmdq/output/cmdq-100-aaa.log", root);
    expect(meta?.agent).toBe("code-reviewer");
    expect(meta?.model).toBe("llm-provider-router/high-model-auto");
  });

  it("outputFile 对不上时按文件名反推 cmdqTaskId 兼容", async () => {
    const meta = await findMetaForOutputFile("/elsewhere/cmdq-200-bbb.log", root);
    expect(meta?.agent).toBe("tester");
  });

  it("找不到返回 null（UI 退回无 meta 展示）", async () => {
    expect(await findMetaForOutputFile("/x/cmdq-999-zzz.log", root)).toBeNull();
  });
});
