import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  ExternalLink,
  FileDiff,
  Link2,
  Loader2,
  RefreshCw,
  Rocket,
} from "lucide-react";
import type {
  PanelRosterEntry,
  HubTrafficSummary,
  PanelProjectRequirementBundle,
  PanelRequirement,
  PanelRequirementBundle,
} from "@shared/protocol";
import { agentClient } from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";
import { cn } from "@/lib/utils";
import { pollDue, reqPanelIntervalMs, requirementPageUrl } from "@/lib/reqPanel";
import {
  MANUAL_ROSTER_VALUE,
  markRosterUsed,
  normalizeManualEmail,
  RECENT_LIMIT,
  rosterOption,
  splitRosterByUsage,
} from "@/lib/roster";
import {
  EDGE_HISTORY_LIMIT,
  EDGE_LATENCY_POLL_MS,
  EDGE_TRAFFIC_POLL_MS,
  formatTraffic,
  latencyDisplay,
  type LatencyTone,
} from "@/lib/edgeProbe";
import {
  readGlobalTab,
  resolvePanelTab,
  writeGlobalTab,
  writeSessionTab,
  type PanelTab,
} from "@/lib/panelTabMemory";
import { CmdqPanel } from "./CmdqPanel";
import { OnesBindDialog } from "./OnesBindDialog";
import { ReqBranchCard } from "./ReqBranchCard";
import { ReqStatusPicker } from "./ReqStatusPicker";
import { ApprovalPanel } from "./ApprovalPanel";
import { approvalPendingIndex } from "@shared/approval-queue";

/** 审批待裁决轮询间隔（DSK-REQ-497）：比 ApprovalPanel 的 15s 慢一档——这里只喂角标/蓝点，不承载裁决。 */
const APPROVAL_PENDING_POLL_MS = 30_000;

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
/** 右侧栏 tab 文案（视图记忆本体在 lib/panelTabMemory.ts：会话记忆 + 全局兜底）。 */
const PANEL_TAB_LABEL: Record<PanelTab, string> = { req: "需求", queue: "队列", approval: "审批" };

/** 项目模式一次最多渲染多少张卡（几百条全渲染会拖慢滚动）。 */
const PROJECT_RENDER_LIMIT = 80;

/** edge 探测结果的颜色（DSH-REQ-472）：正常绿、偏慢琥珀、慢红；灰＝存疑（首次探测/单次抖动），亮红＝离线。 */
const LATENCY_TONE_CLASS: Record<LatencyTone, string> = {
  ok: "text-emerald-400/80",
  warn: "text-amber-400/80",
  bad: "text-red-400/80",
  dim: "text-ink-muted/40",
  offline: "text-red-400",
};

/** 探测结果：延迟（ms，null=本轮失败）+ 连续失败次数 + 真实流量（null=还没采到）。 */
type EdgeMeters = {
  latency: number | null;
  failStreak: number;
  history: number[];
  /** 最后一轮失败的原因（主进程 fetch 原文），只用来说清「为什么离线」。 */
  error: string | null;
  /** 主进程 hub 出口打点的滚动窗口汇总（panel_traffic）。 */
  traffic: HubTrafficSummary | null;
};

const EDGE_METERS_EMPTY: EdgeMeters = {
  latency: null,
  failStreak: 0,
  history: [],
  error: null,
  traffic: null,
};

/**
 * edge 节点轻量探测（DSH-REQ-472）。
 *
 * - 挂载且 hubUrl 可用时立刻各测一次；之后延迟、真实流量同拍每 30s（流量读主进程内存汇总，几乎零开销）；
 * - 页面隐藏时停掉两个 interval（隐藏着探测没意义，还占带宽），恢复可见时立刻各补一次再重启；
 * - 单飞：上一轮还没回来就跳过本轮（慢链路不会堆请求）；
 * - 失败保留上次成功延迟（灰色存疑），连续 ≥2 次失败（OFFLINE_AFTER_FAILS）才由 latencyDisplay 判「离线」；
 * - 卸载/换 hub 时全部清掉；延迟样本留最近 10 条给 tooltip 用。
 *
 * 探测走 `agentClient.edgeProbe`（主进程 fetch）：渲染进程直连 hub 会撞 CSP/CORS（REQ-472 实测）。
 */
function useEdgeMeters(hubUrl: string): EdgeMeters {
  const [state, setState] = useState<EdgeMeters>(EDGE_METERS_EMPTY);

  useEffect(() => {
    if (!hubUrl) {
      setState(EDGE_METERS_EMPTY);
      return;
    }
    let disposed = false;
    let running = false;
    let latencyTimer = 0;
    let trafficTimer = 0;
    const inflight = { latency: false, traffic: false };
    const history: number[] = [];

    const sampleLatency = async () => {
      if (disposed || inflight.latency) return;
      inflight.latency = true;
      try {
        const r = await agentClient
          .edgeProbe({ hubUrl, kind: "latency" })
          .catch((err: unknown) => ({ ok: false as const, error: String(err) }));
        if (disposed) return;
        const ms = r.ok && typeof r.latencyMs === "number" ? r.latencyMs : null;
        const error = r.ok ? null : r.error;
        if (ms !== null) history.push(ms);
        if (history.length > EDGE_HISTORY_LIMIT)
          history.splice(0, history.length - EDGE_HISTORY_LIMIT);
        setState((prev) => ({
          ...prev,
          // 失败保留上次成功值：单次失败先当抖动（灰色，见 latencyDisplay）。
          latency: ms ?? prev.latency,
          failStreak: ms === null ? prev.failStreak + 1 : 0,
          history: [...history],
          error,
        }));
      } finally {
        inflight.latency = false;
      }
    };

    const sampleTraffic = async () => {
      if (disposed || inflight.traffic) return;
      inflight.traffic = true;
      try {
        const r = await agentClient.panelTraffic().catch(() => null);
        if (disposed) return;
        // 失败保留上一次成功的汇总：查询一跳失败不该把流量段闪没。
        if (r) setState((prev) => ({ ...prev, traffic: r }));
      } finally {
        inflight.traffic = false;
      }
    };

    const stop = () => {
      if (!running) return;
      running = false;
      window.clearInterval(latencyTimer);
      window.clearInterval(trafficTimer);
      latencyTimer = 0;
      trafficTimer = 0;
    };

    const start = () => {
      if (disposed || running) return;
      running = true;
      void sampleLatency();
      void sampleTraffic();
      latencyTimer = window.setInterval(() => void sampleLatency(), EDGE_LATENCY_POLL_MS);
      trafficTimer = window.setInterval(() => void sampleTraffic(), EDGE_TRAFFIC_POLL_MS);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") start();
      else stop();
    };

    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [hubUrl]);

  return state;
}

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

/**
 * 「亲自控制」徽标（DSH-REQ-481）：卡片列表与大视图共用，与状态徽标并列。
 * 只在标记为真时渲染；点击命中区域交給父级的卡片，不单独响应事件。
 */
export function UserDrivenBadge({ req }: { req: PanelRequirement }) {
  if (req.userDriven !== true) return null;
  return (
    <span
      data-role="req-user-driven-badge"
      title="你单独开了 session 亲自控制，编排者不会介入"
      className="shrink-0 rounded-full border border-indigo-500/40 bg-indigo-500/15 px-1.5 py-px text-[9px] leading-none text-indigo-300"
    >
      亲自
    </span>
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
  const [statusPicker, setStatusPicker] = useState<{
    reqId: string;
    current: string;
    /** 「亲自控制」当前值（DSH-REQ-481）：弹窗里勾选框的初始值。 */
    userDriven: boolean;
  } | null>(null);

  /**
   * 需求详情弹卡（DSK-REQ-496）：点需求标题打开 ReqBranchCard
   * （编号 / 需求分支 / 公司规范分支 / 涉及仓库），与项目需求大视图（DSK-REQ-482 点编号）
   * 同一组件同一口径。根容器缺 relative，弹窗按最近定位祖先（app-shell）全窗居中，
   * 长规范分支有足够宽度；点空白处关闭。
   */
  const [branchCard, setBranchCard] = useState<{ reqId: string; title: string } | null>(null);

  /**
   * ONES 绑定弹窗（DSK-REQ-503）：底部 ONES 行打开——未绑定灰字可点，已绑定标签旁小入口。
   * 数据（候选推荐/解析/写入）由弹窗自己拉 hub；保存成功后回读刷新 footer 显示。
   */
  const [onesBindReqId, setOnesBindReqId] = useState<string | null>(null);

  /** 右侧栏视图：需求（会话绑定）/ 队列（cmdq 任务）/ 审批（待用户裁决的事项）。 */
  const [panelTab, setPanelTab] = useState<PanelTab>(readGlobalTab);

  /**
   * 手选 tab：状态 + 两份记忆一起写——会话记忆（切会话恢复该会话上次的选择）
   * + 全局兜底（没记过的会话沿用最近一次手选，升级前行为不变）。
   */
  const switchPanelTab = useCallback(
    (tab: PanelTab) => {
      setPanelTab(tab);
      writeGlobalTab(tab);
      if (sessionId) writeSessionTab(sessionId, tab);
    },
    [sessionId],
  );

  // 切会话恢复该会话上次选中的 tab；没记过的会话回落全局兜底，sessionId 还没就绪时保持现状。
  useEffect(() => {
    const restored = resolvePanelTab(sessionId);
    if (restored) setPanelTab(restored);
  }, [sessionId]);

  /**
   * 审批待裁决轮询（DSK-REQ-497）：本组件常驻挂载（含折叠窄轨态），在达里轮询才能让
   * 角标/会话蓝点不依赖「审批 tab 是否激活」。页面不可见时跳过（回来那拍自然补上）；
   * hub 不可达时保留上一份索引（角标宁旧勿闪）。ApprovalPanel 激活时自身还有 15s 轮询，
   * pending 视图的拉取也会回写同一份索引，两边谁先到都一样。
   */
  const approvalPending = useAgentStore((s) => s.approvalPending);
  useEffect(() => {
    let cancelled = false;
    const pull = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const res = await agentClient.approvalList("pending");
        if (!cancelled) useAgentStore.getState().setApprovalPending(approvalPendingIndex(res.items));
      } catch {
        /* 保留上一份 */
      }
    };
    void pull();
    const timer = window.setInterval(() => void pull(), APPROVAL_PENDING_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  // 右下角 hub 条的延迟/速度（DSH-REQ-472）：挂在 hub 条同一条里，折叠时不探测（窄轨不显示）。
  const edgeMeters = useEdgeMeters(collapsed ? "" : hubUrl);
  const edgeLatency = latencyDisplay(edgeMeters.latency, edgeMeters.failStreak);
  // 真实流量折每分钟（收发合计，窗口宽度由主进程口径给出）；还没采到就是空串不占位。
  const edgeTrafficText = edgeMeters.traffic
    ? `${formatTraffic(
        (edgeMeters.traffic.downBytes + edgeMeters.traffic.upBytes) /
          (edgeMeters.traffic.windowMs / 60_000),
      )}/min`
    : "";
  const edgeTip =
    "edge 节点轻量探测（主进程发起）：延迟每 30s（/health 约 90B）；真实流量每 30s 刷新" +
    "（主进程 hub 出口打点，10min 滚动窗口折分钟；载荷口径，含 gzip 解压后大小，比线上字节偏大）" +
    (edgeMeters.history.length > 0
      ? `\n最近延迟：${edgeMeters.history.map((ms) => `${ms}ms`).join(" · ")}`
      : "") +
    (edgeMeters.error ? `\n最近一次失败：${edgeMeters.error}` : "");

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
          {PANEL_TAB_LABEL[panelTab]}
        </span>
        {/* 审批待裁决（DSK-REQ-497）：折叠时也要能看到，不然窄轨把提示全挡住了。 */}
        {approvalPending.count > 0 && (
          <button
            type="button"
            data-role="approval-rail-badge"
            title={`审批队列 ${approvalPending.count} 条待裁决，点击展开右栏`}
            onClick={() => {
              setCollapsed(false);
              setPanelTab("approval");
            }}
            className="mt-1 rounded-full border border-sky-400/40 bg-sky-400/10 px-1 text-[9px] leading-none text-sky-300 tabular-nums transition hover:bg-sky-400/20"
          >
            {approvalPending.count}
          </button>
        )}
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
            onClick={() => switchPanelTab("req")}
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
            onClick={() => switchPanelTab("queue")}
            className={cn(
              "rounded px-1.5 py-0.5 transition",
              panelTab === "queue"
                ? "bg-accent-soft text-accent"
                : "text-ink-muted hover:text-ink",
            )}
          >
            队列
          </button>
          <button
            type="button"
            data-panel-tab="approval"
            title="审批队列：待你裁决的事项（权限确认 / 请示 / 状态推进 / 验收）"
            onClick={() => switchPanelTab("approval")}
            className={cn(
              "flex items-center gap-0.5 rounded px-1.5 py-0.5 transition",
              panelTab === "approval"
                ? "bg-accent-soft text-accent"
                : "text-ink-muted hover:text-ink",
            )}
          >
            审批
            {/* 待裁决角标（DSK-REQ-497）：不切到审批 tab 也能看到有事等你；蓝色对应会话列表的蓝点。 */}
            {approvalPending.count > 0 && (
              <span
                data-role="approval-tab-badge"
                title={`审批队列 ${approvalPending.count} 条待裁决`}
                className="rounded-full border border-sky-400/40 bg-sky-400/10 px-1 text-[9px] leading-none text-sky-300 tabular-nums"
              >
                {approvalPending.count}
              </span>
            )}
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
      ) : panelTab === "approval" ? (
        <ApprovalPanel />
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
                onPickStatus={() =>
                  setStatusPicker({
                    reqId: req.id,
                    current: req.status,
                    userDriven: req.userDriven === true,
                  })
                }
                onShowDetail={() => setBranchCard({ reqId: req.id, title: req.title })}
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
              userDriven={statusPicker.userDriven}
              onClose={() => setStatusPicker(null)}
              onChanged={(next) => {
                setStatusPicker(null);
                void reload({ silent: true });
                useAgentStore
                  .getState()
                  .pushNotice(`${statusPicker.reqId} 状态已改为「${next}」`);
              }}
              onUserDrivenChanged={(next) => {
                setStatusPicker((prev) => (prev ? { ...prev, userDriven: next } : prev));
                void reload({ silent: true });
                useAgentStore
                  .getState()
                  .pushNotice(
                    `${statusPicker.reqId} ${next ? "已标记" : "已取消"}「亲自控制」`,
                  );
              }}
            />
          )}
          {/* 需求详情弹卡（DSK-REQ-496）：点标题打开；编号点击仍是复制（卡片内第一行）。 */}
          {branchCard && (
            <ReqBranchCard
              reqId={branchCard.reqId}
              title={branchCard.title}
              onClose={() => setBranchCard(null)}
            />
          )}
          {/* ONES 绑定弹窗（DSK-REQ-503）：底部 ONES 行打开；保存成功回读刷新 footer。 */}
          {onesBindReqId && (
            <OnesBindDialog
              reqId={onesBindReqId}
              title={selectedReq?.id === onesBindReqId ? selectedReq.title : undefined}
              currentOnes={selectedReq?.id === onesBindReqId ? selectedReq.ones : null}
              currentLabel={
                selectedReq?.id === onesBindReqId
                  ? selectedReq.onesRef?.label || deriveOnesLabel(selectedReq.ones)
                  : ""
              }
              onClose={() => setOnesBindReqId(null)}
              onSaved={() => void reload({ silent: true })}
            />
          )}
          {/* 底部动作条（REQ-391）：针对当前选中需求；卡片内不再放按钮 */}
          {selectedReq && (
            <SelectedReqActions req={selectedReq} hubUrl={hubUrl} />
          )}
          {/* 右下角：当前选中需求的关键信息（REQ-386）：ONES 绑定行（DSK-REQ-503 起可点弹窗） */}
          {selectedReq && (
            <SelectedReqFooter
              req={selectedReq}
              onOpenBind={() => setOnesBindReqId(selectedReq.id)}
            />
          )}
          {/* 关联产品/测试下拉（DSK-REQ-494）：针对当前选中需求，选项名单在 hub 设置页维护 */}
          {selectedReq && hubUrl && (
            <ProductTesterPicker req={selectedReq} onSaved={() => void reload({ silent: true })} />
          )}
        </>
      )}
      {hubUrl && (
        <div
          data-role="edge-meters"
          title={edgeTip}
          className="flex items-center gap-1.5 truncate border-t border-border-subtle px-2 py-1 text-[10px] text-ink-muted/50"
        >
          <span className="min-w-0 truncate">
            {hubUrl.replace(/^https?:\/\//, "")}
          </span>
          <span
            data-role="edge-latency"
            className={cn(
              "shrink-0 tabular-nums",
              LATENCY_TONE_CLASS[edgeLatency.tone],
            )}
          >
            · {edgeLatency.text}
          </span>
          {edgeTrafficText && (
            <span
              data-role="edge-traffic"
              className="shrink-0 tabular-nums text-ink-muted/40"
            >
              · {edgeTrafficText}
            </span>
          )}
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
  onShowDetail,
}: {
  req: PanelRequirement;
  selected: boolean;
  onSelect: () => void;
  /** 点状态胶囊 → 打开状态切换弹窗（REQ-415）：不必再开 Panel 网页改状态。 */
  onPickStatus: () => void;
  /** 点需求标题 → 打开详情弹卡（DSK-REQ-496）：分支 / 规范分支 / 涉及仓库。 */
  onShowDetail: () => void;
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
        role="button"
        data-role="req-title-detail"
        tabIndex={0}
        title={`查看需求详情（分支 / 规范分支 / 涉及仓库）\n${req.title}`}
        onClick={(e) => {
          // 标题是卡片上的独立热区（DSK-REQ-496）：拦住冒泡，选中顺带做（底部动作条对齐），
          // 弹卡由父级渲染。编号点击（上面）仍是复制，互不影响。
          e.preventDefault();
          e.stopPropagation();
          onSelect();
          onShowDetail();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelect();
            onShowDetail();
          }
        }}
        className="mt-1 cursor-pointer line-clamp-3 text-[11px] leading-snug text-ink transition hover:text-accent hover:underline"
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
        <UserDrivenBadge req={req} />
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

/** 供外部（如未来托盘菜单）复用的状态色判断。 */
export { statusClass, formatUpdated };
export type { PanelRequirement };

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

/**
 * 需求关联产品/测试下拉行（DSK-REQ-494 / DSK-REQ-500）：针对当前选中需求，一行两个下拉。
 *
 * - 选项 = hub config 的 productRoster/testerRoster +「无」：hub 在每次绑定时自动把邮箱记入
 *   名单（去重 + 刷新 lastUsedAt），所以选项会随绑定自然变长，不必先去设置页补人；
 * - 按 lastUsedAt 把「最近使用」前 10 条置顶（optgroup），其余归「全部名单」分组；
 *   两边都只靠名单本身兜底：从未用过的名单 > 10 条时仍可在全部名单里找到；
 * - 当前值不在名单（如历史上手填的多个邮箱）时追加一条「名单外」只读项保显示；
 * - 选择即写 PATCH /api/requirement（product/tester 标量，空串 = 清空即「无」），
 *   成功后就地刷新本地名单里的 lastUsedAt（不必等下拉重新拉），
 *   失败抛错经 pushNotice 提示、reload 回读真值回滚显示。
 */
let rosterCache: { at: number; product: PanelRosterEntry[]; tester: PanelRosterEntry[] } | null = null;
const ROSTER_TTL_MS = 5 * 60 * 1000;
function ProductTesterPicker({
  req,
  onSaved,
}: {
  req: PanelRequirement;
  onSaved: () => void;
}) {
  const [roster, setRoster] = useState<{
    product: PanelRosterEntry[];
    tester: PanelRosterEntry[];
  } | null>(() =>
    rosterCache && Date.now() - rosterCache.at < ROSTER_TTL_MS
      ? { product: rosterCache.product, tester: rosterCache.tester }
      : null,
  );
  const [saving, setSaving] = useState<"product" | "tester" | null>(null);
  /** 手填邮箱的原地输入状态（DSK-REQ-500）：null = 正常下拉表现。 */
  const [manual, setManual] = useState<{ field: "product" | "tester"; value: string } | null>(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (roster) return;
    let cancelled = false;
    void agentClient.panelReqRoster().then(
      (r) => {
        if (cancelled) return;
        rosterCache = { at: Date.now(), product: r.productRoster, tester: r.testerRoster };
        setRoster({ product: r.productRoster, tester: r.testerRoster });
      },
      () => {
        if (!cancelled) setRoster({ product: [], tester: [] });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [roster]);

  const write = async (field: "product" | "tester", value: string): Promise<boolean> => {
    const current = field === "product" ? req.product : req.tester;
    if (value === (current ?? "")) return true;
    setSaving(field);
    try {
      await agentClient.setRequirementProductTester({
        reqId: req.id,
        project: req.project ?? null,
        ...(field === "product" ? { product: value } : { tester: value }),
      });
      // hub 侧在 PATCH 里就把这个邮箱记进名单并刷了 lastUsedAt（DSK-REQ-500）；
      // 本地同步一份，避免为了看到「最近使用」跳到首位而等下次拉名单。
      bumpLocalRoster(field, value);
      useAgentStore
        .getState()
        .pushNotice(`${req.id} 关联${field === "product" ? "产品" : "测试"}已更新`);
      onSaved();
      return true;
    } catch (err) {
      useAgentStore
        .getState()
        .pushNotice(
          `写入关联${field === "product" ? "产品" : "测试"}失败：${err instanceof Error ? err.message : String(err)}`,
        );
      onSaved(); // 回读真值，回滚下拉显示
      return false;
    } finally {
      setSaving(null);
    }
  };

  const bumpLocalRoster = (field: "product" | "tester", value: string) => {
    if (!value) return;
    setRoster((prev) => {
      const base = prev ?? { product: [], tester: [] };
      const next = {
        ...base,
        [field]: markRosterUsed(base[field], value, new Date().toISOString()),
      };
      if (rosterCache) {
        rosterCache = { ...rosterCache, at: Date.now(), [field]: next[field] };
      }
      return next;
    });
  };

  /** 手填邮箱（DSK-REQ-500）：名单空/名单外的新人时从下拉切到小输入框，提交后同样自动入名单。 */
  const submitManual = (field: "product" | "tester", value: string) => {
    // 守卫：Enter 提交后输入框卸载可能再触发一次 blur，别重复 PATCH。
    if (submittingRef.current) return;
    const email = normalizeManualEmail(value);
    if (!email) {
      useAgentStore.getState().pushNotice("请输入邮箱（可用逗号分隔多个）");
      return;
    }
    submittingRef.current = true;
    void write(field, email)
      .then((ok) => {
        // 失败时保留输入框与原文，方便改完重试。
        if (ok) setManual(null);
      })
      .finally(() => {
        submittingRef.current = false;
      });
  };

  /** 下拉末尾的「手填邮箱」入口：名单里没有的新人靠它首次绑定（绑完自动入名单）。 */
  const manualOption = (field: "product" | "tester") => (
    <option key={`${field}-manual`} value={MANUAL_ROSTER_VALUE} title="名单里没有？手动输入邮箱，提交后自动入名单">
      ＋ 输入邮箱…
    </option>
  );

  const renderPicker = (field: "product" | "tester") => {
    const label = field === "product" ? "产品" : "测试";
    const value = field === "product" ? req.product : req.tester;
    const entries = roster?.[field] ?? [];
    if (manual?.field === field) {
      return (
        <input
          data-role={`req-${field}-manual`}
          // eslint-disable-next-line jsx-a11y/no-autofocus -- 选中「输入邮箱…」后立即输入是预期交互
          autoFocus
          value={manual.value}
          disabled={saving !== null}
          placeholder={`${label}邮箱（可用逗号分隔多个）`}
          title={`手动填${label}邮箱：回车提交（自动加入名单），Esc 取消`}
          onChange={(e) => setManual({ field, value: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submitManual(field, manual.value);
            } else if (e.key === "Escape") {
              e.preventDefault();
              setManual(null);
            }
          }}
          onBlur={() => {
            // 失焦且没内容 = 放弃；有内容当作确认（避免手滑点旁边就丢输入）。
            if (manual.value.trim()) submitManual(field, manual.value);
            else setManual(null);
          }}
          className="min-w-0 flex-1 rounded border border-border-subtle bg-surface-sunken/50 px-1 py-0.5 text-[10px] leading-none text-ink placeholder:text-ink-muted/40 disabled:opacity-50"
        />
      );
    }
    const { recent, rest } = splitRosterByUsage(entries);
    const toOption = rosterOption;
    // 名单外当前值（历史手填/多邮箱）：追加只读显示项，选它 = no-op 不误清。
    const stray =
      value && !entries.some((e) => e.email === value)
        ? [{ value, label: `名单外：${value}` }]
        : [];
    const recentOpts = recent.map(toOption);
    const restOpts = [...stray, ...rest.map(toOption)];
    const grouped = recentOpts.length > 0 && restOpts.length > 0;
    const option = (o: { value: string; label: string }) => (
      <option key={`${field}-${o.value}`} value={o.value} title={o.label}>
        {o.label}
      </option>
    );
    return (
      <select
        data-role={`req-${field}-picker`}
        title={
          roster
            ? `关联${label}：最近使用的 ${RECENT_LIMIT} 个置顶，其余在「全部名单」；绑定后自动入名单（去重）`
            : "名单加载中…"
        }
        disabled={saving !== null}
        value={value ?? ""}
        onChange={(e) => {
          if (e.target.value === MANUAL_ROSTER_VALUE) {
            setManual({ field, value: "" });
            return;
          }
          void write(field, e.target.value);
        }}
        className="min-w-0 flex-1 truncate rounded border border-border-subtle bg-surface-sunken/50 px-1 py-0.5 text-[10px] leading-none text-ink-muted transition hover:text-ink disabled:opacity-50"
      >
        <option value="">{saving === field ? "保存中…" : "无"}</option>
        {grouped ? (
          <>
            <optgroup label="最近使用">{recentOpts.map(option)}</optgroup>
            <optgroup label="全部名单">
              {restOpts.map(option)}
              {manualOption(field)}
            </optgroup>
          </>
        ) : (
          <>
            {[...recentOpts, ...restOpts].map(option)}
            {manualOption(field)}
          </>
        )}
      </select>
    );
  };

  return (
    <div
      data-role="req-product-tester-row"
      className="flex items-center gap-1 border-t border-border-subtle px-2 py-1 text-[10px] leading-none"
    >
      <span className="shrink-0 text-ink-muted/60">产品</span>
      {renderPicker("product")}
      <span className="shrink-0 text-ink-muted/60">测试</span>
      {renderPicker("tester")}
    </div>
  );
}

/**
 * 卡片底部的 ONES 关联行（REQ-383/384；DSK-REQ-503 起可打开绑定弹窗）。
 *
 * - 绑定：`ONES JTYC-1348772` 可点击复制编号（点击后短暂显示「已复制」），hover 提示给原文全文；
 *   标签旁加小入口（Link2 图标）打开绑定弹窗换绑/解绑（复制行为不变，用户拍板）；
 * - 未绑定：灰字「ONES 未绑定」可点，直接打开绑定弹窗（候选推荐 + 粘贴解析 + 保存）；
 * - 兜底：旧版 hub 只回 `ones` 原文不回 structured onesRef 时，前端从原文里取编号与标题。
 */
function SelectedReqFooter({ req, onOpenBind }: { req: PanelRequirement; onOpenBind: () => void }) {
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
        data-role="ones-footer-unbound"
        role="button"
        aria-pressed={false}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onOpenBind();
        }}
        className="flex cursor-pointer items-center border-t border-border-subtle px-2 py-1 text-[10px] leading-none text-ink-muted/40 transition hover:bg-surface-sunken hover:text-ink-muted"
        title={`点击绑定 ONES：${req.id} 尚未关联 ONES 任务，弹窗内可从候选选择或粘贴任务文本`}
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
      {/* 换绑/解绑入口（DSK-REQ-503）：小图标；点击复制编号的行为不变 */}
      <span
        data-role="ones-footer-edit"
        role="button"
        aria-pressed={false}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onOpenBind();
        }}
        title={`换绑 / 解绑 ONES（当前 ${label}）`}
        className="shrink-0 cursor-pointer rounded p-px text-ink-muted/30 transition hover:bg-surface-sunken hover:text-ink-muted"
      >
        <Link2 size={9} />
      </span>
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
