import { describe, expect, it } from "vitest";
import {
  ASK_BATCH_ITEM,
  ASK_BATCH_MARKER,
  askBatchAnswersProblem,
  askBatchTitle,
  buildAskBatchChoice,
  parseAskBatch,
} from "../shared/ask-batch";

const QUESTIONS = [
  { question: "选择发布方案", options: ["方案A：成本低", "方案B：成本高"], allowCustom: true },
  { question: "发布窗口", options: ["今天发", "明天发"] },
];

describe("parseAskBatch（DSK-REQ-495）", () => {
  it("marker JSON 解包：派生标题 + 背景 + 归一化 questions", () => {
    const title = ASK_BATCH_MARKER + JSON.stringify({ background: " 材料 ", questions: QUESTIONS });
    const parsed = parseAskBatch(title);
    expect(parsed).not.toBeNull();
    expect(parsed!.title).toContain("批量提问（2 题）");
    expect(parsed!.background).toBe("材料");
    expect(parsed!.questions[0]!).toMatchObject({ question: "选择发布方案", allowCustom: true });
    expect(parsed!.questions[1]!.allowCustom).toBeUndefined();
  });

  it("非批量 / 坏 JSON / 空 questions 都返回 null（回落普通 select）", () => {
    expect(parseAskBatch("普通提问")).toBeNull();
    expect(parseAskBatch(ASK_BATCH_MARKER + "{broken")).toBeNull();
    expect(parseAskBatch(ASK_BATCH_MARKER + JSON.stringify({ questions: [] }))).toBeNull();
    expect(parseAskBatch(ASK_BATCH_MARKER + JSON.stringify({ questions: [{ question: "  ", options: ["x"] }] }))).toBeNull();
  });
});

describe("askBatchAnswersProblem（DSK-REQ-495 审批队列代答校验）", () => {
  it("整包合法答案放行", () => {
    const choice = buildAskBatchChoice(QUESTIONS, ["方案A：成本低", "今天发"]);
    expect(askBatchAnswersProblem(choice, QUESTIONS)).toBeNull();
  });

  it("非 JSON / 题数不符 / 漏答 / 题序不匹配都拦下", () => {
    expect(askBatchAnswersProblem("自由文本", QUESTIONS)).toContain("JSON");
    expect(askBatchAnswersProblem(buildAskBatchChoice(QUESTIONS, ["方案A：成本低", ""]), QUESTIONS)).toContain("还没有回答");
    expect(askBatchAnswersProblem(buildAskBatchChoice([QUESTIONS[0]!], ["方案A：成本低"]), QUESTIONS)).toContain("收到 1 题");
    const mismatched = JSON.stringify({ answers: [{ question: "错位题", answer: "x" }, { question: QUESTIONS[1]!.question, answer: "今天发" }] });
    expect(askBatchAnswersProblem(mismatched, QUESTIONS)).toContain("不匹配");
  });
});

describe("askBatchTitle / buildAskBatchChoice", () => {
  it("标题带题数与首题预览", () => {
    expect(askBatchTitle(QUESTIONS)).toBe("批量提问（2 题）：选择发布方案");
  });
  it("choice 逐题携带问题原文与答案", () => {
    const parsed = JSON.parse(buildAskBatchChoice(QUESTIONS, ["方案B：成本高", "明天发"])) as {
      answers: Array<{ question: string; answer: string }>;
    };
    expect(parsed.answers).toEqual([
      { question: "选择发布方案", answer: "方案B：成本高" },
      { question: "发布窗口", answer: "明天发" },
    ]);
    expect(ASK_BATCH_ITEM).toBe("__batch_form__");
  });
});
