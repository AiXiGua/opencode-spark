import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const files = ["src/tui.tsx", "gui/init.ts", "gui/plugin.toml", "README.md"]

describe("no keyboard shortcut or slash command entry points", () => {
  for (const file of files) {
    test(`${file} does not register Alt+Q, /explain, keybinds, or commands`, () => {
      const text = readFileSync(resolve(root, file), "utf8")
      expect(text).not.toMatch(/alt\+q/i)
      expect(text).not.toContain("/explain")
      expect(text).not.toMatch(/keybind/i)
      expect(text).not.toMatch(/keymap\.layer\(\(\) => \(\{\s*mode: "global"/)
      expect(text).not.toMatch(/AddCommand|slash:|palette:/)
    })
  }
})
