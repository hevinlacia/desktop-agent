/**
 * 会话展示标题（纯函数，便于单测）。
 *
 * 优先级：pi 自己的会话名（自动命名 / 扩展写）→ 绑定需求 → id 前缀。
 * 绑需求是用户最关心的身份信息，所以排在 id 前面：pi 还没命名时标题也不会是一串十六进制。
 */
import type { PanelRequirement, SessionSummary } from "@shared/protocol";

/** id 前缀长度：UUIDv7 前 8 位是毫秒时间戳，65 秒内创建的会话会撞名，取到第一段才够区分。 */
export const SESSION_LABEL_ID_CHARS = 13;

export function sortRequirements(list: PanelRequirement[]): PanelRequirement[] {
  // 主需求由 Panel 的 by-session 顺序给出（主绑定在前），这里保持原序。
  return list;
}

/**
 * 取能用于兜底标题的需求：只有「这份需求确实属于当前会话」时才算。
 * 会话切换的瞬间 store 里还可能是上一个会话的需求，直接拿来用就会闪成别人的标题。
 */
export function usableRequirement(
  reqs: PanelRequirement[],
  forSessionId: string | null,
  currentSessionId: string | null,
): PanelRequirement | undefined {
  if (!currentSessionId || forSessionId !== currentSessionId) return undefined;
  return reqs[0];
}

export function requirementLabel(req: PanelRequirement | undefined): string {
  if (!req) return "";
  return req.title ? `${req.id} ${req.title}` : req.id;
}

/**
 * 列表行标题。
 * @param summary 名单里查到的那条（可能没有：刚新建还没扫到）
 * @param path 会话文件路径
 * @param fallbackReq 用于兜底的需求（仅当前会话传，避免所有空名行都显示同一个需求）
 */
export function sessionLabel(
  summary: SessionSummary | undefined,
  path: string,
  fallbackReq?: PanelRequirement,
): string {
  if (summary?.name) return summary.name;
  if (fallbackReq) return requirementLabel(fallbackReq);
  if (summary?.sessionId) return summary.sessionId.slice(0, SESSION_LABEL_ID_CHARS);
  const file = path.split("/").pop() ?? path;
  const id = file.replace(/\.jsonl$/, "").split("_").pop() ?? file;
  return id.slice(0, SESSION_LABEL_ID_CHARS);
}
