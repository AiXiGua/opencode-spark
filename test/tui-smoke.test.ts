import { describe, expect, test } from "bun:test"
import tuiPlugin from "../src/tui.js"

describe("TUI plugin module export", () => {
  test("exports a valid @opencode/plugin/tui Definition", () => {
    expect(tuiPlugin).toBeDefined()
    expect(typeof tuiPlugin.id).toBe("string")
    expect(tuiPlugin.id).toBe("opencode-spark")
    expect(typeof tuiPlugin.setup).toBe("function")
  })
})

test("TUI idle handler scopes the live selection to its session and cancels fallback on model change", async () => {
  const listeners = new Map<string, (event: { data: { sessionID: string; status?: { type: string } } }) => void>()
  const time = { completed: Date.now() - 60_000 }
  const messages = [
    { type: "user", text: "修复登录" },
    { type: "assistant", id: "a", time, content: [{ type: "text", text: "已修复" }] },
  ]
  const saved = { providerID: "saved", id: "model" }
  const selected = { providerID: "live", id: "model", variant: "high" }
  const reply = Promise.withResolvers<{ text: string }>()
  const requests: unknown[] = []
  const cleanup = await tuiPlugin.setup({
    options: { suggestionIdleTimeout: 30 },
    client: {
      session: {
        get: async () => ({ model: saved }),
        context: async () => messages,
        generate: async () => { requests.push("session"); return { text: "fallback" } },
      },
      model: { list: async () => [saved, selected], default: async () => saved },
      agent: { get: async () => ({}) },
      experimental: { generate: { text: (input: unknown) => { requests.push(input); return reply.promise } } },
    },
    data: {
      on(name: string, listener: (event: { data: { sessionID: string; status?: { type: string } } }) => void) {
        listeners.set(name, listener)
        return () => listeners.delete(name)
      },
      session: {
        family: () => [], form: { list: () => [] }, status: () => "idle",
      },
    },
    ui: {
      slot: () => () => {},
      router: { current: () => ({ type: "session", sessionID: "s" }) },
      model: { current: () => ({ providerID: "live", modelID: "model", variant: "high" }) },
    },
  } as unknown as Parameters<typeof tuiPlugin.setup>[0])
  const fire = (name: string, sessionID: string) => listeners.get(name)!({ data: { sessionID } })
  fire("session.idle", "s")
  await Bun.sleep(0)
  expect(requests).toHaveLength(0)
  listeners.get("session.status")!({ data: { sessionID: "s", status: { type: "busy" } } })
  fire("session.idle", "s")
  await Bun.sleep(0)
  expect(requests).toHaveLength(0)
  time.completed = Date.now()
  listeners.get("session.status")!({ data: { sessionID: "s", status: { type: "busy" } } })
  fire("session.idle", "other")
  listeners.get("session.status")!({ data: { sessionID: "s", status: { type: "idle" } } })
  fire("session.idle", "s")
  await Bun.sleep(0)
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({ model: selected })
  fire("session.model.selected", "s")
  reply.resolve({ text: "" })
  await Bun.sleep(0)
  expect(requests).toHaveLength(1)
  await cleanup?.()
  expect(listeners.size).toBe(0)
})

test("autoSuggest false skips both TUI idle events before reading the session", async () => {
  const listeners = new Map<string, Function>()
  const slots: string[] = []
  let reads = 0
  const cleanup = await tuiPlugin.setup({
    options: { autoSuggest: false },
    client: { session: { get: async () => { reads++; return {} } } },
    data: {
      on(name: string, listener: Function) {
        listeners.set(name, listener)
        return () => listeners.delete(name)
      },
      session: {
        family: () => [], form: { list: () => [] }, status: () => "idle",
      },
    },
    ui: {
      slot: ({ append }: { append: string }) => { slots.push(append); return () => {} },
      router: { current: () => ({ type: "session", sessionID: "s" }) },
    },
  } as unknown as Parameters<typeof tuiPlugin.setup>[0])
  listeners.get("session.status")!({ data: { sessionID: "s", status: { type: "busy" } } })
  for (const name of ["session.idle", "session.status"]) {
    listeners.get(name)!({ data: { sessionID: "s", status: "idle" } })
  }
  expect(reads).toBe(0)
  expect(slots).toContain("prompt.footer")
  await cleanup?.()
})

test("TUI durable store restores on setup without generation and evicts superseded replies", async () => {
  const disk = { json: "[]" }
  const listeners = new Map<string, Function>()
  const assistant = { type: "assistant", id: "a", time: { completed: Date.now() } }
  let generations = 0
  let contexts = 0
  const mount = () => tuiPlugin.setup({
    options: {},
    storage: { store: () => [disk, async (edit: (draft: typeof disk) => void) => edit(disk)] },
    client: {
      session: {
        get: async () => ({}),
        context: async () => { contexts++; return [{ type: "user", text: "问题" }, assistant] },
        generate: async () => { generations++; return { text: "继续" } },
      },
      model: { list: async () => { throw new Error("offline") } },
    },
    data: {
      on(name: string, listener: Function) {
        listeners.set(name, listener)
        return () => listeners.delete(name)
      },
      session: { family: () => [], form: { list: () => [] }, status: () => "idle" },
    },
    ui: {
      slot: () => () => {},
      router: { current: () => ({ type: "session", sessionID: "s" }) },
      model: { current: () => undefined },
    },
  } as unknown as Parameters<typeof tuiPlugin.setup>[0])
  const cleanup = await mount()
  listeners.get("session.status")!({ data: { sessionID: "s", status: "busy" } })
  listeners.get("session.idle")!({ data: { sessionID: "s" } })
  await Bun.sleep(0)
  expect(disk.json).toContain("继续")
  await cleanup?.()
  const close = await mount()
  await Bun.sleep(0)
  expect(contexts).toBe(2)
  expect(generations).toBe(1)
  await close?.()
  assistant.id = "b"
  const last = await mount()
  await Bun.sleep(0)
  expect(disk.json).toBe("[]")
  expect(generations).toBe(1)
  await last?.()
})
