/**
 * 会话展示标题（纯函数，便于单测）。
 *
 * 优先级：pi 自己的会话名（自动命名 / 扩展写）→ 绑定需求 → id 前缀。
 * 绑需求是用户最关心的身份信息，所以排在 id 前面：pi 还没命名时标题也不会是一串十六进制。
 */
import type { PanelRequirement, SessionSummary } from "@shared/protocol";

/**
 * 分组 super agent 的统一标题（REQ-443，2026-12 用户定名「编排者」）。不跟随 pi 的自动命名：
 * 它是应用自己的角色，标题固定叫「编排者」，侧栏 / 历史 / 标题栏都用这一个字符串。
 */
export const SUPER_AGENT_TITLE = "编排者";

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

// ---- 会话名字的本地缓存（REQ-352）：消灭「编号 → 真标题」闪变 ----
// pi 在对话过程中才自动命名会话（写文件尾 + 广播失效），扫描列表异步补名有 1-2s 延迟，
// 行上就会先显示 id 前缀再跳成真名。任何时刻见过一次名字就本地缓存（localStorage 同步读），
// 之后切换/重启都瞬时显示真名；pi 改名时扫描结果会覆盖缓存。

const NAMES_KEY = "desktop-agent:session-names";
let namesMirror: Record<string, string> | null = null;

function loadNames(): Record<string, string> {
  if (namesMirror) return namesMirror;
  try {
    namesMirror = JSON.parse(localStorage.getItem(NAMES_KEY) ?? "{}") as Record<string, string>;
  } catch {
    namesMirror = {};
  }
  return namesMirror;
}

/** 本地缓存里该会话最后一次见到的名字。同步读，行渲染零等待。 */
export function cachedSessionName(path: string): string | undefined {
  return loadNames()[path];
}

/** 扫描列表回来后回填缓存；只增不降（新名字覆盖旧名字，空名字不覆盖已有名字）。 */
export function rememberSessionNames(summaries: Array<{ path: string; name?: string | null }>): void {
  const map = loadNames();
  let changed = false;
  for (const s of summaries) {
    if (s.name && map[s.path] !== s.name) {
      map[s.path] = s.name;
      changed = true;
    }
  }
  if (changed) {
    namesMirror = map;
    try {
      localStorage.setItem(NAMES_KEY, JSON.stringify(map));
    } catch {
      namesMirror = {};
    }
  }
}
