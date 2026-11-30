import { useEffect, useState } from "react";
import {
  AlertTriangle,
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
import type { ToolExecution } from "@/stores/useAgentStore";

interface ToolCallCardProps {
  toolCallId: string;
  toolName: string;
  args: unknown;
  execution?: ToolExecution | undefined;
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

export function ToolCallCard({ toolCallId, toolName, args, execution }: ToolCallCardProps) {
  const [open, setOpen] = useState(false);
  // 复制完整命令（REQ-359）：头部命令预览被截断且不可选中，一键复制是最可靠路径。
  const [copied, setCopied] = useState(false);
  const Icon = ICONS[toolName] ?? Wrench;
  const phase = execution?.phase ?? "pending";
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
