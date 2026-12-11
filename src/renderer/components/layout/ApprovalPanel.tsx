/**
 * 右侧栏「审批」视图（DSH-REQ-480）：等用户裁决的事项。
 *
 * 数据：主进程代理 hub 的 `/api/approval/queue`（SSOT 在 hub）。往里放东西的有三方——宿主
 * （后台会话的权限确认自动入队）、pi 扩展（子 agent 申诉）、编排者（approval_push）；
 * 改状态的也有两方——桌面端与 Panel 网页。hub 没有推送通道，所以可见时轮询。
 *
 * 裁决：**点选项即裁决**。主进程先在 hub 落裁决（version 乐观锁挡并发），再按条目来源回写
 * 发起方（宿主对话框 / cmdq 子 agent / 编排者）。回写失败不回滚裁决，这里用红条如实提示——
 * 「hub 记了裁决但没送到」比「假装成功」有用得多。
 *
 * 为什么默认折叠：权限确认要先看命令再点，一步展开就是一次「看清了再裁决」。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronRight, Loader2, RefreshCw, XCircle } from "lucide-react";
import type { ApprovalQueueItem, ApprovalQueueType } from "@shared/protocol";
import { approvalIsExpired, approvalPendingIndex, approvalStatusLabel, approvalTypeLabel } from "@shared/approval-queue";
import { agentClient } from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";
import { cn } from "@/lib/utils";

/** 轮询间隔：hub 没有推送；15s 够快（裁决是人在操作，不是秒级竞态），也不至于一直打 hub。 */
const POLL_MS = 15_000;

type Filter = "pending" | "decided" | "all";

/** 一次最多渲染这么多张卡（与需求栏同口径：几百张全渲染会拖慢滚动，超出提示用筛选收敛）。 */
const RENDER_LIMIT = 80;

/** 类型色：授权红 / 提问蓝 / 状态推进紫 / 验收绿。 */
const TYPE_STYLE: Record<ApprovalQueueType, string> = {
  permission: "border-red-500/40 bg-red-500/10 text-red-300",
  question: "border-sky-500/40 bg-sky-500/10 text-sky-300",
  "status-advance": "border-violet-500/40 bg-violet-500/10 text-violet-300",
  acceptance: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
};
/** 风险档覆盖类型色：白名单可放行的灰掉（不用你操心），硬黑名单加重红（务必亲眼看）。 */
const POLICY_ALLOWED_STYLE = "border-zinc-500/40 bg-zinc-500/10 text-zinc-400";
const HARD_DENY_STYLE = "border-red-500/70 bg-red-500/20 text-red-200";
const NEUTRAL_STYLE = "border-border-subtle bg-surface-sunken text-ink-muted";

const RISK_LABEL: Record<NonNullable<ApprovalQueueItem["risk"]>, string> = {
  "policy-allowed": "白名单可放行",
  "needs-user": "需你裁决",
  "hard-deny": "硬黑名单",
};

function badgeClass(item: ApprovalQueueItem): string {
  if (item.risk === "policy-allowed") return POLICY_ALLOWED_STYLE;
  if (item.risk === "hard-deny") return HARD_DENY_STYLE;
  return TYPE_STYLE[item.type] ?? NEUTRAL_STYLE;
}

/** 来源一行：让用户知道这条是谁提的、裁决会回到哪里去。 */
function sourceLine(item: ApprovalQueueItem): string {
  const s = item.source;
  switch (s.kind) {
    case "sibling-dialog":
      return item.type === "question"
        ? `会话 ${s.sessionId ? s.sessionId.slice(0, 8) : "?"} 的提问`
        : `会话 ${s.sessionId ? s.sessionId.slice(0, 8) : "?"} 的权限确认`;
    case "subagent-appeal":
      return `子 agent 申诉${s.cmdqTaskId ? ` · ${s.cmdqTaskId}` : ""}`;
    default:
      return `编排者请示${s.groupPath ? ` · ${s.groupPath.replace(/^.*\//, "")}` : ""}`;
  }
}

/**
 * 选项的语气色。权限确认的三个固定选项里，「拒绝」红边、「本会话放行」琥珀（授权面更大），
 * 其余默认——同一张卡上三个长得很像的按钮，颜色是唯一一眼能分出后果的东西。
 */
function optionTone(choice: string): "deny" | "caution" | "default" {
  if (/拒绝|不同意|驳回|^(deny|reject)\b/i.test(choice)) return "deny";
  if (/本会话|this shape/i.test(choice)) return "caution";
  return "default";
}

const OPTION_STYLE = {
  deny: "border-danger/50 text-danger hover:bg-danger/10",
  caution: "border-amber-500/50 text-amber-200 hover:bg-amber-500/10",
  default: "border-border-subtle text-ink hover:border-accent/50 hover:bg-accent-soft/60",
} as const;

/** 多久之前（`刚刚` / `12 分钟前` / `3 小时前` / `2 天前`）。 */
function formatAge(ms: number, now: number): string {
  const minutes = Math.round((now - ms) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

/** 裁决之后给用户看的一句结果（面板内横幅 + 对话流提示共用一份文案）。 */
type Outcome = { tone: "ok" | "warn" | "error"; text: string };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function ApprovalPanel() {
  const [filter, setFilter] = useState<Filter>("pending");
  const [items, setItems] = useState<ApprovalQueueItem[]>([]);
  const [loading, setLoading] = useState(false);
  /** 当前筛选下拉过一次（成功或失败）：在那之前不说「没有待裁决项」，免得数据还没到就报空。 */
  const [loaded, setLoaded] = useState(false);
  /** 最近一次拉取失败的原因；失败时保留上一次的列表（hub 短暂不可达不该把看板清空）。 */
  const [error, setError] = useState<string | null>(null);
  /** 过期判定的时间基准：每次拉取后更新（过期只是灰显提示，hub 不据此改状态）。 */
  const [now, setNow] = useState(() => Date.now());
  const [openId, setOpenId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  /** 展开卡片里的备注输入（条目 id → 文本）。 */
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  /** 轮询用的最新筛选值：reload 不随筛选重建，interval 只挂一次。 */
  const filterRef = useRef<Filter>(filter);
  filterRef.current = filter;

  const reload = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    const wanted = filterRef.current;
    try {
      const res = await agentClient.approvalList(wanted);
      // 请求期间用户切了筛选：这份结果不属于当前的筛选，丢掉（切筛选那次 effect 会自己再拉）。
      if (filterRef.current !== wanted) return;
      setItems(res.items);
      setError(null);
      setNow(Date.now());
      setLoaded(true);
      // pending 视图的拉取顺带回写待裁决索引（DSK-REQ-497）：正在看审批 tab 时角标/蓝点也保持新鲜。
      if (wanted === "pending") {
        useAgentStore.getState().setApprovalPending(approvalPendingIndex(res.items));
      }
    } catch (err) {
      if (filterRef.current !== wanted) return;
      setError(errorText(err));
      setLoaded(true);
    } finally {
      if (!opts?.silent) setLoading(false);
    }
  }, []);

  // 挂载即拉一次（本组件只在「审批」tab 激活时挂载），可见时每 15s 轮询。
  useEffect(() => {
    void reload({ silent: true });
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void reload({ silent: true });
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [reload]);

  // 切筛选：先清掉上一个筛选的条目（留着会闪成另一组），再按新状态重拉。
  const loadedFilterRef = useRef<Filter>(filter);
  useEffect(() => {
    if (loadedFilterRef.current === filter) return;
    loadedFilterRef.current = filter;
    setOpenId(null);
    setItems([]);
    setError(null);
    setLoaded(false);
    void reload();
  }, [filter, reload]);

  // 结果横幅停留几秒后收起（它只是回执，不该一直占着列表顶上）。
  useEffect(() => {
    if (!outcome) return;
    const timer = window.setTimeout(() => setOutcome(null), 10_000);
    return () => window.clearTimeout(timer);
  }, [outcome]);

  async function decide(item: ApprovalQueueItem, choice: string) {
    if (busyId) return;
    setBusyId(item.id);
    // 自由文本作答时输入框内容已是 choice，不再重复当备注提交（DSK-REQ-491）。
    const raw = notes[item.id]?.trim();
    const note = raw && raw !== choice ? raw : undefined;
    try {
      const res = await agentClient.approvalDecide(item.id, choice, note || undefined, item.version);
      const notice = `已裁决：${choice}`;
      useAgentStore.getState().pushNotice(notice);
      if (res.delivered) {
        setOutcome({ tone: "ok", text: notice });
      } else {
        const warn = `回写未送达：${res.deliverError ?? "原因未知"}`;
        useAgentStore.getState().pushNotice(warn);
        setOutcome({ tone: "warn", text: `${notice}，但${warn}` });
      }
    } catch (err) {
      // hub 拒绝（409 并发裁决 / 404 已清理）或不可达：文案已是可以直接看的，原样带出。
      const failed = `裁决失败：${errorText(err)}`;
      useAgentStore.getState().pushNotice(failed);
      setOutcome({ tone: "error", text: failed });
    } finally {
      setBusyId(null);
      // 成功、冲突、失败都刷新：冲突时这条会按 hub 上的最新状态显示（已被谁裁决成什么）。
      await reload({ silent: true });
    }
  }

  /** 撤回（DSK-REQ-502）：孤儿/误入队条目的人工兜底出口——发起方已取消/已死的卡一键收掉。 */
  async function withdraw(item: ApprovalQueueItem) {
    if (busyId) return;
    setBusyId(item.id);
    try {
      const res = await agentClient.approvalWithdraw(item.id, "用户在审批面板手动撤回");
      const notice = `已撤回：${item.title || res.item.id}`;
      useAgentStore.getState().pushNotice(notice);
      setOutcome({ tone: "ok", text: notice });
    } catch (err) {
      const failed = `撤回失败：${errorText(err)}`;
      useAgentStore.getState().pushNotice(failed);
      setOutcome({ tone: "error", text: failed });
    } finally {
      setBusyId(null);
      await reload({ silent: true });
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-role="approval-panel" data-approval-filter={filter}>
      <div className="mb-1 flex shrink-0 items-center gap-1 px-2 text-[10px]">
        <FilterChip active={filter === "pending"} onClick={() => setFilter("pending")}>
          待裁决
        </FilterChip>
        <FilterChip active={filter === "decided"} onClick={() => setFilter("decided")}>
          已裁决
        </FilterChip>
        <FilterChip active={filter === "all"} onClick={() => setFilter("all")}>
          全部
        </FilterChip>
        <button
          type="button"
          data-role="approval-refresh"
          title="刷新审批队列"
          onClick={() => void reload()}
          className="ml-auto rounded p-0.5 text-ink-muted transition hover:bg-surface-raised hover:text-ink"
        >
          {loading ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
        </button>
      </div>

      {outcome && (
        <div
          role="status"
          data-approval-outcome={outcome.tone}
          className={cn(
            "mb-1 flex items-start gap-1 rounded-md border px-2 py-1 text-[10.5px] leading-snug",
            outcome.tone === "ok" && "border-emerald-500/40 bg-emerald-500/10 text-emerald-200",
            outcome.tone === "warn" && "border-amber-500/50 bg-amber-500/10 text-amber-200",
            outcome.tone === "error" && "border-danger/50 bg-danger/10 text-danger",
          )}
        >
          {outcome.tone === "ok" ? (
            <CheckCircle2 size={11} className="mt-px shrink-0" />
          ) : outcome.tone === "warn" ? (
            <AlertTriangle size={11} className="mt-px shrink-0" />
          ) : (
            <XCircle size={11} className="mt-px shrink-0" />
          )}
          <span className="min-w-0 break-words">{outcome.text}</span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          data-role="approval-error"
          className="mb-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[11px] leading-relaxed text-amber-200"
        >
          审批队列读取失败：{error}
          <div className="mt-0.5 text-[10px] text-ink-muted/60">
            队列在 Agent Panel（hub）上；{items.length > 0 ? "下面是上次成功读到的内容" : "可点右上角刷新重试"}
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-2 pb-2">
        {!error && loaded && items.length === 0 && (
          <div className="px-1 py-2 text-[11px] leading-relaxed text-ink-muted/60" data-role="approval-empty">
            {filter === "pending"
              ? "没有待你裁决的事项"
              : filter === "decided"
                ? "还没有裁决记录"
                : "审批队列是空的"}
          </div>
        )}

        {items.slice(0, RENDER_LIMIT).map((item) => (
          <ApprovalCard
            key={item.id}
            item={item}
            now={now}
            open={openId === item.id}
            busy={busyId === item.id}
            disabled={busyId !== null && busyId !== item.id}
            note={notes[item.id] ?? ""}
            onToggle={() => setOpenId((cur) => (cur === item.id ? null : item.id))}
            onNote={(text) => setNotes((cur) => ({ ...cur, [item.id]: text }))}
            onDecide={(choice) => void decide(item, choice)}
            onWithdraw={() => void withdraw(item)}
          />
        ))}
        {items.length > RENDER_LIMIT && (
          <div className="px-1 py-1 text-[10px] text-ink-muted/50">
            还有 {items.length - RENDER_LIMIT} 条未显示；待裁决的通常只有少数几条，切「待裁决」查看
          </div>
        )}
      </div>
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
      data-approval-filter={active ? "on" : "off"}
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

function ApprovalCard({
  item,
  now,
  open,
  busy,
  disabled,
  note,
  onToggle,
  onNote,
  onDecide,
  onWithdraw,
}: {
  item: ApprovalQueueItem;
  now: number;
  open: boolean;
  /** 这张卡正在裁决（按钮转圈）。 */
  busy: boolean;
  /** 别的卡正在裁决：同一时刻只放一笔，避免连点两条时回写交叉。 */
  disabled: boolean;
  note: string;
  onToggle: () => void;
  onNote: (text: string) => void;
  onDecide: (choice: string) => void;
  /** 撤回（DSK-REQ-502）：不留裁决结论，仅把 pending 收掉（发起方已不需要答案时用）。 */
  onWithdraw: () => void;
}) {
  const pending = item.status === "pending";
  const expired = pending && approvalIsExpired(item, now);

  return (
    <div
      data-role="approval-card"
      data-approval-id={item.id}
      data-approval-status={item.status}
      data-approval-type={item.type}
      className={cn(
        "mb-1 rounded-md border bg-surface transition",
        pending ? "border-border-subtle" : "border-border-subtle/60 opacity-80",
        expired && "opacity-60",
      )}
    >
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          onToggle();
        }}
        className="flex cursor-pointer items-start gap-1.5 px-2 py-1.5 text-[11px]"
      >
        <ChevronRight
          size={10}
          className={cn("mt-0.5 shrink-0 text-ink-muted transition-transform", open && "rotate-90")}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1">
            <span
              className={cn(
                "shrink-0 rounded border px-1 py-px text-[9.5px] leading-none",
                badgeClass(item),
              )}
            >
              {approvalTypeLabel(item.type)}
            </span>
            {item.risk && <span className="shrink-0 text-[9.5px] text-ink-muted/70">{RISK_LABEL[item.risk]}</span>}
            {!pending && (
              <span className="shrink-0 rounded border border-border-subtle bg-surface-sunken px-1 py-px text-[9.5px] leading-none text-ink-muted">
                {approvalStatusLabel(item.status)}
              </span>
            )}
            {expired && (
              <span
                className="shrink-0 rounded border border-border-subtle bg-surface-sunken px-1 py-px text-[9.5px] leading-none text-ink-muted"
                title="已超过入队时给的有效期。hub 不会自动收走它，仍可裁决；多半是发起方那边已经不了了之"
              >
                已过期
              </span>
            )}
            <span className="ml-auto shrink-0 tabular-nums text-[9.5px] text-ink-muted/60">
              {formatAge(item.createdAt, now)}
            </span>
          </div>
          <div
            className={cn("mt-1 break-words text-ink", open ? "whitespace-pre-wrap" : "line-clamp-2")}
            title={open ? undefined : item.title}
          >
            {item.title || "(无标题)"}
          </div>
          <div className="mt-0.5 truncate text-[10px] text-ink-muted/60" title={sourceLine(item)}>
            {sourceLine(item)}
          </div>
        </div>
      </div>

      {open && (
        <div className="border-t border-border-subtle px-2 py-1.5">
          {item.detail && item.detail !== item.title && (
            <div className="selectable mb-1.5 max-h-48 overflow-auto scroll-thin whitespace-pre-wrap break-words text-[11px] leading-relaxed text-ink-muted">
              {item.detail}
            </div>
          )}

          {item.agentAssessment && (
            <div className="mb-1.5 rounded border border-border-subtle bg-surface-sunken/60 px-1.5 py-1 text-[10.5px] leading-relaxed text-ink-muted">
              <span className="mr-1 text-ink-muted/60">agent 判断</span>
              <span className="whitespace-pre-wrap break-words">{item.agentAssessment}</span>
            </div>
          )}

          {pending ? (
            <>
              <div className="flex flex-col gap-1">
                {item.options.length > 0 ? (
                  item.options.map((option) => (
                    <button
                      key={option}
                      type="button"
                      data-role="approval-option-btn"
                      data-choice={option}
                      disabled={disabled || busy}
                      title="点这个选项即裁决（会回写给发起方）"
                      onClick={() => onDecide(option)}
                      className={cn(
                        "flex w-full items-center gap-1.5 rounded-md border px-2 py-1 text-left text-[11px] transition disabled:cursor-not-allowed disabled:opacity-40",
                        OPTION_STYLE[optionTone(option)],
                      )}
                    >
                      {busy && <Loader2 size={10} className="shrink-0 animate-spin" />}
                      <span className="min-w-0 break-words">{option}</span>
                    </button>
                  ))
                ) : item.type === "question" && item.title.startsWith("批量提问（") ? (
                  <div className="text-[10.5px] text-ink-muted/60" data-role="approval-batch-hint">
                    批量提问（DSK-REQ-495）：请在发起会话的弹窗里逐题作答后整包提交
                    （队列自由文本会被拒收——答案必须是结构化 JSON）。
                  </div>
                ) : item.type === "question" ? (
                  <div className="text-[10.5px] text-ink-muted/60">
                    这条提问没有预设选项：直接在下面输入框作答，提交后回写给发起会话。
                  </div>
                ) : (
                  <div className="text-[10.5px] text-ink-muted/60">
                    这条没有可点的选项：发起方没给选项，队列里无法裁决，请回到发起它的会话处理。
                  </div>
                )}
              </div>
              {item.type === "question" && !item.title.startsWith("批量提问（") ? (
                <>
                  {/* 提问的自由文本作答（DSK-REQ-491）：对齐 ask_user 的自定义回答（REQ-412）——
                      答案本来就是用户的一句话，点选项或打字都一步作答；空着不误答空串。 */}
                  <div className="mt-1.5 flex items-center gap-1">
                    <input
                      data-role="approval-answer"
                      value={note}
                      disabled={disabled || busy}
                      onChange={(e) => onNote(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                        const answer = note.trim();
                        if (answer) onDecide(answer);
                      }}
                      placeholder="也可以直接输入回答（回车或点提交）"
                      className="selectable min-w-0 flex-1 rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] outline-none focus:border-accent/60"
                    />
                    <button
                      type="button"
                      data-role="approval-answer-send"
                      disabled={disabled || busy || !note.trim()}
                      title="提交自由回答（会回写给发起会话）"
                      onClick={() => onDecide(note.trim())}
                      className="shrink-0 rounded-md bg-accent px-2 py-1 text-[10.5px] text-white transition hover:opacity-90 disabled:opacity-40"
                    >
                      提交
                    </button>
                  </div>
                  <div className="mt-1 text-[10px] leading-snug text-ink-muted/50">
                    点选项或输入回答即作答（提交后不能改）；回答会回写给发起会话。
                  </div>
                </>
              ) : item.options.length > 0 ? (
                <>
                  <input
                    data-role="approval-note"
                    value={note}
                    disabled={disabled}
                    onChange={(e) => onNote(e.target.value)}
                    placeholder={
                      item.type === "permission" ? "备注（可选，只记在队列里作审计留痕）" : "备注（可选，随裁决一起带给发起方）"
                    }
                    className="mt-1.5 w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] outline-none focus:border-accent/60"
                  />
                  <div className="mt-1 text-[10px] leading-snug text-ink-muted/50">
                    {item.type === "permission"
                      ? // DSK-REQ-492：权限确认只靠这三个选项传达结论。扩展把任何非选项文本都读成
                        // 放行，一句「只许跑测试」的备注会被当成 Allow —— 所以输入框不算裁决。
                        "点选项即裁决（提交后不能改选）；备注只留在队列记录里，不会改写选项、也不送达子会话。"
                      : "点选项即裁决（提交后不能改选）；备注会一起回写给发起方。"}
                  </div>
                </>
              ) : null}
              {/* 撤回兜底（DSK-REQ-502）：发起方已取消/已死的孤儿条目，在面板里一键收掉，
                  不用再手调 hub API。与裁决互斥（busy 互斥），撤后转 withdrawn 留痕不可恢复。 */}
              <div className="mt-1.5 flex items-center justify-between gap-1 border-t border-border-subtle pt-1.5">
                <span className="min-w-0 text-[10px] leading-snug text-ink-muted/50">
                  发起方已不需要答案（弹窗已关/会话已结束）？撤回收掉它。
                </span>
                <button
                  type="button"
                  data-role="approval-withdraw"
                  disabled={disabled || busy}
                  title="撤回这条待决项（留痕为已撤回，不可恢复，也不回写给发起方）"
                  onClick={onWithdraw}
                  className="shrink-0 rounded-md border border-border-subtle px-2 py-1 text-[10.5px] text-ink-muted transition hover:border-danger/50 hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {busy ? <Loader2 size={10} className="mx-auto animate-spin" /> : "撤回"}
                </button>
              </div>
            </>
          ) : (
            <div className="text-[11px] leading-relaxed text-ink-muted">
              {item.status === "decided" ? (
                <>
                  <div>
                    <span className="text-ink-muted/60">裁决 </span>
                    <span className="break-words text-ink">{item.choice || "(未记录)"}</span>
                    {item.decidedBy && <span className="text-ink-muted/60">（{item.decidedBy}）</span>}
                    {item.decidedAt ? <span className="text-ink-muted/60"> · {formatAge(item.decidedAt, now)}</span> : null}
                  </div>
                  {item.note && <div className="mt-0.5 whitespace-pre-wrap break-words">备注：{item.note}</div>}
                </>
              ) : (
                <div>
                  已撤回
                  {item.note ? <span className="whitespace-pre-wrap break-words">：{item.note}</span> : null}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
