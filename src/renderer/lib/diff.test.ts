import { describe, expect, it } from "vitest";
import { annotateDiff, diffStatLabel, filePatch, splitPatchByFile } from "./diff";

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 111..222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,4 @@",
  " const x = 1;",
  "-const y = 2;",
  "+const y = 3;",
  "+const z = 4;",
  "diff --git a/src/b.ts b/src/b.ts",
  "+++ b/src/b.ts",
  "@@ -1 +1 @@",
  "-old",
  "+new",
].join("\n");

describe("splitPatchByFile", () => {
  it("按文件切段，key 用新路径", () => {
    const map = splitPatchByFile(PATCH);
    expect([...map.keys()]).toEqual(["src/a.ts", "src/b.ts"]);
    expect(map.get("src/b.ts")).toContain("+new");
  });

  it("空 patch 给空表", () => {
    expect(splitPatchByFile(undefined).size).toBe(0);
    expect(splitPatchByFile("").size).toBe(0);
  });

  it("重命名取 +++ 行给出的新路径", () => {
    const rename = [
      "diff --git a/old.ts b/new.ts",
      "similarity index 90%",
      "--- a/old.ts",
      "+++ b/new.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    ].join("\n");
    expect([...splitPatchByFile(rename).keys()]).toEqual(["new.ts"]);
  });
});

describe("filePatch", () => {
  it("命中精确路径", () => {
    expect(filePatch(PATCH, "src/a.ts")).toContain("const z = 4;");
  });

  it("缺失时有兜底匹配，实在没有给空串", () => {
    expect(filePatch(PATCH, "/abs/src/a.ts")).toContain("const z = 4;");
    expect(filePatch(PATCH, "nope.ts")).toBe("");
    expect(filePatch(undefined, "a.ts")).toBe("");
  });
});

describe("annotateDiff", () => {
  it("只有 hunk 内的 +/- 才算增删；文件头行被跳过，@@ 为 hunk 类（REQ-380 双列行号语义）", () => {
    const lines = annotateDiff(filePatch(PATCH, "src/a.ts"));
    const kinds = lines.map((l) => l.kind);
    // 文件头（diff --git/index/---/+++）不再产出行；首个元素是 hunk 头。
    expect(kinds[0]).toBe("hunk");
    expect(kinds.filter((k) => k === "meta")).toEqual([]);
    const del = lines.find((l) => l.kind === "del");
    const add = lines.find((l) => l.kind === "add");
    const ctx = lines.find((l) => l.kind === "ctx");
    // 文本已去 +/-/前导空格前缀；行号按 hunk 头基准递增、单侧留空。
    expect(del?.text).toBe("const y = 2;");
    expect(del?.oldNo).not.toBe("");
    expect(del?.newNo).toBe("");
    expect(add?.text).toBe("const y = 3;");
    expect(add?.oldNo).toBe("");
    expect(add?.newNo).not.toBe("");
    expect(ctx?.text).toBe("const x = 1;");
    expect(ctx?.oldNo).not.toBe("");
    expect(ctx?.newNo).not.toBe("");
  });

  it("空 patch 给空数组", () => {
    expect(annotateDiff("")).toEqual([]);
  });
});

describe("diffStatLabel", () => {
  it("拼出文件数与增删统计", () => {
    expect(diffStatLabel(3, 34, 12)).toBe("3 个文件 +34 −12");
  });
});
