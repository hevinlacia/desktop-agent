import { describe, expect, it } from "vitest";
import { frame, generateToken, isCommandFrame, parseFrame, verifyToken } from "./serveProtocol";

describe("frame / parseFrame", () => {
  it("序列化带换行，能原样解析回来", () => {
    const payload = { id: 1, cmd: "state" };
    const line = frame(payload);
    expect(line.endsWith("\n")).toBe(true);
    expect(parseFrame(line)).toEqual(payload);
  });

  it("空行与坏 JSON 返回 null（跳过而不是致命错误）", () => {
    expect(parseFrame("")).toBeNull();
    expect(parseFrame("   ")).toBeNull();
    expect(parseFrame("{不是 json")).toBeNull();
  });

  it("base64 图片这类长字段里没有换行，单帧不会被拆开", () => {
    const message = { id: 7, cmd: "prompt", text: "看图", images: [{ data: "A".repeat(5000), mimeType: "image/png" }] };
    const line = frame(message);
    expect(line.trimEnd().split("\n")).toHaveLength(1);
    expect(parseFrame(line)).toEqual(message);
  });
});

describe("verifyToken", () => {
  const token = "s3cret-token";

  it("相同 token 通过", () => {
    expect(verifyToken(token, token)).toBe(true);
  });

  it("不同 token / 非字符串 / 空配置一律拒绝", () => {
    expect(verifyToken(token, "other")).toBe(false);
    expect(verifyToken(token, undefined)).toBe(false);
    expect(verifyToken(token, 42)).toBe(false);
    // 期望值为空时永远拒绝：配置没 token 就不该有人能连上
    expect(verifyToken("", "")).toBe(false);
    expect(verifyToken("", "anything")).toBe(false);
  });

  it("长度不同也不抛异常（先摘要再比较）", () => {
    expect(() => verifyToken("short", "a-much-longer-token")).not.toThrow();
  });
});

describe("isCommandFrame", () => {
  it("数字 id + 字符串 cmd 才算命令帧", () => {
    expect(isCommandFrame({ id: 1, cmd: "state" })).toBe(true);
    expect(isCommandFrame({ id: "1", cmd: "state" })).toBe(false);
    expect(isCommandFrame({ cmd: "state" })).toBe(false);
    expect(isCommandFrame({ id: 1 })).toBe(false);
    expect(isCommandFrame(null)).toBe(false);
    expect(isCommandFrame({ kind: "auth", token: "x" })).toBe(false);
  });
});

describe("generateToken", () => {
  it("生成足够长的随机 token，且每次不同", () => {
    const a = generateToken();
    const b = generateToken();
    // 32 字节 → 43 字符 base64url，无填充（shared/serveToken 现在也供渲染层用）。
    expect(a).toHaveLength(43);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
