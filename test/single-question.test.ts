import { describe, expect, test } from "bun:test"
import {
  buildExplainPrompt,
  clampQuestionIndex,
  ExplainCache,
  getSelectedQuestion,
  questionCacheKey,
  questionPositionText,
  questionSwitcherLabel,
  stepQuestionIndex,
  type FormLike,
} from "../src/core/index.js"
import * as gui from "../gui/core.js"

const multiForm: FormLike = {
  id: "frm_multi",
  sessionID: "ses_multi",
  title: "Questions",
  metadata: { kind: "question" },
  fields: [
    {
      key: "q0",
      type: "string",
      title: "Database",
      description: "Which database should we use?",
      custom: true,
      options: [
        { value: "pg", label: "PostgreSQL", description: "Relational" },
        { value: "sqlite", label: "SQLite", description: "Embedded" },
      ],
    },
    {
      key: "q1",
      type: "multiselect",
      title: "Deploy targets",
      description: "Where should the app be deployed?",
      options: [
        { value: "cloud", label: "Cloud" },
        { value: "self", label: "Self-hosted" },
      ],
    },
    {
      key: "q2",
      type: "string",
      description: "Any extra requirements for logging and observability across all services?",
    },
  ],
}

describe("question index clamping & stepping", () => {
  test("clamps into 0..count-1 and handles invalid input", () => {
    expect(clampQuestionIndex(0, 3)).toBe(0)
    expect(clampQuestionIndex(2, 3)).toBe(2)
    expect(clampQuestionIndex(3, 3)).toBe(2)
    expect(clampQuestionIndex(99, 3)).toBe(2)
    expect(clampQuestionIndex(-1, 3)).toBe(0)
    expect(clampQuestionIndex(1.9, 3)).toBe(1)
    expect(clampQuestionIndex(Number.NaN, 3)).toBe(0)
    expect(clampQuestionIndex(Number.POSITIVE_INFINITY, 3)).toBe(0)
    expect(clampQuestionIndex(1, 0)).toBe(0)
  })

  test("steps wrap around both ends", () => {
    expect(stepQuestionIndex(0, 1, 3)).toBe(1)
    expect(stepQuestionIndex(2, 1, 3)).toBe(0)
    expect(stepQuestionIndex(0, -1, 3)).toBe(2)
    expect(stepQuestionIndex(5, -1, 3)).toBe(1)
    expect(stepQuestionIndex(0, 1, 0)).toBe(0)
  })

  test("selected question and labels follow the clamped index", () => {
    expect(getSelectedQuestion(multiForm, 1)?.key).toBe("q1")
    expect(getSelectedQuestion(multiForm, 42)?.key).toBe("q2")
    expect(questionPositionText(1, 3)).toBe("2/3")
    expect(questionPositionText(-4, 3)).toBe("1/3")
    expect(questionSwitcherLabel(getSelectedQuestion(multiForm, 0))).toBe("Database")
    const long = questionSwitcherLabel(getSelectedQuestion(multiForm, 2), 12)
    expect(long.endsWith("…")).toBe(true)
    expect(long.length).toBeLessThanOrEqual(12)
  })
})

describe("single-question prompt", () => {
  test("explains only the selected question and forbids tools", () => {
    const p1 = buildExplainPrompt(multiForm, 1)
    expect(p1).toContain("Where should the app be deployed?")
    expect(p1).toContain("Cloud")
    expect(p1).toContain("Self-hosted")
    expect(p1).toContain("多选")
    expect(p1).not.toContain("Which database should we use?")
    expect(p1).not.toContain("PostgreSQL")
    expect(p1).not.toContain("logging and observability")
    expect(p1).toContain("第 2 题（共 3 题）")
    expect(p1).toContain("Explain ONLY question 2 of 3")
    expect(p1).toContain("不要解释、总结或提及表单中的其他问题")
    expect(p1).toContain("Do NOT call any tools")
    expect(p1).toContain("请勿调用任何工具")
  })

  test("out-of-range index is clamped", () => {
    expect(buildExplainPrompt(multiForm, 10)).toBe(buildExplainPrompt(multiForm, 2))
    expect(buildExplainPrompt(multiForm, -3)).toBe(buildExplainPrompt(multiForm, 0))
  })

  test("custom input hint only when the selected question allows it", () => {
    expect(buildExplainPrompt(multiForm, 0)).toContain("自定义输入")
    expect(buildExplainPrompt(multiForm, 1)).not.toContain("**自定义输入**")
  })
})

describe("per-question cache isolation", () => {
  test("cache keys differ per question and clamp the index", () => {
    const k0 = questionCacheKey(multiForm, 0)
    const k1 = questionCacheKey(multiForm, 1)
    const k2 = questionCacheKey(multiForm, 2)
    expect(new Set([k0, k1, k2]).size).toBe(3)
    expect(k0.startsWith("frm_multi:")).toBe(true)
    expect(questionCacheKey(multiForm, 7)).toBe(k2)
  })

  test("each question keeps its own state, retry and regenerate", () => {
    const cache = new ExplainCache()
    const k0 = questionCacheKey(multiForm, 0)
    const k1 = questionCacheKey(multiForm, 1)

    const a0 = cache.begin(k0)
    cache.resolve(k0, a0, "解释第一题")
    expect(cache.hasReady(k0)).toBe(true)
    expect(cache.get(k1).status).toBe("idle")

    const a1 = cache.begin(k1)
    cache.reject(k1, a1, "boom")
    expect(cache.get(k1).status).toBe("error")
    expect(cache.hasReady(k1)).toBe(false) // errors are not cached as results, retry works
    expect(cache.get(k0).text).toBe("解释第一题")

    // regenerate question 1 does not disturb question 0
    const a1b = cache.begin(k1)
    cache.resolve(k1, a1b, "解释第二题")
    expect(cache.get(k1).text).toBe("解释第二题")
    expect(cache.get(k0).text).toBe("解释第一题")
  })

  test("stale responses for one question are ignored", () => {
    const cache = new ExplainCache()
    const k = questionCacheKey(multiForm, 2)
    const first = cache.begin(k)
    const second = cache.begin(k)
    expect(cache.resolve(k, first, "stale")).toBe(false)
    expect(cache.resolve(k, second, "fresh")).toBe(true)
    expect(cache.get(k).text).toBe("fresh")
  })

  test("deleteForm removes every question of that form only", () => {
    const cache = new ExplainCache()
    const other: FormLike = { ...multiForm, id: "frm_other" }
    for (const i of [0, 1, 2]) {
      const k = questionCacheKey(multiForm, i)
      cache.resolve(k, cache.begin(k), "x")
    }
    const ko = questionCacheKey(other, 0)
    cache.resolve(ko, cache.begin(ko), "y")
    expect(cache.deleteForm("frm_multi")).toBe(true)
    expect(cache.keys().some((k) => k.startsWith("frm_multi:"))).toBe(false)
    expect(cache.hasReady(ko)).toBe(true)
  })
})

describe("src/core vs gui/core.ts parity for single-question helpers", () => {
  const gForm = multiForm as unknown as gui.GuiForm
  test("prompt, keys, clamping, labels match for every index", () => {
    for (const i of [-1, 0, 1, 2, 3, Number.NaN]) {
      expect(gui.buildExplainPrompt(gForm, i)).toBe(buildExplainPrompt(multiForm, i))
      expect(gui.questionCacheKey(gForm, i)).toBe(questionCacheKey(multiForm, i))
      expect(gui.clampQuestionIndex(i, 3)).toBe(clampQuestionIndex(i, 3))
      expect(gui.questionPositionText(i, 3)).toBe(questionPositionText(i, 3))
      expect(gui.questionSwitcherLabel(gui.getSelectedQuestion(gForm, i), 12)).toBe(
        questionSwitcherLabel(getSelectedQuestion(multiForm, i), 12),
      )
    }
    expect(gui.buildExplainPrompt(gForm, 1, "English")).toBe(buildExplainPrompt(multiForm, 1, { language: "English" }))
    for (const d of [-1, 1]) expect(gui.stepQuestionIndex(0, d, 3)).toBe(stepQuestionIndex(0, d, 3))
  })
})
