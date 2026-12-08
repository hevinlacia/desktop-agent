import { describe, expect, it } from "vitest";
import { hasThinkingChoice, sortThinkingLevels, thinkingLevelLabel } from "./thinking";

describe("thinkingLevelLabel（DSK-REQ-487）", () => {
  it("已知档位给中文短标签", () => {
    expect(thinkingLevelLabel("off")).toBe("关闭");
    expect(thinkingLevelLabel("medium")).toBe("中");
    expect(thinkingLevelLabel("max")).toBe("最高");
  });

  it("pi 以后新增的档位原样显示，不吞成空", () => {
    expect(thinkingLevelLabel("ultra")).toBe("ultra");
  });
});

describe("sortThinkingLevels", () => {
  it("按从低到高归一化，不受 pi 返回顺序影响", () => {
    expect(sortThinkingLevels(["high", "off", "low"])).toEqual(["off", "low", "high"]);
  });

  it("未知档位排末尾且保持相对顺序", () => {
    expect(sortThinkingLevels(["ultra", "low", "hyper"])).toEqual(["low", "ultra", "hyper"]);
  });

  it("不修改入参", () => {
    const input = ["high", "off"];
    sortThinkingLevels(input);
    expect(input).toEqual(["high", "off"]);
  });
});

describe("hasThinkingChoice", () => {
  it("只有 off 一档 = 模型不支持思考，入口不出现", () => {
    expect(hasThinkingChoice(["off"])).toBe(false);
    expect(hasThinkingChoice([])).toBe(false);
  });

  it("有任意非 off 档位即可切换", () => {
    expect(hasThinkingChoice(["off", "low"])).toBe(true);
  });
});
