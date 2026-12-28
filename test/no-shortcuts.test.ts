import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const files = ["src/tui.tsx", "gui/init.ts", "gui/plugin.toml", "README.md"]

describe("only the Desktop suggestion has a keyboard shortcut", () => {
  for (const file of files) {
    test(`${file} keeps explanation shortcuts and slash commands disabled`, () => {
      const text = readFileSync(resolve(root, file), "utf8")
      expect(text).not.toMatch(/alt\+q/i)
      expect(text).not.toContain("/explain")
      expect(text).not.toMatch(/keybind/i)
      expect(text).not.toMatch(/keymap\.layer\(\(\) => \(\{\s*mode: "global"/)
      expect(text).not.toMatch(/slash:|palette:/)
      expect(text.match(/AddCommand\s*\(/g) ?? []).toHaveLength(file === "gui/init.ts" ? 1 : 0)
    })
  }
})
