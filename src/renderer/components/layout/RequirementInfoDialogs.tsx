import { useEffect, useState } from "react";
import { AlertTriangle, ClipboardList, Loader2, Package, RefreshCw } from "lucide-react";
import { agentClient } from "@/services/agentClient";
import { Markdown } from "@/components/chat/Markdown";
import { formatBytes } from "@/lib/utils";
import type { PanelReleaseAttachment } from "@shared/protocol";

/**
 * 需求「代码审查结果」与「上线注意事项」视图（REQ-371）。
 *
 * 与 DiffDialog 同款容器（REQ-366：覆盖主对话区，侧栏入口 toggle 进出）。
 * 数据全部来自 Panel：审查 = code-review 快照 + annotations 备注 + code-review-ai.md 正文；
 * 上线 = release-check.md 正文 + attachments 附件清单。多数需求尚未审查/无注意事项，
 * 空态是常态而非异常。
 */

function Shell({
  label,
  reqId,
  title,
  onClose,
  loading,
  error,
  onRefresh,
  children,
}: {
  label: string;
  reqId: string;
  title: string;
  onClose: () => void;
  loading: boolean;
  error: string | null;
  onRefresh?: () => void;
  children: React.ReactNode;
}) {
  return (
    <div data-modal-open className="absolute inset-0 z-50 flex flex-col bg-surface-raised/98 backdrop-blur-sm">
      <div className="flex items-center gap-2 border-b border-border-subtle px-2.5 py-1.5">
        <span className="shrink-0 text-[11.5px] font-medium">{label}</span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-ink-muted">
          {reqId} · {title}
        </span>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="flex shrink-0 items-center gap-1 rounded border border-border-subtle px-1.5 py-0.5 text-[10.5px] text-ink-muted transition hover:bg-surface-sunken hover:text-ink disabled:opacity-40"
          >
            {loading ? <Loader2 size={10} className="animate-spin" /> : <RefreshCw size={10} />}
            刷新
          </button>
        )}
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
          读取 Panel 数据…
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto scroll-thin bg-surface px-3 py-2">{children}</div>
      )}
    </div>
  );
}

function EmptyHint({ text, sub }: { text: string; sub?: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1.5 py-10 text-center text-[11.5px] text-ink-muted">
      <div>{text}</div>
      {sub && <div className="text-[10.5px] text-ink-muted/60">{sub}</div>}
    </div>
  );
}

interface ReviewData {
  review: unknown;
  annotations: unknown;
  reviewMd: string | null;
}

/** 结构化 annotations：Panel 的 annotations 形态为 { files?: [...], notes?: [...], reviewedCommit? }。 */
function annotationItems(annotations: unknown): { file?: string; title: string; detail?: string }[] {
  if (!annotations || typeof annotations !== "object") return [];
  const rec = annotations as Record<string, unknown>;
  const items: { file?: string; title: string; detail?: string }[] = [];
  const files = rec.files;
  if (Array.isArray(files)) {
    for (const f of files) {
      if (f && typeof f === "object") {
        const fr = f as Record<string, unknown>;
        const notes = Array.isArray(fr.notes) ? fr.notes : [];
        for (const n of notes) {
          if (n && typeof n === "object") {
            const nr = n as Record<string, unknown>;
            items.push({
              file: typeof fr.path === "string" ? fr.path : undefined,
              title: typeof nr.title === "string" ? nr.title : typeof nr.comment === "string" ? nr.comment : "审查备注",
              detail: typeof nr.detail === "string" ? nr.detail : undefined,
            });
          }
        }
      }
    }
  }
  const notes = rec.notes;
  if (Array.isArray(notes)) {
    for (const n of notes) {
      if (typeof n === "string") items.push({ title: n });
      else if (n && typeof n === "object") {
        const nr = n as Record<string, unknown>;
        items.push({
          title: typeof nr.title === "string" ? nr.title : typeof nr.comment === "string" ? nr.comment : "审查备注",
          detail: typeof nr.detail === "string" ? nr.detail : undefined,
        });
      }
    }
  }
  return items;
}

export function RequirementReviewDialog({
  reqId,
  title,
  onClose,
}: {
  reqId: string;
  title: string;
  onClose: () => void;
}) {
  const [data, setData] = useState<ReviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const bundle = await agentClient.requirementReview(reqId);
      if (!bundle.ok && bundle.error) setError(bundle.error);
      setData({ review: bundle.review, annotations: bundle.annotations, reviewMd: bundle.reviewMd });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // reqId 变化才重新拉。
  }, [reqId]);

  const items = annotationItems(data?.annotations);
  const hasAny = !!(data?.review || data?.reviewMd || items.length > 0);

  return (
    <Shell label="代码审查结果" reqId={reqId} title={title} onClose={onClose} loading={loading} error={error} onRefresh={() => void load()}>
      {!hasAny ? (
        <EmptyHint
          text="这个需求还没有代码审查结果"
          sub="在 Agent Panel 的审查门禁里跑完 AI 审查后，这里会展示审查结论与代码问题备注。"
        />
      ) : (
        <div className="flex flex-col gap-3 text-[12px]">
          {data?.review != null && (
            <div className="rounded-md border border-border-subtle bg-surface px-2.5 py-2">
              <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-ink-muted">
                <ClipboardList size={11} /> 审查快照
              </div>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[10.5px] leading-relaxed text-ink-muted">
                {typeof data.review === "string" ? data.review : JSON.stringify(data.review, null, 2)}
              </pre>
            </div>
          )}
          {items.length > 0 && (
            <div className="rounded-md border border-border-subtle bg-surface px-2.5 py-2">
              <div className="mb-1 text-[11px] font-medium text-ink-muted">代码问题备注（{items.length}）</div>
              <div className="flex flex-col gap-1.5">
                {items.map((it, i) => (
                  <div key={i} className="rounded border border-border-subtle px-2 py-1">
                    {it.file && <div className="font-mono text-[10px] text-ink-muted/70">{it.file}</div>}
                    <div className="text-[11.5px]">{it.title}</div>
                    {it.detail && <div className="mt-0.5 text-[10.5px] text-ink-muted">{it.detail}</div>}
                  </div>
                ))}
              </div>
            </div>
          )}
          {data?.reviewMd && (
            <div className="rounded-md border border-border-subtle bg-surface px-2.5 py-2">
              <div className="mb-1 text-[11px] font-medium text-ink-muted">审查正文（code-review-ai.md）</div>
              <div className="text-[11.5px]">
                <Markdown>{data.reviewMd}</Markdown>
              </div>
            </div>
          )}
        </div>
      )}
    </Shell>
  );
}

interface ReleaseData {
  releaseMd: string | null;
  attachments: PanelReleaseAttachment[];
}

/** 附件次行元信息：扩展名 · 大小 · 更新时间 · SQL 统计（缺失段自动跳过）。 */
function attachmentMetaLine(a: PanelReleaseAttachment): string {
  const parts: string[] = [];
  if (a.extension) parts.push(a.extension.toUpperCase());
  if (a.size != null) parts.push(formatBytes(a.size));
  if (a.mtime != null) {
    parts.push(
      new Date(a.mtime).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }),
    );
  }
  if (a.summary.length > 0) parts.push(a.summary.join(" / "));
  return parts.join(" · ");
}

export function RequirementReleaseDialog({
  reqId,
  title,
  onClose,
}: {
  reqId: string;
  title: string;
  onClose: () => void;
}) {
  const [data, setData] = useState<ReleaseData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const bundle = await agentClient.requirementRelease(reqId);
      if (!bundle.ok && bundle.error) setError(bundle.error);
      setData({ releaseMd: bundle.releaseMd, attachments: bundle.attachments });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [reqId]);

  const hasAny = !!(data?.releaseMd || (data?.attachments.length ?? 0) > 0);

  return (
    <Shell label="上线注意事项" reqId={reqId} title={title} onClose={onClose} loading={loading} error={error} onRefresh={() => void load()}>
      {!hasAny ? (
        <EmptyHint
          text="这个需求还没有登记上线注意事项"
          sub="上线前在需求目录写 release-check.md（或上传 attachments 附件）后，这里会展示。"
        />
      ) : (
        <div className="flex flex-col gap-3 text-[12px]">
          {(data?.attachments.length ?? 0) > 0 && (
            <div className="rounded-md border border-border-subtle bg-surface px-2.5 py-2">
              <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-ink-muted">
                <Package size={11} /> 上线资产附件（{data?.attachments.length}）
              </div>
              <div className="flex flex-col gap-1">
                {data?.attachments.map((a) => (
                  <div key={a.filename} className="rounded border border-border-subtle px-2 py-1.5" data-role="release-attachment">
                    <div className="font-mono text-[10.5px] text-ink">{a.filename}</div>
                    <div className="mt-0.5 text-[10px] text-ink-muted">{attachmentMetaLine(a) || "—"}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {data?.releaseMd && (
            <div className="rounded-md border border-border-subtle bg-surface px-2.5 py-2">
              <div className="mb-1 text-[11px] font-medium text-ink-muted">release-check.md</div>
              <div className="text-[11.5px]">
                <Markdown>{data.releaseMd}</Markdown>
              </div>
            </div>
          )}
        </div>
      )}
    </Shell>
  );
}
