import { useEffect, useMemo, useState } from "react";
import { History, Loader2, Search, X } from "lucide-react";
import { agentClient } from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";
import { SUPER_AGENT_TITLE } from "@/lib/sessionLabel";
import { groupIdForSuperAgent } from "@shared/session-groups";
import { filterSessions, historySessions, resolveGroupForSession } from "@shared/session-groups";
import type { SessionGroup, SessionSummary } from "@shared/protocol";
import { cn } from "@/lib/utils";

/**
 * 历史会话选择器（REQ-375）：侧栏「历史会话」入口改为主区覆盖宽视图。
 * 跨分组浏览全部历史 + 搜索 + 分组筛选；点击会话 → restoreSessionToGroup
 * （按会话 cwd 匹配分组，无匹配自动建组，切组不重启）。
 */
export function HistoryDialog() {
  const close = useAgentStore((s) => s.closeHistoryView);
  const restore = useAgentStore((s) => s.restoreSessionToGroup);
  const groups = useAgentStore((s) => s.config?.groups ?? []);
  const superAgents = useAgentStore((s) => s.config?.superAgents);
  const [all, setAll] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [activeGroup, setActiveGroup] = useState<string>("all");
  const [visible, setVisible] = useState(HISTORY_PAGE_SIZE);
  const [restoringPath, setRestoringPath] = useState<string | null>(null);

  const reload = async () => {
    setLoading(true);
    try {
      // 历史不绑定 cwd：跨全部分组目录扫描（弹窗里跨组浏览）。
      const cwds = (await agentClient.state().catch(() => null))?.cwd ? [] : [];
      const groupsNow = useAgentStore.getState().config?.groups ?? [];
      const list = await agentClient.sessionsAll([...new Set([...groupsNow.map((g) => g.path), ...cwds])]);
      setAll(list);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void reload();
  }, []);

  // 打开清单（历史候选要排除已打开的）：从 config 取全组并集。
  const openedEverywhere = useMemo(() => {
    const cfg = useAgentStore.getState().config;
    return cfg ? Object.values(cfg.openSessions).flat() : [];
  }, []);

  const historyAll = useMemo(() => historySessions(all, openedEverywhere), [all, openedEverywhere]);
  const byGroup = useMemo(() => {
    // 分组归属（REQ-408）：已登记组 > 归属记忆 > cwd 前缀。
    // 只按 cwd 会把"header cwd 是 app 目录"的 WMS 会话列到 tools 标签页下。
    const cfg = useAgentStore.getState().config;
    const memory = cfg?.sessionGroupMemory;
    const st = {
      groups,
      activeGroupId: cfg?.activeGroupId ?? null,
      openSessions: cfg?.openSessions ?? {},
    };
    const map = new Map<string, SessionGroup | undefined>();
    for (const s of historyAll) {
      map.set(s.path, resolveGroupForSession(st, s.path, s.cwd, memory));
    }
    return map;
  }, [historyAll, groups]);

  const groupFiltered = useMemo(
    () => (activeGroup === "all" ? historyAll : historyAll.filter((s) => byGroup.get(s.path)?.id === activeGroup)),
    [historyAll, activeGroup, byGroup],
  );
  const filtered = useMemo(() => filterSessions(groupFiltered, query), [groupFiltered, query]);
  const page = filtered.slice(0, visible);
  const remaining = filtered.length - page.length;

  const onPick = async (s: SessionSummary) => {
    if (restoringPath) return;
    setRestoringPath(s.path);
    try {
      await restore(s.path, { name: s.name, cwd: s.cwd });
    } finally {
      setRestoringPath(null);
    }
  };

  return (
    <div data-modal-open className="absolute inset-0 z-50 flex flex-col bg-surface-raised/98 backdrop-blur-sm">
      <div className="flex items-center gap-2 border-b border-border-subtle px-2.5 py-1.5">
        <span className="flex shrink-0 items-center gap-1 text-[11.5px] font-medium">
          <History size={12} /> 历史会话
        </span>
        <span className="text-[10.5px] text-ink-muted">{filtered.length} 条 · 点击在所属分组恢复</span>
        <div className="relative ml-auto w-64">
          <Search size={11} className="absolute left-2 top-1/2 -translate-y-1/2 text-ink-muted/60" />
          <input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setVisible(HISTORY_PAGE_SIZE);
            }}
            placeholder="搜索名称 / 会话 ID / 文件名"
            className="w-full rounded border border-border-subtle bg-surface py-1 pl-6 pr-2 text-[11.5px] outline-none placeholder:text-ink-muted/50 focus:border-accent/50"
          />
        </div>
        <button
          type="button"
          onClick={close}
          className="shrink-0 rounded px-1.5 text-[11px] text-ink-muted transition hover:bg-surface-sunken"
        >
          关闭
        </button>
      </div>

      {/* 分组筛选 tab */}
      <div className="flex shrink-0 items-center gap-1 border-b border-border-subtle px-2.5 py-1">
        <GroupTab label="全部" count={historyAll.length} active={activeGroup === "all"} onClick={() => setActiveGroup("all")} />
        {groups.map((g) => (
          <GroupTab
            key={g.id}
            label={g.label}
            count={historyAll.filter((s) => byGroup.get(s.path)?.id === g.id).length}
            active={activeGroup === g.id}
            onClick={() => setActiveGroup(g.id)}
          />
        ))}
        <button
          type="button"
          onClick={() => void reload()}
          className="ml-auto rounded px-1.5 py-0.5 text-[10.5px] text-ink-muted transition hover:bg-surface-sunken hover:text-ink"
        >
          {loading ? <Loader2 size={10} className="animate-spin" /> : "刷新"}
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto scroll-thin px-2.5 py-2">
        {loading && all.length === 0 ? (
          <div className="flex h-full items-center justify-center gap-1.5 text-[11.5px] text-ink-muted">
            <Loader2 size={12} className="animate-spin" /> 扫描会话目录…
          </div>
        ) : page.length === 0 ? (
          <div className="flex h-full items-center justify-center text-[11.5px] text-ink-muted/60">
            {query ? "没有匹配的会话" : "没有已关闭的会话"}
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {page.map((s) => {
              const g = byGroup.get(s.path);
              // super agent 统一叫「分组组长」（REQ-443）
              const superTitle = groupIdForSuperAgent(superAgents, s.path) ? SUPER_AGENT_TITLE : null;
              const busy = restoringPath === s.path;
              return (
                <button
                  key={s.path}
                  type="button"
                  onClick={() => void onPick(s)}
                  disabled={restoringPath !== null}
                  className={cn(
                    "flex items-center gap-2 rounded border border-transparent px-2 py-1.5 text-left transition hover:border-border-subtle hover:bg-surface-sunken",
                    busy && "opacity-70",
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12.5px]">{superTitle ?? (s.name || s.sessionId.slice(0, 13))}</span>
                    <span className="mt-0.5 block truncate font-mono text-[10px] text-ink-muted/50">
                      {s.cwd || "?"}
                    </span>
                  </span>
                  <span className="shrink-0 text-[10px] tabular-nums text-ink-muted/60">
                    {new Date(s.modifiedMs).toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 rounded px-1.5 py-0.5 text-[10px]",
                      g ? "bg-accent-soft text-accent" : "bg-surface-sunken text-ink-muted/70",
                    )}
                  >
                    {g ? g.label : "未分组"}
                  </span>
                  {busy && <Loader2 size={11} className="shrink-0 animate-spin text-ink-muted" />}
                </button>
              );
            })}
            {remaining > 0 && (
              <button
                type="button"
                onClick={() => setVisible((v) => v + HISTORY_PAGE_SIZE)}
                className="mt-1 w-full rounded px-2 py-1 text-[11px] text-accent transition hover:bg-surface-raised"
              >
                加载更多（还剩 {remaining} 条）
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const HISTORY_PAGE_SIZE = 30;

function GroupTab({ label, count, active, onClick }: { label: string; count: number; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] transition",
        active ? "bg-accent-soft text-accent" : "text-ink-muted hover:bg-surface-sunken hover:text-ink",
      )}
    >
      {label}
      <span className="tabular-nums opacity-70">{count}</span>
    </button>
  );
}

// X 图标保留给潜在的无障碍关闭按钮使用（当前用「关闭」文字）。
void X;
