import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** 毫秒时间戳 → 本地 HH:mm。 */
export function formatTime(ms: number): string {
  if (!ms) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** token 数的紧凑展示：1200 → 1.2k。 */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/** 字节数的紧凑展示：512 → 512 B，8169 → 8.0 KB；非有限/负数返回空串。 */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** 把工具参数压成一行摘要，供折叠卡片标题使用。 */
export function summarizeArgs(args: unknown): string {
  if (args === null || args === undefined) return "";
  if (typeof args === "string") return truncate(args, 80);
  if (typeof args !== "object") return String(args);
  const obj = args as Record<string, unknown>;
  // 优先展示最能说明意图的字段。
  for (const key of ["command", "path", "file_path", "query", "pattern", "url", "description"]) {
    const v = obj[key];
    if (typeof v === "string" && v) return truncate(v, 80);
  }
  try {
    return truncate(JSON.stringify(obj), 80);
  } catch {
    return "";
  }
}

export function truncate(s: string, max: number): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/**
 * 复制用完整文本（REQ-359）：与 summarizeArgs 同款字段优先级，但不截断。
 * 都没有命中就返回整个 args 的 pretty JSON——复制出去的东西应当与展开的「参数」视图一致。
 */
export function pickCopyText(args: unknown): string {
  if (args === null || args === undefined) return "";
  if (typeof args === "string") return args;
  if (typeof args !== "object") return String(args);
  const obj = args as Record<string, unknown>;
  for (const key of ["command", "path", "file_path", "query", "pattern", "url", "description"]) {
    const v = obj[key];
    if (typeof v === "string" && v) return v;
  }
  try {
    return JSON.stringify(obj, null, 2);
  } catch {
    return "";
  }
}

/**
 * 上游瞬态断流类错误（REQ-370）：这类失败重发即可恢复（REQ-363 归因上游偶发；
 * pi-ai retry 清单同款收录）。错误 notice 文案命中才显示「重发」按钮。
 */
export function isTransientStreamError(text: string | null | undefined): boolean {
  return !!text && /stream ended before|socket hang up|terminated|timed? out/i.test(text);
}
