import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { RequirementStatusFlowState } from "@shared/protocol";
import { agentClient } from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";
import { cn } from "@/lib/utils";

/**
 * 需求状态切换弹窗（REQ-415）。
 *
 * 为什么要它：卡片上的状态胶囊原来只是展示，改状态得开 Panel 网页 → 与「web 操作尽量搬进
 * desktop agent」的迭代方向相反。现在点胶囊即可切换。
 *
 * 语义与 Panel 网页端一致：`via=ui`（人在界面上改，跳过 agent 门禁强校验）。但仍把
 * status-flow 里的阻断门禁显示出来（⚠ + 原因），避免"手滑把没自检过的需求推到测试中"。
 *
 * 层级（DSH-REQ-465）：弹窗根默认 z-40，适配右侧需求栏；「项目需求」大视图根容器是
 * z-50，直嵌 z-40 会被盖住——从那里打开时传 zClass="z-[60]"。
 */
export function ReqStatusPicker({
  reqId,
  current,
  userDriven = false,
  onClose,
  onChanged,
  onUserDrivenChanged,
  zClass = "z-40",
}: {
  reqId: string;
  current: string;
  /** 需求当前的「亲自控制」标记（DSH-REQ-481）：勾选框初始值。 */
  userDriven?: boolean;
  onClose: () => void;
  onChanged: (next: string) => void;
  /** 勾选成功后的回调：调用方据此刷新需求数据（失败时不会调）。 */
  onUserDrivenChanged?: (next: boolean) => void;
  /** 覆盖弹窗根的层级类；缺省 z-40 不影响右侧栏既有行为。 */
  zClass?: string;
}) {
  const [flow, setFlow] = useState<RequirementStatusFlowState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 状态流在 Panel 侧要算门禁（PANEL-REQ-477 并行化后实测 0.4~1.5s，多仓约 1~2s）：
   * 没有加载态时用户只会看到一个「挂起」以为坏了。 */
  const [loading, setLoading] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);
  /** 「亲自控制」勾选（DSH-REQ-481）：乐观切换，失败回滚并提示。 */
  const [driven, setDriven] = useState(userDriven === true);
  const [drivenBusy, setDrivenBusy] = useState(false);
  useEffect(() => {
    setDriven(userDriven === true);
  }, [userDriven]);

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

  /**
   * 「亲自控制」勾选（DSH-REQ-481）：勾上 = 我单独开了 session，编排者不要介入。
   * 乐观切换：失败回滚勾选并提示（这句是用户点的，不能静默吞掉）。
   */
  const toggleDriven = async (next: boolean) => {
    if (drivenBusy || next === driven) return;
    setDrivenBusy(true);
    setDriven(next);
    try {
      await agentClient.setUserDriven(reqId, next);
      onUserDrivenChanged?.(next);
    } catch (e) {
      setDriven(!next);
      const message = e instanceof Error ? e.message : String(e);
      useAgentStore.getState().pushNotice(`「亲自控制」${next ? "勾选" : "取消"}失败：${message}`);
    } finally {
      setDrivenBusy(false);
    }
  };

  const statuses = flow?.statuses ?? [];
  // 挂起是流水外状态：不在 statuses 序列里，单独补一项（挂起中则补「恢复」提示）。
  const extra = !statuses.includes("挂起") ? ["挂起"] : [];
  const options = [...statuses, ...extra];

  return (
    <div
      data-role="req-status-dialog"
      className={cn(
        "absolute inset-0 grid place-items-center bg-black/25 backdrop-blur-[1px]",
        zClass,
      )}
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
            读取状态流…（Panel 侧要算门禁，通常 1~2s）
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
        {/* 「亲自控制」（DSH-REQ-481）：与状态切换同一个弹窗，勾选即写 hub（source=manual）。 */}
        <label
          title="你单独开了 session 亲自推进这条需求，编排者不要介入。手动勾的只有你自己能取消；关掉会话只会解除系统自动打的标记。"
          className={cn(
            "mt-2 flex cursor-pointer items-start gap-1.5 rounded-md border px-2 py-1.5 text-[10.5px] leading-snug transition",
            driven
              ? "border-indigo-500/40 bg-indigo-500/10 text-indigo-200"
              : "border-border-subtle bg-surface text-ink-muted hover:border-indigo-500/30",
            drivenBusy && "opacity-60",
          )}
        >
          <input
            type="checkbox"
            data-role="req-user-driven"
            checked={driven}
            disabled={drivenBusy}
            onChange={(e) => void toggleDriven(e.target.checked)}
            className="mt-px size-3 shrink-0 accent-indigo-500"
          />
          <span className="min-w-0 flex-1">
            亲自控制（我单独开了 session，编排者不要介入）
            {drivenBusy && <Loader2 size={10} className="ml-1 inline animate-spin align-text-top" />}
          </span>
        </label>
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
