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

function disk(file: string | null = null) {
  let json = ""
  return {
    Memory: () => ({ Get: () => json, Set: (value: string) => { json = value } }),
    ReadDataFileAsync: async () => file,
    WriteDataFileAsync: async (_: string, value: string) => { file = value; return { ok: true } },
  }
}

function desktop(firstReply?: Promise<string>, App?: ReturnType<typeof disk>) {
  const jobs: Promise<void>[] = []
  Reflect.set(globalThis, "task", { spawn: (job: () => Promise<void>) => jobs.push(job()) })
  const session = { id: "s", busy: false, messages: 2, status: "idle", messagesVersion: 1 }
  const reply = { id: "a", type: "assistant", time: { completed: Date.now() }, content: [{ type: "text", text: "已修复" }] }
  const state = { text: "", preview: "", composing: false, attached: false, focused: false, active: true, shell: false, picker: false, dialog: false, route: "s", focusCalls: 0 }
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
    Focus: () => { state.focusCalls++; state.focused = true },
    Picker: () => state.picker ? "agent" : null,
    Quotable: () => !state.shell,
    InsertText: (text: string) => { state.text += text },
    SetGhostText: (text: string) => { state.preview = text },
    ClearGhostText: () => { state.preview = "" },
  }
  const Sessions = { Changed: signal(), RoutedChanged: signal(), Routed: () => ({ ...session, id: state.route }), Get: () => session }
  const Disposing = signal()
  const forms = signal()
  const prompts: string[] = []
  const notices: string[] = []
  const requests: Array<{ path: string; body: unknown }> = []
  let contextHook: (() => Promise<void>) | undefined
  const onContext = (hook: () => Promise<void>) => { contextHook = hook }
  const Server = {
    Connected: signal(), OnEvent: () => forms, IsLive: () => true, EncodeUri: identity,
    async RequestAsync(method: string, path: string, body: { prompt: string }) {
      if (path === "/api/model") return { ok: false }
      let data: unknown = {}
      if (path.endsWith("/context") && contextHook) await contextHook()
      if (path.endsWith("/context")) data = [
        { id: "u", type: "user", text: "修复登录" },
        reply,
      ]
      if (method === "POST") {
        requests.push({ path, body })
        prompts.push(body.prompt)
        data = { text: prompts.length === 1 ? await (firstReply ?? "添加测试") : "检查改动" }
      }
      return { ok: true, json: { data } }
    },
  }
  const services = { Store: App, App, Composer, Server, Sessions, Dialog: { AnyOpen: () => state.dialog }, Toast: { Info: (title: string) => notices.push(title) } }
  type Command = { id: string; enabled(): boolean; run(): boolean }
  const commands: Command[] = []
  let render: Function
  const view = { Handler: identity, Memo: (_: string, __: string, build: Function) => build() }
  function mount(options: { autoSuggest?: boolean; suggestionIdleTimeout?: number; suggestionCache?: boolean } = {}) {
    init({
      options, Disposing, GetService: (name: keyof typeof services) => services[name],
      CreateSignal: () => ({ Fire() {}, Version: () => 1 }), AddDialog() {},
      AddCommand(command: Command) { commands.push(command) },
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
  function finishTurn() {
    Sessions.Changed.fire({ ...session, status: "busy", busy: true })
    Sessions.Changed.fire(session)
  }
  return { onContext, reply, finishTurn, commands, select, requests, mount, drain, jobs, toolbar, session, state, Composer, Sessions, Disposing, forms, prompts, notices }
}

test("idle reply previews once, wand regenerates, only explicit acceptance inserts", async () => {
  const d = desktop()
  d.mount()
  d.finishTurn()
  await d.drain()
  expect(d.state).toMatchObject({ preview: "添加测试", text: "", focused: false })
  const wand = d.toolbar()
  expect(wand.icon).toBe("wand")
  expect(wand.label).toBe("换一句建议提示词")
  wand.onPress()
  await d.drain()
  expect(d.prompts[1]).toContain("Previous suggestion: 添加测试")
  expect(d.state).toMatchObject({ preview: "检查改动", text: "" })
  d.state.focused = true
  expect(d.commands[0].run()).toBe(true)
  expect(d.state).toMatchObject({ preview: "", text: "检查改动", focused: true })
  expect(d.toolbar().label).toBe("优化提示词")
  expect(d.prompts).toHaveLength(2)
})

test("dismissal suppresses repeat suggestions for the same reply", async () => {
  const d = desktop()
  d.mount()
  d.toolbar().onPress()
  await d.drain()
  d.Composer.TextChanged.fire("x")
  d.Composer.TextChanged.fire("")
  d.finishTurn()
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
        // Neither routing nor a version update alone should restart a prediction.
        await Promise.all(d.jobs.slice(0, 2))
        expect(d.state.preview).toBe("")
        d.Disposing.fire()
      }
      await d.drain()
      expect(d.state).toMatchObject({ preview: "", text: "" })
    }
  })
}

test("autoSuggest false skips idle and route checks but the wand still previews, regenerates and accepts", async () => {
  const d = desktop()
  d.mount({ autoSuggest: false })
  await d.drain()
  d.finishTurn()
  expect(d.jobs).toHaveLength(0)
  d.Sessions.RoutedChanged.fire(d.session)
  await d.drain()
  expect(d.prompts).toHaveLength(0)
  expect(d.toolbar().label).toBe("猜一句提示词")
  d.toolbar().onPress()
  await d.drain()
  expect(d.state).toMatchObject({ preview: "添加测试", text: "" })
  expect(d.toolbar()).toMatchObject({ icon: "wand", label: "换一句建议提示词" })
  d.toolbar().onPress()
  await d.drain()
  expect(d.prompts).toHaveLength(2)
  expect(d.state).toMatchObject({ focused: true, focusCalls: 1 })
  expect(d.commands[0].run()).toBe(true)
  expect(d.state).toMatchObject({ preview: "", text: "检查改动" })
  expect(d.toolbar().label).toBe("优化提示词")
})

test("a manual response never pulls focus back after the user leaves", async () => {
  const reply = Promise.withResolvers<string>()
  const d = desktop(reply.promise)
  d.mount({ autoSuggest: false })
  d.toolbar().onPress()
  expect(d.state.focused).toBe(true)
  d.state.focused = false
  reply.resolve("添加测试")
  await d.drain()
  expect(d.state).toMatchObject({ focused: false, focusCalls: 1, preview: "添加测试" })
  expect(d.commands[0].run()).toBe(false)
})

test("reopening a recent session and idle metadata changes do not schedule a preview", async () => {
  const d = desktop()
  d.mount({ autoSuggest: true })
  d.Sessions.RoutedChanged.fire(d.session)
  d.Sessions.Changed.fire(d.session)
  await d.drain()
  expect(d.prompts).toHaveLength(0)
  d.finishTurn()
  await d.drain()
  expect(d.state.preview).toBe("添加测试")
})

test("Desktop skips a cold reply but the wand can still request it", async () => {
  const d = desktop()
  d.mount({ suggestionIdleTimeout: 1 })
  d.reply.time.completed -= 10_000
  d.finishTurn()
  await d.drain()
  expect(d.prompts).toHaveLength(0)
  d.toolbar().onPress()
  await d.drain()
  expect(d.state.preview).toBe("添加测试")
})

test("Desktop keeps an abstention silent and consumes the reply only once", async () => {
  const d = desktop(Promise.resolve("NO_SUGGESTION"))
  d.mount()
  d.finishTurn()
  await d.drain()
  d.finishTurn()
  await d.drain()
  expect(d.prompts).toHaveLength(1)
  expect(d.state.preview).toBe("")
  expect(d.notices).toEqual([])
  expect(d.commands[0].run()).toBe(false)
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

test("Desktop Tab accepts once without moving focus or sending a prompt", async () => {
  const d = desktop()
  d.mount()
  expect(d.commands).toHaveLength(1)
  const [tab] = d.commands
  expect(tab).toMatchObject({ id: "accept-suggestion", bind: "tab", editable: true, requiresSession: true, hidden: true })
  d.state.focused = true
  expect(tab.enabled()).toBe(false)
  expect(tab.run()).toBe(false)
  d.toolbar().onPress()
  expect(tab.run()).toBe(false)
  await d.drain()
  expect(tab.enabled()).toBe(true)
  expect(tab.run()).toBe(true)
  expect(tab.enabled()).toBe(false)
  expect(tab.run()).toBe(false)
  expect(d.state).toMatchObject({ text: "添加测试", preview: "", focusCalls: 0 })
  expect(d.prompts).toHaveLength(1)
})

test("Tab declines synchronously if focus, route, draft or session changes after enabled", async () => {
  for (const change of [
    { focused: false }, { active: false }, { text: " " }, { text: "用户输入" }, { attached: true },
    { composing: true }, { picker: true }, { dialog: true }, { shell: true }, { route: "other" },
  ]) {
    const d = desktop()
    d.mount()
    d.toolbar().onPress()
    await d.drain()
    const [tab] = d.commands
    d.state.focused = true
    expect(tab.enabled()).toBe(true)
    Object.assign(d.state, change)
    expect(tab.run()).toBe(false)
    expect(tab.enabled()).toBe(false)
    expect(d.state).toMatchObject({ text: change.text ?? "", focusCalls: 1 })
  }
})

test("Tab cannot accept a stale reply, active task, pending question or dismissed suggestion", async () => {
  for (const reason of ["busy", "question", "version", "dismiss", "route", "dispose", "model"]) {
    const d = desktop()
    d.mount()
    d.state.focused = true
    d.toolbar().onPress()
    await d.drain()
    const [tab] = d.commands
    expect(tab.enabled()).toBe(true)
    if (reason === "model") d.select({ providerId: "p", modelId: "other" })
    if (reason === "busy") d.session.busy = true
    if (reason === "question") d.session.status = "waiting-question"
    if (reason === "version") d.session.messagesVersion++
    if (reason === "dismiss") d.Composer.TextChanged.fire("x")
    if (reason === "route") d.Sessions.RoutedChanged.fire(undefined)
    if (reason === "dispose") d.Disposing.fire()
    expect(tab.run()).toBe(false)
    expect(d.state.text).toBe("")
  }
})

test("missing Tab guards skip previews that cannot be accepted", async () => {
  const d = desktop()
  Reflect.deleteProperty(d.Composer, "Quotable")
  d.mount()
  expect(d.commands).toHaveLength(0)
  d.toolbar().onPress()
  await d.drain()
  expect(d.prompts).toHaveLength(0)
  expect(d.notices).toEqual(["无法预览建议"])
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

test("Desktop restores the regenerated preview across routes and restarts until Tab consumes it", async () => {
  const store = disk()
  const first = desktop(undefined, store)
  first.mount()
  first.toolbar().onPress()
  await first.drain()
  first.toolbar().onPress()
  await first.drain()
  first.Sessions.RoutedChanged.fire(undefined)
  first.Sessions.RoutedChanged.fire(first.session)
  await first.drain()
  expect(first.state.preview).toBe("检查改动")
  expect(first.requests).toHaveLength(2)
  first.Disposing.fire()

  const reopened = desktop(undefined, store)
  reopened.reply.time.completed -= 600_000
  reopened.mount()
  await reopened.drain()
  expect(reopened.state).toMatchObject({ preview: "检查改动", text: "", focusCalls: 0 })
  expect(reopened.requests).toHaveLength(0)
  reopened.state.focused = true
  expect(reopened.commands[0].run()).toBe(true)
  await reopened.drain()
  const last = desktop(undefined, store)
  last.mount()
  await last.drain()
  expect(last.state.preview).toBe("")
  expect(last.requests).toHaveLength(0)
})

test("Desktop only restores for an eligible unchanged reply and respects dismissal", async () => {
  const store = disk()
  const first = desktop(undefined, store)
  first.mount()
  first.toolbar().onPress()
  await first.drain()
  for (const reason of ["cache", "auto", "draft", "composing", "attached", "model", "edit", "reply"]) {
    const d = desktop(undefined, store)
    if (reason === "model") d.select({ providerId: "other", modelId: "m" })
    if (reason === "reply") d.reply.id = "new"
    if (reason === "draft") d.state.text = "草稿"
    if (reason === "composing" || reason === "attached") d.state[reason] = true
    d.mount({ autoSuggest: reason !== "auto", suggestionCache: reason !== "cache" })
    if (reason === "edit") {
      d.Composer.TextChanged.fire("x")
      d.Composer.TextChanged.fire("")
    }
    await d.drain()
    expect(d.state.preview).toBe("")
    expect(d.requests).toHaveLength(0)
  }
  expect(await store.ReadDataFileAsync()).toBe("[]")
  const latest = desktop(undefined, store)
  latest.mount()
  latest.toolbar().onPress()
  await latest.drain()
  expect(latest.state.preview).toBeTruthy()
  latest.Composer.TextChanged.fire("x")
  await latest.drain()
  expect(await store.ReadDataFileAsync()).toBe("[]")
})

for (const scenario of ["refresh", "edit", "leave", "new reply", "repeated refresh"]) {
  test("Desktop pending restore: " + scenario, async () => {
    const store = disk()
    const first = desktop(undefined, store)
    first.mount()
    first.toolbar().onPress()
    await first.drain()
    const before = await store.ReadDataFileAsync()
    const d = desktop(undefined, store)
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let reads = 0
    d.onContext(async () => {
      reads++
      started.resolve()
      await resume.promise
      if (scenario === "repeated refresh") {
        d.session.messagesVersion++
        d.Sessions.Changed.fire(d.session)
      }
    })
    d.mount()
    await started.promise
    if (scenario === "edit") d.Composer.TextChanged.fire("typing")
    else if (scenario === "leave") {
      d.state.route = "other"
      d.Sessions.RoutedChanged.fire(undefined)
    } else if (scenario !== "repeated refresh") {
      if (scenario === "new reply") d.reply.id = "next"
      d.session.messagesVersion++
      d.Sessions.Changed.fire(d.session)
    }
    resume.resolve()
    await d.drain()
    expect(d.state.preview).toBe(scenario === "refresh" ? "添加测试" : "")
    expect(d.requests).toHaveLength(0)
    expect(reads).toBeLessThanOrEqual(2)
    if (scenario === "edit") expect(await store.ReadDataFileAsync()).toBe(before)
  })
}

test("Desktop overlapping window writes preserve both dismissal and another session after restart", async () => {
  const store = disk()
  const first = desktop(undefined, store)
  first.mount()
  first.toolbar().onPress()
  await first.drain()
  const write = store.WriteDataFileAsync
  const blocked = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  store.WriteDataFileAsync = async (file, value) => {
    if (value === "[]") {
      blocked.resolve()
      await resume.promise
    }
    return write(file, value)
  }
  first.state.focused = true
  expect(first.commands[0].run()).toBe(true)
  await blocked.promise

  const other = desktop(undefined, store)
  other.session.id = other.state.route = "other"
  other.mount()
  other.toolbar().onPress()
  await other.drain()
  resume.resolve()
  await first.drain()
  const file = await store.ReadDataFileAsync()
  expect(JSON.parse(file!)).toMatchObject([{ session: "other" }])
  const restarted = desktop(undefined, disk(file))
  restarted.session.id = restarted.state.route = "other"
  restarted.mount()
  await restarted.drain()
  expect(restarted.state.preview).toBe("添加测试")
  expect(restarted.requests).toHaveLength(0)
})

test("Desktop typing during a cache lookup with a different model leaves the original preview intact", async () => {
  const store = disk()
  const first = desktop(undefined, store)
  first.mount()
  first.toolbar().onPress()
  await first.drain()
  const original = await store.ReadDataFileAsync()
  const next = disk(original)
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  next.ReadDataFileAsync = async () => {
    started.resolve()
    await resume.promise
    return original
  }
  const d = desktop(undefined, next)
  d.select({ providerId: "other", modelId: "m" })
  d.mount()
  await started.promise
  d.Composer.TextChanged.fire("draft")
  resume.resolve()
  await d.drain()
  expect(d.state.preview).toBe("")
  expect(next.Memory().Get()).toBe(original!)
})
