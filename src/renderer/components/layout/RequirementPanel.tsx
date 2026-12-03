import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  ExternalLink,
  FileDiff,
  Loader2,
  RefreshCw,
  Rocket,
} from "lucide-react";
import type {
  PanelProjectRequirementBundle,
  PanelRequirement,
  PanelRequirementBundle,
  RequirementStatusFlowState,
} from "@shared/protocol";
import { agentClient } from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";
import { cn } from "@/lib/utils";
import { pollDue, reqPanelIntervalMs, requirementPageUrl } from "@/lib/reqPanel";
import { CmdqPanel } from "./CmdqPanel";

/** 项目模式下的状态筛选（REQ-394）：需求池动辄几百条，默认只看进行中的。 */
const ACTIVE_FILTER = "active";
/** 已收口状态：这些不该出现在「进行中」里。 */
const CLOSED_STATUSES = new Set([
  "已合并",
  "已关闭",
  "已完成",
  "已发布",
  "发布就绪",
  "已修复",
]);
/** 右侧栏视图记忆（需求 / 队列）：跨会话保留，用户选哪个就一直看哪个（REQ-402）。 */
const REQ_PANEL_TAB_KEY = "desktop-agent:req-panel-tab";

/** 项目模式一次最多渲染多少张卡（几百条全渲染会拖慢滚动）。 */
const PROJECT_RENDER_LIMIT = 80;

/** 状态筛选小胶囊（REQ-394）。 */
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

/** 状态色：与面板的主要分组对齐（进行中 / 待确认 / 已收口），不追求逐状态精确。 */
const STATUS_STYLE: Record<string, string> = {
  待核实: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  修复中: "border-sky-500/40 bg-sky-500/10 text-sky-300",
  待审查: "border-violet-500/40 bg-violet-500/10 text-violet-300",
  已合并: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  需求澄清: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  开发中: "border-sky-500/40 bg-sky-500/10 text-sky-300",
  自测中: "border-cyan-500/40 bg-cyan-500/10 text-cyan-300",
  测试中: "border-indigo-500/40 bg-indigo-500/10 text-indigo-300",
  人工核查: "border-fuchsia-500/40 bg-fuchsia-500/10 text-fuchsia-300",
  发布就绪: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  已完成: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  已发布: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  挂起: "border-zinc-500/40 bg-zinc-500/10 text-zinc-400",
  已关闭: "border-zinc-500/40 bg-zinc-500/10 text-zinc-400",
};

/** 状态未知时也要有颜色，别渲染成半个空壳。 */
function statusClass(status: string): string {
  return (
    STATUS_STYLE[status] ??
    "border-border-subtle bg-surface-sunken text-ink-muted"
  );
}

function formatUpdated(ts: number | undefined): string {
  if (!ts) return "";
  const diff = Date.now() - ts;
  const minutes = Math.round(diff / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

/**
 * 右侧需求信息栏（REQ-345）。
 *
 * - 数据来自主进程代理的 Agent Panel（按当前会话的 sessionId 反查绑定需求）。
 * - 刷新时机：会话切换、展开需求栏、页面从隐藏恢复、一轮对话结束、会话改名（绑定会改名），
 *   以及可见时轮询（空绑定 5s / 有数据 30s，REQ-428）。
 * - 失败容错：拿不到数据时保留上一次的成功结果并标「已过期」（stale），空着比误导强，误导比报错强。
 * - 折叠状态记在 localStorage，默认展开；折叠后是一条窄轨，点箭头展开。
 */
export function RequirementPanel() {
  const sessionId = useAgentStore((s) => s.sessionId);
  const setBoundRequirements = useAgentStore((s) => s.setBoundRequirements);
  const scope = useAgentStore((s) => s.reqScope);
  const setReqScope = useAgentStore((s) => s.setReqScope);
  const collapsed = useAgentStore((s) => s.reqPanelCollapsed);
  const setCollapsed = useAgentStore((s) => s.setReqPanelCollapsed);
  const [bundle, setBundle] = useState<PanelRequirementBundle | null>(null);
  const [projectBundle, setProjectBundle] =
    useState<PanelProjectRequirementBundle | null>(null);
  const [loading, setLoading] = useState(false);
  const [stale, setStale] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  /** 项目模式的状态筛选（REQ-394）；「全部」与具体状态二选一。 */
  const [statusFilter, setStatusFilter] = useState<string>(ACTIVE_FILTER);
  /** 上次成功刷新的时间；ref 给轮询判定用，避免 interval 随每次刷新重建。 */
  const bundleRef = useRef<PanelRequirementBundle | null>(null);
  const lastFetchedRef = useRef<number | null>(null);

  const projectMode = scope.kind === "project";
  const scopeKey = projectMode ? `project:${scope.path}` : "session";

  /**
   * 拉一次需求。失败（ok:false 或网络异常）分两种：
   * - 从没成功过：展示错误卡（没数据可保留）；
   * - 有旧数据：保留旧数据 + 标 stale，不清空（会话切换前的信息仍比空白有用）。
   */
  const reload = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!opts?.silent) setLoading(true);
      try {
        if (projectMode) {
          const next = await agentClient.panelProjectRequirements({
            path: scope.path,
          });
          setProjectBundle(next);
          setLastError(
            next.ok ? (next.error ?? null) : (next.error ?? "读取失败"),
          );
          setStale(!next.ok);
          lastFetchedRef.current = Date.now();
          return;
        }
        const next = await agentClient.panelRequirements(sessionId);
        if (next.ok || !bundleRef.current?.ok) {
          bundleRef.current = next;
          setBundle(next);
          // 同步给标题栏/侧栏：绑定需求是会话的身份，pi 还没命名时用它做兜底标题。
          setBoundRequirements(sessionId, next.ok ? next.requirements : []);
          setLastError(next.ok ? null : (next.error ?? "读取失败"));
          setStale(!next.ok);
          lastFetchedRef.current = Date.now();
        } else {
          setLastError(next.error ?? "读取失败");
          setStale(true);
        }
      } catch (e) {
        setLastError(e instanceof Error ? e.message : String(e));
        if (projectMode || bundleRef.current?.ok) setStale(true);
      } finally {
        if (!opts?.silent) setLoading(false);
      }
    },
    [
      sessionId,
      setBoundRequirements,
      projectMode,
      projectMode ? scope.path : "",
    ],
  );

  // 切会话/切范围瞬间先清掉旧数据：留着会闪成上一个会话（或上一个项目）的需求。
  useEffect(() => {
    bundleRef.current = null;
    setBundle(null);
    setProjectBundle(null);
    setStale(false);
    lastFetchedRef.current = null;
  }, [sessionId, scopeKey]);

  // 刷新时机（REQ-345）：scope 变 / 展开栏时立即刷；页面可见时每 30s 轮询；
  // 从隐藏恢复时立即刷一次；隐藏或折叠期间 interval 空转（pollDue 拦下，不发请求）。
  // 轮询间隔随「是否已有数据」变化：空绑定 5s 快轮询（绑定动作发生在 agent 侧，没有推送），
  // 拿到需求后回落 30s（REQ-428）。
  const hasAnyRequirement =
    (projectMode ? (projectBundle?.requirements.length ?? 0) : (bundle?.requirements.length ?? 0)) > 0;
  const pollIntervalMs = reqPanelIntervalMs(hasAnyRequirement);

  useEffect(() => {
    if (!collapsed) void reload({ silent: true });
    const timer = window.setInterval(() => {
      const due = pollDue(Date.now(), lastFetchedRef.current, {
        visible: document.visibilityState === "visible",
        collapsed,
        intervalMs: pollIntervalMs,
      });
      if (due) void reload({ silent: true });
    }, pollIntervalMs);
    const onVisibility = () => {
      if (document.visibilityState === "visible" && !collapsed)
        void reload({ silent: true });
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [reload, collapsed, pollIntervalMs]);

  /**
   * 绑定多半发生在「一轮对话」里（agent 跑 `/panel-req-list` 或调面板 API），
   * 所以本轮结束立刻补拉一次，不用等下一个轮询周期（REQ-428）。
   * 同理：绑定会把会话改名成「<需求号> <标题>」，名字一变也补拉。
   */
  const runningForPanel = useAgentStore((s) => s.running);
  const sessionNameForPanel = useAgentStore((s) => s.sessionName);
  const prevRunningRef = useRef(false);
  useEffect(() => {
    if (prevRunningRef.current && !runningForPanel) void reload({ silent: true });
    prevRunningRef.current = runningForPanel;
  }, [runningForPanel, reload]);
  useEffect(() => {
    if (collapsed) return;
    void reload({ silent: true });
    // sessionName 变化即触发一次（挂到依赖里，切换会话时也顺带刷新）
  }, [sessionNameForPanel, collapsed, reload]);

  const allRequirements = projectMode
    ? (projectBundle?.requirements ?? [])
    : (bundle?.requirements ?? []);
  const hubUrl = projectMode
    ? (projectBundle?.hubUrl ?? "")
    : (bundle?.hubUrl ?? "");
  // 状态筛选（REQ-394）：项目池默认只看进行中，避免一屏 300 条历史需求。
  const statuses = [...new Set(allRequirements.map((r) => r.status))];
  const requirements =
    projectMode && statusFilter !== "all"
      ? allRequirements.filter((r) =>
          statusFilter === ACTIVE_FILTER
            ? !CLOSED_STATUSES.has(r.status)
            : r.status === statusFilter,
        )
      : allRequirements;

  // REQ-386：选中卡片 = 右下角展示该卡信息；默认选第一条（会话模式 bundle 已按 primary 优先排序）。
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedReq =
    requirements.find((r) => r.id === selectedId) ?? requirements[0] ?? null;

  /**
   * 状态切换弹窗（REQ-415）：`{reqId, current}` 非空即打开。
   * 数据（可选状态 + 阻断门禁）由弹窗自己拉 /api/requirement/status-flow。
   */
  const [statusPicker, setStatusPicker] = useState<{ reqId: string; current: string } | null>(null);

  /** 右侧栏视图：需求（会话绑定）/ 队列（cmdq 任务）（REQ-402）。 */
  const [panelTab, setPanelTab] = useState<"req" | "queue">(() =>
    localStorage.getItem(REQ_PANEL_TAB_KEY) === "queue" ? "queue" : "req",
  );
  useEffect(() => {
    localStorage.setItem(REQ_PANEL_TAB_KEY, panelTab);
  }, [panelTab]);

  if (collapsed) {
    return (
      <div className="flex w-7 shrink-0 flex-col items-center border-l border-border-subtle bg-surface-sunken/40 py-2">
        <button
          type="button"
          title="展开需求栏"
          onClick={() => setCollapsed(false)}
          className="rounded p-1 text-ink-muted transition hover:bg-surface-raised hover:text-ink"
        >
          <ChevronLeft size={13} />
        </button>
        {stale && (
          <span
            className="mt-1 size-1.5 rounded-full bg-amber-400/80"
            title="数据已过期，展开后自动刷新"
          />
        )}
        <span className="mt-2 select-none text-[10px] leading-tight text-ink-muted/60 [writing-mode:vertical-rl]">
          {panelTab === "queue" ? "队列" : "需求"}
        </span>
      </div>
    );
  }

  return (
    // 项目模式要装下一整列需求（标题常有两三行），比会话模式加宽一档（REQ-394）。
    <div
      className={cn(
        "flex shrink-0 flex-col border-l border-border-subtle bg-surface-sunken/40",
        projectMode ? "w-72" : "w-60",
      )}
    >
      <div className="flex items-center justify-between gap-1 px-2 py-1.5">
        <div className="flex items-center gap-0.5 rounded-md border border-border-subtle bg-surface p-0.5 text-[10px]">
          <button
            type="button"
            data-panel-tab="req"
            onClick={() => setPanelTab("req")}
            className={cn(
              "rounded px-1.5 py-0.5 transition",
              panelTab === "req"
                ? "bg-accent-soft text-accent"
                : "text-ink-muted hover:text-ink",
            )}
          >
            需求
          </button>
          <button
            type="button"
            data-panel-tab="queue"
            title="命令队列：agent 提交的长任务（构建/部署/异步派发）"
            onClick={() => setPanelTab("queue")}
            className={cn(
              "rounded px-1.5 py-0.5 transition",
              panelTab === "queue"
                ? "bg-accent-soft text-accent"
                : "text-ink-muted hover:text-ink",
            )}
          >
            队列
          </button>
        </div>
        {stale && (
          <span
            title={lastError ?? "刷新失败，显示的是上次成功的数据"}
            className="shrink-0 rounded border border-amber-500/40 bg-amber-500/10 px-1 py-0.5 text-[9.5px] leading-none text-amber-300"
          >
            已过期
          </span>
        )}
        <span className="flex items-center gap-0.5">
          {panelTab === "req" && (
            <button
              type="button"
              data-role="req-refresh"
              title="刷新"
              onClick={() => void reload()}
              className="rounded p-1 text-ink-muted transition hover:bg-surface-raised hover:text-ink"
            >
              {loading ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <RefreshCw size={12} />
              )}
            </button>
          )}
          <button
            type="button"
            title="收起需求栏"
            onClick={() => setCollapsed(true)}
            className="rounded p-1 text-ink-muted transition hover:bg-surface-raised hover:text-ink"
          >
            <ChevronRight size={12} />
          </button>
        </span>
      </div>

      {/*
        项目池是「从分组行临时进来」的视图（REQ-399）：右侧栏定位是会话相关信息与操作，
        不常驻分组切换/分组 chip —— 进来后只给一条返回入口，回到本会话需求。
      */}
      {panelTab === "queue" ? (
        <CmdqPanel />
      ) : (
        <>
          {projectMode && (
            <div className="mb-1 flex shrink-0 items-center gap-1 px-2 text-[10px]">
              <button
                type="button"
                data-req-scope="session"
                title="回到本会话绑定的需求"
                onClick={() => setReqScope({ kind: "session" })}
                className="flex shrink-0 items-center gap-0.5 rounded border border-border-subtle bg-surface px-1 py-0.5 text-ink-muted transition hover:bg-surface-raised hover:text-ink"
              >
                <ArrowLeft size={9} />
                会话需求
              </button>
              <span className="min-w-0 truncate text-ink-muted/70">
                项目 · {projectBundle?.project ?? scope.label}
              </span>
            </div>
          )}

          {/* 状态筛选（项目模式）：默认「进行中」，可切「全部」或具体状态 */}
          {projectMode && allRequirements.length > 0 && (
            <div className="mb-1 flex shrink-0 flex-wrap gap-1 px-2 text-[9.5px]">
              <FilterChip
                active={statusFilter === ACTIVE_FILTER}
                onClick={() => setStatusFilter(ACTIVE_FILTER)}
              >
                进行中{" "}
                {
                  allRequirements.filter((r) => !CLOSED_STATUSES.has(r.status))
                    .length
                }
              </FilterChip>
              <FilterChip
                active={statusFilter === "all"}
                onClick={() => setStatusFilter("all")}
              >
                全部 {allRequirements.length}
              </FilterChip>
              {statuses
                .filter((s) => statusFilter === s)
                .map((s) => (
                  <FilterChip key={s} active onClick={() => setStatusFilter(s)}>
                    {s}
                  </FilterChip>
                ))}
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-2 pb-2">
            {!projectMode && bundle && !bundle.ok && (
              <div className="rounded-md border border-border-subtle bg-surface px-2 py-1.5 text-[11px] leading-relaxed text-ink-muted">
                {bundle.error ?? "读取失败"}
                {bundle.hubUrl && (
                  <div className="mt-1 truncate text-[10px] text-ink-muted/60">
                    {bundle.hubUrl}
                  </div>
                )}
              </div>
            )}

            {projectMode && projectBundle && !projectBundle.project && (
              <div className="rounded-md border border-border-subtle bg-surface px-2 py-1.5 text-[11px] leading-relaxed text-ink-muted">
                {projectBundle.error ?? "这个分组没有对应的项目"}
                <div className="mt-1 text-[10px] text-ink-muted/60">
                  已知项目：{projectBundle.projects.join(" · ") || "（无）"}
                </div>
              </div>
            )}

            {!projectMode && bundle?.ok && requirements.length === 0 && (
              <div className="px-1 py-2 text-[11px] leading-relaxed text-ink-muted/60">
                当前会话没有绑定需求
              </div>
            )}

            {projectMode &&
              projectBundle?.ok &&
              projectBundle.project &&
              requirements.length === 0 && (
                <div className="px-1 py-2 text-[11px] leading-relaxed text-ink-muted/60">
                  没有符合当前筛选的需求
                </div>
              )}

            {requirements.slice(0, PROJECT_RENDER_LIMIT).map((req) => (
              <RequirementCard
                key={req.id}
                req={req}
                selected={selectedReq?.id === req.id}
                onSelect={() => setSelectedId(req.id)}
                onPickStatus={() => setStatusPicker({ reqId: req.id, current: req.status })}
              />
            ))}
            {requirements.length > PROJECT_RENDER_LIMIT && (
              <div className="px-1 py-1 text-[10px] text-ink-muted/50">
                还有 {requirements.length - PROJECT_RENDER_LIMIT}{" "}
                条，用状态筛选收敛
              </div>
            )}
          </div>

          {statusPicker && (
            <ReqStatusPicker
              reqId={statusPicker.reqId}
              current={statusPicker.current}
              onClose={() => setStatusPicker(null)}
              onChanged={(next) => {
                setStatusPicker(null);
                void reload({ silent: true });
                useAgentStore
                  .getState()
                  .pushNotice(`${statusPicker.reqId} 状态已改为「${next}」`);
              }}
            />
          )}
          {/* 底部动作条（REQ-391）：针对当前选中需求；卡片内不再放按钮 */}
          {selectedReq && (
            <SelectedReqActions req={selectedReq} hubUrl={hubUrl} />
          )}
          {/* 右下角：当前选中需求的关键信息（REQ-386，目前只有 ONES 编号，后续可扩展） */}
          {selectedReq && <SelectedReqFooter req={selectedReq} />}
        </>
      )}
      {hubUrl && (
        <div className="truncate border-t border-border-subtle px-2 py-1 text-[10px] text-ink-muted/50">
          {hubUrl.replace(/^https?:\/\//, "")}
        </div>
      )}
      {sessionId && (
        <button
          type="button"
          title={`当前会话 id：${sessionId}\n点击复制`}
          onClick={() =>
            void navigator.clipboard
              ?.writeText(sessionId)
              .catch(() => undefined)
          }
          className="flex w-full items-center gap-1 truncate border-t border-border-subtle px-2 py-1 text-left font-mono text-[10px] text-ink-muted/50 transition hover:bg-surface-raised hover:text-ink-muted"
        >
          <span className="shrink-0 text-ink-muted/40">session</span>
          <span className="truncate">{sessionId.slice(0, 13)}</span>
        </button>
      )}
    </div>
  );
}

/**
 * 需求卡：整卡可点，系统浏览器打开面板需求页（`/requirement?id=`）。
 * 链接经 target=_blank 走 window.ts 的 setWindowOpenHandler（isWebUrl 只放行 http(s)），
 * 渲染进程不自己开窗口。hubUrl 缺失/非法时退化为纯展示卡。
 */
function RequirementCard({
  req,
  selected,
  onSelect,
  onPickStatus,
}: {
  req: PanelRequirement;
  selected: boolean;
  onSelect: () => void;
  /** 点状态胶囊 → 打开状态切换弹窗（REQ-415）：不必再开 Panel 网页改状态。 */
  onPickStatus: () => void;
}) {
  // REQ-391：动作按钮已移到侧栏底部（针对选中需求），卡片本身只负责选中与三要素展示。

  const body = (
    <>
      <div className="flex items-center justify-between gap-1">
        <span
          role="button"
          title={`点击复制编号 ${req.id}`}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void navigator.clipboard?.writeText(req.id).catch(() => undefined);
          }}
          className="truncate text-[11.5px] font-medium text-accent hover:underline"
        >
          {req.id}
        </span>
      </div>
      <div
        className="mt-1 line-clamp-3 text-[11px] leading-snug text-ink"
        title={req.title}
      >
        {req.title || "(无标题)"}
      </div>
      {/* REQ-391：卡片只展示三要素（所属项目 · 状态 · 上次活跃），动作按钮统一移到侧栏底部 */}
      <div className="mt-1 flex items-center gap-1.5 text-[10px] leading-none text-ink-muted/60">
        <button
          type="button"
          data-role="req-status"
          title={`状态：${req.status}（点击切换，不用开 Panel）`}
          onClick={(e) => {
            // 卡片整体是「选中」热区：这里必须拦住冒泡，否则点状态会顺带选中卡片。
            e.preventDefault();
            e.stopPropagation();
            onPickStatus();
          }}
          className={cn(
            "shrink-0 rounded border px-1 py-px text-[9.5px] leading-none transition hover:brightness-125",
            statusClass(req.status),
          )}
        >
          {req.status}
        </button>
        <span className="shrink-0 text-ink-muted/30">·</span>
        <span className="min-w-0 truncate">{req.project || "未标注项目"}</span>
        <span className="shrink-0 text-ink-muted/30">·</span>
        <span className="shrink-0 tabular-nums">
          {formatUpdated(req.updatedAt)}
        </span>
      </div>
    </>
  );

  // REQ-386 交互改版：整卡 = 选中（右下角展示该卡信息），不再直接跳网页；
  // 跳网页收敛到显式「跳转」按钮（迭代方向：web 操作尽量搬进 desktop agent）。
  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      title={
        selected
          ? `已选中 ${req.id}（右下角展示该需求信息）`
          : `选中 ${req.id}（右下角展示该需求信息）`
      }
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "mb-1 cursor-pointer rounded-md border px-2 py-1.5 transition",
        selected
          ? "border-accent/50 bg-accent-soft/40 ring-1 ring-inset ring-accent/25"
          : "border-border-subtle bg-surface hover:border-accent/30 hover:bg-surface-raised",
      )}
    >
      {body}
    </div>
  );
}

/**
 * 需求状态切换弹窗（REQ-415）。
 *
 * 为什么要它：卡片上的状态胶囊原来只是展示，改状态得开 Panel 网页 → 与「web 操作尽量搬进
 * desktop agent」的迭代方向相反。现在点胶囊即可切换。
 *
 * 语义与 Panel 网页端一致：`via=ui`（人在界面上改，跳过 agent 门禁强校验）。但仍把
 * status-flow 里的阻断门禁显示出来（⚠ + 原因），避免"手滑把没自检过的需求推到测试中"。
 */
function ReqStatusPicker({
  reqId,
  current,
  onClose,
  onChanged,
}: {
  reqId: string;
  current: string;
  onClose: () => void;
  onChanged: (next: string) => void;
}) {
  const [flow, setFlow] = useState<RequirementStatusFlowState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 状态流在 Panel 侧要算门禁（实测 6–15s）：没有加载态时用户只会看到一个「挂起」以为坏了。 */
  const [loading, setLoading] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void agentClient
      .requirementStatusFlow(reqId)
      .then((next) => {
        if (!alive) return;
        setFlow(next);
        setLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [reqId, reloadTick]);

  const apply = async (next: string) => {
    if (next === current || busy) return;
    setBusy(next);
    setError(null);
    try {
      const res = await agentClient.setRequirementStatus(reqId, next);
      if (res.ok) onChanged(next);
      else setError(res.error ?? "切换失败");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const statuses = flow?.statuses ?? [];
  // 挂起是流水外状态：不在 statuses 序列里，单独补一项（挂起中则补「恢复」提示）。
  const extra = !statuses.includes("挂起") ? ["挂起"] : [];
  const options = [...statuses, ...extra];

  return (
    <div
      data-role="req-status-dialog"
      className="absolute inset-0 z-40 grid place-items-center bg-black/25 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        className="flex max-h-[80%] w-[min(320px,88%)] flex-col rounded-xl border border-border-subtle bg-surface-raised p-3 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-baseline justify-between gap-2">
          <span
            className="truncate text-[12.5px] font-medium text-ink"
            title={flow?.machineReason ?? undefined}
          >
            {reqId} 状态
            {flow?.machine ? (
              <span className="ml-1 rounded border border-border-subtle px-1 py-px text-[9px] align-middle text-ink-muted/70">
                {flow.machine}
              </span>
            ) : null}
          </span>
          <span className="shrink-0 text-[10.5px] text-ink-muted">当前：{current}</span>
        </div>
        {loading && (
          <div className="mt-1.5 flex items-center gap-1.5 rounded border border-border-subtle bg-surface px-2 py-1 text-[10.5px] text-ink-muted">
            <Loader2 size={11} className="animate-spin" />
            读取状态流…（Panel 侧要算门禁，通常 5–15s）
          </div>
        )}
        {!loading && flow?.ok === false && (
          <div className="mt-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[10.5px] text-amber-300">
            读不到状态流：{flow.error ?? "Panel 不可达"}
            <button
              type="button"
              onClick={() => {
                setError(null);
                setReloadTick((n) => n + 1);
              }}
              className="ml-1 underline transition hover:text-amber-200"
            >
              重试
            </button>
          </div>
        )}
        <div className="mt-2 min-h-0 flex-1 space-y-1 overflow-y-auto scroll-thin">
          {/* 挂起中的需求：Panel 会派生"挂起前状态"，一键恢复比在列表里找更快 */}
          {flow?.suspended && flow.resumeStatus && (
            <button
              type="button"
              data-role="req-status-option"
              data-status={flow.resumeStatus}
              disabled={busy !== null}
              onClick={() => void apply(flow.resumeStatus as string)}
              className="flex w-full items-center gap-1.5 rounded-md border border-sky-500/40 bg-sky-500/10 px-2 py-1.5 text-left text-[11.5px] text-sky-300 transition hover:brightness-110"
            >
              <span className="min-w-0 flex-1 truncate">恢复到「{flow.resumeStatus}」</span>
            </button>
          )}
          {loading && options.length === 0 && (
            <div className="px-1 py-2 text-[10.5px] text-ink-muted/60">等状态流返回中…</div>
          )}
          {options.map((s) => {
            const blocked = flow?.blockedBy?.[s] ?? [];
            const isCurrent = s === current;
            return (
              <button
                key={s}
                type="button"
                data-role="req-status-option"
                data-status={s}
                disabled={isCurrent || busy !== null}
                title={blocked.length > 0 ? `门禁未通过：${blocked.join("、")}（仍可改，跳过校验）` : undefined}
                onClick={() => void apply(s)}
                className={cn(
                  "flex w-full items-center gap-1.5 rounded-md border px-2 py-1.5 text-left text-[11.5px] transition",
                  isCurrent
                    ? "cursor-default border-accent/50 bg-accent-soft text-accent"
                    : "border-border-subtle hover:border-accent/40 hover:bg-surface-sunken",
                  busy === s && "opacity-60",
                )}
              >
                <span className="min-w-0 flex-1 truncate">{s}</span>
                {blocked.length > 0 && !isCurrent && (
                  <span className="shrink-0 text-[10px] text-amber-400" title={`门禁未通过：${blocked.join("、")}`}>
                    ⚠ {blocked.length}
                  </span>
                )}
                {isCurrent && <span className="shrink-0 text-[10px] text-accent">当前</span>}
                {busy === s && <Loader2 size={11} className="shrink-0 animate-spin text-ink-muted" />}
              </button>
            );
          })}
        </div>
        {error && (
          <div className="mt-2 rounded border border-red-500/40 bg-red-500/10 px-2 py-1 text-[10.5px] leading-relaxed text-red-300">
            {error}
          </div>
        )}
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border-subtle px-2.5 py-1 text-[11px] text-ink-muted transition hover:bg-surface-sunken"
          >
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

/** 供外部（如未来托盘菜单）复用的状态色判断。 */
export { statusClass, formatUpdated };
export type { PanelRequirement };

/**
 * 卡片底部的 ONES 关联行（REQ-383/384）。
 *
 * - 绑定：`ONES JTYC-1348772` 可点击复制编号（点击后短暂显示「已复制」），hover 提示给原文全文；
 * - 未绑定：灰字「ONES 未绑定」，提示去面板需求页 / meta.md 的 `ones:` 登记；
 * - 兜底：旧版 hub 只回 `ones` 原文不回 structured onesRef 时，前端从原文里取编号与标题。
 */
/**
 * 侧栏底部动作条（REQ-391）：差异 / 审查 / 上线 / 跳转，全部针对**当前选中**的需求。
 * 卡片里不再重复放按钮，侧栏底部一行到底，列表区更干净。
 */
function SelectedReqActions({
  req,
  hubUrl,
}: {
  req: PanelRequirement;
  hubUrl: string;
}) {
  const reqView = useAgentStore((s) => s.reqView);
  const toggleReqView = useAgentStore((s) => s.toggleReqView);
  const open = (kind: "diff" | "review" | "release") =>
    reqView?.reqId === req.id && reqView.kind === kind;
  const url = requirementPageUrl(hubUrl, req.id);
  const btn =
    "flex items-center gap-0.5 rounded px-1 py-0.5 transition hover:bg-surface-raised hover:text-ink";
  const on = "bg-accent-soft text-accent";
  return (
    <div className="flex items-center justify-between gap-1 border-t border-border-subtle px-2 py-1 text-[10px] text-ink-muted/70">
      <span className="flex min-w-0 items-center gap-1">
        <span
          role="button"
          aria-pressed={open("diff")}
          title={`在对话区查看 ${req.id} 的代码差异`}
          onClick={() => toggleReqView(req.id, req.title, "diff")}
          className={cn(btn, open("diff") && on)}
        >
          <FileDiff size={9} />
          差异
        </span>
        <span
          role="button"
          aria-pressed={open("review")}
          title={`在对话区查看 ${req.id} 的代码审查结果`}
          onClick={() => toggleReqView(req.id, req.title, "review")}
          className={cn(btn, open("review") && on)}
        >
          <ClipboardCheck size={9} />
          审查
        </span>
        <span
          role="button"
          aria-pressed={open("release")}
          title={`在对话区查看 ${req.id} 的上线注意事项`}
          onClick={() => toggleReqView(req.id, req.title, "release")}
          className={cn(btn, open("release") && on)}
        >
          <Rocket size={9} />
          上线
        </span>
      </span>
      {url && (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          title={`在面板网页打开 ${req.id}`}
          className={btn}
        >
          <ExternalLink size={9} />
          跳转
        </a>
      )}
    </div>
  );
}

function SelectedReqFooter({ req }: { req: PanelRequirement }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);

  const label = req.onesRef?.label || deriveOnesLabel(req.ones);
  const taskTitle = req.onesRef?.title || deriveOnesTitle(req.ones, label);
  const raw = req.onesRef?.raw || req.ones || "";
  if (!label) {
    return (
      <div
        className="flex items-center border-t border-border-subtle px-2 py-1 text-[10px] leading-none text-ink-muted/40"
        title={`${req.id} 未绑定 ONES：在面板需求页「ONES 关联」或 meta.md 的 ones: 字段登记`}
      >
        ONES 未绑定
      </div>
    );
  }
  return (
    <div
      className="flex min-w-0 items-center gap-1 border-t border-border-subtle px-2 py-1 text-[10px] leading-none"
      title={raw || label}
    >
      <span className="shrink-0 text-ink-muted/60">ONES</span>
      <span
        role="button"
        title={
          copied
            ? "已复制"
            : `点击复制 ONES 编号 ${label}${taskTitle ? ` · ${taskTitle}` : ""}`
        }
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void navigator.clipboard
            ?.writeText(label)
            .then(() => setCopied(true))
            .catch(() => undefined);
        }}
        className={cn(
          "shrink-0 cursor-pointer rounded px-0.5 transition hover:bg-surface-sunken",
          copied ? "text-emerald-400" : "text-ink hover:underline",
        )}
      >
        {copied ? "已复制" : label}
      </span>
      {taskTitle && (
        <span className="min-w-0 truncate text-ink-muted/50">{taskTitle}</span>
      )}
    </div>
  );
}

/** 从 ONES 原文（"JTYC-1348772 标题\n链接"）里取编号；取不到返回空。 */
function deriveOnesLabel(ones?: string | null): string {
  if (!ones) return "";
  const m = ones.match(/\b[A-Za-z]{2,6}\d*-\d+\b/);
  if (m) return m[0];
  const url = ones.match(/\/issue\/([^/?#\s]+)/);
  return url?.[1] ?? "";
}

/** 从 ONES 原文里取任务标题（首行去掉编号与链接后剩下的部分）。 */
function deriveOnesTitle(
  ones: string | null | undefined,
  label: string,
): string {
  if (!ones) return "";
  const firstLine = ones.split("\n")[0] ?? "";
  return firstLine
    .replace(label, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(new RegExp(rawRegexEscape(label), "g"), "")
    .trim();
}

/** 简单转义（标题清洗里拼正则用）。 */
function rawRegexEscape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
