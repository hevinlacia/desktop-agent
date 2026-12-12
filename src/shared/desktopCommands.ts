import type { SlashCommand } from "./protocol";

/**
 * 桌面端自己实现的 pi 内置斜杠命令（REQ-458）。
 *
 * 为什么需要这一层：pi 的 `/reload`、`/compact`、`/new` 这些内置命令都实现在 TUI 的
 * 交互模式里（`interactive-mode.js` 在把输入交给 `session.prompt()` **之前**拦下来），
 * SDK 的 `prompt()` 只认扩展命令、skill 命令和 prompt 模板。所以在桌面端直接发
 * `/reload`，pi 会把它当成一条普通用户消息交给模型——用户看到的就是「命令用不了」。
 *
 * 这里登记的命令由宿主（`agent/host.ts`）+ 渲染层配合实现：
 * - 渲染层在发送前认出来，不进对话、不跑模型（`stores/useAgentStore.ts` 的 `send`）；
 * - 宿主通过专门的 IPC 命令执行真正的动作（`agent_reload` → `session.reload()`、
 *   `agent_compact` → `session.compact()`）；
 * - 联想列表里也带上，用户能搜到、能补全（`InputBox` 合并本清单）。
 *
 * 只登记桌面端**真的实现了**的命令：没实现的宁可不出现，也不要出现却点了没反应。
 */
export const DESKTOP_BUILTIN_COMMANDS: readonly SlashCommand[] = [
  {
    name: "reload",
    description: "重载扩展、skill、prompt 模板与上下文文件（不重启应用、不跑模型）",
    source: "builtin",
  },
  {
    name: "compact",
    description: "压缩当前会话上下文：后台生成摘要释放 token（完成后提示）；会先中止正在进行的运行（与 pi 终端一致）",
    source: "builtin",
    argumentHint: "[摘要侧重指令]",
  },
];

/**
 * 输入是不是桌面端实现的命令。只认命令名（后面带参数也算它），大小写敏感（与 pi 一致）。
 * 返回命中的命令定义；不是则返回 null。
 */
export function matchDesktopBuiltin(text: string): SlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const name = trimmed.slice(1).split(/\s+/, 1)[0] ?? "";
  if (!name) return null;
  return DESKTOP_BUILTIN_COMMANDS.find((command) => command.name === name) ?? null;
}
