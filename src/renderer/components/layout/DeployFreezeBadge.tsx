/**
 * 标题栏「发版冻结」徽标（REQ-410）。
 *
 * 为什么放标题栏：发版窗口是**全局状态**（Panel `deployFreeze.enabled` 一开，
 * 部署脚本 ylops_deploy.py 就拒绝 UAT 构建/部署）。放标题栏能一眼看到"现在能不能发 UAT"，
 * 不用去 Panel 设置页翻；点击可切换，避免为了开/关冻结开浏览器。
 *
 * 数据：主进程代理 Panel `/api/config`（GET 读、POST patch），30s 轮询一次。
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2, Truck } from "lucide-react";
import { agentClient } from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";
import type { DeployFreezeState } from "@shared/protocol";
import { cn } from "@/lib/utils";

const POLL_MS = 30_000;

export function DeployFreezeBadge() {
  const [state, setState] = useState<DeployFreezeState | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);

  const reload = useCallback(async () => {
    try {
      const next = await agentClient.deployFreezeGet();
      setState(next);
    } catch {
      /* 面板不可达：保持上一次状态，别让徽标闪烁 */
    }
  }, []);

  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [reload]);

  const toggle = async () => {
    const enabled = !state?.enabled;
    const reason = enabled
      ? window.prompt("发版冻结原因（如「今天发版，UAT 回归中」）", state?.reason || "") ?? null
      : "";
    if (enabled && reason === null) return; // 用户取消
    setBusy(true);
    try {
      const res = await agentClient.deployFreezeSet(enabled, reason ?? "");
      if (!res.ok) useAgentStore.getState().pushNotice(`发版冻结切换失败：${res.error ?? "未知原因"}`);
      await reload();
      setOpen(true);
    } finally {
      setBusy(false);
    }
  };

  const enabled = state?.enabled === true;
  const unreachable = state !== null && !state.ok;
  const label = unreachable ? "发版状态?" : enabled ? "发版冻结中" : "可发版";

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        data-role="deploy-freeze"
        aria-pressed={enabled}
        title={
          unreachable
            ? `读不到 Agent Panel 的发版状态（${state?.error ?? "不可达"}）`
            : enabled
              ? `发版冻结中${state?.since ? `（${state.since}）` : ""}\n${state?.reason || "无原因说明"}\n点击关闭冻结`
              : "当前未冻结：UAT 允许构建/部署\n点击开启发版冻结"
        }
        onClick={() => void toggle()}
        onContextMenu={(e) => {
          e.preventDefault();
          setOpen((v) => !v);
        }}
        className={cn(
          "app-drag flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] transition",
          enabled
            ? "bg-amber-400/15 text-amber-600 hover:bg-amber-400/25 dark:text-amber-400"
            : "text-ink-muted/70 hover:bg-surface-sunken hover:text-ink",
        )}
      >
        {busy ? <Loader2 size={10} className="animate-spin" /> : <Truck size={10} />}
        {label}
      </button>

      {open && state && (
        <div className="absolute right-0 top-full z-40 mt-1 w-64 rounded-md border border-border-subtle bg-surface-raised p-2 text-[10.5px] leading-relaxed text-ink shadow-lg">
          <div className="mb-1 font-medium">
            {enabled ? "🚚 发版冻结中" : "可发版（未冻结）"}
          </div>
          {state.since && <div className="text-ink-muted/70">开启时间：{state.since}</div>}
          {state.reason && <div className="text-ink-muted/70">原因：{state.reason}</div>}
          <div className="mt-1 text-ink-muted/60">
            冻结期间 ylops_deploy.py 拒绝在 UAT 触发构建/部署（test 不受影响）。
          </div>
          <div className="mt-1.5 flex justify-end gap-1">
            <button
              type="button"
              onClick={() => void reload()}
              className="rounded border border-border-subtle px-1.5 py-0.5 text-ink-muted transition hover:text-ink"
            >
              刷新
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded border border-border-subtle px-1.5 py-0.5 text-ink-muted transition hover:text-ink"
            >
              关闭
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
