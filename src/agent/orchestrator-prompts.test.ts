import { describe, expect, it } from "vitest";
import { orchestratorPromptFiles } from "./orchestrator-prompts";

const never = () => false;

describe("orchestratorPromptFiles", () => {
  it("base 与角色文件都存在时按序返回两个路径", () => {
    const exists = (p: string) => !p.endsWith("nope");
    const files = orchestratorPromptFiles({
      agentDir: "/home/u/.pi/agent",
      groupPath: "/home/u/Developer/tools",
      exists,
    });
    expect(files).toEqual([
      "/home/u/.pi/agent/orchestrators/base.md",
      "/home/u/.pi/agent/orchestrators/tools-orchestrator.md",
    ]);
  });

  it("角色按分组目录名小写解析（WMS → wms）", () => {
    const seen: string[] = [];
    orchestratorPromptFiles({
      agentDir: "/a",
      groupPath: "/home/u/Developer/company/云仓/WMS/",
      exists: (p) => {
        seen.push(p);
        return true;
      },
    });
    expect(seen.some((p) => p.endsWith("/wms-orchestrator.md"))).toBe(true);
  });

  it("角色文件不存在时只注入 base", () => {
    const exists = (p: string) => p.endsWith("/base.md");
    const files = orchestratorPromptFiles({ agentDir: "/a", groupPath: "/g/unknown", exists });
    expect(files).toEqual(["/a/orchestrators/base.md"]);
  });

  it("base 也不存在时返回空数组（不注入字面路径）", () => {
    expect(orchestratorPromptFiles({ agentDir: "/a", groupPath: "/g/tools", exists: never })).toEqual([]);
  });

  it("agentDir 尾斜杠不产生双斜杠", () => {
    const files = orchestratorPromptFiles({
      agentDir: "/a/",
      groupPath: "/g/tools",
      exists: (p) => !p.includes("//"),
    });
    expect(files.every((p) => !p.includes("//"))).toBe(true);
  });
});
