/**
 * 子 agent 对话视图（REQ-397）：覆盖主对话区的只读视图。
 *
 * 为什么是「视图」而不是「另一个会话」：subagent 由扩展用
 * `agent.js --mode rpc --no-session` 起进程，**没有 session 文件**可切。
 * 好在子进程的完整事件流被扩展写到了 `~/.pi/agent/subagent-logs/…stdout.jsonl`，
 * 主进程读它还原成条目（`parseSubagentTranscript`），这里只负责展示。
 *
 * 返回：Esc / 「返回主对话」关闭视图，宿主会话一直没被切走。
 */
import { useEffect } from "react";
import { ArrowLeft, ChevronRight, Loader2, RefreshCw, Terminal, Wrench } from "lucide-react";
import { useAgentStore } from "@/stores/useAgentStore";
import { cn } from "@/lib/utils";
import { shortModelName, type SubagentEntry } from "@shared/subagent";

/** 运行中轮询间隔（子进程日志是 append 的，2s 足够"边跑边看"）。 */
const POLL_MS = 2000;

export function SubagentView() {
  const view = useAgentStore((s) => s.subagentView);
  const refresh = useAgentStore((s) => s.refreshSubagentView);
  const close = useAgentStore((s) => s.closeSubagentView);
  const running = view?.running ?? false;

  // 运行中才轮询：跑完就不再打日志（日志不会再变）。
  useEffect(() => {
    if (!view || !running) return;
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [view?.toolCallId, running, refresh]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [close]);

  if (!view) return null;
  const bundle = view.bundle;
  const entries = bundle?.transcript.entries ?? [];
  const finished = bundle?.transcript.finished ?? false;

  // 模型展示（DSH-REQ-466）：事件流里 assistant 消息带的 provider/model 才是真跑的，
  // meta.model 只是派发时的 tier 别名；实际与派发不一致时标警示色并在 title 写明。
  const actualModel = bundle?.transcript.model;
  const dispatchModel = bundle?.meta?.model;
  const chosenModel = actualModel ?? dispatchModel;
  const modelText = chosenModel ? shortModelName(chosenModel) : null;
  const modelMismatch = Boolean(actualModel && dispatchModel && actualModel !== dispatchModel);
  const modelTitle =
    actualModel && dispatchModel && actualModel !== dispatchModel
      ? `实际: ${actualModel}（派发: ${dispatchModel}）`
      : (actualModel ?? dispatchModel);

  return (
    <div data-role="subagent-view" className="absolute inset-0 z-20 flex flex-col bg-surface">
      <div className="flex shrink-0 items-center gap-2 border-b border-border-subtle bg-surface-raised px-2.5 py-1.5">
        <button
          type="button"
          onClick={close}
          title="返回主对话（Esc）"
          className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11.5px] text-ink-muted transition hover:bg-surface-sunken hover:text-ink"
        >
          <ArrowLeft size={12} />
          返回主对话
        </button>
        <span className="flex min-w-0 items-center gap-1.5 text-[11.5px]">
          <Terminal size={11} className="shrink-0 text-ink-muted/60" />
          <span className="shrink-0 whitespace-nowrap font-medium">子 agent</span>
          <span className="shrink-0 text-accent">{view.agent}</span>
          {modelText && (
            <span
              data-role="subagent-model"
              title={modelTitle}
              className={cn("truncate text-ink-muted/60", modelMismatch && "text-amber-300/90")}
            >
              · {modelText}
            </span>
          )}
          {bundle?.approximate && (
            <span
              title="这条卡片的时间锚不可靠（历史消息/hydrate 丢快照），按最近一次同名派发匹配；同 agent 多次派发时可能不是这一次"
              className="shrink-0 rounded border border-amber-500/40 bg-amber-500/10 px-1 py-[1px] text-[9.5px] leading-none text-amber-300"
            >
              近似匹配
            </span>
          )}
          {running && !finished && (
            <span className="flex shrink-0 items-center gap-1 rounded-full border border-border-subtle bg-surface-sunken px-1.5 py-[1px] text-[10px] text-ink-muted">
              <Loader2 size={9} className="animate-spin" />
              运行中
            </span>
          )}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2 text-[10.5px] tabular-nums text-ink-muted/60">
          <span>{bundle?.transcript.turns ?? 0} 轮</span>
          <span>{bundle?.transcript.toolCalls ?? 0} 次工具</span>
          <button
            type="button"
            title="重新读取日志"
            onClick={() => void refresh()}
            className="rounded p-0.5 transition hover:bg-surface-sunken hover:text-ink"
          >
            {view.loading ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
          </button>
        </span>
      </div>

      {bundle?.meta?.task && (
        <div className="shrink-0 border-b border-border-subtle bg-surface-sunken/40 px-3 py-1.5 text-[11px] leading-relaxed text-ink-muted">
          <span className="text-ink-muted/60">任务：</span>
          <span className="selectable whitespace-pre-wrap">{bundle.meta.task.slice(0, 1200)}</span>
        </div>
      )}

      <div className="selectable min-h-0 flex-1 overflow-y-auto scroll-thin px-3 py-2">
        {view.error && !entries.length && (
          <div className="rounded-md border border-border-subtle bg-surface-raised px-2 py-1.5 text-[11.5px] text-ink-muted">
            {view.error}
            {bundle?.logPath && (
              <div className="mt-1 truncate font-mono text-[10px] text-ink-muted/50">{bundle.logPath}</div>
            )}
          </div>
        )}

        {!view.error && entries.length === 0 && (
          <div className="px-1 py-3 text-[11.5px] text-ink-muted/60">
            {view.loading ? "读取子 agent 日志…" : "日志里还没有内容（子进程可能刚启动）"}
          </div>
        )}

        {entries.map((entry, i) => (
          <EntryRow key={i} entry={entry} />
        ))}
      </div>

      {bundle?.logPath && (
        <div className="truncate border-t border-border-subtle px-2 py-1 font-mono text-[10px] text-ink-muted/40">
          {bundle.logPath}
        </div>
      )}
    </div>
  );
}

function EntryRow({ entry }: { entry: SubagentEntry }) {
  if (entry.kind === "user") {
    return (
      <div className="my-1.5 rounded-md border border-accent/25 bg-accent-soft/40 px-2 py-1.5 text-[11.5px] leading-relaxed">
        <span className="mr-1 text-[10px] text-ink-muted/60">任务</span>
        <span className="whitespace-pre-wrap">{entry.text}</span>
      </div>
    );
  }
  if (entry.kind === "thinking") {
    return (
      <div className="my-1 border-l-2 border-border-subtle pl-2 text-[11px] leading-relaxed text-ink-muted/70">
        <span className="mr-1 text-[10px] text-ink-muted/50">思考</span>
        <span className="whitespace-pre-wrap">{entry.text}</span>
      </div>
    );
  }
  if (entry.kind === "text") {
    return (
      <div className="my-1.5 whitespace-pre-wrap text-[12px] leading-relaxed">{entry.text}</div>
    );
  }
  if (entry.kind === "error") {
    return (
      <div className="my-1.5 rounded border border-danger/40 bg-danger/10 px-2 py-1 text-[11.5px] text-danger">
        {entry.text}
      </div>
    );
  }
  // tool
  return (
    <details className="my-1 rounded border border-border-subtle bg-surface-raised/50">
      <summary className="flex cursor-pointer list-none items-center gap-1 px-1.5 py-1 text-[11px] text-ink-muted">
        <ChevronRight size={10} className="shrink-0 opacity-60" />
        <Wrench size={10} className="shrink-0 opacity-60" />
        <span className={cn("shrink-0 font-medium", entry.toolError && "text-danger")}>
          {entry.toolName ?? "tool"}
        </span>
        <span className="min-w-0 truncate opacity-70">{summarizeArgs(entry.toolArgs)}</span>
        {entry.toolError && <span className="shrink-0 text-danger">失败</span>}
      </summary>
      <div className="border-t border-border-subtle px-2 py-1">
        {entry.toolArgs !== undefined && (
          <pre className="mb-1 max-h-40 overflow-auto scroll-thin whitespace-pre-wrap break-all font-mono text-[10px] text-ink-muted/70">
            {JSON.stringify(entry.toolArgs, null, 2)}
          </pre>
        )}
        {entry.toolOutput && (
          <pre className="max-h-72 overflow-auto scroll-thin whitespace-pre-wrap break-all font-mono text-[10.5px] text-ink-muted">
            {entry.toolOutput.slice(0, 6000)}
          </pre>
        )}
      </div>
    </details>
  );
}

/** 工具入参一行摘要（与主对话卡保持一致的观感）。 */
function summarizeArgs(args: unknown): string {
  if (args === null || args === undefined) return "";
  if (typeof args === "string") return args.slice(0, 120);
  if (typeof args !== "object") return String(args);
  const rec = args as Record<string, unknown>;
  for (const key of ["path", "file_path", "command", "pattern", "url", "query"]) {
    const value = rec[key];
    if (typeof value === "string") return value.slice(0, 120);
  }
  const first = Object.values(rec)[0];
  return typeof first === "string" ? first.slice(0, 120) : "";
}
