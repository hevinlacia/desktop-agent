import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronRight,
  Copy,
  FileText,
  Loader2,
  Pencil,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { cn, pickCopyText, summarizeArgs } from "@/lib/utils";
import { useAgentStore, type ToolExecution } from "@/stores/useAgentStore";

interface ToolCallCardProps {
  toolCallId: string;
  toolName: string;
  args: unknown;
  execution?: ToolExecution | undefined;
  /** 所属消息的时间戳：历史卡片没有 toolExec 快照时，用它兜底定位子 agent 日志（REQ-401）。 */
  messageTs?: number;
}

const ICONS: Record<string, typeof Terminal> = {
  bash: Terminal,
  read: FileText,
  write: Pencil,
  edit: Pencil,
  grep: Search,
  find: Search,
  glob: Search,
};

export function ToolCallCard({ toolCallId, toolName, args, execution, messageTs }: ToolCallCardProps) {
  const [open, setOpen] = useState(false);
  // 复制完整命令（REQ-359）：头部命令预览被截断且不可选中，一键复制是最可靠路径。
  const [copied, setCopied] = useState(false);
  const Icon = toolName === "subagent" ? Bot : (ICONS[toolName] ?? Wrench);
  const phase = execution?.phase ?? "pending";
  const openSubagentView = useAgentStore((s) => s.openSubagentView);
  // 子 agent 派发（REQ-397/401）：subagent 卡片**一律**给「查看对话」入口——
  // 子进程是 --no-session 起的，没有会话可切，只能读它的 stdout 日志；
  // 而日志在磁盘上长期存在，所以历史会话里的旧卡片也应该能回看。
  // 定位需要时间锚：优先真实执行时间，退化为消息时间戳（切会话/hydrate 后丢快照也能用）。
  const subagentName = subagentAgentOf(args);
  const subagentStartedAt = execution?.startedAt ?? messageTs ?? Date.now();
  const canViewSubagent = toolName === "subagent";
  const summary = summarizeArgs(args);
  const copyText = pickCopyText(args);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  return (
    <div
      className={cn(
        "my-1.5 overflow-hidden rounded-lg border text-[12px]",
        phase === "error"
          ? "border-danger/40 bg-danger/5"
          : "border-border-subtle bg-surface-sunken/50",
      )}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
        className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left"
      >
        <ChevronRight
          size={12}
          className={cn("shrink-0 text-ink-muted transition-transform", open && "rotate-90")}
        />
        <Icon size={12} className="shrink-0 text-ink-muted" />
        <span className="font-medium text-ink">{toolName || "tool"}</span>
        {summary && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-muted">
            {summary}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1 pl-1.5 text-[10.5px] text-ink-muted">
          {phase === "running" && <Loader2 size={11} className="animate-spin" />}
          {phase === "running" && execution?.startedAt !== undefined && (
            <ElapsedTicker startedAt={execution.startedAt} />
          )}
          {phase === "done" && <Check size={11} className="text-success" />}
          {phase === "error" && <AlertTriangle size={11} className="text-danger" />}
          {execution?.durationMs !== undefined && (
            <span className="tabular-nums">{formatDuration(execution.durationMs)}</span>
          )}
          {canViewSubagent && (
            <button
              type="button"
              title={`查看这个子 agent 的完整对话（可返回主对话）`}
              data-role="subagent-view"
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                void openSubagentView({
                  toolCallId,
                  agent: subagentName ?? "",
                  startedAtMs: subagentStartedAt,
                  running: phase === "running",
                });
              }}
              className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-ink-muted transition hover:bg-surface-raised hover:text-accent"
            >
              <Bot size={11} />
              对话
            </button>
          )}
          {copyText && (
            <button
              type="button"
              title="复制完整命令"
              aria-label="复制完整命令"
              data-role="tool-copy"
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                void navigator.clipboard.writeText(copyText).then(
                  () => setCopied(true),
                  () => setCopied(false),
                );
              }}
              className={cn(
                "rounded p-0.5 transition hover:bg-surface-raised hover:text-ink",
                copied ? "text-success" : "text-ink-muted/60",
              )}
            >
              {copied ? <Check size={11} /> : <Copy size={11} />}
            </button>
          )}
        </span>
      </div>

      {open && (
        <div className="border-t border-border-subtle/70">
          <Section label="参数">
            <pre className="selectable overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-ink-muted">
              {prettyJson(args)}
            </pre>
          </Section>
          {execution && (
            <Section label={phase === "error" ? "错误输出" : "输出"}>
              <pre
                className={cn(
                  "selectable max-h-64 overflow-auto scroll-thin whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed",
                  phase === "error" ? "text-danger" : "text-ink-muted",
                )}
              >
                {execution.output || "（无输出）"}
              </pre>
            </Section>
          )}
          <div className="selectable px-2.5 py-1 text-[10px] text-ink-muted/60">id: {toolCallId}</div>
        </div>
      )}
    </div>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="px-2.5 py-1.5">
      <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-ink-muted/70">
        {label}
      </div>
      {children}
    </div>
  );
}

function prettyJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * 运行中卡片的流逝时间（REQ-350）：每秒跳动，让「命令在跑」看得见。
 * 只挂在 running 且有 startedAt 的卡片上，闲置时零开销。
 */
function ElapsedTicker({ startedAt }: { startedAt: number }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setTick((v) => v + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="tabular-nums text-accent">{formatElapsed(Date.now() - startedAt)}</span>;
}

/** 秒级流逝时间：<60s 显示 42s，更长显示 1:23（与完成后的 durationMs 格式区分开）。 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * 从 subagent 工具入参里取子 agent 名（REQ-397）：单发用 `agent`，
 * 并行/链式取第一个 task 的 agent——它们共用一个 stdout 日志目录，
 * 名字只用来在定位日志时收窄候选。
 */
function subagentAgentOf(args: unknown): string | null {
  if (typeof args !== "object" || args === null) return null;
  const rec = args as Record<string, unknown>;
  if (typeof rec.agent === "string" && rec.agent.trim()) return rec.agent.trim();
  for (const key of ["tasks", "chain"] as const) {
    const list = rec[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "object" && item !== null) {
        const name = (item as Record<string, unknown>).agent;
        if (typeof name === "string" && name.trim()) return name.trim();
      }
    }
  }
  return null;
}
