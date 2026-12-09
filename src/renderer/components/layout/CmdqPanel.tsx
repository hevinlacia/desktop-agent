/**
 * 侧栏「队列」视图（REQ-402）：cmdq 命令队列任务的实时看板。
 *
 * 为什么放在右侧栏：队列任务都是**从 agent 会话提交**的（长构建/部署/异步派发），
 * 属于"会话相关的运行态"；看一眼就知道后台在跑什么、跑到哪、退出码多少。
 * 有了它，"多 subagent 异步派发"变成可观测的：每个后台任务一行，状态自己更新。
 *
 * 数据：主进程代理本机 cmdq worker（:7332）的 `/api/cmdq/list`；输出按需读文件尾部。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, ChevronRight, Loader2, RefreshCw, Square, Terminal } from "lucide-react";
import { agentClient } from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";
import type { CmdqListResult, CmdqTaskInfo, SubagentRunInfo } from "@shared/protocol";
import { shortModelName } from "@shared/subagent";
import { cn } from "@/lib/utils";
import { runningSubagentCount, visibleSubagentRuns, type AttributedSubagentRun } from "@/lib/subagentRuns";

/** 轮询间隔：队列是"看进展"的场景，3s 够用且开销小。 */
const POLL_MS = 3000;

type Filter = "session" | "all";

const STATE_STYLE: Record<string, { dot: string; text: string; label: string }> = {
  running: { dot: "bg-sky-400 animate-pulse", text: "text-sky-300", label: "运行中" },
  queued: { dot: "bg-amber-400", text: "text-amber-300", label: "排队" },
  done: { dot: "bg-emerald-400", text: "text-emerald-300", label: "完成" },
  failed: { dot: "bg-red-400", text: "text-red-300", label: "失败" },
  timeout: { dot: "bg-red-400", text: "text-red-300", label: "超时" },
  cancelled: { dot: "bg-zinc-400", text: "text-ink-muted/70", label: "取消" },
};

function stateStyle(state: string) {
  return STATE_STYLE[state] ?? { dot: "bg-zinc-400", text: "text-ink-muted/70", label: state };
}

/** 秒 → 人话（`12s` / `3m20s` / `2h5m`）。 */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return s ? `${m}m${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
}

export function CmdqPanel() {
  const sessionId = useAgentStore((s) => s.sessionId);
  const sessionCwd = useAgentStore((s) => s.cwd);
  const [bundle, setBundle] = useState<CmdqListResult | null>(null);
  /** 子 agent 运行（REQ-403）：subagent 不经过 cmdq，但同样是"后台在跑的工作"。 */
  const [runs, setRuns] = useState<SubagentRunInfo[]>([]);
  const [loading, setLoading] = useState(false);
  // 跟着选中会话走（用户口径：选中哪个会话，只想看那个会话的队列）：默认「本会话」，
  // 切会话时自动回到「本会话」；要跨会话排查时手切「全部」（切会话会复位，避免误读别人）。
  const [filter, setFilter] = useState<Filter>("session");
  const lastSessionRef = useRef<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [cancelBusy, setCancelBusy] = useState<string | null>(null);
  const bundleRef = useRef<CmdqListResult | null>(null);

  const reload = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    try {
      const [next, runList] = await Promise.all([
        agentClient.cmdqList(),
        agentClient.subagentRuns({ hours: 24, limit: 20 }).catch(() => ({ ok: false, runs: [] })),
      ]);
      // 失败时保留上一次成功结果（worker 短暂重启不该把看板清空）
      if (next.ok || !bundleRef.current?.ok) {
        bundleRef.current = next;
        setBundle(next);
      }
      if (runList.ok) setRuns(runList.runs);
    } catch {
      /* 保持旧数据 */
    } finally {
      if (!opts?.silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload({ silent: true });
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void reload({ silent: true });
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [reload]);

  // 切会话回到「本会话」：否则会拿着上一个会话选过的「全部」看到别人的任务。
  useEffect(() => {
    if (lastSessionRef.current === sessionId) return;
    lastSessionRef.current = sessionId;
    setFilter("session");
  }, [sessionId]);

  const all = bundle?.tasks ?? [];
  const visible = filter === "session" && sessionId ? all.filter((t) => t.sessionId === sessionId) : all;
  // 进行中在上（worker 已按 queuedAt 倒序，这里再按状态稳定分层）
  const active = visible.filter((t) => t.state === "running" || t.state === "queued");
  const finished = visible.filter((t) => t.state !== "running" && t.state !== "queued");
  const runningCount = all.filter((t) => t.state === "running" || t.state === "queued").length;
  /** 不属于当前会话的任务数（本会话为空时提示去哪看）。 */
  const otherTasks = all.filter((t) => t.sessionId !== sessionId).length;
  // 子 agent 归属（DSK-REQ-490）：meta 带 rootSessionId 的运行按会话 id 精确归属，
  // 旧 meta（无 rootSessionId）才回落 cwd 近似并标记成 "cwd-fallback"（行上标注「按目录近似」）。
  const subagentRuns = visibleSubagentRuns(runs, { scope: filter, sessionId, cwd: sessionCwd });
  const approximateSubagentCount = subagentRuns.filter((r) => r.attribution === "cwd-fallback").length;
  const runningTotal = runningCount + runningSubagentCount(subagentRuns);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mb-1 flex shrink-0 items-center gap-1 px-2 text-[10px]">
        <FilterChip active={filter === "all"} onClick={() => setFilter("all")}>
          全部 {all.length}
        </FilterChip>
        <FilterChip active={filter === "session"} onClick={() => setFilter("session")}>
          本会话 {all.filter((t) => t.sessionId === sessionId).length}
        </FilterChip>
        {runningTotal > 0 && (
          <span className="ml-auto flex items-center gap-1 text-ink-muted/70" title={filter === "session" ? "本会话口径：cmdq 任务按 sessionId，子 agent 按 rootSessionId（旧 meta 按同目录近似，标记「按目录≈」）" : undefined}>
            <Loader2 size={9} className="animate-spin" />
            {runningTotal} 在跑
          </span>
        )}
        <button
          type="button"
          title="刷新队列"
          onClick={() => void reload()}
          className={cn("rounded p-0.5 text-ink-muted transition hover:bg-surface-raised hover:text-ink", runningCount > 0 && "ml-0")}
        >
          {loading ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-2 pb-2">
        {bundle && !bundle.ok && (
          <div className="rounded-md border border-border-subtle bg-surface px-2 py-1.5 text-[11px] leading-relaxed text-ink-muted">
            {bundle.error ?? "队列不可用"}
            <div className="mt-1 text-[10px] text-ink-muted/60">worker 只在任务提交后才会有数据</div>
          </div>
        )}

        {bundle?.ok && visible.length === 0 && (
          <div className="px-1 py-2 text-[11px] leading-relaxed text-ink-muted/60" data-role="cmdq-empty">
            {filter === "session" ? (
              <>
                <div>本会话没有提交过队列任务</div>
                {otherTasks > 0 && (
                  <div className="mt-0.5 text-[10px] text-ink-muted/50">
                    本机其它会话还有 {otherTasks} 条，点上方「全部」查看
                  </div>
                )}
              </>
            ) : (
              "队列里没有任务"
            )}
          </div>
        )}

        {subagentRuns.length > 0 && (
          <Section
            label={`子 agent ${subagentRuns.length}${filter === "session" ? (approximateSubagentCount > 0 ? `（${approximateSubagentCount} 条按目录近似）` : "（按会话归属）") : ""}`}
          >
            {subagentRuns.map((run) => (
              <SubagentRow key={run.id} run={run} />
            ))}
          </Section>
        )}

        {active.length > 0 && (
          <Section label={`进行中 ${active.length}`}>
            {active.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                open={openId === task.id}
                cancelBusy={cancelBusy === task.id}
                onToggle={() => setOpenId((cur) => (cur === task.id ? null : task.id))}
                onCancel={() => void cancelTask(task.id)}
              />
            ))}
          </Section>
        )}

        {finished.length > 0 && (
          <Section label={`近期结束 ${finished.length}`}>
            {finished.slice(0, 30).map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                open={openId === task.id}
                cancelBusy={cancelBusy === task.id}
                onToggle={() => setOpenId((cur) => (cur === task.id ? null : task.id))}
                onCancel={() => void cancelTask(task.id)}
              />
            ))}
          </Section>
        )}
      </div>
    </div>
  );

  async function cancelTask(id: string) {
    if (!window.confirm("取消这个队列任务？（会终止正在跑的进程）")) return;
    setCancelBusy(id);
    try {
      const res = await agentClient.cmdqCancel(id);
      if (!res.ok) useAgentStore.getState().pushNotice(`取消失败：${res.error ?? "未知原因"}`);
      else useAgentStore.getState().pushNotice("已请求取消队列任务");
      await reload({ silent: true });
    } finally {
      setCancelBusy(null);
    }
  }
}

/**
 * 子 agent 运行行（REQ-403）：点开 = 它的完整对话（REQ-397 的视图，按 logPath 直连）。
 * 这是"多 subagent 异步派发"的可观测入口：谁在跑、跑多久、点了能看内容。
 */
function SubagentRow({ run }: { run: AttributedSubagentRun }) {
  const openSubagentView = useAgentStore((s) => s.openSubagentView);
  const style =
    run.state === "running"
      ? { dot: "bg-sky-400 animate-pulse", text: "text-sky-300", label: "运行中" }
      : run.state === "done"
        ? { dot: "bg-emerald-400", text: "text-emerald-300", label: "完成" }
        : { dot: "bg-zinc-400", text: "text-ink-muted/70", label: "中断" };
  const elapsed = formatDuration((run.finishedAtMs ?? Date.now()) - run.startedAtMs);
  return (
    <div
      role="button"
      tabIndex={0}
      data-subagent-run={run.state}
      data-subagent-log={run.stdoutPath}
      data-subagent-attribution={run.attribution}
      data-subagent-cwd={run.cwd ?? ""}
      title={`${run.agent}${run.dispatchedBy ? ` nested←${run.dispatchedBy}` : ""}\n${run.task.slice(0, 400)}${run.dispatchedBy ? "\n（嵌套派发：句柄在派发方子 agent 进程里，只能看不能操作）" : ""}`}
      onClick={() =>
        void openSubagentView({
          toolCallId: run.id,
          agent: run.agent,
          startedAtMs: run.startedAtMs,
          running: run.state === "running",
          logPath: run.stdoutPath,
        })
      }
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        void openSubagentView({
          toolCallId: run.id,
          agent: run.agent,
          startedAtMs: run.startedAtMs,
          running: run.state === "running",
          logPath: run.stdoutPath,
        });
      }}
      className="mb-0.5 flex cursor-pointer items-center gap-1.5 rounded border border-border-subtle bg-surface px-1.5 py-1 text-[11px] transition hover:bg-surface-raised"
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", style.dot)} />
      <span className="shrink-0 text-accent">{run.agent}</span>
      {run.dispatchedBy && <NestedBadge dispatcher={run.dispatchedBy} depth={run.dispatchDepth} />}
      {run.attribution === "cwd-fallback" && (
        <span
          className="shrink-0 text-[9.5px] text-ink-muted/40"
          title="这条运行没有 rootSessionId（旧版扩展落的 meta），只能按同目录近似归属"
        >
          按目录≈
        </span>
      )}
      {run.model && (
        <span
          className="shrink-0 text-[9.5px] text-ink-muted/50"
          title={`模型: ${run.model}`}
        >
          {shortModelName(run.model)}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate text-ink-muted">{firstLine(run.task)}</span>
      <span className={cn("shrink-0 text-[10px]", style.text)}>{style.label}</span>
      <span className="shrink-0 text-[9.5px] tabular-nums text-ink-muted/60">{elapsed}</span>
    </div>
  );
}

/**
 * 嵌套派发徽标（DSK-REQ-489）：这条运行是某个 subagent 再派出来的（如 worker → explorer）。
 * 嵌套本地运行的 steer/collect 句柄在派发方子 agent 进程里，主 agent 只能看不能操作，
 * 徽标就是要把这一点显性化，避免误以为能在队列里直接干预。
 */
function NestedBadge({ dispatcher, depth }: { dispatcher: string; depth?: number }) {
  return (
    <span
      data-subagent-nested={dispatcher}
      title={`嵌套派发：由 ${dispatcher} 再派出的 subagent${depth != null ? `（第 ${depth + 1} 层）` : ""}；steer/collect 句柄在派发方子 agent 进程里，只能看不能操作`}
      className="shrink-0 rounded border border-amber-400/30 bg-amber-400/10 px-1 text-[9px] leading-4 text-amber-300"
    >
      nested←{dispatcher}
    </span>
  );
}

/** cmdq 队列行的嵌套徽标：任务体只有 outputFile，按它反查 meta（懒查 + 模块级缓存）。 */
const nestedMetaCache = new Map<string, { dispatcher: string; depth?: number } | null>();

function CmdqNestedBadge({ outputFile }: { outputFile: string }) {
  const [info, setInfo] = useState<{ dispatcher: string; depth?: number } | null | undefined>(
    () => nestedMetaCache.get(outputFile),
  );
  useEffect(() => {
    const cached = nestedMetaCache.get(outputFile);
    if (cached !== undefined) {
      setInfo(cached);
      return;
    }
    let alive = true;
    void agentClient
      .subagentMetaForOutput(outputFile)
      .then((res) => {
        const value = res.dispatchedBy ? { dispatcher: res.dispatchedBy, depth: res.dispatchDepth } : null;
        nestedMetaCache.set(outputFile, value);
        if (alive) setInfo(value);
      })
      .catch(() => {
        /* 查不到就不显示徽标 */
      });
    return () => {
      alive = false;
    };
  }, [outputFile]);
  if (!info) return null;
  return <NestedBadge dispatcher={info.dispatcher} depth={info.depth} />;
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mb-1.5">
      <div className="mb-0.5 px-1 text-[9.5px] uppercase tracking-wide text-ink-muted/50">{label}</div>
      {children}
    </div>
  );
}

function FilterChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      data-cmdq-filter={active ? "on" : "off"}
      onClick={onClick}
      className={cn(
        "rounded border px-1 py-0.5 leading-none transition",
        active
          ? "border-accent/40 bg-accent-soft text-accent"
          : "border-border-subtle bg-surface text-ink-muted hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

function TaskRow({
  task,
  open,
  cancelBusy,
  onToggle,
  onCancel,
}: {
  task: CmdqTaskInfo;
  open: boolean;
  cancelBusy: boolean;
  onToggle: () => void;
  onCancel: () => void;
}) {
  const style = stateStyle(task.state);
  const startedAt = task.startedAtMs ?? task.queuedAtMs ?? Date.now();
  const endedAt = task.finishedAtMs ?? Date.now();
  const elapsed = formatDuration((task.state === "running" ? Date.now() : endedAt) - startedAt);
  const isActive = task.state === "running" || task.state === "queued";
  // 队列里的子 agent 派发（REQ-404：扩展用 tag=`subagent:<agent>` 提交）：
  // 输出文件就是子 agent 的完整事件流，可直接用对话视图打开。
  const subagentAgent = task.tag?.startsWith("subagent:") ? task.tag.slice("subagent:".length) : null;
  const openSubagentView = useAgentStore((s) => s.openSubagentView);
  const title = task.tag || firstLine(task.command) || task.id;

  return (
    <div className="mb-0.5 rounded border border-border-subtle bg-surface">
      <div
        role="button"
        tabIndex={0}
        data-cmdq-row={task.state}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle();
          }
        }}
        className="flex cursor-pointer items-center gap-1.5 px-1.5 py-1 text-[11px]"
      >
        <ChevronRight size={10} className={cn("shrink-0 text-ink-muted transition-transform", open && "rotate-90")} />
        <span className={cn("size-1.5 shrink-0 rounded-full", style.dot)} />
        <span className="min-w-0 flex-1 truncate" title={`${title}\n${task.command}`}>
          {subagentAgent ? (
            <>
              <Bot size={10} className="mr-1 inline shrink-0 text-accent" />
              <span className="text-ink">{subagentAgent}</span>
              <span className="ml-1 text-ink-muted/70">{firstLine(task.command).includes("rpc-start") ? "子 agent 任务" : ""}</span>
              {task.outputFile && <CmdqNestedBadge outputFile={task.outputFile} />}
            </>
          ) : (
            title
          )}
        </span>
        <span className={cn("shrink-0 text-[10px]", style.text)}>{style.label}</span>
        {task.exitCode !== null && task.exitCode !== undefined && !isActive && (
          <span className={cn("shrink-0 text-[9.5px] tabular-nums", task.exitCode === 0 ? "text-ink-muted/60" : "text-red-300")}>
            ×{task.exitCode}
          </span>
        )}
        <span className="shrink-0 text-[9.5px] tabular-nums text-ink-muted/60">{elapsed}</span>
        {subagentAgent && task.outputFile && (
          <button
            type="button"
            data-cmdq-subagent-view={task.id}
            title="查看这个子 agent 的完整对话"
            onClick={(e) => {
              e.stopPropagation();
              void openSubagentView({
                toolCallId: task.id,
                agent: subagentAgent,
                startedAtMs: task.queuedAtMs ?? Date.now(),
                running: isActive,
                logPath: task.outputFile ?? undefined,
              });
            }}
            className="flex shrink-0 items-center gap-0.5 rounded border border-border-subtle px-1 py-0.5 text-[9.5px] text-accent transition hover:bg-accent-soft"
          >
            <Bot size={9} />
            对话
          </button>
        )}
      </div>

      {open && (
        <div className="border-t border-border-subtle px-1.5 py-1">
          <div className="mb-1 flex items-center gap-1 text-[9.5px] text-ink-muted/60">
            <Terminal size={9} className="shrink-0" />
            <span className="min-w-0 truncate font-mono" title={task.command}>
              {task.command}
            </span>
            {isActive && (
              <button
                type="button"
                data-cmdq-cancel={task.id}
                disabled={cancelBusy}
                onClick={(e) => {
                  e.stopPropagation();
                  onCancel();
                }}
                className="ml-auto flex shrink-0 items-center gap-0.5 rounded border border-danger/40 px-1 py-0.5 text-danger transition hover:bg-danger/10 disabled:opacity-40"
              >
                {cancelBusy ? <Loader2 size={9} className="animate-spin" /> : <Square size={9} className="fill-current" />}
                取消
              </button>
            )}
          </div>
          <TaskOutput task={task} />
        </div>
      )}
    </div>
  );
}

/** 输出尾部：展开时按需读一次（3s 轮询期间只对运行中的任务刷新）。 */
function TaskOutput({ task }: { task: CmdqTaskInfo }) {
  const [text, setText] = useState<string>("");
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = task.state === "running";

  useEffect(() => {
    let alive = true;
    const load = async () => {
      if (!task.outputFile) {
        setError("没有输出文件");
        return;
      }
      const res = await agentClient.cmdqOutput(task.outputFile, 20_000);
      if (!alive) return;
      if (!res.ok) {
        setError(res.error ?? "读取失败");
        return;
      }
      setError(null);
      setText(res.text);
      setTruncated(res.truncated);
    };
    void load();
    if (!active) return () => {
      alive = false;
    };
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [task.outputFile, active]);

  if (error) return <div className="text-[10px] text-ink-muted/60">{error}</div>;
  if (!text.trim()) return <div className="text-[10px] text-ink-muted/60">{active ? "还没有输出…" : "（无输出）"}</div>;
  return (
    <>
      {truncated && <div className="mb-0.5 text-[9.5px] text-ink-muted/50">…只显示尾部</div>}
      <pre className="selectable max-h-64 overflow-auto scroll-thin whitespace-pre-wrap break-all font-mono text-[10px] leading-relaxed text-ink-muted">
        {text}
      </pre>
    </>
  );
}

function firstLine(command: string): string {
  return command.split("\n")[0]?.slice(0, 160) ?? "";
}
