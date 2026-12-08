/**
 * 编排者系统提示词解析（纯函数，便于单测）。
 *
 * 背景：分组 super agent（编排者）此前只有跨会话工具，没有任何人格/职责提示词——桌面端编排者
 * 一直是「裸 pi 会话 + super 工具」。编排者定义维护在 `~/.pi/agent/orchestrators/`
 * （`base.md` 共有定义 + `<role>-orchestrator.md` 角色特化，真源 Agent Panel store
 * `asset:global/pi-orchestrators`），终端编排者用 `--append-system-prompt` 注入；
 * 本模块让桌面端 super 会话经 SDK `appendSystemPrompt` 注入同一套文件（单一来源）。
 *
 * 角色解析刻意保持简单：取分组目录名小写匹配 `<role>-orchestrator.md`（tools → tools、
 * WMS → wms）。没有匹配的角色文件时只注入 base.md——宁缺角色特化，不猜文件名。
 * SDK 侧（resource-loader 的 resolvePromptInput）把存在的路径读成文件内容，不存在的
 * 当成字面文本注入，所以这里必须只返回**存在的**文件路径。
 */
import { existsSync } from "node:fs";

export interface OrchestratorPromptOptions {
  /** pi agent 目录（编排者定义所在 `orchestrators/` 的父目录）。 */
  agentDir: string;
  /** super 会话的 cwd（= 分组目录）。 */
  groupPath: string;
  /** 文件存在性检查（测试注入；默认 fs.existsSync）。 */
  exists?: (path: string) => boolean;
}

/** 解析该分组编排者应注入的系统提示词文件（按序：base → 角色特化）。 */
export function orchestratorPromptFiles(opts: OrchestratorPromptOptions): string[] {
  const exists = opts.exists ?? existsSync;
  const dir = `${opts.agentDir.replace(/\/+$/, "")}/orchestrators`;
  const base = `${dir}/base.md`;
  const role = pathBasename(opts.groupPath).toLowerCase();
  const roleFile = `${dir}/${role}-orchestrator.md`;
  const files = [base, roleFile];
  return files.filter((f) => exists(f));
}

function pathBasename(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}
