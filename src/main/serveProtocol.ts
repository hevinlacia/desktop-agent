/**
 * serve / 远程连接的线上约定（纯函数，方便单测）。
 *
 * 传输是 TCP + NDJSON（一行一个 JSON），故两端都只需要 `frame()` 与 `parseFrame()`。
 * 加密交给承载网络（Tailscale / WireGuard），协议本身不加密也不自己做握手重试。
 */
import { createHash, timingSafeEqual } from "node:crypto";

/** 一次连接的鉴权超时：连上后多久没完成 token 校验就断开。 */
export const AUTH_TIMEOUT_MS = 8_000;
/**
 * 单帧上限：一条消息可能带 4 张 base64 图片（每张 ~10.7MB），留足余量。
 * 超过说明对端不是我们的客户端（或已被注入），直接断开而不是继续攒内存。
 */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** 序列化成一帧（带换行分隔）。 */
export function frame(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

/** 解析一行；空行或不合法 JSON 返回 null（调用方跳过，不视为致命错误）。 */
export function parseFrame(line: string): unknown {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

/** 常量时间比较 token，避免按字节提前返回泄露前缀信息。 */
export function verifyToken(expected: string, actual: unknown): boolean {
  if (typeof actual !== "string" || !expected) return false;
  // 先各自摘要再比较：长度不同时 timingSafeEqual 会抛异常，摘要后长度固定。
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(actual).digest();
  return timingSafeEqual(a, b);
}

/** 客户端发来的命令帧（`cmd` 沿用 agentIpc 的取值；config-* 是 serve 侧独有的）。 */
export interface ServeCommandFrame {
  id: number;
  cmd: string;
  [key: string]: unknown;
}

/** 是不是一条命令帧：有数字 id 与字符串 cmd。 */
export function isCommandFrame(value: unknown): value is ServeCommandFrame {
  if (typeof value !== "object" || value === null) return false;
  const frameValue = value as Record<string, unknown>;
  return typeof frameValue.id === "number" && typeof frameValue.cmd === "string";
}

/** 生成本机 serve 用的 token（32 字节随机，base64url）。 */
export function generateToken(): string {
  // 用 Web Crypto 的 getRandomValues：主进程与测试环境都有，避免再引依赖。
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}
