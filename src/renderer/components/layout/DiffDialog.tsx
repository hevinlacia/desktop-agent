import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import type { ThemedToken } from "shiki";
import { agentClient, type PanelDiffBundle } from "@/services/agentClient";
import { annotateDiff, diffStatLabel, filePatch, type DiffLine } from "@/lib/diff";
import { highlightUnits, inferDiffLanguage, type HighlightUnit } from "@/lib/diff-highlight";
import { cn } from "@/lib/utils";

/**
 * 需求代码差异查看器。
 *
 * 数据来自 Agent Panel（不是本地 git）：读的是 Panel 已物化的快照，
 * 「生成」按钮才会让 Panel 侧跑一次 git diff 并存新版——因此这里默认只读，
 * 生成必须由用户显式点击。
 */
export function DiffDialog({ reqId, title, onClose }: { reqId: string; title: string; onClose: () => void }) {
  const [bundle, setBundle] = useState<PanelDiffBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [repoName, setRepoName] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const load = async (round?: number) => {
    setLoading(true);
    setError(null);
    try {
      const next = await agentClient.requirementDiff(reqId, round);
      setBundle(next);
      if (!next.ok && next.error) setError(next.error);
      // 默认选中第一个有文件的仓库与文件。
      const firstRepo = next.repos.find((r) => r.files.length > 0) ?? next.repos[0];
      setRepoName(firstRepo?.repoName ?? null);
      setSelected(firstRepo?.files[0]?.path ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // reqId 变化才重新拉（轮次切换走 load(round)）。
  }, [reqId]);

  const generate = async () => {
    setGenerating(true);
    setError(null);
    try {
      const next = await agentClient.generateRequirementDiff(reqId, bundle?.round ?? 1);
      setBundle(next);
      const firstRepo = next.repos.find((r) => r.files.length > 0) ?? next.repos[0];
      setRepoName(firstRepo?.repoName ?? null);
      setSelected(firstRepo?.files[0]?.path ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setGenerating(false);
    }
  };

  const repo = bundle?.repos.find((r) => r.repoName === repoName) ?? bundle?.repos[0] ?? null;
  const lines = useMemo(
    () => (repo && selected ? annotateDiff(filePatch(repo.diff, selected)) : []),
    [repo, selected],
  );
  const lang = useMemo(() => (selected ? inferDiffLanguage(selected) : undefined), [selected]);

  // 语法高亮（REQ-380，同 web 端方案）：连续可高亮行整体分词（跨行注释/字符串状态正确），
  // hunk 行打断单元；token 结果异步回填，未就绪/失败按纯文本渲染。
  const [tokenMap, setTokenMap] = useState<Record<string, ThemedToken[]>>({});
  useEffect(() => {
    let cancelled = false;
    setTokenMap({});
    if (!lang || lines.length === 0) return;
    const units: HighlightUnit[] = [];
    let unit: { rowKeys: string[]; texts: string[] } | null = null;
    const flush = () => {
      if (unit && unit.rowKeys.length > 0) units.push({ rowKeys: [...unit.rowKeys], text: unit.texts.join("\n") });
      unit = null;
    };
    lines.forEach((line, i) => {
      if (line.kind === "hunk") {
        flush();
        return;
      }
      if (!unit) unit = { rowKeys: [], texts: [] };
      unit.rowKeys.push(`d:${i}`);
      unit.texts.push(line.text);
    });
    flush();
    if (units.length === 0) return;
    void highlightUnits(lang, units).then((map) => {
      if (!cancelled && Object.keys(map).length > 0) setTokenMap(map);
    });
    return () => {
      cancelled = true;
    };
  }, [lang, lines]);
  const totals = useMemo(() => {
    const repos = bundle?.repos ?? [];
    return {
      files: repos.reduce((n, r) => n + r.files.length, 0),
      additions: repos.reduce((n, r) => n + r.additions, 0),
      deletions: repos.reduce((n, r) => n + r.deletions, 0),
    };
  }, [bundle]);

  const empty = !loading && (bundle?.repos.length ?? 0) === 0;

  return (
    <div data-modal-open className="absolute inset-0 z-50 flex flex-col bg-surface-raised/98 backdrop-blur-sm">
      <div className="flex items-center gap-2 border-b border-border-subtle px-2.5 py-1.5">
        <span className="shrink-0 text-[11.5px] font-medium">代码差异</span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-ink-muted">
          {reqId} · {title}
        </span>
        <span className="shrink-0 text-[10.5px] tabular-nums text-ink-muted/70">
          {diffStatLabel(totals.files, totals.additions, totals.deletions)}
        </span>
        <button
          type="button"
          onClick={() => void generate()}
          disabled={generating}
          title="让 Panel 现在跑一次 git diff 并存一版快照（在 Panel/worker 机器上执行）"
          className="flex shrink-0 items-center gap-1 rounded border border-border-subtle px-1.5 py-0.5 text-[10.5px] text-ink-muted transition hover:bg-surface-sunken hover:text-ink disabled:opacity-40"
        >
          {generating ? <Loader2 size={10} className="animate-spin" /> : <RefreshCw size={10} />}
          {generating ? "生成中…" : "生成差异"}
        </button>
        <button
          type="button"
          onClick={onClose}
          className="shrink-0 rounded px-1.5 text-[11px] text-ink-muted transition hover:bg-surface-sunken"
        >
          关闭
        </button>
      </div>

      {error && (
        <div className="flex items-center gap-1 border-b border-danger/30 bg-danger/5 px-2.5 py-1 text-[10.5px] text-danger">
          <AlertTriangle size={10} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate" title={error}>
            {error}
          </span>
        </div>
      )}

      {loading ? (
        <div className="flex flex-1 items-center justify-center gap-1.5 text-[11.5px] text-ink-muted">
          <Loader2 size={12} className="animate-spin" />
          读取 Panel 快照…
        </div>
      ) : empty ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center text-[11.5px] text-ink-muted">
          <div>{bundle?.note ?? "Panel 上还没有这版代码差异快照"}</div>
          <div className="text-[10.5px] text-ink-muted/60">
            {bundle?.rounds.length === 0
              ? "该需求还没登记分支，先在 Panel 里登记后再生成。"
              : "点右上角「生成差异」让 Panel 现在算一版（在 Panel 侧执行 git diff）。"}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          {/* 仓库 + 文件列表 */}
          <div className="flex w-64 shrink-0 flex-col border-r border-border-subtle">
            <div className="flex items-center gap-1 px-2 py-1 text-[10px] uppercase tracking-wide text-ink-muted/60">
              <span className="flex-1">文件</span>
              {(bundle?.rounds.length ?? 0) > 1 && (
                <select
                  value={bundle?.round ?? 1}
                  onChange={(e) => void load(Number(e.target.value))}
                  className="rounded border border-border-subtle bg-surface px-1 text-[10px] text-ink"
                  title="分支登记轮次（2+ 为修复轮次）"
                >
                  {bundle?.rounds.map((r) => (
                    <option key={r} value={r}>
                      第 {r} 轮
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-1 pb-1">
              {bundle?.repos.map((r) => (
                <RepoBlock
                  key={r.repoName}
                  repo={r}
                  open={r.repoName === (repo?.repoName ?? "")}
                  selected={selected}
                  onToggle={() => setRepoName((cur) => (cur === r.repoName ? "" : r.repoName))}
                  onSelect={setSelected}
                />
              ))}
            </div>
          </div>

          {/* 差异内容 */}
          <div className="min-w-0 flex-1 overflow-auto scroll-thin bg-surface">
            {repo?.error && (
              <div className="border-b border-amber-400/30 bg-amber-400/10 px-2 py-1 text-[10.5px] text-amber-600 dark:text-amber-400">
                {repo.repoName}：{repo.error}
              </div>
            )}
            {lines.length === 0 ? (
              <div className="p-3 text-[11.5px] text-ink-muted">
                {selected ? "该文件没有可显示的差异内容（可能被 Panel 截断或为二进制）" : "选择左侧文件查看差异"}
              </div>
            ) : (
              <DiffCodeTable lines={lines} tokenMap={tokenMap} />
            )}
            {repo?.diffTruncated && (
              <div className="sticky bottom-0 bg-amber-400/10 px-2 py-1 text-[10px] text-amber-600 dark:text-amber-400">
                Panel 侧对这段 diff 做了截断，完整内容请在 Panel 的差异页查看。
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function RepoBlock({
  repo,
  open,
  selected,
  onToggle,
  onSelect,
}: {
  repo: PanelDiffBundle["repos"][number];
  open: boolean;
  selected: string | null;
  onToggle: () => void;
  onSelect: (path: string) => void;
}) {
  return (
    <div className="mb-1">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] text-ink-muted transition hover:bg-surface-sunken hover:text-ink"
        title={`${repo.repoName} · ${repo.branch || "—"} → ${repo.baseRef || "—"}`}
      >
        {open ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
        <span className="min-w-0 flex-1 truncate font-medium">{repo.repoName}</span>
        <span className="shrink-0 tabular-nums text-[9.5px] text-emerald-600">+{repo.additions}</span>
        <span className="shrink-0 tabular-nums text-[9.5px] text-danger">−{repo.deletions}</span>
      </button>
      {open &&
        repo.files.map((file) => (
          <button
            key={file.path}
            type="button"
            onClick={() => onSelect(file.path)}
            title={file.path}
            className={cn(
              "flex w-full items-center gap-1 rounded py-[1px] pl-4 pr-1 text-left text-[10.5px] transition",
              selected === file.path ? "bg-accent-soft text-accent" : "text-ink-muted hover:bg-surface-sunken hover:text-ink",
            )}
          >
            <span className="w-3 shrink-0 font-mono text-[9.5px] opacity-70">{file.status}</span>
            <span className="min-w-0 flex-1 truncate">{file.path.split("/").pop()}</span>
            <span className="shrink-0 tabular-nums text-[9px] text-emerald-600">+{file.additions}</span>
            <span className="shrink-0 tabular-nums text-[9px] text-danger">−{file.deletions}</span>
          </button>
        ))}
      {open && repo.files.length === 0 && (
        <div className="pl-5 text-[10px] text-ink-muted/60">无文件差异</div>
      )}
    </div>
  );
}

/**
 * 差异代码表（REQ-380，视觉移植自 agent-panel web diff-file-card/styles）：
 * 三列（旧行号 | 新行号 | 代码），add 绿底 / del 红底 / hunk 蓝底粗体，
 * 代码列走 shiki token 着色（未就绪按纯文本），前缀符号 +/- 保留。
 */
function DiffCodeTable({ lines, tokenMap }: { lines: DiffLine[]; tokenMap: Record<string, ThemedToken[]> }) {
  return (
    <table className="w-max min-w-full border-collapse font-mono text-[11px] leading-[1.5]">
      <tbody>
        {lines.map((line, i) => {
          const rowKey = `d:${i}`;
          const tokens = line.kind === "hunk" ? undefined : tokenMap[rowKey];
          const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : line.kind === "ctx" ? " " : "";
          return (
            <tr key={rowKey} className="group">
              <td className="w-[46px] select-none border-r border-border-subtle/40 pr-1.5 text-right align-top tabular-nums text-ink-muted/45"
                style={{ background: "rgba(255,255,255,0.018)" }}>
                {line.oldNo}
              </td>
              <td className="w-[46px] select-none border-r border-border-subtle/40 pr-1.5 text-right align-top tabular-nums text-ink-muted/45"
                style={{ background: "rgba(255,255,255,0.018)" }}>
                {line.newNo}
              </td>
              <td
                className={cn(
                  "whitespace-pre pl-2 pr-3 align-top",
                  line.kind === "ctx" && "text-[#cfd8e3]",
                  line.kind === "hunk" && "font-semibold text-[#93c5fd]",
                )}
                style={
                  line.kind === "add"
                    ? { background: "rgba(22, 101, 52, 0.34)" }
                    : line.kind === "del"
                      ? { background: "rgba(127, 29, 29, 0.38)" }
                      : line.kind === "hunk"
                        ? { background: "rgba(37, 99, 235, 0.14)" }
                        : undefined
                }
              >
                <code>
                  {line.kind === "hunk" ? (
                    line.text || " "
                  ) : (
                    <>
                      {prefix}
                      {line.text ? (
                        tokens ? (
                          <TokenSpans tokens={tokens} />
                        ) : (
                          line.text
                        )
                      ) : (
                        " "
                      )}
                    </>
                  )}
                </code>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function TokenSpans({ tokens }: { tokens: ThemedToken[] }) {
  return (
    <>
      {tokens.map((tok, i) => {
        const fs = tok.fontStyle ?? 0;
        return tok.color || fs ? (
          <span
            key={i}
            style={{
              color: tok.color,
              fontStyle: fs & 1 ? "italic" : undefined,
              fontWeight: fs & 2 ? 700 : undefined,
            }}
          >
            {tok.content}
          </span>
        ) : (
          <span key={i}>{tok.content}</span>
        );
      })}
    </>
  );
}
