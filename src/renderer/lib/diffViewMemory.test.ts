import { describe, expect, it } from "vitest";
import { resolveRestoreTarget } from "./diffViewMemory";

const repos = [
  { repoName: "print-api", files: [{ path: "A.java" }, { path: "B.java" }] },
  { repoName: "system-api", files: [{ path: "C.java" }] },
];

describe("resolveRestoreTarget（REQ-406）", () => {
  it("没有记忆时选第一个有文件的仓库的第一个文件", () => {
    expect(resolveRestoreTarget(null, repos)).toEqual({
      repoName: "print-api",
      filePath: "A.java",
      scrollTop: 0,
    });
  });

  it("记忆有效时恢复到上次的仓库与文件", () => {
    const target = resolveRestoreTarget({ repo: "system-api", file: "C.java", scrollTop: 1200 }, repos);
    expect(target).toEqual({ repoName: "system-api", filePath: "C.java", scrollTop: 1200 });
  });

  it("仓库名失效但文件仍在别处时按文件恢复", () => {
    const target = resolveRestoreTarget({ repo: "renamed-repo", file: "B.java", scrollTop: 10 }, repos);
    expect(target.repoName).toBe("print-api");
    expect(target.filePath).toBe("B.java");
  });

  it("文件已不存在时回落到该仓库第一个文件（不卡在幽灵文件）", () => {
    const target = resolveRestoreTarget({ repo: "print-api", file: "gone.java", scrollTop: 88 }, repos);
    expect(target).toEqual({ repoName: "print-api", filePath: "A.java", scrollTop: 88 });
  });

  it("仓库和文件都不存在时回落到默认第一个", () => {
    const target = resolveRestoreTarget({ repo: "nope", file: "nope.java", scrollTop: 5 }, repos);
    expect(target).toEqual({ repoName: "print-api", filePath: "A.java", scrollTop: 5 });
  });

  it("scrollTop 负数归零", () => {
    expect(resolveRestoreTarget({ scrollTop: -50 }, repos).scrollTop).toBe(0);
  });

  it("空仓库列表不崩", () => {
    expect(resolveRestoreTarget({ repo: "x", file: "y" }, [])).toEqual({
      repoName: null,
      filePath: null,
      scrollTop: 0,
    });
  });
});
