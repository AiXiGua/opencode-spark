import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  alreadySuggested,
  buildSuggestionPrompt,
  canApplySuggestion,
  canAutoSuggest,
  generateSuggestion,
  recentReply,
  NoSuggestionModelError,
  sanitizeSuggestion,
  shouldShowSuggestionBar,
  summarizeConversation,
  MAX_SUGGESTION_LENGTH,
} from "../src/core/index.js"
import { sanitizeSuggestion as guiSanitize, buildSuggestionPrompt as guiPrompt } from "../gui/suggestion.js"
import type { TitleApi } from "../src/core/title-generate.js"

const root = resolve(import.meta.dir, "..")
const read = (file: string) => readFileSync(resolve(root, file), "utf8")

const models = [
  { providerID: "anthropic", id: "claude-opus", family: "claude-opus", status: "active", enabled: true },
  { providerID: "anthropic", id: "claude-haiku", family: "claude-haiku", status: "active", enabled: true },
  { providerID: "openai", id: "gpt-big", family: "gpt", status: "active", enabled: true },
]

const conversation = [
  { id: "m1", type: "user", text: "Fix login timeout in login.ts" },
  {
    id: "m2",
    type: "assistant",
    time: { created: 1, completed: 2 },
    finish: "stop",
    content: [{ type: "text", text: "Fixed the timeout. Want me to add tests?" }],
  },
]

describe("suggestion prompt", () => {
  test("asks for the user's next prompt in first person, forbids tools, single line", () => {
    const prompt = buildSuggestionPrompt("User: hi")
    expect(prompt).toContain("first-person")
    expect(prompt).toContain("Do NOT call any tools")
    expect(prompt).toContain("请勿调用任何工具")
    expect(prompt).toContain("one line")
    expect(prompt).toContain("NO_SUGGESTION")
    expect(prompt).toContain("简体中文")
    expect(prompt).toContain("<conversation>\nUser: hi\n</conversation>")
    expect(prompt).not.toContain("Previous suggestion:")
  })

  test("follows language option and passes previous suggestion for 换一句", () => {
    const prompt = buildSuggestionPrompt("User: hi", { language: "English", previousSuggestion: "帮我补测试" })
    expect(prompt).toContain("Write the prompt in English.")
    expect(prompt).toContain("Previous suggestion: 帮我补测试")
    expect(guiPrompt("User: hi", { language: "English" })).toBe(buildSuggestionPrompt("User: hi", { language: "English" }))
  })
})

describe("sanitizeSuggestion", () => {
  const cases: Array<[string | null, string | null]> = [
    ["帮我补一下单元测试", "帮我补一下单元测试"],
    ["建议：提交当前改动并推送", "提交当前改动并推送"],
    ["Next prompt: add tests", "add tests"],
    ['"把刚才报错的地方修一下"。', "把刚才报错的地方修一下"],
    ["\x60\x60\x60\nrun tests\n\x60\x60\x60", "run tests"],
    ["- 更新文档", "更新文档"],
    ["「继续」", "继续"],
    ["  spaced   words  \nsecond", "spaced words"],
    ["   ", null],
    ["NO_SUGGESTION", null],
    ['建议：“NO_SUGGESTION”', null],
    ["…", null],
    [null, null],
  ]
  for (const [input, expected] of cases) {
    test(JSON.stringify(input) + " -> " + JSON.stringify(expected), () => {
      expect(sanitizeSuggestion(input)).toBe(expected)
      expect(guiSanitize(input)).toBe(expected)
    })
  }

  test("caps long suggestions", () => {
    const out = sanitizeSuggestion("建".repeat(300))!
    expect(Array.from(out).length).toBe(MAX_SUGGESTION_LENGTH + 1)
  })
})

describe("summarizeConversation", () => {
  test("detects empty sessions", () => {
    const s = summarizeConversation({ data: [] })
    expect(s.hasUser).toBe(false)
    expect(s.hasAssistant).toBe(false)
  })

  test("finds latest assistant reply and builds transcript", () => {
    const s = summarizeConversation({ data: conversation })
    expect(s.hasUser).toBe(true)
    expect(s.hasAssistant).toBe(true)
    expect(s.latestAssistantID).toBe("m2")
    expect(s.transcript).toContain("Fix login timeout in login.ts")
    expect(s.transcript).toContain("Assistant: Fixed the timeout.")
  })
})

describe("auto suggestion guards", () => {
  const base = { status: "idle", hasPendingQuestion: false, composerEmpty: true, composing: false, isRouted: true }

  test("allows idle routed session with empty composer", () => {
    expect(canAutoSuggest(base)).toBe(true)
  })

  test("does not auto trigger while busy, waiting for a question, typing, or composing", () => {
    expect(canAutoSuggest({ ...base, status: "busy" })).toBe(false)
    expect(canAutoSuggest({ ...base, status: "waiting-question" })).toBe(false)
    expect(canAutoSuggest({ ...base, hasPendingQuestion: true })).toBe(false)
    expect(canAutoSuggest({ ...base, composerEmpty: false })).toBe(false)
    expect(canAutoSuggest({ ...base, composing: true })).toBe(false)
    expect(canAutoSuggest({ ...base, isRouted: false })).toBe(false)
  })

  test("does not overwrite when the user switched sessions, typed, or is composing", () => {
    const ok = { startedSessionID: "a", routedSessionID: "a", composerEmpty: true, composing: false }
    expect(canApplySuggestion(ok)).toBe(true)
    expect(canApplySuggestion({ ...ok, routedSessionID: "b" })).toBe(false)
    expect(canApplySuggestion({ ...ok, composerEmpty: false })).toBe(false)
    expect(canApplySuggestion({ ...ok, composing: true })).toBe(false)
  })

  test("same reply is not suggested twice", () => {
    expect(alreadySuggested("m2", "m2")).toBe(true)
    expect(alreadySuggested("m2", "m3")).toBe(false)
    expect(alreadySuggested(undefined, "m2")).toBe(false)
  })

  test("TUI bar hides while a question form is pending or when there is no suggestion", () => {
    expect(shouldShowSuggestionBar({ hasPendingQuestion: false, status: "ready" })).toBe(true)
    expect(shouldShowSuggestionBar({ hasPendingQuestion: false, status: "loading" })).toBe(true)
    expect(shouldShowSuggestionBar({ hasPendingQuestion: true, status: "ready" })).toBe(false)
    expect(shouldShowSuggestionBar({ hasPendingQuestion: false, status: "idle" })).toBe(false)
  })
})

function fakeApi(opts: { context?: unknown; models?: unknown; sessionModel?: { providerID: string; id: string; variant?: string }; fail?: string[]; replies?: Record<string, string> } = {}) {
  const calls: Array<{ kind: string; model?: string; variant?: string; prompt?: string }> = []
  const api: TitleApi = {
    async getSession() {
      return { data: { id: "ses_1", model: opts.sessionModel, location: { directory: "/repo" } } }
    },
    async getContext() {
      return { data: opts.context ?? conversation }
    },
    async listModels() {
      return { data: opts.models ?? models }
    },
    async defaultModel() {
      return { data: { providerID: "openai", id: "gpt-big" } }
    },
    async getAgent() {
      return { data: { id: "title" } }
    },
    async generateText(input) {
      const key = input.model ? input.model.providerID + "/" + input.model.id : "none"
      calls.push({ kind: "generateText", model: key, variant: input.model?.variant, prompt: input.prompt })
      if (opts.fail?.includes(key)) throw new Error("Model unavailable: " + key)
      return { data: { text: opts.replies?.[key] ?? "建议：帮我补一下单元测试" } }
    },
    async generateInSession(_id, prompt) {
      const key = opts.sessionModel ? opts.sessionModel.providerID + "/" + opts.sessionModel.id : "session"
      calls.push({ kind: "generateInSession", model: key, prompt })
      if (opts.fail?.includes(key)) throw new Error("Model unavailable: " + key)
      return { data: { text: opts.replies?.[key] ?? "建议：帮我补一下单元测试" } }
    },
  }
  return { api, calls }
}

describe("automatic suggestion budget", () => {
  const auto = { claimReply: () => true }
  const fresh = () => [conversation[0], { ...conversation[1], time: { completed: Date.now() } }]
  const sessionModel = { providerID: "anthropic", id: "claude-opus" }

  test("checks age in milliseconds against a positive timeout in seconds", () => {
    const now = 1_000_000
    for (const invalid of [undefined, -1, 0, Infinity, "60"]) {
      expect(recentReply(now - 299_999, invalid, now)).toBe(true)
      expect(recentReply(now - 300_000, invalid, now)).toBe(false)
    }
    expect(recentReply(now - 1_000, 1, now)).toBe(false)
    expect(recentReply(now + 1, 1, now)).toBe(false)
    expect(recentReply(undefined, 1, now)).toBe(false)
  })

  test("skips stale, failed, unfinished and superseded replies before listing models", async () => {
    for (const context of [
      conversation, [...fresh(), conversation[0]],
      [conversation[0], { ...fresh()[1], finish: "error" }],
      [conversation[0], { ...fresh()[1], time: {} }],
      [conversation[0], { ...fresh()[1], finish: "tool-calls" }],
    ]) {
      const { api, calls } = fakeApi({ context })
      let lists = 0
      api.listModels = async () => { lists++; return models }
      expect((await generateSuggestion(api, "s", { auto })).text).toBeNull()
      expect(lists).toBe(0)
      expect(calls).toHaveLength(0)
    }
  })

  test("an automatic provider failure stops after one call", async () => {
    const { api, calls } = fakeApi({ context: fresh(), sessionModel, fail: ["anthropic/claude-opus"] })
    await expect(generateSuggestion(api, "s", { auto })).rejects.toThrow("Model unavailable")
    expect(calls).toHaveLength(1)
  })

  test("empty and explicit abstentions end automatic and manual attempts", async () => {
    for (const mode of [auto, undefined]) {
      for (const reply of ["", "NO_SUGGESTION", "…"]) {
        const { api, calls } = fakeApi({ context: fresh(), sessionModel, replies: { "anthropic/claude-opus": reply } })
        expect((await generateSuggestion(api, "s", { auto: mode })).text).toBeNull()
        expect(calls).toHaveLength(1)
      }
    }
  })

  test("a repeated suggestion cannot trigger a second automatic attempt", async () => {
    const { api, calls } = fakeApi({ context: fresh(), sessionModel })
    const result = await generateSuggestion(api, "s", { auto, previousSuggestion: "帮我补一下单元测试" })
    expect(result.text).toBeNull()
    expect(calls).toHaveLength(1)
  })
})

describe("generateSuggestion", () => {
  test("uses the saved model and native prefix without embedding the transcript again", async () => {
    const { api, calls } = fakeApi({ sessionModel: { providerID: "anthropic", id: "claude-opus" } })
    const result = await generateSuggestion(api, "ses_1")
    expect(result.text).toBe("帮我补一下单元测试")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.kind).toBe("generateInSession")
    expect(calls[0]?.prompt).not.toContain("<conversation>")
    expect(calls[0]?.prompt).not.toContain("login.ts")
    expect(calls[0]?.prompt).toContain("Do NOT call any tools")
  })

  test("falls back when the session model is unavailable", async () => {
    const { api, calls } = fakeApi({ sessionModel: { providerID: "removed", id: "missing" } })
    const result = await generateSuggestion(api, "ses_1")
    expect(result.text).toBe("帮我补一下单元测试")
    expect(calls.map((c) => c.model)).not.toContain("removed/missing")
  })

  test("tries the next model when one fails", async () => {
    const { api, calls } = fakeApi({ sessionModel: { providerID: "anthropic", id: "claude-opus" }, fail: ["anthropic/claude-opus"] })
    const result = await generateSuggestion(api, "ses_1")
    expect(result.text).toBe("帮我补一下单元测试")
    expect(calls.map((c) => c.model)).toEqual(["anthropic/claude-opus", "anthropic/claude-haiku"])
  })

  test("passes previous suggestion and avoids repeating it", async () => {
    const { api, calls } = fakeApi({
      sessionModel: { providerID: "anthropic", id: "claude-opus" },
      replies: { "anthropic/claude-opus": "帮我补测试", "anthropic/claude-haiku": "提交改动" },
    })
    const result = await generateSuggestion(api, "ses_1", { previousSuggestion: "帮我补测试" })
    expect(calls[0]?.prompt).toContain("Previous suggestion: 帮我补测试")
    expect(result.text).toBe("提交改动")
  })

  test("uses a live variant over a saved variant, including the default variant", async () => {
    const ref = { providerID: "anthropic", id: "claude-opus" }
    for (const variant of ["high", undefined]) {
      const { api, calls } = fakeApi({ sessionModel: { ...ref, variant: "low" } })
      api.getAgent = async () => ({ model: { ...ref, variant: "minimal" } })
      await generateSuggestion(api, "s", { selectedModel: { ...ref, variant } })
      expect(calls[0]).toMatchObject({ kind: "generateText", model: "anthropic/claude-opus", variant })
      expect(calls[0]?.prompt).toContain("login.ts")
    }
  })

  test("uses the last assistant model or later model switch without a saved model", async () => {
    const model = { providerID: "openai", id: "gpt-big", variant: "high" }
    for (const type of ["assistant", "model-switched"]) {
      const { api, calls } = fakeApi({ context: [...conversation, { type, model }] })
      await generateSuggestion(api, "s")
      expect(calls[0]).toMatchObject({ kind: "generateText", model: "openai/gpt-big", variant: "high" })
    }
  })

  test("falls back from an unavailable saved model to recent interaction before the title agent", async () => {
    const { api, calls } = fakeApi({
      sessionModel: { providerID: "removed", id: "old" },
      context: [...conversation, { type: "assistant", model: { providerID: "anthropic", id: "claude-opus" } }],
    })
    api.getAgent = async () => ({ model: { providerID: "openai", id: "gpt-big" } })
    await generateSuggestion(api, "s")
    expect(calls[0]?.model).toBe("anthropic/claude-opus")
  })

  test("an unsaved selection failure can fall back to the saved session with a native prefix", async () => {
    const { api, calls } = fakeApi({
      sessionModel: { providerID: "anthropic", id: "claude-opus", variant: "high" },
      fail: ["openai/gpt-big"],
    })
    const result = await generateSuggestion(api, "s", { selectedModel: { providerID: "openai", id: "gpt-big" } })
    expect(calls.map(c => c.kind)).toEqual(["generateText", "generateInSession"])
    expect(calls[1]?.prompt).not.toContain("<conversation>")
    expect(result.model?.variant).toBe("high")
  })

  test("missing catalog preserves an explicit unsaved selection", async () => {
    const { api, calls } = fakeApi({ sessionModel: { providerID: "a", id: "old" } })
    api.listModels = async () => { throw new Error("offline") }
    await generateSuggestion(api, "s", { selectedModel: { providerID: "b", id: "new", variant: "high" } })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ kind: "generateText", model: "b/new", variant: "high" })
  })

  test("drops a stale result if the saved model changes during generation", async () => {
    const { api, calls } = fakeApi()
    let count = 0
    api.getSession = async () => ({ model: { providerID: "anthropic", id: "claude-opus", variant: String(count++) } })
    expect(await generateSuggestion(api, "s")).toMatchObject({ text: null, stale: true })
    expect(calls).toHaveLength(1)
  })

  test("filters disabled models and limits failures to four distinct models", async () => {
    const pool = Array.from({ length: 7 }, (_, i) => ({ providerID: "p", id: String(i), enabled: i > 0 }))
    const { api, calls } = fakeApi({ models: pool, sessionModel: pool[1], fail: pool.map(m => "p/" + m.id) })
    await expect(generateSuggestion(api, "s", { selectedModel: pool[0] })).rejects.toThrow("Model unavailable")
    expect(calls.map(c => c.model)).toEqual(["p/1", "p/2", "p/3", "p/4"])
  })

  test("does not call a model for an empty session", async () => {
    const { api, calls } = fakeApi({ context: [] })
    const result = await generateSuggestion(api, "ses_1")
    expect(result.text).toBeNull()
    expect(calls.length).toBe(0)
  })

  test("throws a Chinese error when no model is available", async () => {
    const { api } = fakeApi({ models: [] })
    await expect(generateSuggestion(api, "ses_1")).rejects.toBeInstanceOf(NoSuggestionModelError)
  })
})

describe("suggestion wiring", () => {
  test("desktop previews suggestions with guards and adds toolbar wand", () => {
    const text = read("gui/init.ts")
    expect(text).toContain('at: "composer.toolbar"')
    expect(text).toContain("Composer.SetGhostText(")
    expect(text).toContain("Composer.ClearGhostText(")
    expect(text).toContain("Composer.Focus()")
    expect(text).toContain("猜一句提示词")
  })

  test("TUI shows suggestion above composer, sends with session.prompt, hides for questions", () => {
    const text = read("src/tui.tsx")
    expect(text).toContain("✨ 建议：")
    expect(text).toContain("context.client.session.prompt({ sessionID, text })")
    expect(text).toContain("suggestionSending.has(sessionID)")
    expect(text).toContain("shouldShowSuggestionBar(")
    expect(text).toContain('append: "prompt.footer"')
  })

  test("existing features remain and no shortcut entries return", () => {
    const tui = read("src/tui.tsx")
    const gui = read("gui/init.ts")
    expect(tui).toContain("ExplainQuestionBar")
    expect(tui).toContain("generateTitleText(")
    expect(gui).toContain('at: "composer.before"')
    expect(gui).toContain("generateTitleText(")
    for (const file of ["src/tui.tsx", "gui/init.ts"]) {
      expect(read(file)).not.toMatch(/alt\+q/i)
      expect(read(file)).not.toContain("/explain")
    }
    const pkg = JSON.parse(read("package.json"))
    expect(pkg.exports["."]).toBeUndefined()
  })
})
