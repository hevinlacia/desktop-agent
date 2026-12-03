/**
 * Fork 提问的顶部状态条（REQ-445）。
 *
 * 为什么是「条」不是「覆盖层」：对话区内容在展开时已经整体换成 fork 会话（store 把
 * 宿主顶层对话字段换成了 fork 的快照），所以主区天然就是 fork 的对话流——再套一层
 * 覆盖层等于把同一份消息渲染两遍（流式期间双倍重绘，且两个输入框会抢焦点）。
 * 这条 bar 负责说清「现在是谁的对话」并提供同步/收起两个动作。
 *
 * 收起后主会话现场从 mainSnapshot 原样放回，再向宿主对齐一次进度。
 */
import { GitFork, Loader2, RotateCw } from "lucide-react";
import { useAgentStore } from "@/stores/useAgentStore";
import { cn } from "@/lib/utils";

export function ForkBar() {
  const fork = useAgentStore((s) => s.fork);
  const mainSnapshotName = useAgentStore((s) => s.mainSnapshot?.sessionName ?? null);
  const toggleFork = useAgentStore((s) => s.toggleFork);
  const syncFork = useAgentStore((s) => s.syncFork);
  if (!fork?.open) return null;

  const busy = fork.busy;
  const source = mainSnapshotName ?? "主会话";

  return (
    <div
      data-role="fork-view"
      className="flex shrink-0 items-center gap-2 border-b border-accent/30 bg-accent-soft/30 px-3 py-1.5"
    >
      <GitFork size={12} className="shrink-0 text-accent" />
      <span className="shrink-0 text-[11.5px] font-medium">Fork 提问</span>
      <span className="min-w-0 truncate text-[11px] text-ink-muted/70" title={`fork 自：${source}`}>
        来自 {source}
      </span>

      {busy && (
        <span className="flex shrink-0 items-center gap-1 text-[10.5px] text-ink-muted">
          <Loader2 size={10} className="animate-spin" />
          {busy === "opening" ? "分叉会话…" : "同步中…"}
        </span>
      )}
      {fork.error && !busy && (
        <span className="min-w-0 truncate text-[10.5px] text-danger" title={fork.error}>
          {fork.error}
        </span>
      )}

      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-role="fork-sync"
          disabled={busy !== null}
          onClick={() => void syncFork()}
          title="把 fork 位置更新到主会话最新一条：丢弃这里已经问过的问答，按最新上下文重建（主会话进度会带进来）"
          className={cn(
            "flex items-center gap-1 rounded border border-border-subtle px-1.5 py-0.5 text-[10.5px] transition",
            busy ? "opacity-40" : "text-ink-muted hover:bg-surface-raised hover:text-ink",
          )}
        >
          <RotateCw size={10} className={cn(busy === "syncing" && "animate-spin")} />
          同步到最新
        </button>
        <button
          type="button"
          data-role="fork-collapse"
          disabled={busy === "syncing"}
          onClick={() => void toggleFork()}
          title="收回到主会话（fork 会话保留，再点按钮回到这里）"
          className="rounded border border-border-subtle px-1.5 py-0.5 text-[10.5px] text-ink-muted transition hover:bg-surface-raised hover:text-ink disabled:opacity-40"
        >
          收起
        </button>
      </div>
    </div>
  );
}
