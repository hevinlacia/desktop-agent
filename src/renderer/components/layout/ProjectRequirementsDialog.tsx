import { useEffect, useMemo, useRef, useState } from "react";
import {
  ClipboardList,
  ExternalLink,
  FileDiff,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Search,
} from "lucide-react";
import type { PanelProjectRequirementBundle, PanelRequirement } from "@shared/protocol";
import { agentClient } from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";
import { cn } from "@/lib/utils";
import { requirementPageUrl } from "@/lib/reqPanel";
import { formatUpdated, statusClass, UserDrivenBadge } from "./RequirementPanel";
import { ReqStatusPicker } from "./ReqStatusPicker";
import { ReqBranchCard } from "./ReqBranchCard";

/**
 * 项目需求列表（REQ-460）：把「这个分组目录所属项目的全部需求」铺在主对话区。
 *
 * 为什么不是右侧需求栏（REQ-394 已经有项目池了）：那栏只有 w-72 宽、还会按
 * PROJECT_RENDER_LIMIT 截断，用来"随时扫一眼绑定的需求"合适，用来"翻整个需求池"
 * 就太挤了——用户实际会去开面板网页。这个视图对标面板的需求列表页：
 * 全部状态、搜索、按状态收敛，一屏几十行。
 *
 * 数据来源与右侧栏共用 `agent_send` 无关的那条只读链路（`panel_project_requirements`），
 * 不触发模型、不写面板。
 */
const PAGE_SIZE = 60;

/** 进行中 = 没进已收口状态（与右侧栏同一口径）。 */
const CLOSED_STATUSES = new Set(["已合并", "已关闭", "已完成", "已发布", "发布就绪", "已修复"]);
const ACTIVE_FILTER = "active";

export function ProjectRequirementsDialog() {
  const view = useAgentStore((s) => s.reqPoolView);
  const close = useAgentStore((s) => s.closeReqPool);
  const toggleReqView = useAgentStore((s) => s.toggleReqView);
  const [bundle, setBundle] = useState<PanelProjectRequirementBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [visible, setVisible] = useState(PAGE_SIZE);
  /** 状态切换弹窗（复用 REQ-415 的 ReqStatusPicker，DSH-REQ-465）：`{reqId, current}` 非空即打开。 */
  const [statusPicker, setStatusPicker] = useState<{
    reqId: string;
    current: string;
    /** 「亲自控制」当前值（DSH-REQ-481）：弹窗里勾选框的初始值。 */
    userDriven: boolean;
  } | null>(null);
  /** 分支名卡片（DSH-REQ-482）：点编号弹出，复制需求分支 / 公司规范分支。 */
  const [branchCard, setBranchCard] = useState<{ reqId: string; title: string } | null>(null);
  /** 正在「新建绑定会话」的需求编号（DSK-REQ-501）：按钮转圈 + 防并发（一次只建一个）。 */
  const [creatingFor, setCreatingFor] = useState<string | null>(null);
  /** 新建绑定会话失败（弹窗留现场；newSession 可能已成功，错误文案落在弹窗里）。 */
  const [createError, setCreateError] = useState<{ reqId: string; message: string } | null>(null);
  const path = view?.path ?? "";

  /**
   * 新建会话并绑定该需求（DSK-REQ-501）：newSession（cwd=当前分组，REQ-409 同口径）
   * 拿到 sessionId 后调 hub associate 落库；绑定后 agent-panel-context 扩展每轮
   * 自动注入需求上下文，右栏 5s 轮询也会亮出绑定。成功关弹窗，失败留弹窗展示错误。
   */
  const createBoundSession = async (req: PanelRequirement) => {
    if (creatingFor) return;
    const groupPath = view?.path ?? "";
    setCreatingFor(req.id);
    setCreateError(null);
    try {
      const store = useAgentStore.getState();
      await store.newSession(groupPath || undefined);
      const sessionId = useAgentStore.getState().sessionId;
      if (!sessionId) throw new Error("新会话没有拿到 sessionId");
      const res = await agentClient.associateRequirement(req.id, sessionId);
      if (!res.ok) throw new Error(res.error ?? "绑定失败");
      const bound = res.boundReqIds?.filter(Boolean).length ?? 1;
      useAgentStore
        .getState()
        .pushNotice(
          `已新建会话并绑定 ${req.id}${req.title ? ` ${req.title}` : ""}${bound > 1 ? `（需求组共 ${bound} 条）` : ""}`,
        );
      close();
    } catch (e) {
      setCreateError({ reqId: req.id, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setCreatingFor(null);
    }
  };

  const load = useMemo(
    () => async () => {
      if (!path) return;
      setLoading(true);
      try {
        setBundle(await agentClient.panelProjectRequirements({ path }));
      } catch (e) {
        setBundle({
          ok: false,
          hubUrl: "",
          project: null,
          projects: [],
          requirements: [],
          error: e instanceof Error ? e.message : String(e),
        });
      } finally {
        setLoading(false);
      }
    },
    [path],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Esc 关闭（捕获阶段：别让输入框/全局快捷键先吃掉）。
  // 只在弹窗打开时注册：组件常驻挂载，无条件注册会把全局每一次 Esc 都吞掉
  // （DSH-REQ-463 实测：差异查找条的 Esc 关闭被这里拦截，永远收不到）。
  // 有子弹窗打开时 Esc 先关子弹窗（ref 同步最新状态，免重新注册监听）。
  const statusPickerRef = useRef(statusPicker);
  statusPickerRef.current = statusPicker;
  const branchCardRef = useRef(branchCard);
  branchCardRef.current = branchCard;
  useEffect(() => {
    if (!view) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (branchCardRef.current) {
          setBranchCard(null);
          return;
        }
        if (statusPickerRef.current) {
          setStatusPicker(null);
          return;
        }
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [close, view]);

  if (!view) return null;

  const all = bundle?.requirements ?? [];
  const statuses = [...new Set(all.map((r) => r.status))];
  const q = query.trim().toLowerCase();
  const filtered = all.filter((req) => {
    if (statusFilter === ACTIVE_FILTER && CLOSED_STATUSES.has(req.status)) return false;
    if (statusFilter !== "all" && statusFilter !== ACTIVE_FILTER && req.status !== statusFilter) return false;
    if (!q) return true;
    return (
      req.id.toLowerCase().includes(q) ||
      req.title.toLowerCase().includes(q) ||
      (req.category ?? "").toLowerCase().includes(q) ||
      (req.ones ?? "").toLowerCase().includes(q)
    );
  });
  const page = filtered.slice(0, visible);
  const remaining = filtered.length - page.length;
  const hubUrl = bundle?.hubUrl ?? "";

  return (
    <div
      data-role="project-req-dialog"
      data-modal-open
      className="absolute inset-0 z-50 flex flex-col bg-surface-raised/98 backdrop-blur-sm"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border-subtle px-2.5 py-1.5">
        <span className="flex shrink-0 items-center gap-1 text-[11.5px] font-medium">
          <ClipboardList size={12} /> 项目需求
        </span>
        <span className="min-w-0 truncate text-[10.5px] text-ink-muted">
          {bundle?.project ?? view.label} · {filtered.length}/{all.length} 条
        </span>
        <div className="relative ml-auto w-64 shrink-0">
          <Search size={11} className="absolute left-2 top-1/2 -translate-y-1/2 text-ink-muted/60" />
          <input
            value={query}
            data-role="project-req-search"
            onChange={(e) => {
              setQuery(e.target.value);
              setVisible(PAGE_SIZE);
            }}
            placeholder="搜索编号 / 标题 / 类别 / ONES"
            spellCheck={false}
            className="w-full rounded border border-border-subtle bg-surface py-1 pl-6 pr-2 text-[11.5px] outline-none placeholder:text-ink-muted/50 focus:border-accent/50"
          />
        </div>
        <button
          type="button"
          data-role="project-req-refresh"
          title="重新读取这个项目的需求池"
          onClick={() => void load()}
          className="shrink-0 rounded p-1 text-ink-muted transition hover:bg-surface-sunken hover:text-ink"
        >
          {loading ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
        </button>
        <button
          type="button"
          onClick={close}
          title="关闭（Esc）"
          className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-ink-muted transition hover:bg-surface-sunken hover:text-ink"
        >
          关闭
        </button>
      </div>

      {/* 状态筛选：默认全部（这个视图就是来看全量的），另给「进行中」一键收敛 */}
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border-subtle px-2.5 py-1 text-[10px]">
        <Chip active={statusFilter === "all"} onClick={() => setStatusFilter("all")} role="all">
          全部 {all.length}
        </Chip>
        <Chip active={statusFilter === ACTIVE_FILTER} onClick={() => setStatusFilter(ACTIVE_FILTER)} role="active">
          进行中 {all.filter((r) => !CLOSED_STATUSES.has(r.status)).length}
        </Chip>
        {statuses.map((status) => (
          <Chip
            key={status}
            active={statusFilter === status}
            onClick={() => setStatusFilter(status)}
            role={status}
          >
            {status} {all.filter((r) => r.status === status).length}
          </Chip>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-2 py-1.5">
        {loading && all.length === 0 && (
          <div className="flex h-full items-center justify-center gap-1.5 text-[11.5px] text-ink-muted">
            <Loader2 size={12} className="animate-spin" /> 读取项目需求池…
          </div>
        )}
        {!loading && bundle && !bundle.ok && (
          <div className="mx-1 rounded-md border border-border-subtle bg-surface px-2 py-1.5 text-[11px] leading-relaxed text-ink-muted">
            {bundle.error ?? "读取失败"}
            {bundle.hubUrl && <div className="mt-1 truncate text-[10px] text-ink-muted/60">{bundle.hubUrl}</div>}
          </div>
        )}
        {!loading && bundle?.ok && !bundle.project && (
          <div className="mx-1 rounded-md border border-border-subtle bg-surface px-2 py-1.5 text-[11px] leading-relaxed text-ink-muted">
            这个分组目录（{view.label}）没有对应到面板里的任何项目
            <div className="mt-1 text-[10px] text-ink-muted/60">
              已知项目：{bundle.projects.join(" · ") || "（无）"}
            </div>
          </div>
        )}
        {!loading && bundle?.ok && bundle.project && filtered.length === 0 && (
          <div className="flex h-full items-center justify-center text-[11.5px] text-ink-muted/60">
            {query ? "没有匹配的需求" : "没有符合当前筛选的需求"}
          </div>
        )}
        {createError && (
          <div
            data-role="project-req-create-error"
            className="mx-1 mb-1 rounded-md border border-border-subtle bg-surface px-2 py-1.5 text-[11px] leading-relaxed"
          >
            新建绑定会话失败（{createError.reqId}）：{createError.message}
            <button
              type="button"
              className="ml-2 text-accent hover:underline"
              onClick={() => setCreateError(null)}
            >
              知道了
            </button>
          </div>
        )}
        {page.map((req) => (
          <Row
            key={req.id}
            req={req}
            hubUrl={hubUrl}
            creating={creatingFor === req.id}
            onNewSession={() => void createBoundSession(req)}
            onPickStatus={() =>
              setStatusPicker({
                reqId: req.id,
                current: req.status,
                userDriven: req.userDriven === true,
              })
            }
            onShowBranches={() => setBranchCard({ reqId: req.id, title: req.title })}
            onDiff={() => {
              // 差异视图也在主区：先收掉本视图，别互相盖住。
              close();
              toggleReqView(req.id, req.title, "diff");
            }}
          />
        ))}
        {remaining > 0 && (
          <button
            type="button"
            onClick={() => setVisible((v) => v + PAGE_SIZE)}
            className="mt-1 w-full rounded px-2 py-1 text-[11px] text-accent transition hover:bg-surface-raised"
          >
            加载更多（还剩 {remaining} 条）
          </button>
        )}
      </div>

      {statusPicker && (
        <ReqStatusPicker
          zClass="z-[60]"
          reqId={statusPicker.reqId}
          current={statusPicker.current}
          userDriven={statusPicker.userDriven}
          onClose={() => setStatusPicker(null)}
          onChanged={(next) => {
            const reqId = statusPicker.reqId;
            setStatusPicker(null);
            // 乐观更新（DSH-REQ-469）：服务端已确认成功；不再立刻重拉——hub 列表是
            // 派生数据有短暂滞后（且桌面端列表缓存才刚被置空重拉也拿不到更新），
            // 本地先改行，下次打开/手动刷新自然对账。
            setBundle((prev) =>
              prev
                ? {
                    ...prev,
                    requirements: prev.requirements.map((r) =>
                      r.id === reqId ? { ...r, status: next } : r,
                    ),
                  }
                : prev,
            );
          }}
          onUserDrivenChanged={(next) => {
            const reqId = statusPicker.reqId;
            setStatusPicker((prev) => (prev ? { ...prev, userDriven: next } : prev));
            // 乐观更新（与状态切换同口径 DSH-REQ-469）：宿主已确认写入，不再重拉列表。
            setBundle((prev) =>
              prev
                ? {
                    ...prev,
                    requirements: prev.requirements.map((r) =>
                      r.id === reqId
                        ? {
                            ...r,
                            ...(next
                              ? { userDriven: true as const, userDrivenSource: "manual" as const }
                              : { userDriven: false as const, userDrivenSource: undefined }),
                          }
                        : r,
                    ),
                  }
                : prev,
            );
          }}
        />
      )}

      {/* 分支名卡片（DSH-REQ-482）：点编号弹出，三行各带复制，长名字能看全。 */}
      {branchCard && (
        <ReqBranchCard
          zClass="z-[60]"
          reqId={branchCard.reqId}
          title={branchCard.title}
          onClose={() => setBranchCard(null)}
        />
      )}

      {hubUrl && (
        <div className="truncate border-t border-border-subtle px-2.5 py-1 text-[10px] text-ink-muted/50">
          {hubUrl.replace(/^https?:\/\//, "")}
        </div>
      )}
    </div>
  );
}

function Chip({
  active,
  onClick,
  role,
  children,
}: {
  active: boolean;
  onClick: () => void;
  role: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      data-role="project-req-filter"
      data-status={role}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "rounded border px-1.5 py-0.5 leading-none transition",
        active
          ? "border-accent/40 bg-accent-soft text-accent"
          : "border-border-subtle bg-surface text-ink-muted hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

/** 一行需求：状态 · 编号 · 标题 · 类别/活跃时间 · 新建绑定会话 / 差异 / 跳转。 */
function Row({
  req,
  hubUrl,
  creating,
  onNewSession,
  onDiff,
  onPickStatus,
  onShowBranches,
}: {
  req: PanelRequirement;
  hubUrl: string;
  /** 本行正在创建绑定会话（DSK-REQ-501）：转圈置顶展示，其余行按钮禁用由父层 creatingFor 守卫。 */
  creating: boolean;
  onNewSession: () => void;
  onDiff: () => void;
  /** 点状态徽标 → 打开状态切换弹窗（REQ-415 弹窗复用，DSH-REQ-465）。 */
  onPickStatus: () => void;
  /** 点编号 → 打开分支名卡片（DSH-REQ-482）：复制编号 / 需求分支 / 公司规范分支。 */
  onShowBranches: () => void;
}) {
  const url = requirementPageUrl(hubUrl, req.id);
  return (
    <div
      data-role="project-req-row"
      data-req-id={req.id}
      className="group flex items-center gap-2 rounded border border-transparent px-1.5 py-1 transition hover:border-border-subtle hover:bg-surface-sunken"
    >
      <button
        type="button"
        data-role="project-req-status"
        title={`状态：${req.status}（点击切换，不用开 Panel）`}
        onClick={onPickStatus}
        className={cn(
          "w-[52px] shrink-0 truncate rounded border px-1 py-px text-center text-[9.5px] leading-none transition hover:brightness-125",
          statusClass(req.status),
        )}
      >
        {req.status}
      </button>
      <UserDrivenBadge req={req} />
      <span
        role="button"
        title="点击查看 / 复制：编号、需求分支、公司规范分支"
        onClick={onShowBranches}
        className="w-40 shrink-0 cursor-pointer truncate font-mono text-[10.5px] text-accent hover:underline"
      >
        {req.id}
      </span>
      <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink" title={req.title}>
        {req.title || "(无标题)"}
      </span>
      <span className="w-16 shrink-0 truncate text-[10px] text-ink-muted/60">{req.category ?? ""}</span>
      <span className="w-16 shrink-0 text-right text-[10px] tabular-nums text-ink-muted/60">
        {formatUpdated(req.updatedAt)}
      </span>
      <button
        type="button"
        data-role="project-req-new-session"
        title={`新建会话并绑定 ${req.id}`}
        onClick={onNewSession}
        className={cn(
          "shrink-0 rounded p-0.5 text-ink-muted/60 transition hover:bg-surface-raised hover:text-ink",
          creating ? "opacity-100" : "opacity-0 group-hover:opacity-100",
        )}
      >
        {creating ? <Loader2 size={11} className="animate-spin" /> : <MessageSquarePlus size={11} />}
      </button>
      <button
        type="button"
        data-role="project-req-diff"
        title={`在对话区查看 ${req.id} 的代码差异`}
        onClick={onDiff}
        className="shrink-0 rounded p-0.5 text-ink-muted/60 opacity-0 transition hover:bg-surface-raised hover:text-ink group-hover:opacity-100"
      >
        <FileDiff size={11} />
      </button>
      {url ? (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          title={`在面板网页打开 ${req.id}`}
          className="shrink-0 rounded p-0.5 text-ink-muted/60 transition hover:bg-surface-raised hover:text-ink"
        >
          <ExternalLink size={11} />
        </a>
      ) : (
        <span className="w-[15px] shrink-0" />
      )}
    </div>
  );
}
