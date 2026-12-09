/**
 * 批量提问协议（DSK-REQ-495）：ask_user 扩展与桌面宿主之间的 marker 约定。
 *
 * 为什么是 marker 而不是新 frame：pi SDK 的 rpc 模式 UI 只有 select/confirm/input/editor
 * 四种（ctx.ui.custom 是 TUI-only），扩展侧能带出宿主的通道就只有 ui.select 的
 * title + options。于是约定：select 的 title 以 `__ASK_BATCH__:{json}` 开头时，
 * 它不是普通提问，而是「批量提问表单」——宿主解包渲染分页弹窗，把整包答案
 * （JSON 字符串）当作「选中的那一项」回给扩展。
 *
 * 扩展（hub store `extension:ask-user`）与宿主（本文件）各持一份同值常量，
 * 改动必须两侧同步（注释互指）。
 */

/** select.title 的批量标记前缀；后跟 JSON：{background?, questions:[{question,options,allowCustom?,allowSkip?}]}。 */
export const ASK_BATCH_MARKER = "__ASK_BATCH__:";

/** 弹窗里那个「占位选项」：宿主不渲染 select 选项，整包答案走 select.value 语义回传。 */
export const ASK_BATCH_ITEM = "__batch_form__";

export interface AskBatchQuestion {
  question: string;
  options: string[];
  allowCustom?: boolean;
  allowSkip?: boolean;
}

export interface AskBatchPayload {
  /** 决策材料（弹窗上段展示；纯文本，保留换行）。 */
  background?: string;
  questions: AskBatchQuestion[];
}

/** 弹窗整包提交的答案形状（choice = JSON.stringify 后的它）。 */
export interface AskBatchAnswers {
  answers: Array<{ question: string; answer: string }>;
}

/** 批量弹窗标题：`批量提问（N 题）：首题预览`（审批队列/稍后浮条都用它）。 */
export function askBatchTitle(questions: AskBatchQuestion[]): string {
  const first = (questions[0]?.question ?? "").replace(/\s+/g, " ").trim();
  const preview = first.length > 60 ? `${first.slice(0, 60)}…` : first;
  return `批量提问（${questions.length} 题）${preview ? `：${preview}` : ""}`;
}

/**
 * 解包 select.title 的批量 payload；不是批量 / JSON 坏 / questions 非法时返回 null
 * （调用方回落普通 select，绝不因 payload 问题炸掉提问链路）。
 */
export function parseAskBatch(title: string): {
  title: string;
  background?: string;
  questions: AskBatchQuestion[];
} | null {
  if (!title.startsWith(ASK_BATCH_MARKER)) return null;
  try {
    const payload = JSON.parse(title.slice(ASK_BATCH_MARKER.length)) as AskBatchPayload;
    const questions = Array.isArray(payload?.questions) ? payload.questions : [];
    const normalized: AskBatchQuestion[] = [];
    for (const raw of questions) {
      const question = String(raw?.question ?? "").trim();
      if (!question) continue;
      normalized.push({
        question,
        options: Array.isArray(raw?.options) ? raw.options.map((o) => String(o ?? "").trim()).filter(Boolean) : [],
        ...(raw?.allowCustom !== undefined ? { allowCustom: raw.allowCustom === true } : {}),
        ...(raw?.allowSkip !== undefined ? { allowSkip: raw.allowSkip === true } : {}),
      });
    }
    if (normalized.length === 0) return null;
    const background = String(payload?.background ?? "").trim();
    return {
      title: askBatchTitle(normalized),
      ...(background ? { background } : {}),
      questions: normalized,
    };
  } catch {
    return null;
  }
}

/** 校验整包答案（审批队列代答的合法性关）：JSON 合形 + 逐题有非空回答 + 题数对得上。 */
export function askBatchAnswersProblem(choice: string, questions: AskBatchQuestion[]): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(choice);
  } catch {
    return "批量提问的答案必须是 {answers:[{question,answer}]} JSON（请在弹窗中作答）";
  }
  const answers = (parsed as AskBatchAnswers | null)?.answers;
  if (!Array.isArray(answers)) {
    return "批量提问的答案必须是 {answers:[{question,answer}]} JSON（请在弹窗中作答）";
  }
  if (answers.length !== questions.length) {
    return `需要回答全部 ${questions.length} 题（收到 ${answers.length} 题）`;
  }
  for (let i = 0; i < answers.length; i++) {
    const a = answers[i] as { question?: unknown; answer?: unknown } | null;
    const q = questions[i] as AskBatchQuestion | undefined;
    if (!a || typeof a !== "object") return `第 ${i + 1} 题答案缺失`;
    if (!q) return `第 ${i + 1} 题超出问题清单`;
    if (String(a.question ?? "").trim() !== q.question.trim()) {
      return `第 ${i + 1} 题答案与问题不匹配（期望：${q.question.slice(0, 40)}）`;
    }
    if (!String(a.answer ?? "").trim()) return `第 ${i + 1} 题还没有回答`;
  }
  return null;
}

/** 弹窗整包答案 → JSON 字符串（渲染层提交用）。 */
export function buildAskBatchChoice(
  questions: AskBatchQuestion[],
  answers: string[],
): string {
  return JSON.stringify({
    answers: questions.map((q, i) => ({ question: q.question, answer: answers[i] ?? "" })),
  });
}
