import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  buildTitlePrompt as corePrompt,
  decideTitleApply as coreDecide,
  sanitizeGeneratedTitle as coreSanitize,
  MAX_TITLE_LENGTH,
} from "../src/core/index.js"
import {
  buildTitlePrompt as guiPrompt,
  decideTitleApply as guiDecide,
  sanitizeGeneratedTitle as guiSanitize,
} from "../gui/title.js"

const root = resolve(import.meta.dir, "..")

describe("title prompt", () => {
  test("forbids tools and asks for a concise title keeping identifiers", () => {
    const prompt = corePrompt()
    expect(prompt).toContain("Do NOT call any tools")
    expect(prompt).toContain("请勿调用任何工具")
    expect(prompt).toContain("file names")
    expect(prompt).toContain("简体中文")
    expect(prompt).not.toContain("Current title:")
  })

  test("follows the language option and includes the current title", () => {
    const prompt = corePrompt({ language: "English", currentTitle: "New session - 2026" })
    expect(prompt).toContain("Write the title in English.")
    expect(prompt).toContain("Current title: New session - 2026")
  })

  test("desktop copy matches the TUI copy", () => {
    expect(guiPrompt({ language: "日本語", currentTitle: "x" })).toBe(corePrompt({ language: "日本語", currentTitle: "x" }))
  })
})

describe("sanitizeGeneratedTitle", () => {
  const cases: Array<[string | null, string | null]> = [
    ["修复 login.ts 登录超时", "修复 login.ts 登录超时"],
    ['"修复 login.ts 登录超时"。', "修复 login.ts 登录超时"],
    ["Title: Cache layer", "Cache layer"],
    ["标题：缓存层。", "缓存层"],
    ["```\nfoo bar\n```", "foo bar"],
    ["**Bold title**", "Bold title"],
    ["「会话标题」", "会话标题"],
    ["\n\n  spaced   words  \nsecond line", "spaced words"],
    ["   ", null],
    ["\"\"", null],
    [null, null],
  ]
  for (const [input, expected] of cases) {
    test(`${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, () => {
      expect(coreSanitize(input)).toBe(expected)
      expect(guiSanitize(input)).toBe(expected)
    })
  }

  test("caps very long titles", () => {
    const long = "标".repeat(150)
    const out = coreSanitize(long)!
    expect(Array.from(out).length).toBe(MAX_TITLE_LENGTH)
    expect(out.endsWith("…")).toBe(true)
  })
})

describe("decideTitleApply", () => {
  test("applies when the title did not change during generation", () => {
    expect(coreDecide("Old", "Old", "New")).toBe("apply")
    expect(coreDecide(undefined, undefined, "New")).toBe("apply")
  })

  test("does not overwrite a title changed during generation", () => {
    expect(coreDecide("Old", "Manual rename", "New")).toBe("renamed")
    expect(coreDecide(undefined, "Manual rename", "New")).toBe("renamed")
    expect(guiDecide("Old", "Manual rename", "New")).toBe("renamed")
  })

  test("skips writing when the generated title equals the current one", () => {
    expect(coreDecide("Same", "Same", "Same")).toBe("unchanged")
    expect(guiDecide("Same", "Same", "Same")).toBe("unchanged")
  })
})

describe("title entry points", () => {
  test("TUI adds one clickable sidebar entry and binds updates to the originating session", () => {
    const text = readFileSync(resolve(root, "src/tui.tsx"), "utf8")
    expect(text).toContain('append: "sidebar.content"')
    expect(text).toContain("✨")
    expect(text).toContain("session.update({ sessionID, title: generated })")
    expect(text).toContain("titleJobs.has(sessionID)")
  })

  test("desktop adds one wand icon in session.header with the hover hint", () => {
    const text = readFileSync(resolve(root, "gui/init.ts"), "utf8")
    expect(text).toContain('at: "session.header"')
    expect(text).toContain('help: "重新生成标题"')
    expect(text).toContain('icon: "wand"')
    expect(text).toContain('"PATCH"')
    expect(text).not.toContain("AddMenuItem")
  })
})
