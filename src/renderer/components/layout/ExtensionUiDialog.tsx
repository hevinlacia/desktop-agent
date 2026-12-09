import { useState } from "react";
import { useAgentStore } from "@/stores/useAgentStore";
import { cn } from "@/lib/utils";
import { buildAskBatchChoice } from "@shared/ask-batch";
import type { AskBatchQuestion } from "@shared/ask-batch";

/**
 * 扩展 UI 对话框（权限确认、/panel-req-list 级联选择等）。
 * pi 在 RPC 模式下的 `confirm`/`select`/`input`/`editor` 会阻塞等待响应，
 * 所以这里必须给"取消"出口，否则 agent 会一直挂着。
 *
 * 布局约束（REQ-338）：
 * - 选项列表必须有滚动上限，标题与页脚固定在滚动区外（小窗口下也不溢出）。
 *   对话窗 720px，/panel-req-list 一页 32 个选项约 1200px，没有滚动时翻页项
 *   和取消按钮会被裁出窗口，表现为"选中途中卡死"。
 * - select 只能靠点选项作答：页脚不放"确定"（旧实现会用空文本作答，
 *   扩展侧拿到 "" 后静默退出）。
 */
export function ExtensionUiDialog() {
  const request = useAgentStore((s) => s.extensionUi);
  const deferredId = useAgentStore((s) => s.uiDeferredId);
  const respond = useAgentStore((s) => s.respondUi);
  const dismiss = useAgentStore((s) => s.dismissUi);
  // 「稍后回答」（REQ-422）：收起来但不作答 —— agent 继续等，用户可以先干别的活。
  if (request && request.kind !== "notify" && deferredId === request.id) return <DeferredBadge />;
  // 批量提问（DSK-REQ-495）：上下两段分页弹窗（上背景 / 下逐题作答整包提交），收起同走 defer。
  if (request && request.kind === "batch") {
    return (
      <BatchDialogCard key={request.id} request={request} respond={respond} dismiss={dismiss} />
    );
  }
  // key 跟着请求 id 走：换对话框时重置输入与过滤状态。
  return (
    <DialogCard key={request?.id ?? "none"} request={request} respond={respond} dismiss={dismiss} />
  );
}

/**
 * 被「稍后回答」收起后的浮条（REQ-422）。
 *
 * 位置在对话区底部，不遮挡内容：用户能继续看代码、打字、切会话；点一下回到对话框。
 * 宿主侧问题还在等（promise 未结算），所以这里必须显眼但克制。
 */
function DeferredBadge() {
  const request = useAgentStore((s) => s.extensionUi);
  const reveal = useAgentStore((s) => s.revealUi);
  if (!request || request.kind === "notify") return null;
  const title = "title" in request && request.title ? request.title : "有一个问题待回答";
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-2 z-30 flex justify-center px-3">
      <button
        type="button"
        data-role="ui-deferred"
        onClick={reveal}
        title={title}
        className="pointer-events-auto flex max-w-full items-center gap-1.5 rounded-full border border-sky-500/40 bg-sky-500/10 px-2.5 py-1 text-[11px] text-sky-300 shadow-lg backdrop-blur transition hover:bg-sky-500/20"
      >
        <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-sky-400" />
        <span className="min-w-0 truncate">待回答：{title}</span>
        <span className="shrink-0 text-sky-200/70">打开</span>
      </button>
    </div>
  );
}


/**
 * 批量提问弹窗（DSK-REQ-495）：上下两段。
 * 上段 = 背景/决策材料（纯文本保留换行，可滚动；未提供则整段隐藏）。
 * 下段 = 问题 pager「‹ i/N ›」逐题作答（点选项或自定义输入），底部整包提交。
 * 「稍后回答」复用 REQ-422 defer：收起成浮条，agent 挂等；已答内容跨收起保留
 * （模块级缓存按 dialogId 记，会话生命周期内有效）。
 */
const batchAnswerCache = new Map<string, string[]>();

function BatchDialogCard({
  request,
  respond,
  dismiss,
}: {
  request: Extract<
    ReturnType<typeof useAgentStore.getState>["extensionUi"],
    { kind: "batch" }
  >;
  respond: ReturnType<typeof useAgentStore.getState>["respondUi"];
  dismiss: ReturnType<typeof useAgentStore.getState>["dismissUi"];
}) {
  const deferUi = useAgentStore((s) => s.deferUi);
  const questions: AskBatchQuestion[] = request.questions;
  const [index, setIndex] = useState(0);
  const [customDraft, setCustomDraft] = useState("");
  const [answers, setAnswers] = useState<string[]>(() => {
    const cached = batchAnswerCache.get(request.id);
    if (cached && cached.length === questions.length) return cached;
    return questions.map(() => "");
  });

  const setAnswer = (i: number, value: string) => {
    setAnswers((prev) => {
      const next = [...prev];
      next[i] = value;
      batchAnswerCache.set(request.id, next);
      return next;
    });
  };

  const answeredCount = answers.filter((a) => a.trim()).length;
  const allAnswered = answeredCount === questions.length;
  const q = questions[index] as AskBatchQuestion | undefined;
  const answer = answers[index] ?? "";
  if (!q) return null;
  const answered = (i: number) => Boolean(answers[i]?.trim());

  const submit = () => {
    if (!allAnswered) return;
    void respond(true, buildAskBatchChoice(questions, answers));
    batchAnswerCache.delete(request.id);
  };

  return (
    <div
      data-role="ui-dialog"
      data-kind="batch"
      className="absolute inset-0 z-40 grid place-items-center bg-black/10 backdrop-blur-[1px]"
    >
      <div className="flex max-h-[92%] w-[min(560px,92%)] flex-col rounded-xl border border-border-subtle bg-surface-raised p-3.5 shadow-2xl">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[13px] font-medium text-ink">{request.title}</div>
          {questions.length > 1 && (
            <div className="flex shrink-0 items-center gap-1 text-[11px] text-ink-muted">
              <button
                type="button"
                data-role="ui-batch-prev"
                disabled={index === 0}
                onClick={() => {
                  setIndex((i) => Math.max(0, i - 1));
                  setCustomDraft("");
                }}
                className="rounded border border-border-subtle px-1.5 py-0.5 transition hover:bg-surface-sunken disabled:opacity-40"
                title="上一题"
              >
                ‹
              </button>
              <span className="tabular-nums" data-role="ui-batch-pager">
                {index + 1}/{questions.length}
              </span>
              <button
                type="button"
                data-role="ui-batch-next"
                disabled={index === questions.length - 1}
                onClick={() => {
                  setIndex((i) => Math.min(questions.length - 1, i + 1));
                  setCustomDraft("");
                }}
                className="rounded border border-border-subtle px-1.5 py-0.5 transition hover:bg-surface-sunken disabled:opacity-40"
                title="下一题"
              >
                ›
              </button>
            </div>
          )}
        </div>

        {/* 上段：背景（决策材料） */}
        {request.background && (
          <div
            data-role="ui-batch-background"
            className="selectable mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border-subtle bg-surface px-2.5 py-2 text-[12px] leading-relaxed text-ink-muted"
          >
            {request.background}
          </div>
        )}

        {/* 下段：当前题 */}
        <div className="mt-2 min-h-0 flex-1 overflow-y-auto">
          {questions.length > 1 && (
            <div className="mb-1.5 flex items-center gap-1">
              {questions.map((_, i) => (
                <button
                  key={i}
                  type="button"
                  title={`第 ${i + 1} 题${answered(i) ? "（已答）" : ""}`}
                  onClick={() => {
                    setIndex(i);
                    setCustomDraft("");
                  }}
                  className={cn(
                    "size-1.5 rounded-full transition",
                    i === index
                      ? "bg-accent"
                      : answered(i)
                        ? "bg-emerald-400/80"
                        : "bg-ink-muted/30 hover:bg-ink-muted/60",
                  )}
                />
              ))}
            </div>
          )}
          <div className="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-ink">
            {answered(index) && <span className="mr-1 text-emerald-400">✓</span>}
            {q.question}
          </div>
          <div className="mt-2 space-y-1">
            {q.options.map((opt) => (
              <button
                key={opt}
                type="button"
                data-role="ui-batch-option"
                onClick={() => setAnswer(index, opt)}
                className={cn(
                  "w-full rounded-md border px-2.5 py-1.5 text-left text-[12px] transition",
                  answer === opt
                    ? "border-accent/70 bg-accent-soft/70"
                    : "border-border-subtle hover:border-accent/50 hover:bg-accent-soft/60",
                )}
              >
                {opt}
              </button>
            ))}
            {q.allowCustom !== false && (
              <div className="mt-1.5 flex items-center gap-1.5">
                <input
                  data-role="ui-batch-custom"
                  value={answer && !q.options.includes(answer) ? answer : customDraft}
                  onChange={(e) => {
                    setCustomDraft(e.target.value);
                    setAnswer(index, e.target.value);
                  }}
                  placeholder="也可以直接打字作答"
                  className="selectable min-w-0 flex-1 rounded-md border border-border-subtle bg-surface px-2 py-1 text-[12px] outline-none focus:border-accent/60"
                />
              </div>
            )}
          </div>
        </div>

        <div className="mt-3 flex items-center justify-end gap-1.5">
          <span className="mr-auto text-[11px] text-ink-muted/70" data-role="ui-batch-progress">
            已答 {answeredCount}/{questions.length}
          </span>
          <button
            type="button"
            data-role="ui-defer"
            title="先收起，问题仍然挂着；可以 fork 会话查证资料，回来再作答（已答内容保留）"
            onClick={deferUi}
            className="rounded-md border border-border-subtle px-2.5 py-1 text-[11.5px] text-ink-muted transition hover:bg-surface-sunken"
          >
            收起稍后答
          </button>
          <button
            type="button"
            data-role="ui-cancel"
            onClick={dismiss}
            className="rounded-md border border-border-subtle px-2.5 py-1 text-[11.5px] text-ink-muted transition hover:bg-surface-sunken"
          >
            取消
          </button>
          <button
            type="button"
            data-role="ui-batch-submit"
            disabled={!allAnswered || answeredCount === 0}
            title={allAnswered ? "提交全部回答" : `还有 ${questions.length - answeredCount} 题未答`}
            onClick={submit}
            className="rounded-md bg-accent px-2.5 py-1 text-[11.5px] text-white transition hover:opacity-90 disabled:opacity-40"
          >
            全部提交
          </button>
        </div>
      </div>
    </div>
  );
}


function DialogCard({
  request,
  respond,
  dismiss,
}: {
  request: ReturnType<typeof useAgentStore.getState>["extensionUi"];
  respond: ReturnType<typeof useAgentStore.getState>["respondUi"];
  dismiss: ReturnType<typeof useAgentStore.getState>["dismissUi"];
}) {
  const deferUi = useAgentStore((s) => s.deferUi);
  const [text, setText] = useState("");
  const [filter, setFilter] = useState("");

  if (!request || request.kind === "notify") return null;

  const options = request.kind === "select" ? request.options : [];
  // 长列表给一个本地过滤框（纯前端过滤，0 依赖）：/panel-req-list 一页 30 条时直接敲 ID 收敛。
  const showFilter = options.length > 8;
  const needle = filter.trim().toLowerCase();
  const visible =
    showFilter && needle ? options.filter((opt) => opt.toLowerCase().includes(needle)) : options;

  return (
    <div
      data-role="ui-dialog"
      data-kind={request.kind}
      // REQ-422：遮罩只在**对话列**内（组件挂在对话列里），侧栏与标题栏保持可点 ——
      // 用户可以先切到别的会话干活，问题留着，回来再答。淡一点的底色避免看起来像整窗锁死。
      className="absolute inset-0 z-40 grid place-items-center bg-black/10 backdrop-blur-[1px]"
    >
      <div className="flex w-[min(420px,88%)] flex-col rounded-xl border border-border-subtle bg-surface-raised p-3.5 shadow-2xl">
        <div className="text-[13px] font-medium text-ink">
          {"title" in request ? request.title : "确认"}
        </div>

        {request.kind === "confirm" && (
          <div className="selectable mt-1.5 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-ink-muted">
            {request.message}
          </div>
        )}

        {request.kind === "select" && (
          <>
            {showFilter && (
              <input
                autoFocus
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="输入关键词过滤（支持 ID 片段）"
                className="mt-2 w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-[12px] outline-none focus:border-accent/60"
              />
            )}
            <div
              className="mt-2 space-y-1 overflow-y-auto"
              // 视口高 - 卡片其余部分（标题/过滤框/页脚/内边距约 180px），最低 140px 保证可滚动。
              style={{ maxHeight: "max(140px, calc(100vh - 180px))" }}
            >
              {visible.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  data-role="ui-option"
                  onClick={() => void respond(true, opt)}
                  className="w-full shrink-0 rounded-md border border-border-subtle px-2.5 py-1.5 text-left text-[12px] transition hover:border-accent/50 hover:bg-accent-soft/60"
                >
                  {opt}
                </button>
              ))}
              {visible.length === 0 && (
                <div className="px-2.5 py-2 text-[12px] text-ink-muted">没有匹配的选项</div>
              )}
            </div>
            {/* 自定义回答（REQ-412）：宿主已把扩展的「其他/自定义」项摘出来放在 customLabel，
                这里用内联输入框承接，和选项一样一步作答；空着等于没选，不会误答空串。 */}
            {request.customLabel && (
              <div className="mt-2 flex items-center gap-1.5">
                <input
                  data-role="ui-custom"
                  autoFocus={!showFilter}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                    const answer = text.trim();
                    if (answer) void respond(true, answer);
                  }}
                  placeholder="也可以直接打字作答（回车提交）"
                  title={request.customLabel}
                  className="selectable min-w-0 flex-1 rounded-md border border-border-subtle bg-surface px-2 py-1 text-[12px] outline-none focus:border-accent/60"
                />
                <button
                  type="button"
                  data-role="ui-custom-send"
                  disabled={!text.trim()}
                  onClick={() => void respond(true, text.trim())}
                  className="shrink-0 rounded-md bg-accent px-2.5 py-1 text-[11.5px] text-white transition hover:opacity-90 disabled:opacity-40"
                >
                  提交
                </button>
              </div>
            )}
          </>
        )}

        {(request.kind === "input" || request.kind === "editor") && (
          <textarea
            autoFocus
            data-role="ui-input"
            value={request.kind === "editor" && !text ? (request.prefill ?? "") : text}
            onChange={(e) => setText(e.target.value)}
            placeholder={`${request.kind === "input" ? (request.placeholder ?? "") : ""}`}
            rows={request.kind === "editor" ? 8 : 2}
            className="selectable mt-2 w-full resize-none rounded-md border border-border-subtle bg-surface px-2 py-1.5 text-[12px] leading-relaxed outline-none focus:border-accent/60"
          />
        )}

        <div className="mt-3 flex items-center justify-end gap-1.5">
          {request.kind !== "select" || options.length > 0 ? (
            <button
              type="button"
              data-role="ui-defer"
              title="先收起，问题仍然挂着；可以切到别的会话干活，回来再回答"
              onClick={deferUi}
              className="mr-auto rounded-md border border-border-subtle px-2.5 py-1 text-[11.5px] text-ink-muted transition hover:bg-surface-sunken"
            >
              稍后回答
            </button>
          ) : null}
          <button
            type="button"
            data-role="ui-cancel"
            onClick={dismiss}
            className="rounded-md border border-border-subtle px-2.5 py-1 text-[11.5px] text-ink-muted transition hover:bg-surface-sunken"
          >
            取消
          </button>
          {(request.kind === "input" || request.kind === "editor") && (
            <button
              type="button"
              onClick={() => void respond(true, text)}
              className={cn(
                "rounded-md bg-accent px-2.5 py-1 text-[11.5px] text-white transition hover:opacity-90",
              )}
            >
              确定
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
