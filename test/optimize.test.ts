import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  buildOptimizePrompt,
  canApplyOptimized,
  decideWandMode,
  optimizePrompt,
  sanitizeOptimizedPrompt,
  wandTooltip,
  MAX_OPTIMIZED_LENGTH,
} from "../gui/optimize.js"
import { NoSuggestionModelError } from "../gui/suggestion.js"
import type { TitleApi } from "../gui/title-generate.js"

const root = resolve(import.meta.dir, "..")
const read = (file: string) => readFileSync(resolve(root, file), "utf8")
const F = "\x60\x60\x60"

describe("wand mode", () => {
  test("empty composer suggests", () => {
    expect(decideWandMode("", "abc")).toBe("suggest")
    expect(decideWandMode("   \n", undefined)).toBe("suggest")
  })

  test("unchanged plugin suggestion regenerates", () => {
    expect(decideWandMode("帮我补测试", "帮我补测试")).toBe("regenerate")
    expect(decideWandMode(" 帮我补测试 ", "帮我补测试")).toBe("regenerate")
  })

  test("user-typed text optimizes", () => {
    expect(decideWandMode("把刚才那个改一下", "帮我补测试")).toBe("optimize")
    expect(decideWandMode("fix login", undefined)).toBe("optimize")
  })

  test("tooltip follows the mode", () => {
    expect(wandTooltip("suggest")).toBe("猜一句提示词")
    expect(wandTooltip("regenerate")).toBe("换一句建议提示词")
    expect(wandTooltip("optimize")).toBe("优化提示词")
  })
})

describe("optimize prompt", () => {
  test("rewrites rather than executes, forbids tools, keeps identifiers", () => {
    const p = buildOptimizePrompt("fix login.ts")
    expect(p).toContain("Do NOT call any tools")
    expect(p).toContain("请勿调用任何工具")
    expect(p).toContain("不是在执行任务")
    expect(p).toContain("file names")
    expect(p).toContain("<draft>\nfix login.ts\n</draft>")
    expect(p).not.toContain("<conversation>")
    expect(p).toContain("跟随用户草稿本身的语言")
  })

  test("includes conversation context when available and follows language option", () => {
    const p = buildOptimizePrompt("把刚才那个改一下", { transcript: "User: 修改 auth.ts", language: "简体中文" })
    expect(p).toContain("<conversation>\nUser: 修改 auth.ts\n</conversation>")
    expect(p).toContain("Write the optimized prompt in 简体中文.")
  })
})

describe("sanitizeOptimizedPrompt", () => {
  test("keeps multi-line structure", () => {
    const out = sanitizeOptimizedPrompt("目标：修复 login.ts\n\n要求：\n- 保留超时配置\n- 补充测试")
    expect(out).toBe("目标：修复 login.ts\n\n要求：\n- 保留超时配置\n- 补充测试")
  })

  test("removes outer fence, labels and quotes", () => {
    expect(sanitizeOptimizedPrompt(F + "text\nline 1\nline 2\n" + F)).toBe("line 1\nline 2")
    expect(sanitizeOptimizedPrompt("优化后的提示词：\n修复 login.ts")).toBe("修复 login.ts")
    expect(sanitizeOptimizedPrompt("Optimized prompt: fix login.ts")).toBe("fix login.ts")
    expect(sanitizeOptimizedPrompt("“修复 login.ts”")).toBe("修复 login.ts")
  })

  test("does not truncate at 160 characters but caps very long output", () => {
    const mid = "字".repeat(500)
    expect(sanitizeOptimizedPrompt(mid)).toBe(mid)
    const long = "字".repeat(MAX_OPTIMIZED_LENGTH + 50)
    expect(Array.from(sanitizeOptimizedPrompt(long)!).length).toBe(MAX_OPTIMIZED_LENGTH)
  })

  test("returns null for empty output", () => {
    expect(sanitizeOptimizedPrompt("  ")).toBeNull()
    expect(sanitizeOptimizedPrompt(null)).toBeNull()
  })
})

describe("write protection", () => {
  const base = { sameTarget: true, composing: false, textAtClick: "draft", textNow: "draft" }
  test("applies when nothing changed", () => {
    expect(canApplyOptimized(base)).toBe(true)
  })
  test("does not overwrite when the user kept editing, switched target, or is composing", () => {
    expect(canApplyOptimized({ ...base, textNow: "draft more" })).toBe(false)
    expect(canApplyOptimized({ ...base, sameTarget: false })).toBe(false)
    expect(canApplyOptimized({ ...base, composing: true })).toBe(false)
  })
})

const models = [
  { providerID: "anthropic", id: "claude-opus", family: "claude-opus", status: "active", enabled: true },
  { providerID: "anthropic", id: "claude-haiku", family: "claude-haiku", status: "active", enabled: true },
]

function fakeApi(opts: { models?: unknown; fail?: string[]; context?: unknown } = {}) {
  const calls: Array<{ kind: string; model?: string; prompt?: string; directory?: string }> = []
  const api: TitleApi = {
    async getSession() {
      calls.push({ kind: "getSession" })
      return { data: { id: "ses_1", model: { providerID: "anthropic", id: "claude-opus" }, location: { directory: "/repo" } } }
    },
    async getContext() {
      calls.push({ kind: "getContext" })
      return { data: opts.context ?? [{ id: "m1", type: "user", text: "修改 auth.ts 的登录逻辑" }] }
    },
    async listModels(directory) {
      calls.push({ kind: "listModels", directory })
      return { data: opts.models ?? models }
    },
    async defaultModel() {
      return { data: null }
    },
    async getAgent() {
      return { data: { id: "title" } }
    },
    async generateText(input) {
      const key = input.model ? input.model.providerID + "/" + input.model.id : "none"
      calls.push({ kind: "generateText", model: key, prompt: input.prompt })
      if (opts.fail?.includes(key)) throw new Error("Model unavailable: " + key)
      return { data: { text: "优化后的提示词：\n请修改 auth.ts 的登录逻辑，并补充测试。" } }
    },
    async generateInSession() {
      calls.push({ kind: "generateInSession" })
      return { data: { text: "fallback" } }
    },
  }
  return { api, calls }
}

describe("optimizePrompt", () => {
  test("optimizes with session context and cleans output", async () => {
    const { api, calls } = fakeApi()
    const result = await optimizePrompt(api, { sessionID: "ses_1", draft: "把刚才那个改一下" })
    expect(result.text).toBe("请修改 auth.ts 的登录逻辑，并补充测试。")
    const gen = calls.find((c) => c.kind === "generateText")
    expect(gen?.model).toBe("anthropic/claude-haiku")
    expect(gen?.prompt).toContain("修改 auth.ts 的登录逻辑")
  })

  test("works for a new draft without a session, using the directory", async () => {
    const { api, calls } = fakeApi()
    const result = await optimizePrompt(api, { directory: "/draft-dir", draft: "fix login" })
    expect(result.text).toBe("请修改 auth.ts 的登录逻辑，并补充测试。")
    expect(calls.some((c) => c.kind === "getSession" || c.kind === "getContext")).toBe(false)
    expect(calls.find((c) => c.kind === "listModels")?.directory).toBe("/draft-dir")
    expect(calls.find((c) => c.kind === "generateText")?.prompt).not.toContain("<conversation>")
  })

  test("falls back to the next model when one fails", async () => {
    const { api, calls } = fakeApi({ fail: ["anthropic/claude-haiku"] })
    const result = await optimizePrompt(api, { sessionID: "ses_1", draft: "fix" })
    expect(result.text).toBe("请修改 auth.ts 的登录逻辑，并补充测试。")
    expect(calls.filter((c) => c.kind === "generateText").map((c) => c.model)).toEqual([
      "anthropic/claude-haiku",
      "anthropic/claude-opus",
    ])
  })

  test("throws when no model is available", async () => {
    const { api } = fakeApi({ models: [] })
    await expect(optimizePrompt(api, { directory: "/d", draft: "fix" })).rejects.toBeInstanceOf(NoSuggestionModelError)
  })
})

describe("optimize wiring", () => {
  test("desktop toolbar handles draft route and three modes", () => {
    const gui = read("gui/init.ts")
    expect(gui).toContain('id: "suggest-prompt-draft"')
    expect(gui).toContain("decideWandMode(")
    expect(gui).toContain("optimizePrompt(")
    expect(gui).toContain("canApplyOptimized(")
    expect(gui).toContain("wandTooltip(")
  })

  test("TUI suggestion behavior is unchanged and existing features remain", () => {
    const tui = read("src/tui.tsx")
    expect(tui).not.toContain("optimizePrompt")
    expect(tui).toContain("✨ 建议：")
    expect(tui).toContain("ExplainQuestionBar")
    expect(tui).toContain("generateTitleText(")
    const gui = read("gui/init.ts")
    expect(gui).toContain("generateTitleText(")
    expect(gui).toContain('at: "composer.before"')
    for (const file of ["src/tui.tsx", "gui/init.ts"]) {
      expect(read(file)).not.toMatch(/alt\+q/i)
      expect(read(file)).not.toContain("/explain")
    }
  })
})
