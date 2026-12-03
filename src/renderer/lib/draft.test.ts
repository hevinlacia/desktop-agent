import { describe, expect, it } from "vitest";
import { mergeRecalledText } from "./draft";

describe("mergeRecalledText 撤回排队消息并回草稿", () => {
  it("草稿为空时直接用撤回内容", () => {
    expect(mergeRecalledText("", "帮我看看这个报错")).toBe("帮我看看这个报错");
  });

  it("草稿只有空白也算空", () => {
    expect(mergeRecalledText("   \n", "撤回内容")).toBe("撤回内容");
  });

  it("草稿已有内容时另起一行接在后面，两边都不丢", () => {
    expect(mergeRecalledText("新的想法", "撤回内容")).toBe("新的想法\n撤回内容");
    expect(mergeRecalledText("新的想法\n\n", "撤回内容")).toBe("新的想法\n撤回内容");
  });

  it("撤回的是纯图片消息（无文字）时草稿原样保留", () => {
    expect(mergeRecalledText("新打的字", "")).toBe("新打的字");
  });
});
