import { useEffect, useState } from "react";
import { Clock, Loader2 } from "lucide-react";
import { useAgentStore } from "@/stores/useAgentStore";
import { cn } from "@/lib/utils";

/**
 * 编排者定时任务只读清单（REQ-443 P3，设置页）。
 *
 * 管理入口在编排者会话里（对它说「每天 09:30 盘一下」→ 它调 schedule_set）；
 * 这里把跨分组的任务聚合展示，让用户不进会话也能看到「应用会自动烧哪些模型调用」。
 * 表达式/开关后续要改再说——第一版只读，避免设置页长出第二套管理逻辑。
 */
export function SuperScheduleList() {
  const config = useAgentStore((s) => s.config);
  const groups = config?.groups ?? [];
  const superAgents = config?.superAgents ?? {};
  const superSchedules = config?.superSchedules;
  const [loading, setLoading] = useState(false);

  // config.superSchedules 是 unknown[]（读取时不 import agent 层）；渲染层只做展示级过滤。
  const rows = Object.entries(superSchedules ?? {})
    .map(([groupId, list]) => {
      const group = groups.find((g) => g.id === groupId);
      const label = group?.label ?? groupId;
      return (Array.isArray(list) ? list : [])
        .filter((it): it is Record<string, unknown> => typeof it === "object" && it !== null)
        .filter((it) => typeof it.task === "string" && it.task && typeof it.expr === "string")
        .map((it) => ({
          groupId,
          label,
          expr: it.expr as string,
          task: it.task as string,
          enabled: it.enabled !== false,
          lastRunAt: typeof it.lastRunAt === "number" ? it.lastRunAt : 0,
          note: typeof it.note === "string" ? it.note : undefined,
        }));
    })
    .flat();

  // 首次挂载刷一次 config（设置页可能刚打开，数据还在路上）
  useEffect(() => {
    setLoading(true);
    const t = setTimeout(() => setLoading(false), 800);
    return () => clearTimeout(t);
  }, []);

  if (rows.length === 0) {
    return (
      <div className="mt-1 flex items-center gap-1 text-[10px] text-ink-muted/50" data-role="super-schedule-empty">
        {loading ? <Loader2 size={10} className="animate-spin" /> : <Clock size={10} />}
        {Object.keys(superAgents).length === 0 ? "还没有编排者" : "还没有定时任务"}
      </div>
    );
  }

  return (
    <div className="mt-1 space-y-1" data-role="super-schedule-list">
      {rows.map((row) => (
        <div
          key={`${row.groupId}-${row.expr}-${row.task.slice(0, 16)}`}
          className="rounded border border-border-subtle bg-surface px-1.5 py-1"
        >
          <div className="flex items-center gap-1.5 text-[10.5px]">
            <Clock size={10} className={cn("shrink-0", row.enabled ? "text-indigo-300" : "text-ink-muted/40")} />
            <span className={cn("font-mono", row.enabled ? "text-indigo-300" : "text-ink-muted/40 line-through")}>
              {row.expr}
            </span>
            <span className="text-ink-muted/50">· {row.label}</span>
            {!row.enabled && <span className="text-ink-muted/40">已停用</span>}
          </div>
          <div className="mt-0.5 line-clamp-2 text-[10px] leading-snug text-ink-muted/80">{row.task}</div>
          {row.lastRunAt > 0 && (
            <div className="mt-0.5 text-[9.5px] text-ink-muted/45">
              上次触发 {new Date(row.lastRunAt).toLocaleString()}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
