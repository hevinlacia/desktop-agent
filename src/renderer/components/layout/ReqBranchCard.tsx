import { useEffect, useState } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import type { PanelRequirementBranchNames } from "@shared/protocol";
import { agentClient } from "@/services/agentClient";
import { cn } from "@/lib/utils";

/**
 * 需求分支名卡片（DSH-REQ-482）：在「项目需求」大视图里点编号弹出。
 *
 * 为什么不是直接点一下就复制：需求分支与公司规范分支都是长字符串（规范分支可达 60+ 字符），
 * 用户复制前往往想先确认名字，所以做成三行卡片（编号 / 需求分支 / 公司规范分支），
 * 每行一键复制、长名字看得全。
 *
 * 数据面：两个 hub 端点都是纯读/纯计算（branches.json 登记 + ONES 绑定派生），按需现取、
 * 不做缓存——重开卡片即重取，避免登记变更后拿到旧名字。两个名字后端都不是列表数据，
 * 前端不可从 id 拼接（分支名与 id 不同名；规范分支命名规则在公司特化 adapter 数据里）。
 * 另展示涉及的代码仓库（branches.json 登记 repos，DSH-REQ-484）：一仓一行，点击仓库名复制，
 * 角色徽标标注后端/前端/PDA。
 */
export function ReqBranchCard({
  reqId,
  title,
  onClose,
  zClass = "z-40",
}: {
  reqId: string;
  /** 需求标题（卡片头部展示用）。 */
  title?: string;
  onClose: () => void;
  /** 覆盖弹窗根的层级类；缺省 z-40 不影响右侧栏既有行为。 */
  zClass?: string;
}) {
  const [data, setData] = useState<PanelRequirementBranchNames | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void agentClient
      .requirementBranchNames(reqId)
      .then((next) => {
        if (!alive) return;
        setData(next);
        setLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        // IPC 层异常（hub 完全不可达也会在结果里带 ok=false，这里兜真正的抛错路径）。
        setData({ ok: false, hubUrl: "", reqId, reqBranches: [], repos: [], complianceBranch: null, error: e instanceof Error ? e.message : String(e) });
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [reqId, reloadTick]);

  const copy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      setTimeout(() => setCopied((cur) => (cur === label ? null : cur)), 1200);
    } catch {
      /* 剪贴板不可用：静默（与列表行编号复制同口径） */
    }
  };

  const branches = data?.reqBranches ?? [];
  const complianceFailed = data && !data.complianceBranch;

  return (
    <div
      data-role="req-branch-card"
      className={cn("absolute inset-0 grid place-items-center bg-black/25 backdrop-blur-[1px]", zClass)}
      onClick={onClose}
    >
      <div
        className="flex max-h-[80%] w-[min(600px,92%)] flex-col rounded-xl border border-border-subtle bg-surface-raised p-3 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-baseline gap-2">
          <span className="shrink-0 font-mono text-[12.5px] font-medium text-accent">{reqId}</span>
          <span className="min-w-0 flex-1 truncate text-[11px] text-ink-muted" title={title}>
            {title || "(无标题)"}
          </span>
        </div>

        {/* 编号：恒可复制 */}
        <BranchRow
          label="编号"
          value={reqId}
          copied={copied}
          onCopy={copy}
        />

        {/* 需求分支：branches.json 登记；未登记给说明 */}
        {loading && <RowPending label="需求分支" />}
        {!loading && branches.length === 0 && (
          <BranchRow
            label="需求分支"
            note="未登记分支（该需求还没登记代码分支，登记后可复制）"
            copied={copied}
            onCopy={copy}
          />
        )}
        {branches.map((branch, i) => (
          <BranchRow
            key={branch}
            label={branches.length > 1 ? `需求分支 ${i + 1}` : "需求分支"}
            value={branch}
            copied={copied}
            onCopy={copy}
          />
        ))}

        {/* 公司规范分支：hub 由 ONES 绑定 + adapter 命名规则算出；未绑/规则未配置给原因 */}
        {loading && <RowPending label="规范分支" />}
        {!loading && complianceFailed && (
          <BranchRow
            label="规范分支"
            note={data?.complianceNote ?? "不可用"}
            copied={copied}
            onCopy={copy}
          />
        )}
        {!loading && data?.complianceBranch && (
          <BranchRow
            label="规范分支"
            value={data.complianceBranch}
            copied={copied}
            onCopy={copy}
          />
        )}

        {/* 涉及的代码仓库（DSH-REQ-484）：一仓一行，点击仓库名复制，角色徽标标注。 */}
        {!loading &&
          (data?.repos ?? []).map((r, i) => (
            <BranchRow
              key={r.repoName}
              label={(data?.repos.length ?? 0) > 1 ? `仓库 ${i + 1}` : "仓库"}
              value={r.repoName}
              role={r.role}
              copied={copied}
              onCopy={copy}
            />
          ))}

        {data?.ok === false && (
          <div className="mt-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[10.5px] text-amber-300">
            读不到分支名：{data.error ?? "Panel 不可达"}
            <button
              type="button"
              onClick={() => setReloadTick((n) => n + 1)}
              className="ml-1 underline transition hover:text-amber-200"
            >
              重试
            </button>
          </div>
        )}

        <div className="mt-2 flex items-center justify-between">
          <span className="text-[10px] text-ink-muted/50">点值或右侧按钮复制；点空白处关闭</span>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border-subtle px-2.5 py-1 text-[11px] text-ink-muted transition hover:bg-surface-sunken"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

/** 一行可复制值：标签 + 全文（长名换行显示）+ 可选角色徽标 + 复制按钮。 */
function BranchRow({
  label,
  value,
  note,
  role,
  copied,
  onCopy,
}: {
  label: string;
  /** 要复制的值；缺省时本行不可复制（note 说明原因）。 */
  value?: string;
  note?: string;
  /** 角色徽标（仓库行的后端/前端/PDA，DSH-REQ-484）。 */
  role?: string;
  copied: string | null;
  onCopy: (label: string, value: string) => void;
}) {
  const done = copied === label;
  return (
    <div className="mt-1.5 flex items-start gap-1.5 rounded-md border border-border-subtle bg-surface px-2 py-1.5">
      <span className="w-14 shrink-0 pt-px text-[10px] leading-4 text-ink-muted">{label}</span>
      {value ? (
        <span
          data-role="req-branch-value"
          data-label={label}
          className="min-w-0 flex-1 cursor-pointer select-text break-all font-mono text-[11px] leading-4 text-ink"
          onClick={() => onCopy(label, value)}
          title="点击复制"
        >
          {value}
        </span>
      ) : (
        <span
          data-role="req-branch-note"
          data-label={label}
          className="min-w-0 flex-1 break-all text-[10.5px] leading-4 text-ink-muted/70"
        >
          {note}
        </span>
      )}
      {value && role && (
        <span
          className="shrink-0 rounded border border-border-subtle px-1 py-px text-[9px] leading-none text-ink-muted/70"
          title="登记角色"
        >
          {role}
        </span>
      )}
      <button
        type="button"
        data-role="req-branch-copy"
        data-label={label}
        disabled={!value}
        title={value ? `复制${label}` : "无可复制内容"}
        onClick={() => value && onCopy(label, value)}
        className={cn(
          "shrink-0 rounded p-0.5 transition",
          value
            ? done
              ? "text-emerald-400"
              : "text-ink-muted hover:bg-surface-sunken hover:text-ink"
            : "cursor-default text-ink-muted/30",
        )}
      >
        {done ? <Check size={11} /> : <Copy size={11} />}
      </button>
    </div>
  );
}

/** 加载中的一行占位。 */
function RowPending({ label }: { label: string }) {
  return (
    <div className="mt-1.5 flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-2 py-1.5 text-[10.5px] text-ink-muted">
      <span className="w-14 shrink-0">{label}</span>
      <Loader2 size={11} className="animate-spin" /> 读取中…
    </div>
  );
}
