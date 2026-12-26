import { describe, expect, test } from "bun:test"
import { readFileSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import {
  buildExplainPrompt as guiBuildPrompt,
  extractFormsList,
  extractGenerateText as guiExtractText,
  isQuestionForm as guiIsQuestionForm,
  pickActiveQuestionForm as guiPickActive,
  questionFormSignature as guiSignature,
  type GuiForm,
} from "../gui/core.js"
import {
  buildExplainPrompt as coreBuildPrompt,
  questionFormSignature as coreSignature,
} from "../src/core/index.js"

const form: GuiForm = {
  id: "frm_gui_1",
  sessionID: "ses_gui_1",
  title: "Questions",
  metadata: { kind: "question" },
  fields: [
    {
      key: "q0",
      type: "string",
      title: "Framework",
      description: "Pick a test runner",
      custom: true,
      options: [
        { value: "bun", label: "bun test", description: "Built-in fast runner" },
        { value: "vitest", label: "Vitest", description: "Vite-native runner" },
      ],
    },
  ],
}

describe("Desktop GUI core & manifest", () => {
  test("stays in parity with shared src/core prompt & signature", () => {
    expect(guiIsQuestionForm(form)).toBe(true)
    expect(guiSignature(form)).toBe(coreSignature(form))
    expect(guiBuildPrompt(form, 0)).toBe(coreBuildPrompt(form, 0))
    expect(guiExtractText({ data: { text: "ok" } })).toBe("ok")
    expect(guiPickActive(extractFormsList({ data: [form] }))).toEqual(form)
  })

  test("gui/plugin.toml targets contract 1.22 with server-write capability and valid entry", () => {
    const guiDir = resolve(import.meta.dir, "../gui")
    const toml = readFileSync(resolve(guiDir, "plugin.toml"), "utf8")
    expect(toml).toContain('id = "explain-question"')
    expect(toml).toContain('contract = "1.22"')
    expect(toml).toContain('entry = "init.ts"')
    expect(toml).toContain('"server-write"')
    expect(existsSync(resolve(guiDir, "init.ts"))).toBe(true)
    expect(existsSync(resolve(guiDir, "icons/wand.svg"))).toBe(true)
    const svg = readFileSync(resolve(guiDir, "icons/wand.svg"), "utf8")
    expect(svg).toContain("<svg")
    expect(svg).toContain("currentColor")
  })
})
