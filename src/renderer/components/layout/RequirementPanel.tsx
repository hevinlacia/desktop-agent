import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  ExternalLink,
  FileDiff,
  Loader2,
  RefreshCw,
  Rocket,
} from "lucide-react";
import type { PanelRequirement, PanelRequirementBundle } from "@shared/protocol";
import { agentClient } from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";
import { cn } from "@/lib/utils";
import { pollDue, requirementPageUrl, REQ_PANEL_POLL_MS } from "@/lib/reqPanel";

const COLLAPSE_KEY = "desktop-agent:req-panel-collapsed";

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
  return STATUS_STYLE[status] ?? "border-border-subtle bg-surface-sunken text-ink-muted";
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
 * - 刷新时机：会话切换、展开需求栏、页面从隐藏恢复、页面可见时每 30s（REQ_PANEL_POLL_MS）。
 * - 失败容错：拿不到数据时保留上一次的成功结果并标「已过期」（stale），空着比误导强，误导比报错强。
 * - 折叠状态记在 localStorage，默认展开；折叠后是一条窄轨，点箭头展开。
 */
export function RequirementPanel() {
  const sessionId = useAgentStore((s) => s.sessionId);
  const setBoundRequirements = useAgentStore((s) => s.setBoundRequirements);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSE_KEY) === "1");
  const [bundle, setBundle] = useState<PanelRequirementBundle | null>(null);
  const [loading, setLoading] = useState(false);
  const [stale, setStale] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  /** 上次成功刷新的时间；ref 给轮询判定用，避免 interval 随每次刷新重建。 */
  const bundleRef = useRef<PanelRequirementBundle | null>(null);
  const lastFetchedRef = useRef<number | null>(null);

  useEffect(() => {
    localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
  }, [collapsed]);

  /**
   * 拉一次需求。失败（ok:false 或网络异常）分两种：
   * - 从没成功过：展示错误卡（没数据可保留）；
   * - 有旧数据：保留旧数据 + 标 stale，不清空（会话切换前的信息仍比空白有用）。
   */
  const reload = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!opts?.silent) setLoading(true);
      try {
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
        if (bundleRef.current?.ok) setStale(true);
      } finally {
        if (!opts?.silent) setLoading(false);
      }
    },
    [sessionId, setBoundRequirements],
  );

  // 切会话瞬间先清掉旧会话的需求：留着会在标题栏/侧栏闪成上一个会话的需求名。
  useEffect(() => {
    bundleRef.current = null;
    setBundle(null);
  }, [sessionId]);

  // 刷新时机（REQ-345）：sessionId 变 / 展开栏时立即刷；页面可见时每 30s 轮询；
  // 从隐藏恢复时立即刷一次；隐藏或折叠期间 interval 空转（pollDue 拦下，不发请求）。
  useEffect(() => {
    if (!collapsed) void reload({ silent: true });
    const timer = window.setInterval(() => {
      const due = pollDue(Date.now(), lastFetchedRef.current, {
        visible: document.visibilityState === "visible",
        collapsed,
      });
      if (due) void reload({ silent: true });
    }, REQ_PANEL_POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible" && !collapsed) void reload({ silent: true });
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [reload, collapsed]);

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
        {stale && <span className="mt-1 size-1.5 rounded-full bg-amber-400/80" title="数据已过期，展开后自动刷新" />}
        <span className="mt-2 select-none text-[10px] leading-tight text-ink-muted/60 [writing-mode:vertical-rl]">
          需求
        </span>
      </div>
    );
  }

  const requirements = bundle?.requirements ?? [];
  // REQ-386：选中卡片 = 右下角展示该卡信息；默认选主需求（bundle 已按 primary 优先排序）。
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedReq = requirements.find((r) => r.id === selectedId) ?? requirements[0] ?? null;

  return (
    <div className="flex w-60 shrink-0 flex-col border-l border-border-subtle bg-surface-sunken/40">
      <div className="flex items-center justify-between gap-1 px-2 py-1.5">
        <span className="text-[11px] font-medium text-ink-muted">需求</span>
        {stale && (
          <span
            title={lastError ?? "刷新失败，显示的是上次成功的数据"}
            className="shrink-0 rounded border border-amber-500/40 bg-amber-500/10 px-1 py-0.5 text-[9.5px] leading-none text-amber-300"
          >
            已过期
          </span>
        )}
        <span className="flex items-center gap-0.5">
          <button
            type="button"
            title="刷新"
            onClick={() => void reload()}
            className="rounded p-1 text-ink-muted transition hover:bg-surface-raised hover:text-ink"
          >
            {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
          </button>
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

      <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-2 pb-2">
        {bundle && !bundle.ok && (
          <div className="rounded-md border border-border-subtle bg-surface px-2 py-1.5 text-[11px] leading-relaxed text-ink-muted">
            {bundle.error ?? "读取失败"}
            {bundle.hubUrl && (
              <div className="mt-1 truncate text-[10px] text-ink-muted/60">{bundle.hubUrl}</div>
            )}
          </div>
        )}

        {bundle?.ok && requirements.length === 0 && (
          <div className="px-1 py-2 text-[11px] leading-relaxed text-ink-muted/60">
            当前会话没有绑定需求
          </div>
        )}

        {requirements.map((req) => (
          <RequirementCard
            key={req.id}
            req={req}
            hubUrl={bundle?.hubUrl ?? ""}
            selected={selectedReq?.id === req.id}
            onSelect={() => setSelectedId(req.id)}
          />
        ))}
      </div>

      {/* 右下角：当前选中需求的关键信息（REQ-386，目前只有 ONES 编号，后续可扩展） */}
      {selectedReq && <SelectedReqFooter req={selectedReq} />}
      {bundle?.ok && bundle.hubUrl && (
        <div className="truncate border-t border-border-subtle px-2 py-1 text-[10px] text-ink-muted/50">
          {bundle.hubUrl.replace(/^https?:\/\//, "")}
        </div>
      )}
      {sessionId && (
        <button
          type="button"
          title={`当前会话 id：${sessionId}\n点击复制`}
          onClick={() => void navigator.clipboard?.writeText(sessionId).catch(() => undefined)}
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
  hubUrl,
  selected,
  onSelect,
}: {
  req: PanelRequirement;
  hubUrl?: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const url = requirementPageUrl(hubUrl ?? "", req.id);
  // REQ-366/371：需求视图（差异/审查/上线）挂主对话区（store.reqView），这里只 toggle + 高亮。
  const reqView = useAgentStore((s) => s.reqView);
  const toggleReqView = useAgentStore((s) => s.toggleReqView);
  const diffOpen = reqView?.reqId === req.id && reqView?.kind === "diff";
  const reviewOpen = reqView?.reqId === req.id && reqView?.kind === "review";
  const releaseOpen = reqView?.reqId === req.id && reqView?.kind === "release";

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
        <span
          className={cn(
            "shrink-0 rounded border px-1 py-0.5 text-[10px] leading-none",
            statusClass(req.status),
          )}
        >
          {req.status}
        </span>
      </div>
      <div className="mt-1 line-clamp-3 text-[11px] leading-snug text-ink" title={req.title}>
        {req.title || "(无标题)"}
      </div>
      <div className="mt-1 flex items-center justify-between text-[10px] text-ink-muted/60">
        <span className="min-w-0 truncate">{req.project ?? ""}</span>
        <span className="flex shrink-0 items-center gap-1">
          {/* 代码差异（REQ-366）：视图覆盖主对话区，再点同入口恢复对话 */}
          <span
            role="button"
            aria-pressed={diffOpen}
            title={diffOpen ? `关闭 ${req.id} 的代码差异视图（恢复对话）` : `在对话区查看 ${req.id} 的代码差异（数据来自 Agent Panel）`}
            onClick={(e) => {
              // 整卡可能是链接：拦住跳转与冒泡
              e.preventDefault();
              e.stopPropagation();
              toggleReqView(req.id, req.title, "diff");
            }}
            className={cn(
              "flex items-center gap-0.5 rounded px-1 py-0.5 transition hover:bg-surface-sunken hover:text-ink",
              diffOpen && "bg-accent-soft text-accent",
            )}
          >
            <FileDiff size={9} />
            差异
          </span>
          {/* 代码审查结果（REQ-371） */}
          <span
            role="button"
            aria-pressed={reviewOpen}
            title={reviewOpen ? `关闭 ${req.id} 的审查结果视图` : `在对话区查看 ${req.id} 的代码审查结果（数据来自 Agent Panel）`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              toggleReqView(req.id, req.title, "review");
            }}
            className={cn(
              "flex items-center gap-0.5 rounded px-1 py-0.5 transition hover:bg-surface-sunken hover:text-ink",
              reviewOpen && "bg-accent-soft text-accent",
            )}
          >
            <ClipboardCheck size={9} />
            审查
          </span>
          {/* 上线注意事项（REQ-371） */}
          <span
            role="button"
            aria-pressed={releaseOpen}
            title={releaseOpen ? `关闭 ${req.id} 的上线注意事项视图` : `在对话区查看 ${req.id} 的上线注意事项（release-check 与附件）`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              toggleReqView(req.id, req.title, "release");
            }}
            className={cn(
              "flex items-center gap-0.5 rounded px-1 py-0.5 transition hover:bg-surface-sunken hover:text-ink",
              releaseOpen && "bg-accent-soft text-accent",
            )}
          >
            <Rocket size={9} />
            上线
          </span>
          {/* 跳转网页（REQ-386）：卡片本身只负责选中，跳转收敛到这个显式按钮 */}
          {url && (
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              title={`在面板网页打开 ${req.id}`}
              onClick={(e) => e.stopPropagation()}
              className="flex items-center gap-0.5 rounded px-1 py-0.5 transition hover:bg-surface-sunken hover:text-ink"
            >
              <ExternalLink size={9} />
              跳转
            </a>
          )}
          <span>{formatUpdated(req.updatedAt)}</span>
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
      title={selected ? `已选中 ${req.id}（右下角展示该需求信息）` : `选中 ${req.id}（右下角展示该需求信息）`}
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
        title={copied ? "已复制" : `点击复制 ONES 编号 ${label}${taskTitle ? ` · ${taskTitle}` : ""}`}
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
      {taskTitle && <span className="min-w-0 truncate text-ink-muted/50">{taskTitle}</span>}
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
function deriveOnesTitle(ones: string | null | undefined, label: string): string {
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
