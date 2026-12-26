import { describe, expect, test } from "bun:test"
import {
  buildExplainPrompt,
  ExplainCache,
  extractGenerateText,
  extractQuestionForms,
  formatErrorMessage,
  isQuestionForm,
  normalizeQuestionForm,
  pickActiveQuestionForm,
  questionFormSignature,
  type FormLike,
} from "../src/core/index.js"

const sampleQuestionForm: FormLike = {
  id: "frm_01JXYZ",
  sessionID: "ses_123",
  title: "Questions",
  metadata: { kind: "question", tool: { messageID: "msg_1", id: "call_1" } },
  fields: [
    {
      key: "q0",
      type: "string",
      title: "Auth strategy",
      description: "Which authentication flow should we implement?",
      custom: true,
      options: [
        { value: "JWT", label: "JWT (Recommended)", description: "Stateless access & refresh tokens" },
        { value: "Session Cookie", label: "Session Cookie", description: "Server-side session store" },
      ],
    },
    {
      key: "q1",
      type: "multiselect",
      title: "Targets",
      description: "Which clients need to be supported?",
      custom: true,
      options: [
        { value: "Web", label: "Web" },
        { value: "CLI", label: "CLI" },
      ],
    },
  ],
}

const nonQuestionForm: FormLike = {
  id: "frm_01OTHER",
  sessionID: "ses_123",
  title: "MCP Elicitation",
  metadata: { kind: "elicitation" },
  fields: [{ key: "token", type: "string", title: "API Token" }],
}

describe("question form detection & normalization", () => {
  test("detects question forms by metadata.kind === 'question'", () => {
    expect(isQuestionForm(sampleQuestionForm)).toBe(true)
    expect(isQuestionForm(nonQuestionForm)).toBe(false)
    expect(isQuestionForm({ ...sampleQuestionForm, fields: [] })).toBe(false)
    expect(isQuestionForm(null)).toBe(false)
    expect(isQuestionForm(undefined)).toBe(false)
  })

  test("filters and picks the first active question form", () => {
    const mixed = [nonQuestionForm, sampleQuestionForm]
    expect(extractQuestionForms(mixed)).toEqual([sampleQuestionForm])
    expect(pickActiveQuestionForm(mixed)).toEqual(sampleQuestionForm)
    expect(pickActiveQuestionForm([nonQuestionForm])).toBeUndefined()
  })

  test("normalizes single-select, multi-select, custom input, and skips hidden/external fields", () => {
    const formWithHidden: FormLike = {
      ...sampleQuestionForm,
      fields: [
        ...sampleQuestionForm.fields,
        { key: "hidden_field", type: "string", title: "Hidden", hidden: true },
        { key: "ext_field", type: "external", title: "OAuth" },
      ],
    }
    const normalized = normalizeQuestionForm(formWithHidden)
    expect(normalized.questions).toHaveLength(2)
    expect(normalized.questions[0]).toEqual({
      index: 1,
      key: "q0",
      header: "Auth strategy",
      prompt: "Which authentication flow should we implement?",
      multiple: false,
      allowCustom: true,
      options: [
        { label: "JWT (Recommended)", description: "Stateless access & refresh tokens" },
        { label: "Session Cookie", description: "Server-side session store" },
      ],
    })
    expect(normalized.questions[1]?.multiple).toBe(true)
  })

  test("produces stable signature that changes if options change", () => {
    const sig1 = questionFormSignature(sampleQuestionForm)
    const sig2 = questionFormSignature(sampleQuestionForm)
    expect(sig1).toBe(sig2)

    const altered: FormLike = {
      ...sampleQuestionForm,
      fields: [
        {
          ...sampleQuestionForm.fields[0]!,
          options: [{ value: "OAuth", label: "OAuth" }],
        },
      ],
    }
    expect(questionFormSignature(altered)).not.toBe(sig1)
  })
})

describe("prompt builder & response extraction", () => {
  test("builds prompt forbidding tool calls and including all questions and options", () => {
    const prompt = buildExplainPrompt(sampleQuestionForm, 0)
    expect(prompt).toContain("Do NOT call any tools")
    expect(prompt).toContain("请勿调用任何工具")
    expect(prompt).toContain("Which authentication flow should we implement?")
    expect(prompt).toContain("JWT (Recommended)")
    expect(prompt).toContain("Stateless access & refresh tokens")
    expect(prompt).toContain("Session Cookie")
    expect(prompt).toContain("允许自定义输入")
    // Only the selected (first) question is included
    expect(prompt).not.toContain("Which clients need to be supported?")
    expect(prompt).toContain("Explain ONLY question 1 of 2")
  })

  test("supports custom language option", () => {
    const prompt = buildExplainPrompt(sampleQuestionForm, 0, { language: "English" })
    expect(prompt).toContain("请使用 English 回复")
  })

  test("extracts text from both client output and raw HTTP JSON wrapper", () => {
    expect(extractGenerateText({ text: "  hello markdown  " })).toBe("hello markdown")
    expect(extractGenerateText({ data: { text: "nested reply\n" } })).toBe("nested reply")
    expect(extractGenerateText({ text: "   " })).toBeNull()
    expect(extractGenerateText({ data: {} })).toBeNull()
    expect(extractGenerateText(null)).toBeNull()
  })

  test("formats error messages gracefully", () => {
    expect(formatErrorMessage(new Error("timeout"))).toBe("timeout")
    expect(formatErrorMessage("network down")).toBe("network down")
    expect(formatErrorMessage({ message: "503 unavailable" })).toBe("503 unavailable")
    expect(formatErrorMessage({})).toContain("失败")
  })
})

describe("ExplainCache state transitions", () => {
  test("handles loading -> ready and caches result", () => {
    const cache = new ExplainCache()
    expect(cache.get("k1").status).toBe("idle")
    const attempt = cache.begin("k1")
    expect(attempt).toBe(1)
    expect(cache.isLoading("k1")).toBe(true)
    expect(cache.hasReady("k1")).toBe(false)

    expect(cache.resolve("k1", attempt, "  解释内容  ")).toBe(true)
    expect(cache.hasReady("k1")).toBe(true)
    expect(cache.get("k1").text).toBe("解释内容")
  })

  test("does not treat error as ready and ignores stale attempts", () => {
    const cache = new ExplainCache()
    const a1 = cache.begin("k1")
    const a2 = cache.begin("k1")
    expect(a2).toBe(2)

    // Stale resolve from a1 is ignored
    expect(cache.resolve("k1", a1, "stale text")).toBe(false)
    expect(cache.isLoading("k1")).toBe(true)

    // Reject a2 -> status becomes error, hasReady is false so retry works
    expect(cache.reject("k1", a2, "rate limited")).toBe(true)
    expect(cache.hasReady("k1")).toBe(false)
    expect(cache.get("k1").status).toBe("error")
    expect(cache.get("k1").error).toBe("rate limited")
  })

  test("prunes inactive form keys", () => {
    const cache = new ExplainCache()
    const a1 = cache.begin("keep")
    cache.resolve("keep", a1, "ok")
    const a2 = cache.begin("drop")
    cache.resolve("drop", a2, "old")

    cache.prune(new Set(["keep"]))
    expect(cache.hasReady("keep")).toBe(true)
    expect(cache.get("drop").status).toBe("idle")
  })
})
