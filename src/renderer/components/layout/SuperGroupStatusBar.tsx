import { useEffect, useState } from "react";
import { Bot, Loader2, ShieldAlert, HelpCircle } from "lucide-react";
import { useAgentStore } from "@/stores/useAgentStore";
import { agentClient } from "@/services/agentClient";
import { cn } from "@/lib/utils";
import type { SuperGroupStatus } from "@shared/protocol";

/**
 * 「分组状态」条（REQ-443 P2）：当前会话是分组 super agent 时，挂在对话区与输入框之间。
 *
 * 为什么不由模型汇报：用户想「一眼看到组里谁在跑、谁卡住」是稳定需求，不该每次都烧一次模型；
 * 这里直接查询宿主（`agent_super_group_status`，纯扫描 + 池内状态），5s 轮询，点 chip 直接切过去。
 * 模型那边的 `group_sessions` 仍然保留，用于它自己判断与生成文字汇报。
 */
export function SuperGroupStatusBar() {
  const cwd = useAgentStore((s) => s.cwd);
  const sessionFile = useAgentStore((s) => s.sessionFile);
  const config = useAgentStore((s) => s.config);
  const switchSession = useAgentStore((s) => s.switchSession);
  const [status, setStatus] = useState<SuperGroupStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const isSuper = Boolean(
    sessionFile && Object.values(config?.superAgents ?? {}).includes(sessionFile),
  );
  const groupPath = cwd || null;

  useEffect(() => {
    if (!isSuper || !groupPath) {
      setStatus(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const load = async () => {
      try {
        setBusy(true);
        const next = await agentClient.superGroupStatus(groupPath);
        if (!cancelled) setStatus(next);
      } catch {
        // 查询失败（宿主重启/切会话瞬间）：保留上一份，别把条子闪没。
      } finally {
        if (!cancelled) setBusy(false);
      }
    };
    void load();
    timer = setInterval(() => void load(), 5000);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [isSuper, groupPath]);

  if (!isSuper) return null;

  const attention = status?.attention ?? [];
  const idle = status ? Math.max(0, status.total - status.running - status.waitingPermission - status.waitingQuestion) : 0;

  return (
    <div
      data-role="super-group-status"
      className="mx-2 mb-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-md border border-border-subtle bg-surface-raised/60 px-2 py-1 text-[10.5px] text-ink-muted"
    >
      <span className="flex items-center gap-1 text-indigo-300">
        <Bot size={11} />
        组内 {status?.total ?? 0}
      </span>
      {status && (
        <>
          <span className={cn("tabular-nums", status.running > 0 && "text-emerald-400/90")}>
            运行 {status.running}
          </span>
          <span className={cn("flex items-center gap-0.5 tabular-nums", status.waitingPermission > 0 && "text-amber-400")}>
            <ShieldAlert size={10} />
            {status.waitingPermission}
          </span>
          <span className={cn("flex items-center gap-0.5 tabular-nums", status.waitingQuestion > 0 && "text-sky-400")}>
            <HelpCircle size={10} />
            {status.waitingQuestion}
          </span>
          <span className="tabular-nums text-ink-muted/60">空闲 {idle}</span>
        </>
      )}
      {busy && !status && (
        <span className="flex items-center gap-1 text-ink-muted/60">
          <Loader2 size={10} className="animate-spin" />
          读取中
        </span>
      )}
      {/* 需要人处理的会话：点一下就切过去（等授权/等回答优先于运行中） */}
      {attention.map((row) => (
        <button
          key={row.path}
          type="button"
          data-role="super-group-attention"
          title={`${row.path}${row.pendingKind === "permission" ? "（等授权）" : row.pendingKind === "question" ? "（等你回答）" : "（运行中）"}`}
          onClick={() => void switchSession(row.path, row.name ?? undefined)}
          className={cn(
            "max-w-[180px] truncate rounded border px-1.5 py-0.5 transition",
            row.pendingKind === "permission"
              ? "border-amber-400/40 bg-amber-400/10 text-amber-300 hover:bg-amber-400/20"
              : row.pendingKind === "question"
                ? "border-sky-400/40 bg-sky-400/10 text-sky-300 hover:bg-sky-400/20"
                : "border-emerald-400/30 bg-emerald-400/5 text-emerald-300/90 hover:bg-emerald-400/15",
          )}
        >
          {row.name?.trim() || row.sessionId.slice(0, 8)}
        </button>
      ))}
    </div>
  );
}
