import { describe, expect, it } from "vitest";
import { findSearchHits } from "./diffSearch";

describe("findSearchHits（DSH-REQ-463）", () => {
  it("单块内命中：返回块内偏移", () => {
    expect(findSearchHits(["super.submit(task);"], "submit")).toEqual([
      { startChunk: 0, startOffset: 6, endChunk: 0, endOffset: 12 },
    ]);
  });

  it("默认大小写不敏感", () => {
    expect(findSearchHits(["Submit("], "submit")).toHaveLength(1);
    expect(findSearchHits(["submit("], "SUBMIT", true)).toHaveLength(0);
    expect(findSearchHits(["submit("], "SUBMIT")).toHaveLength(1);
  });

  it("跨文本块命中（token span 切开的关键字）", () => {
    const hits = findSearchHits(["sub", "mit", "(task)"], "submit");
    expect(hits).toEqual([{ startChunk: 0, startOffset: 0, endChunk: 1, endOffset: 3 }]);
  });

  it("多处命中按顺序返回且不重叠", () => {
    const hits = findSearchHits(["aa", "aa", "aa"], "aa");
    expect(hits).toEqual([
      { startChunk: 0, startOffset: 0, endChunk: 0, endOffset: 2 },
      { startChunk: 1, startOffset: 0, endChunk: 1, endOffset: 2 },
      { startChunk: 2, startOffset: 0, endChunk: 2, endOffset: 2 },
    ]);
  });

  it("空查询 / 无命中返回空数组", () => {
    expect(findSearchHits(["abc"], "")).toEqual([]);
    expect(findSearchHits(["abc"], "zzz")).toEqual([]);
  });

  it("命中终点跨入下一块时映射正确", () => {
    // "abc|def" 查 "abcd"：终点吃掉块 1 的首字符 'd'
    expect(findSearchHits(["abc", "def"], "abcd")).toEqual([
      { startChunk: 0, startOffset: 0, endChunk: 1, endOffset: 1 },
    ]);
  });
});
