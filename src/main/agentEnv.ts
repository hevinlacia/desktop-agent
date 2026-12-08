/**
 * 本机 Agent 子进程的环境变量（DSH-REQ-480）。
 *
 * 为什么要补这个变量：pi 扩展（子 agent 权限申诉 → 审批队入队）跑在这个子进程及其派生的子 agent 里，
 * 它们靠环境变量 `AGENT_PANEL_URL` 找 hub。用户在桌面端设置页配了 Panel 地址时把它带下去，
 * 扩展与桌面端访问的就是同一个 hub。
 *
 * 两条克制：
 * - 仅传**设置页显式配置**的地址，没配就不传（panelUrl 为空）。`AGENT_PANEL_URL` 在扩展与脚本里是
 *   「最高优先级、不探活」的覆盖，拿桌面端的内置候选去填会短路它们自己的解析链（panel_url.py 的
 *   缓存 → 探活 → 域名兜底）；不传时扩展用自己的缺省值。
 * - 环境里已经有了就不覆盖：用户显式 export 的值优先（与主进程 candidateHubUrls 的优先级一致）。
 */

/** 继承主进程环境，按需补 `AGENT_PANEL_URL`（纯函数，便于单测；不改动入参）。 */
export function agentChildEnv(
  parent: NodeJS.ProcessEnv,
  panelUrl: string | undefined,
): NodeJS.ProcessEnv {
  const env = { ...parent };
  const url = panelUrl?.trim();
  if (url && !env.AGENT_PANEL_URL) env.AGENT_PANEL_URL = url;
  return env;
}
