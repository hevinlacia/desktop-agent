import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Loader2,
  RefreshCw,
  Search,
  Users,
  X,
} from "lucide-react";
import type { ThemedToken } from "shiki";
import { agentClient, type PanelDiffBundle } from "@/services/agentClient";
import {
  annotateDiff,
  buildImportBlocks,
  diffStatLabel,
  filePatch,
  type DiffLine,
  type ImportBlock,
} from "@/lib/diff";
import { highlightUnits, inferDiffLanguage, type HighlightUnit } from "@/lib/diff-highlight";
import { findSearchHits } from "@/lib/diffSearch";
import { cn } from "@/lib/utils";
import {
  clampDiffFontSize,
  readDiffFontSize,
  readDiffViewMemory,
  resolveRestoreTarget,
  writeDiffFontSize,
  writeDiffViewMemory,
} from "@/lib/diffViewMemory";

interface BlameInfo {
  author: string;
  date: string;
}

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
  /** 右侧差异区的滚动容器：位置记忆靠它读/写 scrollTop（REQ-406）。 */
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** 待恢复的滚动位置（内容渲染完才能设，渲染前设会被 0 覆盖）。 */
  const pendingScrollRef = useRef(0);
  /** 滚动保存节流：scroll 事件很密，别每次都写 localStorage。 */
  const saveTimerRef = useRef<number | null>(null);

  const rememberScroll = useCallback(() => {
    if (saveTimerRef.current !== null) return;
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      const top = scrollRef.current?.scrollTop ?? 0;
      writeDiffViewMemory(reqId, { scrollTop: top });
    }, 400);
  }, [reqId]);

  const load = async (round?: number) => {
    setLoading(true);
    setError(null);
    try {
      const next = await agentClient.requirementDiff(reqId, round);
      setBundle(next);
      if (!next.ok && next.error) setError(next.error);
      // 位置记忆（REQ-406）：回到上次看的仓库/文件/滚动位置，文件不在了才回落到第一个。
      const restored = resolveRestoreTarget(readDiffViewMemory(reqId), next.repos);
      setRepoName(restored.repoName);
      setSelected(restored.filePath);
      pendingScrollRef.current = restored.scrollTop;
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
      // 重新生成（新快照）同样尽量保持在原文件上
      const restored = resolveRestoreTarget(readDiffViewMemory(reqId), next.repos);
      setRepoName(restored.repoName);
      setSelected(restored.filePath);
      pendingScrollRef.current = restored.scrollTop;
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
  // 内容落 DOM 后再恢复滚动位置（渲染前设置会被 layout 重置为 0）。
  useEffect(() => {
    const top = pendingScrollRef.current;
    if (!top) return;
    const frame = requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = top;
      pendingScrollRef.current = 0;
    });
    return () => cancelAnimationFrame(frame);
  }, [lines]);

  // 选择变化（换文件）= 新位置：记下来，并把滚动位置归零（换文件后停在上次的滚动位置没有意义）。
  useEffect(() => {
    if (!selected) return;
    writeDiffViewMemory(reqId, {
      ...(repoName ? { repo: repoName } : {}),
      file: selected,
    });
    pendingScrollRef.current = 0;
  }, [reqId, repoName, selected]);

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

  // 行级 blame（REQ-381）：文件头「行信息」按钮开启，按 newNo 对齐 author·date 第四列。
  const [blameOn, setBlameOn] = useState(false);
  const [blameMap, setBlameMap] = useState<Record<number, BlameInfo>>({});
  const [blameLoading, setBlameLoading] = useState(false);
  const [blameError, setBlameError] = useState<string | null>(null);
  useEffect(() => {
    // 切文件/仓库时重置 blame，避免旧文件行号串位。
    setBlameOn(false);
    setBlameMap({});
    setBlameError(null);
  }, [selected, repoName]);
  const toggleBlame = () => {
    const next = !blameOn;
    setBlameOn(next);
    if (!next || blameLoading || Object.keys(blameMap).length > 0) return;
    const projectPath = repo?.projectPath;
    const commit = repo?.targetCommit;
    if (!projectPath || !commit || !selected) {
      setBlameError("缺少仓库路径或 commit 信息，无法加载行信息");
      return;
    }
    setBlameLoading(true);
    setBlameError(null);
    void agentClient
      .gitBlame(bundle?.hubUrl ?? "", projectPath, commit, selected)
      .then((payload) => {
        const map: Record<number, BlameInfo> = {};
        for (const l of payload.lines ?? []) map[l.no] = { author: l.author, date: l.date };
        setBlameMap(map);
      })
      .catch((e) => setBlameError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBlameLoading(false));
  };
  const totals = useMemo(() => {
    const repos = bundle?.repos ?? [];
    return {
      files: repos.reduce((n, r) => n + r.files.length, 0),
      additions: repos.reduce((n, r) => n + r.additions, 0),
      deletions: repos.reduce((n, r) => n + r.deletions, 0),
    };
  }, [bundle]);

  const empty = !loading && (bundle?.repos.length ?? 0) === 0;

  // ---- Ctrl+滚轮字号缩放（DSH-REQ-463）：全局偏好，localStorage 记忆，不按需求分 ----
  const [fontSize, setFontSize] = useState(readDiffFontSize);
  const fontSizeRef = useRef(fontSize);
  // 滚动容器在加载完成后才渲染：loading/bundle 变化后重新挂监听（native 监听才能 preventDefault）。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault(); // 拦掉 Chromium 默认的整页缩放
      const next = clampDiffFontSize(fontSizeRef.current + (e.deltaY < 0 ? 1 : -1));
      if (next === fontSizeRef.current) return;
      fontSizeRef.current = next;
      setFontSize(next);
      writeDiffFontSize(next);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [loading, bundle]);

  // ---- Ctrl+F 关键字查找（DSH-REQ-463）----
  // 高亮走 CSS Custom Highlight API：不改 DOM、不打断 shiki token 的 span 结构。
  // import 折叠状态提到这里：命中计算依赖最终渲染出的行集合。
  const [openBlocks, setOpenBlocks] = useState<Set<string>>(new Set());
  const toggleImportBlock = useCallback((id: string) => {
    setOpenBlocks((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const [hitCount, setHitCount] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  /** 命中起点所在的行内元素（与渲染顺序同序），跳转滚动用。 */
  const hitAnchorsRef = useRef<HTMLElement[]>([]);
  /** 跳转/输入后置位：等高亮重算完把当前命中滚进视口。 */
  const pendingHitScrollRef = useRef(false);

  const searchActive = searchOpen && searchQuery.length > 0;

  // 命中计算与高亮注册。依赖覆盖一切会改变渲染文本节点的因素（内容/折叠/token 异步回填/blame 列），
  // 否则 token 回填重建节点后旧 Range 失效、高亮静默消失。
  useEffect(() => {
    const registry = CSS.highlights;
    if (!registry) return;
    if (!searchActive) {
      registry.delete("dsh-diff-search");
      registry.delete("dsh-diff-search-current");
      hitAnchorsRef.current = [];
      setHitCount(0);
      return;
    }
    const table = scrollRef.current?.querySelector("table");
    const ranges: Range[] = [];
    const anchors: HTMLElement[] = [];
    if (table) {
      // 代码单元格 = 含 <code> 的 td（行号/blame/import 折叠行不在内）；
      // 单元格内文本节点直接拼接匹配（相邻 token span 的字符视觉连续，跨块命中合法）。
      for (const code of table.querySelectorAll("td > code")) {
        const chunks: Text[] = [];
        const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) chunks.push(n as Text);
        if (chunks.length === 0) continue;
        for (const hit of findSearchHits(chunks.map((t) => t.data), searchQuery)) {
          const startNode = chunks[hit.startChunk];
          const endNode = chunks[hit.endChunk];
          if (!startNode || !endNode) continue;
          const range = document.createRange();
          range.setStart(startNode, Math.min(hit.startOffset, startNode.data.length));
          range.setEnd(endNode, Math.min(hit.endOffset, endNode.data.length));
          ranges.push(range);
          anchors.push((startNode.parentElement as HTMLElement | null) ?? (code as HTMLElement));
        }
      }
    }
    registry.set("dsh-diff-search", new Highlight(...ranges));
    hitAnchorsRef.current = anchors;
    setHitCount(ranges.length);
    const idx = ranges.length === 0 ? -1 : Math.min(Math.max(matchIndex, 0), ranges.length - 1);
    const current = idx >= 0 ? ranges[idx] : undefined;
    if (current) registry.set("dsh-diff-search-current", new Highlight(current));
    else registry.delete("dsh-diff-search-current");
    if (idx >= 0 && matchIndex !== idx) setMatchIndex(idx);
  }, [searchActive, searchQuery, matchIndex, lines, tokenMap, blameOn, openBlocks]);

  // 跳转滚动：jumpToHit/预填置位 pending，等上面的高亮算完再滚（此时锚点才有效）。
  useEffect(() => {
    if (!pendingHitScrollRef.current) return;
    pendingHitScrollRef.current = false;
    if (hitAnchorsRef.current.length === 0) return;
    const idx = Math.min(Math.max(matchIndex, 0), hitAnchorsRef.current.length - 1);
    hitAnchorsRef.current[idx]?.scrollIntoView({ block: "center" });
  }, [matchIndex, hitCount, searchActive, searchQuery, lines, tokenMap, blameOn, openBlocks]);

  const changeSearchQuery = (value: string) => {
    setSearchQuery(value);
    setMatchIndex(0);
    pendingHitScrollRef.current = true;
  };

  const jumpToHit = (delta: number) => {
    if (hitCount === 0) return;
    setMatchIndex((cur) => (cur + delta + hitCount) % hitCount);
    pendingHitScrollRef.current = true;
  };

  const closeSearch = () => setSearchOpen(false);

  // 卸载清理：highlight 注册表是 document 级的，弹窗关掉/换需求重挂时别留指向游离节点的注册项。
  useEffect(
    () => () => {
      CSS.highlights?.delete("dsh-diff-search");
      CSS.highlights?.delete("dsh-diff-search-current");
    },
    [],
  );

  // Ctrl+F 打开/聚焦查找条（画布有单行选中文本时预填，编辑器习惯），Esc 关闭；随弹窗挂载/卸载。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        setSearchOpen(true);
        const sel = window.getSelection();
        const content = scrollRef.current;
        const text = sel && content && content.contains(sel.anchorNode) ? String(sel).trim() : "";
        if (text && text.length <= 120 && !text.includes("\n")) {
          changeSearchQuery(text);
        }
        requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
        return;
      }
      if (e.key === "Escape" && searchOpen) {
        e.preventDefault();
        e.stopPropagation();
        setSearchOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [searchOpen]);

  return (
    <div data-modal-open className="selectable absolute inset-0 z-50 flex flex-col bg-surface-raised/98 backdrop-blur-sm">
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
          onClick={toggleBlame}
          disabled={blameLoading}
          title="显示每行最后修改人与日期（git blame，仅对有 commit 信息的仓库可用）"
          className={cn(
            "flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10.5px] transition disabled:opacity-40",
            blameOn
              ? "border-accent/50 bg-accent-soft text-accent"
              : "border-border-subtle text-ink-muted hover:bg-surface-sunken hover:text-ink",
          )}
        >
          {blameLoading ? <Loader2 size={10} className="animate-spin" /> : <Users size={10} />}
          行信息
        </button>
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
          data-role="diff-close"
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

      {blameError && (
        <div className="flex items-center gap-1 border-b border-amber-400/30 bg-amber-400/10 px-2.5 py-1 text-[10.5px] text-amber-600 dark:text-amber-400">
          <AlertTriangle size={10} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">行信息：{blameError}</span>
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

          {/* 差异内容（ref/onScroll = 位置记忆，REQ-406；外层 relative 承载查找条浮层） */}
          <div className="relative min-h-0 min-w-0 flex-1">
            <div
              ref={scrollRef}
              onScroll={rememberScroll}
              data-role="diff-scroll"
              className="h-full w-full overflow-auto scroll-thin bg-surface"
            >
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
              <DiffCodeTable
                lines={lines}
                tokenMap={tokenMap}
                blameOn={blameOn}
                blameMap={blameMap}
                openBlocks={openBlocks}
                onToggleBlock={toggleImportBlock}
                fontSize={fontSize}
              />
            )}
            {repo?.diffTruncated && (
              <div className="sticky bottom-0 bg-amber-400/10 px-2 py-1 text-[10px] text-amber-600 dark:text-amber-400">
                Panel 侧对这段 diff 做了截断，完整内容请在 Panel 的差异页查看。
              </div>
            )}
            </div>
            {searchOpen && (
              <div
                data-role="diff-search-bar"
                className="absolute right-3 top-2 z-10 flex items-center gap-0.5 rounded-md border border-border-subtle bg-surface-raised px-1.5 py-1 shadow-lg"
              >
                <Search size={11} className="mx-0.5 shrink-0 text-ink-muted" />
                <input
                  ref={searchInputRef}
                  data-role="diff-search-input"
                  value={searchQuery}
                  onChange={(e) => changeSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      jumpToHit(e.shiftKey ? -1 : 1);
                    }
                  }}
                  placeholder="查找（Enter 下一个）"
                  spellCheck={false}
                  className="w-40 bg-transparent text-[11px] text-ink outline-none placeholder:text-ink-muted/60"
                />
                <span
                  data-role="diff-search-count"
                  className={cn(
                    "shrink-0 px-1 tabular-nums text-[10px]",
                    searchQuery && hitCount === 0 ? "text-danger" : "text-ink-muted",
                  )}
                >
                  {searchQuery ? (hitCount === 0 ? "无匹配" : `${Math.min(matchIndex + 1, hitCount)}/${hitCount}`) : ""}
                </span>
                <button
                  type="button"
                  data-role="diff-search-prev"
                  onClick={() => jumpToHit(-1)}
                  disabled={!searchQuery}
                  title="上一个命中（Shift+Enter）"
                  className="rounded p-0.5 text-ink-muted transition hover:bg-surface-sunken hover:text-ink disabled:opacity-40"
                >
                  <ChevronUp size={11} />
                </button>
                <button
                  type="button"
                  data-role="diff-search-next"
                  onClick={() => jumpToHit(1)}
                  disabled={!searchQuery}
                  title="下一个命中（Enter）"
                  className="rounded p-0.5 text-ink-muted transition hover:bg-surface-sunken hover:text-ink disabled:opacity-40"
                >
                  <ChevronDown size={11} />
                </button>
                <button
                  type="button"
                  data-role="diff-search-close"
                  onClick={closeSearch}
                  title="关闭查找（Esc）"
                  className="rounded p-0.5 text-ink-muted transition hover:bg-surface-sunken hover:text-ink"
                >
                  <X size={11} />
                </button>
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
function DiffCodeTable({
  lines,
  tokenMap,
  blameOn,
  blameMap,
  openBlocks,
  onToggleBlock,
  fontSize,
}: {
  lines: DiffLine[];
  tokenMap: Record<string, ThemedToken[]>;
  blameOn: boolean;
  blameMap: Record<number, BlameInfo>;
  /** import 区块折叠状态（DSH-REQ-463 起上提到 DiffDialog：查找命中依赖最终渲染行）。 */
  openBlocks: Set<string>;
  onToggleBlock: (id: string) => void;
  /** 差异区字号（DSH-REQ-463，Ctrl+滚轮缩放）。 */
  fontSize: number;
}) {
  // import 区块折叠（REQ-381）：连续 import/package 声明（≥3 行）折叠成一行，点击展开/收起。
  const importBlocks = useMemo(() => buildImportBlocks(lines), [lines]);
  // 渲染序列：diff 行 + 折叠标记行交错。toggle 行常驻（展开后显示「点击折叠」），
  // 只有未展开区块的内部行（from+1..to）被隐藏。
  type Row = { kind: "diff"; idx: number } | { kind: "importToggle"; block: ImportBlock };
  const rows = useMemo(() => {
    const out: Row[] = [];
    const collapsedMember = (i: number) =>
      importBlocks.some((b) => !openBlocks.has(b.id) && i > b.from && i <= b.to);
    lines.forEach((_, i) => {
      const blockStart = importBlocks.find((b) => b.from === i);
      if (blockStart) out.push({ kind: "importToggle", block: blockStart });
      if (collapsedMember(i)) return;
      if (!blockStart) out.push({ kind: "diff", idx: i });
    });
    return out;
  }, [lines, importBlocks, openBlocks]);

  const blameCell = (newNo: string) => {
    if (!blameOn) return null;
    const no = Number(newNo);
    const info = Number.isFinite(no) && no > 0 ? blameMap[no] : undefined;
    return (
      <td
        className="max-w-[150px] truncate whitespace-nowrap border-l border-border-subtle/40 px-2.5 align-top font-mono text-[10.5px] text-ink-muted"
        title={info ? `${info.author} · ${info.date}` : undefined}
      >
        {info ? `${info.author}${info.date ? ` · ${info.date.slice(5, 10)}` : ""}` : "·"}
      </td>
    );
  };

  const colSpan = blameOn ? 4 : 3;
  return (
    <table
      className="w-max min-w-full border-collapse font-mono leading-[1.5]"
      style={{ fontSize: `${fontSize}px` }}
    >
      <tbody>
        {rows.map((row, ri) => {
          if (row.kind === "importToggle") {
            const b = row.block;
            const open = openBlocks.has(b.id);
            return (
              <tr key={`imp${ri}`}>
                <td colSpan={colSpan} className="bg-surface-sunken/50 px-2 py-0.5">
                  <button
                    type="button"
                    onClick={() => onToggleBlock(b.id)}
                    className="flex items-center gap-1 text-[10.5px] text-ink-muted transition hover:text-ink"
                  >
                    {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                    import 区块（{b.to - b.from + 1} 行
                    {b.adds ? ` · +${b.adds}` : ""}
                    {b.dels ? ` · -${b.dels}` : ""}）· 点击{open ? "折叠" : "展开"}
                  </button>
                </td>
              </tr>
            );
          }
          const i = row.idx;
          const line = lines[i] as DiffLine;
          const rowKey = `d:${i}`;
          const tokens = line.kind === "hunk" ? undefined : tokenMap[rowKey];
          const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : line.kind === "ctx" ? " " : "";
          return (
            <tr key={rowKey} className="group">
              <td className="w-[4.2em] select-none border-r border-border-subtle/40 pr-1.5 text-right align-top tabular-nums text-ink-muted/45"
                style={{ background: "rgba(255,255,255,0.018)" }}>
                {line.oldNo}
              </td>
              <td className="w-[4.2em] select-none border-r border-border-subtle/40 pr-1.5 text-right align-top tabular-nums text-ink-muted/45"
                style={{ background: "rgba(255,255,255,0.018)" }}>
                {line.newNo}
              </td>
              <td
                className={cn(
                  "whitespace-pre pl-2 pr-3 align-top group-hover:brightness-125",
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
              {blameCell(line.kind === "del" ? "" : line.newNo)}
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
