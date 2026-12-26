import { describe, expect, test } from "bun:test"
import tuiPlugin from "../src/tui.js"

describe("TUI plugin module export", () => {
  test("exports a valid @opencode/plugin/tui Definition", () => {
    expect(tuiPlugin).toBeDefined()
    expect(typeof tuiPlugin.id).toBe("string")
    expect(tuiPlugin.id).toBe("opencode.explain-question")
    expect(typeof tuiPlugin.setup).toBe("function")
  })
})
