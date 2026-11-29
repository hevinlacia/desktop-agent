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
  it("只有 hunk 内的 +/- 才算增删，文件头算 meta", () => {
    const lines = annotateDiff(filePatch(PATCH, "src/a.ts"));
    const kinds = lines.map((l) => l.kind);
    expect(kinds.slice(0, 5)).toEqual(["meta", "meta", "meta", "meta", "meta"]);
    expect(lines.find((l) => l.text === "-const y = 2;")?.kind).toBe("del");
    expect(lines.find((l) => l.text === "+const y = 3;")?.kind).toBe("add");
    expect(lines.find((l) => l.text === " const x = 1;")?.kind).toBe("ctx");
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
