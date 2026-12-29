import { expect, mock, test } from "bun:test"

// Exercise the composer slot callbacks without mounting a terminal renderer.
mock.module("@opentui/solid/jsx-dev-runtime", () => ({
  jsxDEV: (_: unknown, props: unknown) => props,
  Fragment: Symbol(),
}))
const { default: plugin } = await import("../src/tui.js")

for (const outcome of ["success", "failure", "current failure", "route change"]) {
  test("TUI late send " + outcome + " preserves the next reply and its cache", async () => {
    const listeners = new Map<string, Function>()
    const disk = { json: "[]" }
    const sent = Promise.withResolvers<void>()
    let render!: Function
    let reply = "a"
    let route = "s"
    const cleanup = await plugin.setup({
      options: {},
      storage: { store: () => [disk, async (edit: (draft: typeof disk) => void) => edit(disk)] },
      client: {
        session: {
          get: async () => ({}),
          context: async () => [{ type: "user", text: "hi" }, { type: "assistant", id: reply, time: { completed: Date.now() } }],
          generate: async () => ({ text: "text-" + reply }),
          prompt: () => sent.promise,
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
        slot(slot: { append: string; render: Function }) {
          if (slot.append === "session.composer.top") render = slot.render
          return () => {}
        },
        router: { current: () => ({ type: "session", sessionID: route }) },
        model: { current: () => undefined },
        toast: { show() {} },
      },
    } as unknown as Parameters<typeof plugin.setup>[0])
    const bar = render({ sessionID: "s" })
    const finish = async () => {
      for (const status of ["busy", "idle"]) listeners.get("session.status")!({ data: { sessionID: "s", status } })
      await Bun.sleep(0)
    }
    await finish()
    expect(bar.state().text).toBe("text-a")
    bar.onSend()
    if (outcome === "current failure" || outcome === "route change") {
      if (outcome === "route change") route = "other"
      sent.reject(new Error("failed"))
      await Bun.sleep(0)
      expect(bar.state().text).toBe(outcome === "current failure" ? "text-a" : undefined)
      expect(disk.json).toContain("text-a")
      await cleanup?.()
      return
    }
    reply = "b"
    await finish()
    expect(bar.state().text).toBe("text-b")
    if (outcome === "success") sent.resolve()
    else sent.reject(new Error("late"))
    await Bun.sleep(0)
    expect(bar.state().text).toBe("text-b")
    expect(disk.json).toContain("text-b")
    await cleanup?.()
  })
}
