import { describe, expect, it } from "vitest";
import { estimateTokens, pushSample, tokensPerSecond, type RateSample } from "./throughput";

describe("estimateTokens（REQ-392）", () => {
  it("空文本为 0", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("纯英文按 4 字符/token 折算", () => {
    expect(estimateTokens("abcdefgh")).toBeCloseTo(2, 5);
  });

  it("CJK 按 1 字/token 折算", () => {
    expect(estimateTokens("上下文占用")).toBeCloseTo(5, 5);
  });

  it("混合文本分别计权", () => {
    // 4 个汉字（4）+ 4 个 ASCII（1）= 5
    expect(estimateTokens("中文测试abcd")).toBeCloseTo(5, 5);
  });
});

describe("pushSample / tokensPerSecond（REQ-392）", () => {
  const s = (t: number, tokens: number): RateSample => ({ t, tokens });

  it("窗口外的旧样本被裁掉", () => {
    const samples = pushSample([s(1000, 10)], 20, 5000, 2500);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toEqual({ t: 5000, tokens: 20 });
  });

  it("零 token 的样本不入队", () => {
    expect(pushSample([s(1000, 10)], 0, 1200)).toHaveLength(1);
  });

  it("无样本速度为 0", () => {
    expect(tokensPerSecond([], 10_000)).toBe(0);
  });

  it("窗口内按实际跨度算速度", () => {
    // 2000ms 内 100 token ⇒ 50 tok/s
    const samples = [s(0, 50), s(2000, 50)];
    expect(tokensPerSecond(samples, 2000, 2500)).toBeCloseTo(50, 5);
  });

  it("刚开始的极短跨度被下限保护，不会报出离谱速度", () => {
    // 10ms 内 100 token：按 MIN_SPAN_MS=600 归一 ⇒ ≈166.7 tok/s，而不是 10000
    const samples = [s(0, 100)];
    expect(tokensPerSecond(samples, 10, 2500)).toBeLessThan(200);
  });

  it("窗口外的样本不参与计算", () => {
    // now=3000、窗口 2500 ⇒ t<500 的样本全部失效；只剩 t=2400 的 10 token，
    // 按跨度下限 600ms 归一 ⇒ ≈16.7 tok/s（而不是把 t=0 的 1000 token 也算进来）
    const samples = [s(0, 1000), s(2400, 10)];
    expect(tokensPerSecond(samples, 3000, 2500)).toBeCloseTo(10 / 0.6, 1);
  });
});
