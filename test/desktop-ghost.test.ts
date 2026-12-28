import { afterEach, expect, mock, test } from "bun:test"

// Load the actual GUI entry with the two virtual host modules supplied by Desktop.
const identity = (value: unknown) => value
mock.module("@opencode/plugin", () => ({ default: { defineWindow: identity } }))
mock.module("@opencode/ui", () => ({
  default: { button: identity, loader: identity, row: (_: unknown, children: unknown[]) => children },
}))
const entry = "../gui/init.ts"
const { default: init } = await import(entry)

function signal() {
  const listeners: Array<(value: unknown) => void> = []
  return {
    Connect: (listener: (value: unknown) => void) => listeners.push(listener),
    fire: (value?: unknown) => listeners.forEach((listener) => listener(value)),
  }
}

const originalTask = Reflect.get(globalThis, "task")
afterEach(() => {
  if (originalTask === undefined) Reflect.deleteProperty(globalThis, "task")
  else Reflect.set(globalThis, "task", originalTask)
})

function desktop(firstReply?: Promise<string>) {
  const jobs: Promise<void>[] = []
  Reflect.set(globalThis, "task", { spawn: (job: () => Promise<void>) => jobs.push(job()) })
  const session = { id: "s", messages: 2, status: "idle", messagesVersion: 1 }
  const state = { text: "", preview: "", composing: false, attached: false, focused: false, active: true }
  let model: { providerId: string; modelId: string; variant?: string } | undefined
  const Composer = {
    Model: () => model,
    TextChanged: signal(),
    Submitted: signal(),
    Text: () => state.text,
    IsEmpty: () => !state.text && !state.attached,
    Active: () => state.active,
    Composing: () => state.composing,
    Focused: () => state.focused,
    Focus: () => { state.focused = true },
    InsertText: (text: string) => { state.text += text },
    SetGhostText: (text: string) => { state.preview = text },
    ClearGhostText: () => { state.preview = "" },
  }
  const Sessions = { Changed: signal(), RoutedChanged: signal(), Routed: () => session, Get: () => session }
  const Disposing = signal()
  const forms = signal()
  const prompts: string[] = []
  const notices: string[] = []
  const requests: Array<{ path: string; body: unknown }> = []
  const Server = {
    Connected: signal(), OnEvent: () => forms, IsLive: () => true, EncodeUri: identity,
    async RequestAsync(method: string, path: string, body: { prompt: string }) {
      if (path === "/api/model") return { ok: false }
      let data: unknown = {}
      if (path.endsWith("/context")) data = [
        { id: "u", type: "user", text: "修复登录" },
        { id: "a", type: "assistant", content: [{ type: "text", text: "已修复" }] },
      ]
      if (method === "POST") {
        requests.push({ path, body })
        prompts.push(body.prompt)
        data = { text: prompts.length === 1 ? await (firstReply ?? "添加测试") : "检查改动" }
      }
      return { ok: true, json: { data } }
    },
  }
  const services = { Composer, Server, Sessions, Toast: { Info: (title: string) => notices.push(title) } }
  let render: Function
  const view = { Handler: identity, Memo: (_: string, __: string, build: Function) => build() }
  function mount() {
    init({
      options: {}, Disposing, GetService: (name: keyof typeof services) => services[name],
      CreateSignal: () => ({ Fire() {}, Version: () => 1 }), AddDialog() {},
      AddSlot(slot: { id: string; render: Function }) {
        if (slot.id === "suggest-prompt") render = slot.render
      },
    })
  }
  const toolbar = () => render(view, { sessionId: session.id })
  async function drain() {
    while (jobs.length) await jobs.shift()
  }
  const select = (value: typeof model) => { model = value }
  return { select, requests, mount, drain, jobs, toolbar, session, state, Composer, Sessions, Disposing, forms, prompts, notices }
}

test("idle reply previews once, wand regenerates, only explicit acceptance inserts", async () => {
  const d = desktop()
  d.mount()
  d.Sessions.Changed.fire(d.session)
  await d.drain()
  expect(d.state).toMatchObject({ preview: "添加测试", text: "", focused: false })
  const [stale, , wand] = d.toolbar()
  expect(wand.label).toBe("换一句建议提示词")
  wand.onPress()
  await d.drain()
  expect(d.prompts[1]).toContain("Previous suggestion: 添加测试")
  stale.onPress()
  expect(d.state).toMatchObject({ preview: "检查改动", text: "" })
  d.toolbar()[0].onPress()
  expect(d.state).toMatchObject({ preview: "", text: "检查改动", focused: true })
  expect(d.toolbar().label).toBe("优化提示词")
  expect(d.prompts).toHaveLength(2)
})

test("dismissal suppresses repeat suggestions for the same reply", async () => {
  const d = desktop()
  d.mount()
  d.toolbar().onPress()
  await d.drain()
  d.toolbar()[1].onPress()
  d.Sessions.Changed.fire(d.session)
  await d.drain()
  expect(d.state.preview).toBe("")
  expect(d.prompts).toHaveLength(1)
})

for (const reason of ["edit", "route", "busy", "question", "submit", "dispose", "version"]) {
  test(reason + " invalidates in-flight requests and visible previews", async () => {
    for (const visible of [false, true]) {
      const d = desktop()
      d.mount()
      d.toolbar().onPress()
      if (visible) await d.drain()
      if (reason === "edit") {
        d.Composer.TextChanged.fire("x")
        d.Composer.TextChanged.fire("")
      } else if (reason === "route") {
        d.Sessions.RoutedChanged.fire(undefined)
        d.Sessions.RoutedChanged.fire(d.session)
      } else if (reason === "question") {
        d.forms.fire({ type: "form.created", data: { form: { sessionID: "s", id: "q", fields: [{}], metadata: { kind: "question" } } } })
      } else if (reason === "submit") d.Composer.Submitted.fire()
      else if (reason === "dispose") d.Disposing.fire()
      else {
        if (reason === "version") d.session.messagesVersion++
        d.session.status = reason === "busy" ? "busy" : "idle"
        d.Sessions.Changed.fire(d.session)
      }
      expect(d.state.preview).toBe("")
      if (reason === "route" || reason === "version") {
        // A fresh auto check may run for the new route/version. Finish the original jobs first.
        await Promise.all(d.jobs.slice(0, 2))
        expect(d.state.preview).toBe("")
        d.Disposing.fire()
      }
      await d.drain()
      expect(d.state).toMatchObject({ preview: "", text: "" })
    }
  })
}

test("rechecks draft, attachments, IME and active composer at acceptance", async () => {
  for (const change of [{ text: "我的输入" }, { attached: true }, { composing: true }, { active: false }]) {
    const d = desktop()
    d.mount()
    d.toolbar().onPress()
    await d.drain()
    const accept = d.toolbar()[0]
    Object.assign(d.state, change)
    accept.onPress()
    expect(d.state).toMatchObject({ preview: "", text: change.text ?? "" })
  }
})

test("missing ghost API skips generation and explains manual failure", async () => {
  const d = desktop()
  Reflect.deleteProperty(d.Composer, "SetGhostText")
  d.mount()
  d.Sessions.Changed.fire(d.session)
  d.toolbar().onPress()
  await d.drain()
  expect(d.prompts).toHaveLength(0)
  expect(d.notices).toEqual(["无法预览建议"])
  expect(d.state.text).toBe("")
})

test("an older response cannot replace a newer preview after typing and clearing", async () => {
  const first = Promise.withResolvers<string>()
  const d = desktop(first.promise)
  d.mount()
  d.toolbar().onPress()
  await Bun.sleep(0)
  expect(d.prompts).toHaveLength(1)
  d.Composer.TextChanged.fire("x")
  d.Composer.TextChanged.fire("")
  d.toolbar().onPress()
  await d.jobs.at(-1)
  expect(d.state.preview).toBe("检查改动")
  first.resolve("迟到的建议")
  await d.drain()
  expect(d.state).toMatchObject({ preview: "检查改动", text: "" })
})

test("desktop passes the live model to explicit generation and ignores late variant changes", async () => {
  const reply = Promise.withResolvers<string>()
  const d = desktop(reply.promise)
  d.select({ providerId: "p", modelId: "m", variant: "high" })
  d.mount()
  d.toolbar().onPress()
  await Bun.sleep(0)
  expect(d.requests[0]).toMatchObject({
    path: "/api/experimental/generate/text",
    body: { model: { providerID: "p", id: "m", variant: "high" } },
  })
  d.select({ providerId: "p", modelId: "m", variant: "low" })
  reply.resolve("旧建议")
  await d.drain()
  expect(d.state.preview).toBe("")
  expect(d.requests).toHaveLength(1)
})
