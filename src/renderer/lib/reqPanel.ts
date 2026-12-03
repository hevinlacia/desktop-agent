/**
 * 右侧需求栏的调度与链接纯函数（REQ-345）。
 *
 * 从 RequirementPanel 抽出来带单测：轮询时机、stale 判定、需求页 URL 构造。
 */

/** 轮询间隔：会话切换外，页面可见时每 30s 刷一次（已有绑定数据时）。 */
export const REQ_PANEL_POLL_MS = 30_000;
/**
 * 「还没看到绑定需求」时的轮询间隔（REQ-428）。
 *
 * 绑定动作发生在 agent 跑命令/扩展里，Panel 没有推送通道，桌面端只能轮询。
 * 空绑定用 30s 轮询 → 实测出现过「开头就绑好了，右侧栏一两分钟后才出现」的体感缺口。
 * 空态改成 5s 快轮询，拿到数据后自动回到 30s。
 */
export const REQ_PANEL_EMPTY_POLL_MS = 5_000;

/** 当前该用的轮询间隔：没有绑定需求时快轮询，有数据后放慢。 */
export function reqPanelIntervalMs(hasAnyRequirement: boolean): number {
  return hasAnyRequirement ? REQ_PANEL_POLL_MS : REQ_PANEL_EMPTY_POLL_MS;
}
export interface PollGate {
  /** 页面可见才轮询（窗口隐藏时轮询无意义）。 */
  visible: boolean;
  /** 折叠成窄轨时不刷（展开时会先拉一次）。 */
  collapsed: boolean;
  intervalMs?: number;
}

/** 是否该发起一次刷新：可见、未折叠、且距上次成功刷新已到一个周期（从未成功过则立即刷）。 */
export function pollDue(now: number, lastFetchedAt: number | null, gate: PollGate): boolean {
  if (!gate.visible || gate.collapsed) return false;
  if (lastFetchedAt === null) return true;
  return now - lastFetchedAt >= (gate.intervalMs ?? REQ_PANEL_POLL_MS);
}

/**
 * 需求卡对应的 Agent Panel 页面 URL（`/requirement?id=<id>`）。
 * hubUrl 为空或拼不出 http(s) 地址时返回 null（卡片退化为不可点，不复制进 href）。
 */
export function requirementPageUrl(hubUrl: string, id: string): string | null {
  if (!hubUrl || !id) return null;
  try {
    const url = new URL(`/requirement?id=${encodeURIComponent(id)}`, hubUrl);
    const { protocol } = url;
    if (protocol !== "http:" && protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}
