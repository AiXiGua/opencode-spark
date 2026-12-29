import { expect, test } from "bun:test"
import { suggestionCache } from "../src/core/suggestion-cache.js"
import { summarizeConversation } from "../src/core/suggestion.js"

const messages = [{ type: "user", text: "private" }, { type: "assistant", id: "a", time: { completed: 1 } }]
const summary = summarizeConversation(messages)
const model = { providerID: "p", id: "m", variant: "high" }

function storage() {
  let json = "invalid"
  return { read: async () => json, write: async (value: string) => { json = value } }
}

test("only matching model and reply restore, without persisting the conversation or renewing TTL", async () => {
  const disk = storage()
  const cache = suggestionCache(disk, 10)
  await cache.save("s", model, summary, "继续")
  expect(await disk.read()).not.toContain("private")
  expect(await cache.restore("s", { ...model, variant: "low" }, async () => messages)).toBeUndefined()
  expect((await cache.restore("s", model, async () => messages))?.text).toBe("继续")
  const entries = JSON.parse(await disk.read())
  entries[0].created -= 10_000
  await disk.write(JSON.stringify(entries))
  let reads = 0
  expect(await cache.restore("s", model, async () => { reads++; return messages })).toBeUndefined()
  expect(reads).toBe(0)
  expect(await disk.read()).toBe("[]")
})

test("LRU keeps 200 sessions and a recent hit survives eviction", async () => {
  const disk = storage()
  const cache = suggestionCache(disk, undefined)
  for (let i = 0; i < 200; i++) await cache.save(String(i), model, summary, "继续")
  await cache.restore("0", model, async () => messages)
  await cache.save("200", model, summary, "继续")
  expect(JSON.parse(await disk.read())).toHaveLength(200)
  expect(await cache.restore("1", model, async () => messages)).toBeUndefined()
  expect(await cache.restore("0", model, async () => messages)).toBeDefined()
})

test("dismissal during context validation wins, and disk failure is a miss", async () => {
  const disk = storage()
  const cache = suggestionCache(disk, undefined)
  await cache.save("s", model, summary, "继续")
  expect(await cache.restore("s", model, async () => {
    await cache.forget("s")
    return messages
  })).toBeUndefined()
  disk.read = async () => { throw new Error("unavailable") }
  await cache.save("s", model, summary, "继续")
  expect(await cache.restore("s", model, async () => messages)).toBeUndefined()
})
