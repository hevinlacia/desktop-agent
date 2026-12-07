import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findMetaForOutputFile } from "./subagentLogs";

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
