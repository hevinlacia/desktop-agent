/**
 * 子 agent（subagent 工具派发）对话日志的解析（REQ-397）。
 *
 * 为什么不能像普通会话那样"打开一个 session"：subagent 扩展是用
 * `agent.js --mode rpc --no-session` 起的子进程，**没有 pi session 文件**，
 * 也就没有可 resume 的树。但子进程的完整 RPC 事件流被扩展落到了磁盘：
 *   `~/.pi/agent/subagent-logs/<YYYY-MM-DD>/<stamp>-<pid>-<agent>-<rand>.stdout.jsonl`
 * 以及同名的 `.meta.json`（agent / task / model / cwd / startedAt）和 `.stderr.log`。
 *
 * 所以这里做的是：把那条 JSONL 事件流还原成"人能读的对话条目"，
 * UI 用一个覆盖主区只读视图呈现，Esc 或「返回主对话」就回到宿主会话。
 *
 * 解析是纯函数（输入原始行），便于单测。
 */

/** 一屏里的一条：用户消息 / 思考 / 正文 / 工具调用（含结果）/ 错误。 */
export interface SubagentEntry {
  kind: "user" | "thinking" | "text" | "tool" | "error";
  /** user/thinking/text/error 的内容；tool 为空。 */
  text?: string;
  /** tool：工具名 + 入参 + 结果。 */
  toolName?: string;
  toolArgs?: unknown;
  toolOutput?: string;
  toolError?: boolean;
  /** 事件时间（毫秒）；日志里没有就缺省。 */
  ts?: number;
}

export interface SubagentTranscript {
  entries: SubagentEntry[];
  /** 日志里出现过 agent_end 即视为跑完（否则可能是进行中或异常退出）。 */
  finished: boolean;
  /** 从事件流里顺带统计的信息。 */
  turns: number;
  toolCalls: number;
  /** 事件流里实际使用的模型（provider/model，取出现最多的一次口径；DSH-REQ-466）。 */
  model?: string;
}

/** 展示用短模型名：去掉 provider 前缀（llm-provider-router/high-model-auto → high-model-auto）。 */
export function shortModelName(model: string): string {
  const idx = model.indexOf("/");
  return idx > 0 ? model.slice(idx + 1) : model;
}

interface ContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

/** user 消息的 content 可能是字符串，也可能是 block 数组（带图片等）。 */
function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => {
      const rec = asRecord(b);
      return rec && rec.type === "text" && typeof rec.text === "string" ? rec.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

/** 工具结果块 → 纯文本（多块按顺序拼接，非 text 块用类型占位）。 */
function textOfToolResult(result: unknown): string {
  const rec = asRecord(result);
  const content = rec?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (!b) continue;
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (b.type === "image") parts.push("[图片]");
    else if (typeof b.type === "string") parts.push(`[${b.type}]`);
  }
  return parts.join("\n");
}

/**
 * 把 subagent 子进程的 stdout JSONL 事件流解析成对话条目。
 *
 * 关键事件（pi RPC 模式）：
 * - `message_end`  role=user      → 用户消息（子 agent 收到的就是主 agent 写的任务）
 * - `turn_end`     role=assistant → 一次完整 assistant 回复（content 里 thinking/text/toolCall 有序）
 * - `tool_execution_end`          → 工具结果（按 toolCallId 回填到对应 toolCall 条目）
 * - `agent_end`                   → 整体结束
 * 只取 `turn_end` 的 assistant 消息（`message_end` 会重复同一份内容），避免重影。
 */
export function parseSubagentTranscript(lines: readonly string[]): SubagentTranscript {
  const entries: SubagentEntry[] = [];
  const toolIndex = new Map<string, number>();
  let finished = false;
  let turns = 0;
  let toolCalls = 0;
  /** 工具调用条目还没拿到结果时，结果可能先到（并行工具）：先暂存。 */
  const pendingResults = new Map<string, { output: string; isError: boolean }>();
  /** 实际模型计数（DSH-REQ-466）：assistant 消息带 provider/model，取出现最多者。 */
  const modelCounts = new Map<string, number>();

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let event: Record<string, unknown> | null = null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue; // 日志尾部可能写了半行：跳过而不是整体失败
    }
    if (!event) continue;
    const type = typeof event.type === "string" ? event.type : "";

    if (type === "agent_end") {
      finished = true;
      continue;
    }

    if (type === "error") {
      const message = typeof event.message === "string" ? event.message : "子 agent 报错";
      entries.push({ kind: "error", text: message });
      continue;
    }

    if (type === "message_end") {
      const message = asRecord(event.message);
      if (!message || message.role !== "user") continue;
      const text = textOfContent(message.content);
      if (text.trim()) entries.push({ kind: "user", text });
      continue;
    }

    if (type === "turn_end") {
      const message = asRecord(event.message);
      if (!message || message.role !== "assistant") continue;
      turns += 1;
      // 实际模型（DSH-REQ-466）：router 场景下这里可能与派发时的 tier 别名不同。
      const provider = typeof message.provider === "string" ? message.provider : "";
      const modelName = typeof message.model === "string" ? message.model : "";
      if (modelName) {
        const key = provider ? `${provider}/${modelName}` : modelName;
        modelCounts.set(key, (modelCounts.get(key) ?? 0) + 1);
      }
      const content = Array.isArray(message.content) ? message.content : [];
      for (const block of content) {
        const b = asRecord(block) as ContentBlock | null;
        if (!b) continue;
        if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          entries.push({ kind: "thinking", text: b.thinking });
        } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          entries.push({ kind: "text", text: b.text });
        } else if (b.type === "toolCall") {
          toolCalls += 1;
          const id = typeof b.id === "string" ? b.id : "";
          const idx = entries.length;
          entries.push({
            kind: "tool",
            toolName: typeof b.name === "string" ? b.name : "tool",
            toolArgs: b.arguments,
          });
          if (id) toolIndex.set(id, idx);
        }
      }
      continue;
    }

    if (type === "tool_execution_end") {
      const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
      const output = textOfToolResult(event.result);
      const isError = event.isError === true;
      const idx = id ? toolIndex.get(id) : undefined;
      if (idx !== undefined) {
        const entry = entries[idx]!;
        entries[idx] = { ...entry, toolOutput: output, toolError: isError || undefined };
      } else if (id) {
        pendingResults.set(id, { output, isError });
      }
      continue;
    }
  }

  // 结果先到、调用后到（少见但可能）：补最后一轮
  for (const [id, res] of pendingResults) {
    const idx = toolIndex.get(id);
    if (idx === undefined) continue;
    entries[idx] = { ...entries[idx]!, toolOutput: res.output, toolError: res.isError || undefined };
  }

  // 实际模型：取出现最多的一次口径（同一轮内不会换模型，多模型并存取主用者）。
  let model: string | undefined;
  let best = 0;
  for (const [key, count] of modelCounts) {
    if (count > best) {
      model = key;
      best = count;
    }
  }

  return { entries, finished, turns, toolCalls, ...(model ? { model } : {}) };
}
