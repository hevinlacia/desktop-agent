import { useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { agentClient } from "@/services/agentClient";
import { useAgentStore } from "@/stores/useAgentStore";
import { cn } from "@/lib/utils";
import type { PanelOnesParseResult, PanelOnesRecommendation } from "@shared/protocol";

/**
 * ONES 绑定弹窗（DSK-REQ-503）：需求栏底部 ONES 行打开（未绑定灰字可点 / 已绑定标签旁小入口）。
 *
 * 与面板网页版 OnesBindModal 同能力子集（用户拍板：不做「生成公司规范分支」）：
 *  - 候选推荐：GET /api/ones/tasks?reqId= 按需求标题匹配（经 hub 代理在线 worker，Chrome 登录态），
 *    点击候选整段 refText 填入输入框；失败降级为纯手粘（网页同口径），「刷新」才强制回源 ONES；
 *  - 解析预览：粘贴整段文本后先 POST compliance-branch/preview 只取 onesRef（编号/标题），
 *    确认识别无误再保存——不展示分支名，桌面端不建分支；
 *  - 保存/解绑：POST /api/requirement/ones，空串 = 解绑；成功后 onSaved 让父级回读刷新 footer。
 *
 * 容器与 ReqBranchCard 同款（根容器缺 relative，按 app-shell 全窗居中）；zClass 供叠更高层用。
 */
export function OnesBindDialog({
  reqId,
  title,
  currentOnes,
  currentLabel,
  onClose,
  onSaved,
  zClass = "z-40",
}: {
  reqId: string;
  /** 需求标题（卡片头部展示用）。 */
  title?: string;
  /** 当前已绑定的 ONES 原文（meta.md ones: 字段；空串/缺省 = 未绑定）。 */
  currentOnes?: string | null;
  /** 当前绑定展示编号（onesRef.label；未绑定为空）。 */
  currentLabel?: string;
  onClose: () => void;
  /** 保存/解绑成功后回调（父级回读刷新 footer 显示）。 */
  onSaved: () => void;
  /** 覆盖弹窗根的层级类；缺省 z-40。 */
  zClass?: string;
}) {
  const [text, setText] = useState(currentOnes ?? "");
  const [recs, setRecs] = useState<PanelOnesRecommendation[] | null>(null);
  const [recsError, setRecsError] = useState<string | null>(null);
  const [cacheHit, setCacheHit] = useState(false);
  const [cachedAt, setCachedAt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [parsed, setParsed] = useState<PanelOnesParseResult | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const bound = Boolean((currentOnes ?? "").trim());
  const changed = text.trim() !== (currentOnes ?? "").trim();

  /** 打开默认走 hub ONES 缓存；点「刷新」才回源 ONES（与网页版同口径）。失败降级为纯手粘。 */
  const loadRecs = (refresh: boolean) => {
    if (refresh) setRefreshing(true);
    else setRecsError(null);
    void agentClient
      .onesTasks(reqId, refresh)
      .then((res) => {
        if (!aliveRef.current) return;
        setRecs(res.recommendations);
        setCacheHit(res.cacheHit);
        setCachedAt(res.cachedAt);
        setRefreshing(false);
      })
      .catch((err) => {
        if (!aliveRef.current) return;
        setRecs(null);
        setRecsError(err instanceof Error ? err.message : String(err));
        setRefreshing(false);
      });
  };
  useEffect(() => {
    loadRecs(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reqId]);

  const parse = () => {
    const value = text.trim();
    if (!value || parsing) return;
    setParsing(true);
    setParseError(null);
    setActionError(null);
    void agentClient
      .onesParse(reqId, value)
      .then((res) => {
        if (!aliveRef.current) return;
        setParsed(res);
        setParsing(false);
      })
      .catch((err) => {
        if (!aliveRef.current) return;
        setParsed(null);
        setParseError(err instanceof Error ? err.message : String(err));
        setParsing(false);
      });
  };

  const save = (ones: string, kind: "bind" | "unbind") => {
    if (saving) return;
    setSaving(true);
    setActionError(null);
    void agentClient
      .setRequirementOnes(reqId, ones)
      .then((res) => {
        if (!aliveRef.current) return;
        setSaving(false);
        if (!res.ok) {
          setActionError(res.error ?? "写入失败");
          return;
        }
        const label = res.ref?.label ?? "";
        useAgentStore
          .getState()
          .pushNotice(
            kind === "unbind" || !res.ones.trim()
              ? `${reqId} 已解绑 ONES`
              : `${reqId} ONES 已绑定${label ? `：${label}` : ""}`,
          );
        onSaved();
        onClose();
      })
      .catch((err) => {
        if (!aliveRef.current) return;
        setSaving(false);
        setActionError(err instanceof Error ? err.message : String(err));
      });
  };

  const cacheLabel =
    cacheHit && cachedAt > 0 ? `（缓存于 ${Math.max(0, Math.round((Date.now() - cachedAt) / 60000))} 分钟前）` : "";

  return (
    <div
      data-role="ones-bind-dialog"
      data-open="true"
      className={cn("absolute inset-0 grid place-items-center bg-black/25 backdrop-blur-[1px]", zClass)}
      onClick={onClose}
    >
      <div
        className="flex max-h-[82%] w-[min(560px,92%)] flex-col gap-1.5 overflow-auto scroll-thin rounded-xl border border-border-subtle bg-surface-raised p-3 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部：编号 + 标题（与 ReqBranchCard 同款） */}
        <div className="flex items-baseline gap-2">
          <span className="shrink-0 font-mono text-[12.5px] font-medium text-accent">{reqId}</span>
          <span className="min-w-0 flex-1 truncate text-[11px] text-ink-muted" title={title}>
            {title || "(无标题)"}
          </span>
        </div>
        <div className="text-[10.5px] leading-4 text-ink-muted/70">
          {bound ? (
            <span>
              当前绑定：<span className="font-mono text-ink">{currentLabel || "已绑定"}</span>
              ；重新粘贴可换绑，「解绑」清掉关联。
            </span>
          ) : (
            <span>从 ONES 复制整段任务文本（编号 + 标题 + 链接）粘贴，或点下方候选填入。</span>
          )}
        </div>

        {/* 候选推荐：加载 / 失败降级 / 就绪列表 */}
        {recs === null && !recsError && (
          <div className="flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-2 py-1.5 text-[10.5px] text-ink-muted">
            <Loader2 size={11} className="animate-spin" /> 正在从 ONES 获取候选任务（Chrome 登录态）…
          </div>
        )}
        {recsError && (
          <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[10.5px] text-amber-300">
            推荐获取失败：{recsError}（可直接粘贴编号或链接）
            <button
              type="button"
              onClick={() => loadRecs(false)}
              className="ml-1 underline transition hover:text-amber-200"
            >
              重试
            </button>
          </div>
        )}
        {recs && recs.length > 0 && (
          <div className="min-h-0">
            <div className="mb-1 flex items-center justify-between">
              <span className="text-[10px] text-ink-muted/60">可能关联的任务（按匹配度，点击填入）{cacheLabel}</span>
              <button
                type="button"
                data-role="ones-rec-refresh"
                onClick={() => loadRecs(true)}
                disabled={refreshing}
                title="无视缓存，重新从 ONES 拉取最新任务列表"
                className="flex shrink-0 items-center gap-1 rounded border border-border-subtle px-1.5 py-0.5 text-[10px] text-ink-muted transition hover:bg-surface-sunken hover:text-ink disabled:opacity-40"
              >
                {refreshing ? <Loader2 size={10} className="animate-spin" /> : <RefreshCw size={10} />}
                刷新 ONES
              </button>
            </div>
            <div data-role="ones-rec-list" className="flex max-h-40 flex-col gap-1 overflow-auto scroll-thin pr-0.5">
              {recs.map((r) => (
                <button
                  key={r.displayId}
                  type="button"
                  data-role="ones-rec-item"
                  data-display-id={r.displayId}
                  onClick={() => {
                    setText(r.refText);
                    setParsed(null);
                    setParseError(null);
                    setActionError(null);
                  }}
                  title={r.refText}
                  className="flex flex-col items-start gap-0.5 rounded-md border border-border-subtle bg-surface px-2 py-1 text-left transition hover:border-accent/40 hover:bg-surface-sunken"
                >
                  <span className="flex w-full items-center gap-1.5">
                    <code className="shrink-0 font-mono text-[11px] text-accent">{r.displayId}</code>
                    <span className="min-w-0 flex-1 truncate text-[11px] text-ink" title={r.name}>
                      {r.name}
                    </span>
                  </span>
                  <span className="text-[9.5px] leading-3 text-ink-muted/60">
                    {r.sources.join("/")} · 匹配 {Math.round(r.score * 100)}%
                    {r.displayIdBoost ? " · 编号已引用" : ""}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
        {recs && recs.length === 0 && (
          <div className="rounded-md border border-border-subtle bg-surface px-2 py-1 text-[10.5px] text-ink-muted/70">
            未找到匹配的 ONES 候选任务，可直接粘贴编号或链接。
          </div>
        )}

        {/* 输入区 + 解析预览 */}
        <textarea
          data-role="ones-input"
          rows={3}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setParsed(null);
            setParseError(null);
            setActionError(null);
          }}
          placeholder={"JTYC-1348467 订单分析支持按通道、区域汇波\nhttps://ones.jtexpress.com/project/#/team/xxxx/issue/JTYC-1348467"}
          className="min-h-0 resize-y rounded-md border border-border-subtle bg-surface px-2 py-1.5 font-mono text-[11px] leading-4 text-ink placeholder:text-ink-muted/40 focus:border-accent/50 focus:outline-none"
        />
        {parsed?.ref && (
          <div data-role="ones-parsed" className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[10.5px] leading-4 text-emerald-300">
            已识别：编号 <code className="font-mono">{parsed.ref.label}</code>
            {parsed.ref.title ? (
              <span className="ml-1 text-emerald-200/80" title={parsed.ref.title}>
                {parsed.ref.title}
              </span>
            ) : null}
          </div>
        )}
        {parseError && (
          <div className="rounded-md border border-danger/30 bg-danger/5 px-2 py-1 text-[10.5px] leading-4 text-danger">
            {parseError}
          </div>
        )}
        {actionError && (
          <div data-role="ones-action-error" className="rounded-md border border-danger/30 bg-danger/5 px-2 py-1 text-[10.5px] leading-4 text-danger">
            {actionError}
          </div>
        )}

        {/* 动作区：解析预览 / 保存 / 解绑 */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-role="ones-parse"
            onClick={parse}
            disabled={!text.trim() || parsing}
            title="解析粘贴文本，预览识别出的编号/标题"
            className="rounded-md border border-border-subtle px-2 py-1 text-[11px] text-ink-muted transition hover:bg-surface-sunken hover:text-ink disabled:opacity-40"
          >
            {parsing ? "解析中…" : "解析预览"}
          </button>
          <span className="flex-1" />
          {bound && (
            <button
              type="button"
              data-role="ones-unbind"
              onClick={() => save("", "unbind")}
              disabled={saving}
              title="清掉这条需求的 ONES 关联（meta.md ones: 置空）"
              className="rounded-md border border-danger/30 px-2 py-1 text-[11px] text-danger transition hover:bg-danger/10 disabled:opacity-40"
            >
              解绑
            </button>
          )}
          <button
            type="button"
            data-role="ones-save"
            onClick={() => save(text.trim(), "bind")}
            disabled={saving || !changed || !text.trim()}
            title={changed ? "保存绑定（可先解析预览确认识别结果）" : "内容未变化"}
            className="rounded-md border border-accent/40 bg-accent/10 px-2.5 py-1 text-[11px] text-accent transition hover:bg-accent/20 disabled:opacity-40"
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
        <div className="text-[9.5px] text-ink-muted/50">点空白处关闭；保存成功后需求栏底部 ONES 行立即刷新。</div>
      </div>
    </div>
  );
}
