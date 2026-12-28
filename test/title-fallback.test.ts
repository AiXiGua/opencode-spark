import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  buildTitleTranscript,
  generateTitleText,
  NoTitleModelError,
  planTitleModels,
  type TitleApi,
} from "../src/core/index.js"
import { planTitleModels as guiPlan, generateTitleText as guiGenerate } from "../gui/title-generate.js"

const root = resolve(import.meta.dir, "..")

const models = [
  { providerID: "anthropic", id: "claude-opus", family: "claude-opus", status: "active", enabled: true },
  { providerID: "anthropic", id: "claude-haiku", family: "claude-haiku", status: "active", enabled: true },
  { providerID: "openai", id: "gpt-big", family: "gpt", status: "active", enabled: true },
  { providerID: "openai", id: "gpt-luna", family: "gpt-luna", status: "active", enabled: true },
  { providerID: "gone", id: "old", family: "old", status: "deprecated", enabled: true },
]

const context = {
  data: [
    { id: "m1", type: "user", text: "Fix login timeout in login.ts" },
    { id: "m2", type: "assistant", content: [{ type: "reasoning", text: "thinking" }, { type: "text", text: "Looking at login.ts" }] },
    { id: "m3", type: "user", text: "Also check auth module" },
  ],
}

interface FakeOptions {
  sessionModel?: { providerID: string; id: string }
  models?: unknown
  listFails?: boolean
  titleAgentModel?: { providerID: string; id: string }
  defaultModel?: { providerID: string; id: string } | null
  failModels?: string[]
  emptyModels?: string[]
}

function fakeApi(opts: FakeOptions = {}) {
  const calls: Array<{ kind: string; model?: string; prompt?: string }> = []
  const api: TitleApi = {
    async getSession() {
      calls.push({ kind: "getSession" })
      return { data: { id: "ses_1", title: "Old title", model: opts.sessionModel, location: { directory: "/repo" } } }
    },
    async getContext() {
      return context
    },
    async listModels() {
      if (opts.listFails) throw new Error("list failed")
      return { data: opts.models ?? models }
    },
    async defaultModel() {
      return { data: opts.defaultModel === undefined ? { providerID: "openai", id: "gpt-big" } : opts.defaultModel }
    },
    async getAgent(agentID) {
      expect(agentID).toBe("title")
      return { data: { id: "title", ...(opts.titleAgentModel ? { model: opts.titleAgentModel } : {}) } }
    },
    async generateText(input) {
      const key = input.model ? `${input.model.providerID}/${input.model.id}` : "none"
      calls.push({ kind: "generateText", model: key, prompt: input.prompt })
      if (opts.failModels?.includes(key)) throw new Error(`Model unavailable: ${key}`)
      if (opts.emptyModels?.includes(key)) return { data: { text: "" } }
      return { data: { text: "login.ts 登录超时修复" } }
    },
    async generateInSession(_id, prompt) {
      calls.push({ kind: "generateInSession", prompt })
      return { data: { text: "Session title" } }
    },
  }
  return { api, calls }
}

const session = (model?: { providerID: string; id: string }) => ({
  data: { id: "ses_1", title: "Old title", model, location: { directory: "/repo" } },
})

describe("planTitleModels", () => {
  test("prefers the title agent model, then the provider small model, then the session model", () => {
    const plan = planTitleModels({
      models: { data: models },
      defaultModel: { data: { providerID: "openai", id: "gpt-big" } },
      titleAgent: { data: { id: "title", model: { providerID: "openai", id: "gpt-luna" } } },
      sessionModel: { providerID: "anthropic", id: "claude-opus" },
    })
    expect(plan.map((c) => `${c.providerID}/${c.id}:${c.source}`).slice(0, 3)).toEqual([
      "openai/gpt-luna:title-agent",
      "anthropic/claude-haiku:small",
      "anthropic/claude-opus:session",
    ])
  })

  test("skips an unavailable session model and falls back to available models", () => {
    const plan = planTitleModels({
      models: { data: models },
      defaultModel: { data: { providerID: "openai", id: "gpt-big" } },
      sessionModel: { providerID: "removed", id: "missing-model" },
    })
    const keys = plan.map((c) => `${c.providerID}/${c.id}`)
    expect(keys).not.toContain("removed/missing-model")
    expect(keys[0]).toBe("openai/gpt-luna")
    expect(keys).toContain("openai/gpt-big")
    expect(keys).not.toContain("gone/old")
  })

  test("ignores a title agent model that is not available", () => {
    const plan = planTitleModels({
      models: { data: models },
      titleAgent: { data: { model: { providerID: "removed", id: "x" } } },
      sessionModel: { providerID: "anthropic", id: "claude-opus" },
    })
    expect(plan.some((c) => c.source === "title-agent")).toBe(false)
  })

  test("returns no candidates when no model is available", () => {
    expect(planTitleModels({ models: { data: [] } })).toEqual([])
    expect(guiPlan({ models: { data: [] } })).toEqual([])
  })
})

describe("buildTitleTranscript", () => {
  test("includes the original request and recent conversation text", () => {
    const text = buildTitleTranscript(context)
    expect(text).toContain("Original request:\nFix login timeout in login.ts")
    expect(text).toContain("Assistant: Looking at login.ts")
    expect(text).toContain("User: Also check auth module")
    expect(text).not.toContain("thinking")
  })

  test("is empty without user messages", () => {
    expect(buildTitleTranscript({ data: [] })).toBe("")
  })
})

describe("generateTitleText", () => {
  test("uses an available session model path with explicit model and keeps language", async () => {
    const { api, calls } = fakeApi()
    const result = await generateTitleText(api, "ses_1", {
      language: "English",
      currentTitle: "Old title",
      session: session({ providerID: "anthropic", id: "claude-opus" }),
    })
    expect(result.text).toBe("login.ts 登录超时修复")
    const gen = calls.filter((c) => c.kind === "generateText")
    expect(gen[0]?.model).toBe("anthropic/claude-haiku")
    expect(gen[0]?.prompt).toContain("Write the title in English.")
    expect(gen[0]?.prompt).toContain("Fix login timeout in login.ts")
    expect(calls.some((c) => c.kind === "generateInSession")).toBe(false)
  })

  test("uses the title agent model first when configured", async () => {
    const { api, calls } = fakeApi({ titleAgentModel: { providerID: "openai", id: "gpt-big" } })
    const result = await generateTitleText(api, "ses_1", { session: session({ providerID: "anthropic", id: "claude-opus" }) })
    expect(result.model?.source).toBe("title-agent")
    expect(calls.find((c) => c.kind === "generateText")?.model).toBe("openai/gpt-big")
  })

  test("falls back automatically when the session model is unavailable", async () => {
    const { api, calls } = fakeApi()
    const result = await generateTitleText(api, "ses_1", {
      session: session({ providerID: "removed", id: "missing-model" }),
    })
    expect(result.text).toBe("login.ts 登录超时修复")
    const used = calls.filter((c) => c.kind === "generateText").map((c) => c.model)
    expect(used).not.toContain("removed/missing-model")
    expect(calls.some((c) => c.kind === "generateInSession")).toBe(false)
  })

  test("tries the next candidate when a model call fails or returns empty", async () => {
    const { api, calls } = fakeApi({
      failModels: ["anthropic/claude-haiku"],
      emptyModels: ["anthropic/claude-opus"],
    })
    const result = await generateTitleText(api, "ses_1", { session: session({ providerID: "anthropic", id: "claude-opus" }) })
    expect(result.text).toBe("login.ts 登录超时修复")
    expect(calls.filter((c) => c.kind === "generateText").map((c) => c.model)).toEqual([
      "anthropic/claude-haiku",
      "anthropic/claude-opus",
      "openai/gpt-big",
    ])
  })

  test("reports a friendly Chinese error when no model is available", async () => {
    const { api } = fakeApi({ models: [] })
    await expect(generateTitleText(api, "ses_1", { session: session() })).rejects.toBeInstanceOf(NoTitleModelError)
    await expect(guiGenerate(api, "ses_1", { session: session() })).rejects.toThrow("没有可用的模型来生成标题")
  })

  test("returns empty text when every attempted model returns empty", async () => {
    const { api } = fakeApi({ emptyModels: models.map((m) => `${m.providerID}/${m.id}`) })
    const result = await generateTitleText(api, "ses_1", { session: session({ providerID: "anthropic", id: "claude-opus" }) })
    expect(result.text).toBeNull()
  })

  test("falls back to session.generate when the model list cannot be read", async () => {
    const { api, calls } = fakeApi({ listFails: true })
    const result = await generateTitleText(api, "ses_1", { session: session() })
    expect(result.text).toBe("Session title")
    expect(calls.some((c) => c.kind === "generateInSession")).toBe(true)
  })
})

describe("title generation wiring", () => {
  test("TUI and desktop title flows use the fallback generator and never switch the session model", () => {
    for (const file of ["src/tui.tsx", "gui/init.ts"]) {
      const text = readFileSync(resolve(root, file), "utf8")
      expect(text).toContain("generateTitleText(")
      expect(text).not.toContain("switchModel")
      expect(text).toContain("decideTitleApply(")
    }
  })

  test("question explanation still uses session.generate", () => {
    expect(readFileSync(resolve(root, "src/tui.tsx"), "utf8")).toContain("context.client.session.generate({")
    expect(readFileSync(resolve(root, "gui/init.ts"), "utf8")).toContain("/generate")
  })
})
