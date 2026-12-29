import plugin from "@opencode/plugin"
import { previewRevision, suggestionCache } from "./suggestion-cache"
import ui from "@opencode/ui"
import {
  buildExplainPrompt,
  clampQuestionIndex,
  extractFormsList,
  extractGenerateText,
  getSelectedQuestion,
  isQuestionForm,
  normalizeQuestionForm,
  pickActiveQuestionForm,
  questionCacheKey,
  questionFormSignature,
  questionPositionText,
  questionSwitcherLabel,
  stepQuestionIndex,
  type GuiExplainEntry,
  type GuiForm,
} from "./core"
import { decideTitleApply, sanitizeGeneratedTitle } from "./title"
import { generateTitleText, type TitleApi } from "./title-generate"
import {
  alreadySuggested,
  canAutoSuggest,
  generateSuggestion,
  sameSuggestionModel,
  NoSuggestionModelError,
} from "./suggestion"
import { canApplyOptimized, decideWandMode, optimizePrompt, wandTooltip } from "./optimize"

const DIALOG_ID = "explain-dialog"

export default plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal()

  const languageOption =
    typeof ctx.options.language === "string" && ctx.options.language.trim()
      ? ctx.options.language.trim()
      : undefined

  // Active pending question form per sessionId
  const activeForms: Record<string, GuiForm | null> = {}
  // Track which sessions we've synced at least once
  const fetchedSessions: Record<string, boolean> = {}
  // In-flight form sync guard
  const syncingSessions: Record<string, boolean> = {}
  // Per-question explanation state, keyed by questionCacheKey(form, index)
  const cache: Record<string, GuiExplainEntry> = {}
  // Per-form-signature inline expand state
  const expanded: Record<string, boolean> = {}
  // Per-form-signature selected question index (a new form starts at 0)
  const selected: Record<string, number> = {}
  // Form currently shown in the modal dialog
  let dialogSessionId: string | null = null

  function questionCount(form: GuiForm): number {
    return normalizeQuestionForm(form).length
  }

  function selectedIndex(form: GuiForm): number {
    return clampQuestionIndex(selected[questionFormSignature(form)] ?? 0, questionCount(form))
  }

  function getEntry(key: string): GuiExplainEntry {
    return cache[key] ?? { status: "idle", attempt: 0 }
  }

  function dropFormState(form: GuiForm) {
    const prefix = `${form.id}:`
    for (const key of Object.keys(cache)) {
      if (key.startsWith(prefix)) delete cache[key]
    }
    for (const key of Object.keys(expanded)) {
      if (key.startsWith(prefix)) delete expanded[key]
    }
    for (const key of Object.keys(selected)) {
      if (key.startsWith(prefix)) delete selected[key]
    }
  }

  function clearFormState(sessionId: string, formId?: string) {
    const current = activeForms[sessionId]
    if (formId && current && current.id !== formId) return
    if (current) dropFormState(current)
    activeForms[sessionId] = null
    if (dialogSessionId === sessionId && Dialog.IsOpen(DIALOG_ID)) {
      Dialog.Close()
      dialogSessionId = null
    }
    changed.Fire()
  }

  function syncSessionForm(sessionId: string) {
    if (!sessionId || syncingSessions[sessionId] || !Server.IsLive()) return
    syncingSessions[sessionId] = true
    task.spawn(async () => {
      try {
        const res = await Server.RequestAsync("GET", `/api/session/${Server.EncodeUri(sessionId)}/form`)
        fetchedSessions[sessionId] = true
        if (res.ok) {
          const form = pickActiveQuestionForm(extractFormsList(res.json))
          const prev = activeForms[sessionId]
          const prevId = prev ? prev.id : null
          const nextId = form ? form.id : null
          activeForms[sessionId] = form
          if (!form && sessionId === routedSessionId()) restoreSuggestion(sessionId)
          if (form && sessionId === routedSessionId()) cancelSuggestion()
          if (prev && prevId !== nextId) {
            dropFormState(prev)
          }
          if (prevId !== nextId) {
            changed.Fire()
          }
        }
      } finally {
        syncingSessions[sessionId] = false
      }
    })
  }

  function requestExplanation(form: GuiForm, index: number, force = false) {
    const key = questionCacheKey(form, index)
    const prev = getEntry(key)
    if (!force && (prev.status === "ready" || prev.status === "loading")) return
    if (!Server.IsLive()) {
      cache[key] = { status: "error", attempt: prev.attempt + 1, error: "当前未连接到 OpenCode 服务。" }
      changed.Fire()
      return
    }
    const attempt = prev.attempt + 1
    cache[key] = { status: "loading", text: prev.text, attempt }
    changed.Fire()

    task.spawn(async () => {
      const prompt = buildExplainPrompt(form, index, languageOption)
      const res = await Server.RequestAsync(
        "POST",
        `/api/session/${Server.EncodeUri(form.sessionID)}/generate`,
        { prompt },
      )
      const latest = cache[key]
      if (!latest || latest.attempt !== attempt) return
      if (!res.ok) {
        const msg = res.error && res.error.trim() ? res.error.trim() : "生成解释失败，请稍后重试。"
        cache[key] = { status: "error", text: latest.text, error: msg, attempt }
        changed.Fire()
        return
      }
      const text = extractGenerateText(res.json)
      if (!text) {
        cache[key] = { status: "error", text: latest.text, error: "模型返回了空内容，请点击重试。", attempt }
        changed.Fire()
        return
      }
      cache[key] = { status: "ready", text, attempt }
      changed.Fire()
    })
  }

  function ensureExplanation(form: GuiForm, index: number) {
    const entry = getEntry(questionCacheKey(form, index))
    if (entry.status !== "ready" && entry.status !== "loading") {
      requestExplanation(form, index, false)
    }
  }

  function toggleInline(form: GuiForm) {
    const formKey = questionFormSignature(form)
    const next = !expanded[formKey]
    expanded[formKey] = next
    changed.Fire()
    if (next) ensureExplanation(form, selectedIndex(form))
  }

  // Switching while collapsed only changes the selection (no API call);
  // switching while expanded shows the cached explanation or generates it.
  function stepSelection(form: GuiForm, delta: number) {
    const formKey = questionFormSignature(form)
    const next = stepQuestionIndex(selectedIndex(form), delta, questionCount(form))
    selected[formKey] = next
    changed.Fire()
    if (expanded[formKey] === true || (dialogSessionId === form.sessionID && Dialog.IsOpen(DIALOG_ID))) {
      ensureExplanation(form, next)
    }
  }

  function openDialog(form: GuiForm) {
    dialogSessionId = form.sessionID
    ensureExplanation(form, selectedIndex(form))
    Dialog.Open(DIALOG_ID, { sessionId: form.sessionID })
  }

  function switcherNodes(view: View, form: GuiForm): UiNode[] {
    const count = questionCount(form)
    if (count <= 1) return []
    const index = selectedIndex(form)
    const label = questionSwitcherLabel(getSelectedQuestion(form, index), 28)
    const nodes: UiNode[] = [
      ui.button({
        text: "‹",
        size: "small",
        variant: "ghost",
        help: "上一题",
        onPress: view.Handler(() => stepSelection(form, -1)),
      }),
      ui.text(questionPositionText(index, count), { size: 12, color: "text-base" }),
      ui.button({
        text: "›",
        size: "small",
        variant: "ghost",
        help: "下一题",
        onPress: view.Handler(() => stepSelection(form, 1)),
      }),
    ]
    if (label) {
      nodes.push(ui.text(`· ${label}`, { size: 12, color: "text-weak", truncate: true, shrink: true, minW: 0 }))
    }
    return nodes
  }

  function dialogTitle(form: GuiForm): string {
    const count = questionCount(form)
    const index = selectedIndex(form)
    const label = questionSwitcherLabel(getSelectedQuestion(form, index), 48)
    if (count > 1) {
      return `问题解释 · 第 ${questionPositionText(index, count)} 题${label ? ` · ${label}` : ""}`
    }
    return `问题解释${label ? ` · ${label}` : ""}`
  }

  // Subscribe to server form lifecycle events
  Server.OnEvent("form.").Connect((ev) => {
    const data = ev.data as Record<string, unknown> | undefined
    if (ev.type === "form.created" && data && isQuestionForm(data.form)) {
      const form = data.form
      const prev = activeForms[form.sessionID]
      if (prev && prev.id !== form.id) dropFormState(prev)
      activeForms[form.sessionID] = form
      if (form.sessionID === routedSessionId()) cancelSuggestion()
      fetchedSessions[form.sessionID] = true
      changed.Fire()
      return
    }
    if (ev.type === "form.replied" || ev.type === "form.cancelled") {
      const sid = typeof data?.sessionID === "string" ? data.sessionID : undefined
      const fid = typeof data?.id === "string" ? data.id : undefined
      if (sid) clearFormState(sid, fid)
    }
  })

  Sessions.RoutedChanged.Connect((session) => {
    if (session?.id) {
      syncSessionForm(session.id)
    }
  })

  Sessions.Changed.Connect((session) => {
    if (!session?.id) return
    if (session.status === "waiting-question") {
      syncSessionForm(session.id)
    } else if (activeForms[session.id]) {
      // Session left waiting-question; re-check so stale bars never linger
      syncSessionForm(session.id)
    }
  })

  const initial = Sessions.Routed()
  if (initial?.id) {
    syncSessionForm(initial.id)
  }

  // Inline expandable bar right above the question card in composer.before
  ctx.AddSlot({
    id: "explain-bar",
    at: "composer.before",
    render: (view, props) => {
      if (props.draft || !props.sessionId) return null
      const sessionId = props.sessionId
      if (!fetchedSessions[sessionId]) {
        syncSessionForm(sessionId)
      }
      const form = activeForms[sessionId]
      const ver = changed.Version()
      if (!form) return null

      const formKey = questionFormSignature(form)
      const count = questionCount(form)
      const index = selectedIndex(form)
      const isOpen = expanded[formKey] === true
      const entry = getEntry(questionCacheKey(form, index))

      return view.Memo(
        `explain-bar-${sessionId}`,
        `${ver}:${formKey}:${index}:${isOpen}:${entry.status}:${entry.attempt}`,
        () => {
          const headerRight: UiNode[] = []
          if (isOpen) {
            if (entry.status === "ready" || entry.status === "error") {
              headerRight.push(
                ui.button({
                  text: entry.status === "error" ? "重试" : "重新生成",
                  size: "small",
                  variant: "ghost",
                  onPress: view.Handler(() => requestExplanation(form, selectedIndex(form), true)),
                }),
              )
            }
            headerRight.push(
              ui.button({
                text: "弹窗查看",
                size: "small",
                variant: "ghost",
                onPress: view.Handler(() => openDialog(form)),
              }),
            )
          }

          const multi = count > 1
          const children: UiNode[] = [
            ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
              ui.row({ align: "center", gap: 4, shrink: true, minW: 0 }, [
                ui.row(
                  {
                    role: "button",
                    align: "center",
                    gap: 6,
                    px: 8,
                    py: 4,
                    radius: 6,
                    hover: "surface-hover",
                    press: "surface-press",
                    cursor: "pointer",
                    onPress: view.Handler(() => toggleInline(form)),
                  },
                  [
                    ui.icon("wand", { size: 14, color: "icon-base" }),
                    ui.text(
                      isOpen ? (multi ? "收起这题解释" : "收起问题解释") : multi ? "解释这题" : "解释这个问题",
                      {
                        size: 13,
                        weight: "medium",
                        color: "text-base",
                      },
                    ),
                  ],
                ),
                ...switcherNodes(view, form),
              ]),
              ui.row({ align: "center", gap: 4 }, headerRight),
            ]),
          ]

          if (isOpen) {
            if (entry.status === "loading") {
              children.push(
                ui.row({ w: "full", align: "center", gap: 8, px: 8, py: 6 }, [
                  ui.loader(),
                  ui.text(
                    multi
                      ? `正在结合当前会话上下文分析第 ${questionPositionText(index, count)} 题与各选项含义…`
                      : "正在结合当前会话上下文分析题目与各选项含义…",
                    {
                      size: 12,
                      color: "text-weak",
                    },
                  ),
                ]),
              )
            } else if (entry.status === "error") {
              children.push(
                ui.col({ w: "full", px: 8, py: 6, gap: 6 }, [
                  ui.text(`解释生成失败：${entry.error ?? "未知错误"}`, {
                    size: 12,
                    color: "status-danger",
                  }),
                ]),
              )
            } else if (entry.status === "ready" && entry.text) {
              children.push(
                ui.col(
                  {
                    w: "full",
                    maxH: 260,
                    scrollY: true,
                    px: 10,
                    py: 8,
                    radius: 6,
                    fill: "surface-1",
                  },
                  [
                    ui.markdown({
                      source: entry.text,
                      size: "small",
                      lineHeight: 20,
                      w: "full",
                    }),
                  ],
                ),
              )
            }
          }

          return ui.frame(
            {
              direction: "col",
              w: "full",
              px: 8,
              py: 6,
              gap: 6,
              radius: 10,
              fill: "surface-2",
              border: "border-base",
              borderWidth: 1,
            },
            children,
          )
        },
      )
    },
  })

  // Modal dialog for reading longer explanations comfortably
  ctx.AddDialog({
    id: DIALOG_ID,
    title: "问题解释",
    size: "large",
    render: (view) => {
      const sid = dialogSessionId ?? Sessions.Routed()?.id ?? ""
      const form = sid ? activeForms[sid] : null
      const ver = changed.Version()
      if (!form) {
        return ui.col({ w: "full", pad: 16, gap: 12 }, [
          ui.text("当前没有待回答的问题。", { size: 13, color: "text-weak" }),
          ui.row({ w: "full", justify: "end" }, [
            ui.button({
              text: "关闭",
              size: "small",
              onPress: view.Handler(() => Dialog.Close()),
            }),
          ]),
        ])
      }

      const formKey = questionFormSignature(form)
      const index = selectedIndex(form)
      const entry = getEntry(questionCacheKey(form, index))

      return view.Memo(
        `explain-dialog-${sid}`,
        `${ver}:${formKey}:${index}:${entry.status}:${entry.attempt}`,
        () => {
          let body: UiNode
          if (entry.status === "loading") {
            body = ui.row({ w: "full", align: "center", gap: 8, py: 12 }, [
              ui.loader(),
              ui.text("正在结合当前会话上下文分析题目与各选项含义…", {
                size: 13,
                color: "text-weak",
              }),
            ])
          } else if (entry.status === "error") {
            body = ui.text(`解释生成失败：${entry.error ?? "未知错误"}`, {
              size: 13,
              color: "status-danger",
            })
          } else if (entry.status === "ready" && entry.text) {
            body = ui.col(
              {
                w: "full",
                maxH: 480,
                scrollY: true,
                px: 12,
                py: 10,
                radius: 8,
                fill: "surface-1",
              },
              [
                ui.markdown({
                  source: entry.text,
                  size: "normal",
                  lineHeight: 22,
                  w: "full",
                }),
              ],
            )
          } else {
            body = ui.text("点击下方按钮生成问题解释。", { size: 13, color: "text-weak" })
          }

          const titleNodes: UiNode[] = [
            ui.icon("wand", { size: 16, color: "icon-base" }),
            ui.text(dialogTitle(form), { size: 14, weight: "semibold", color: "text-base", shrink: true, minW: 0 }),
          ]
          if (questionCount(form) > 1) {
            titleNodes.push(
              ui.button({
                text: "‹",
                size: "small",
                variant: "ghost",
                help: "上一题",
                onPress: view.Handler(() => stepSelection(form, -1)),
              }),
              ui.button({
                text: "›",
                size: "small",
                variant: "ghost",
                help: "下一题",
                onPress: view.Handler(() => stepSelection(form, 1)),
              }),
            )
          }

          return ui.col({ w: "full", pad: 16, gap: 12 }, [
            ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
              ui.row({ align: "center", gap: 6, shrink: true, minW: 0 }, titleNodes),
              ui.row({ align: "center", gap: 6 }, [
                ui.button({
                  text: entry.status === "error" ? "重试" : "重新生成",
                  size: "small",
                  variant: "ghost",
                  disabled: entry.status === "loading",
                  onPress: view.Handler(() => requestExplanation(form, selectedIndex(form), true)),
                }),
                ui.button({
                  text: "关闭",
                  size: "small",
                  onPress: view.Handler(() => Dialog.Close()),
                }),
              ]),
            ]),
            body,
          ])
        },
      )
    },
    onDismiss: () => {
      dialogSessionId = null
    },
  })

  // ---- Session title regeneration (session.header wand icon) ----
  // One in-flight request per session, bound to the session that started it.
  const titleJobs: Record<string, boolean> = {}

  function sessionPath(sessionId: string): string {
    return `/api/session/${Server.EncodeUri(sessionId)}`
  }

  function readSessionTitle(json: unknown): string | undefined {
    if (!json || typeof json !== "object") return undefined
    const record = json as Record<string, unknown>
    const info =
      record.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : record
    return typeof info.title === "string" ? info.title : undefined
  }

  async function fetchSessionTitle(sessionId: string): Promise<string | undefined> {
    const res = await Server.RequestAsync("GET", sessionPath(sessionId))
    if (!res.ok) throw new Error(res.error && res.error.trim() ? res.error.trim() : `读取会话失败（HTTP ${res.status}）`)
    return readSessionTitle(res.json)
  }

  async function fetchSession(sessionId: string): Promise<unknown> {
    const res = await Server.RequestAsync("GET", sessionPath(sessionId))
    if (!res.ok) throw new Error(res.error && res.error.trim() ? res.error.trim() : `读取会话失败（HTTP ${res.status}）`)
    return res.json
  }

  function locationQuery(directory?: string): string {
    return directory ? `?location[directory]=${Server.EncodeUri(directory)}` : ""
  }

  async function getJson(path: string): Promise<unknown> {
    const res = await Server.RequestAsync("GET", path)
    if (!res.ok) throw new Error(res.error && res.error.trim() ? res.error.trim() : `HTTP ${res.status}`)
    return res.json
  }

  async function postJson(path: string, body: unknown): Promise<unknown> {
    const res = await Server.RequestAsync("POST", path, body)
    if (!res.ok) throw new Error(res.error && res.error.trim() ? res.error.trim() : `HTTP ${res.status}`)
    return res.json
  }

  const titleApi: TitleApi = {
    getSession: (id) => fetchSession(id),
    getContext: (id) => getJson(`${sessionPath(id)}/context`),
    listModels: (directory) => getJson(`/api/model${locationQuery(directory)}`),
    defaultModel: (directory) => getJson(`/api/model/default${locationQuery(directory)}`),
    getAgent: (agentID, directory) => getJson(`/api/agent/${Server.EncodeUri(agentID)}${locationQuery(directory)}`),
    generateText: (input) => postJson("/api/experimental/generate/text", input),
    generateInSession: (id, prompt) => postJson(`${sessionPath(id)}/generate`, { prompt }),
  }

  function regenerateTitle(sessionId: string) {
    if (!sessionId || titleJobs[sessionId]) return
    if (!Server.IsLive()) {
      Toast.Show({ title: "重新生成标题失败", description: "当前未连接到 OpenCode 服务，已保留原标题。", variant: "error" })
      return
    }
    titleJobs[sessionId] = true
    changed.Fire()
    task.spawn(async () => {
      try {
        const sessionInfo = await fetchSession(sessionId)
        const titleAtStart = readSessionTitle(sessionInfo)
        const result = await generateTitleText(titleApi, sessionId, {
          language: languageOption,
          currentTitle: titleAtStart,
          session: sessionInfo,
        })
        const generated = sanitizeGeneratedTitle(result.text)
        if (!generated) {
          Toast.Show({ title: "重新生成标题失败", description: "模型返回了空内容，已保留原标题。", variant: "error" })
          return
        }
        // Re-read right before writing so a manual rename during generation is not overwritten.
        const titleNow = await fetchSessionTitle(sessionId)
        const decision = decideTitleApply(titleAtStart, titleNow, generated)
        if (decision === "renamed") {
          Toast.Info("标题未更改", "生成期间标题已被修改，已保留修改后的标题。")
          return
        }
        if (decision === "unchanged") {
          Toast.Info("标题没有变化", generated)
          return
        }
        const patch = await Server.RequestAsync("PATCH", sessionPath(sessionId), { title: generated })
        if (!patch.ok) {
          const msg = patch.error && patch.error.trim() ? patch.error.trim() : `HTTP ${patch.status}`
          Toast.Show({ title: "更新标题失败", description: `${msg}，已保留原标题。`, variant: "error" })
          return
        }
        Toast.Success("标题已更新", generated)
      } catch (cause) {
        const msg = cause instanceof Error && cause.message ? cause.message : String(cause)
        Toast.Show({ title: "重新生成标题失败", description: `${msg}，已保留原标题。`, variant: "error" })
      } finally {
        delete titleJobs[sessionId]
        changed.Fire()
      }
    })
  }

  ctx.AddSlot({
    id: "title-regenerate",
    at: "session.header",
    render: (view, props) => {
      const sessionId = props.sessionId
      if (!sessionId) return null
      const busy = titleJobs[sessionId] === true
      const ver = changed.Version()
      return view.Memo(`title-regenerate-${sessionId}`, `${ver}:${busy}:${props.compact === true}`, () =>
        busy
          ? ui.row({ align: "center", px: 4, help: "正在生成标题…" }, [ui.loader({ w: 14, h: 14 })])
          : ui.button({
              icon: "wand",
              variant: "ghost",
              size: "small",
              help: "重新生成标题",
              label: "重新生成标题",
              onPress: view.Handler(() => regenerateTitle(sessionId)),
            }),
      )
    },
  })

  // ---- Next-prompt suggestion (ghost text + composer.toolbar wand) ----
  const Composer = ctx.GetService("Composer")

  // ---- Wand: optimize the user's draft prompt ----
  const optimizing: Record<string, boolean> = {}

  function wandKey(sessionId: string | undefined): string {
    return sessionId ? sessionId : "draft:" + (Composer.Directory() || "")
  }

  function optimizeDraft(sessionId: string | undefined) {
    const key = wandKey(sessionId)
    if (optimizing[key] || pending?.id === key) return
    if (!Server.IsLive()) {
      Toast.Show({ title: "优化提示词失败", description: "当前未连接到 OpenCode 服务，已保留输入框原有内容。", variant: "error" })
      return
    }
    const textAtClick = Composer.Text()
    if (!textAtClick.trim()) return
    let directory: string | undefined
    try {
      directory = Composer.Directory() || undefined
    } catch {
      directory = undefined
    }
    optimizing[key] = true
    changed.Fire()
    task.spawn(async () => {
      try {
        const result = await optimizePrompt(titleApi, {
          sessionID: sessionId,
          directory,
          draft: textAtClick,
          language: languageOption,
        })
        if (!result.text) {
          Toast.Show({ title: "优化提示词失败", description: "模型返回了空内容，已保留输入框原有内容。", variant: "error" })
          return
        }
        const sameTarget = sessionId ? routedSessionId() === sessionId : !routedSessionId() && wandKey(undefined) === key
        if (
          !canApplyOptimized({
            sameTarget,
            composing: composerComposing(),
            textAtClick,
            textNow: Composer.Text(),
          })
        ) {
          Toast.Info("优化结果未填入", "生成期间输入内容或会话已变化，已保留输入框当前内容。")
          return
        }
        Composer.SetText(result.text)
        // The optimized text is the user's own prompt: the next click optimizes it again, not "换一句".
        Composer.Focus()
      } catch (cause) {
        const msg =
          cause instanceof NoSuggestionModelError
            ? cause.message
            : "优化提示词失败：" + (cause instanceof Error && cause.message ? cause.message : String(cause))
        Toast.Show({ title: "优化提示词失败", description: msg + " 已保留输入框原有内容。", variant: "error" })
      } finally {
        delete optimizing[key]
        changed.Fire()
      }
    })
  }

  function onWandPress(sessionId: string | undefined) {
    if (sessionId !== routedSessionId()) return
    const mode = decideWandMode(Composer.Text(), undefined)
    if (mode === "optimize") {
      optimizeDraft(sessionId)
      return
    }
    if (sessionId) manualSuggest(sessionId)
  }

  ctx.AddSlot({
    id: "suggest-prompt-draft",
    at: "composer.toolbar",
    render: (view, props) => {
      // Session routes are handled by the suggest-prompt slot below.
      if (props.sessionId) return null
      const key = wandKey(undefined)
      const busy = optimizing[key] === true
      const text = Composer.Text()
      const ver = changed.Version()
      if (!text.trim()) return null
      return view.Memo("suggest-prompt-draft", ver + ":" + busy + ":" + text.length, () =>
        busy
          ? ui.row({ align: "center", px: 4, help: "正在优化提示词…" }, [ui.loader({ w: 14, h: 14 })])
          : ui.button({
              icon: "wand",
              variant: "ghost",
              size: "small",
              help: "优化提示词",
              label: "优化提示词",
              onPress: view.Handler(() => onWandPress(undefined)),
            }),
      )
    },
  })
  // Latest reply key already auto-suggested per session
  const suggestedReply: Record<string, string> = {}
  const supportsGhost =
    typeof Composer.SetGhostText === "function" &&
    typeof Composer.ClearGhostText === "function" &&
    typeof Composer.Focused === "function" &&
    typeof Composer.InsertText === "function" &&
    typeof Composer.IsEmpty === "function" &&
    typeof Composer.Composing === "function" &&
    typeof Composer.Quotable === "function" &&
    typeof Composer.Picker === "function" &&
    typeof Dialog.AnyOpen === "function" &&
    typeof ctx.AddCommand === "function"

  function selectedModel() {
    const model = Composer.Model?.()
    if (!model) return undefined
    return { providerID: model.providerId, id: model.modelId, variant: model.variant ?? undefined }
  }

  type Target = { id: string; version: number; model: ReturnType<typeof selectedModel> }
  let pending: Target | undefined
  let ghost: (Target & { text: string; revision: string }) | undefined
  let scheduled: Target | undefined
  let disposed = false
  const store = ctx.options.suggestionCache === false ? undefined : ctx.GetService("Store")?.Memory("suggestions-v1", "")
  const previews = store && suggestionCache({
    latest: () => store.Get(),
    async mutate(edit) {
      // Window VMs share Store.Memory. Recheck it after the first file read,
      // then edit and publish synchronously before yielding to the disk write.
      const file = "suggestions-v1.json"
      const app = ctx.GetService("App")
      const initial = store.Get() || await app.ReadDataFileAsync(file) || "[]"
      const raw = store.Get() || initial
      let next = edit(raw)
      if (store.Get() !== next) store.Set(next)
      if (raw === next) return
      // A slower writer must not leave an older snapshot on disk.
      while (true) {
        await app.WriteDataFileAsync(file, next)
        const latest = store.Get()
        if (!latest || latest === next) return
        next = latest
      }
    },
  }, ctx.options.suggestionCacheTTL)
  let restoring: Target | undefined
  let restoreOnOpen = initial?.id

  function restoreSuggestion(id: string) {
    if (!previews || ctx.options.autoSuggest === false || restoreOnOpen !== id || activeForms[id] !== null) return
    const session = Sessions.Get(id)
    if (!session?.messages || !Composer.Active()) return
    restoreOnOpen = undefined
    const target = { id, version: session.messagesVersion, model: selectedModel() }
    if (pending || scheduled || ghost || !eligible(target) || session.busy) return
    restoring = target
    task.spawn(async () => {
      try {
        // A refreshed inbox can bump messagesVersion without changing the reply.
        // Recheck context once. Edits, navigation and busy events cancel both attempts.
        for (let attempt = 0; attempt < 2; attempt++) {
          const current = () => restoring === target && eligible(target)
          const hit = await previews.restore(id, target.model, () => titleApi.getContext(id), current)
          if (restoring !== target) return
          const latest = Sessions.Get(id)
          if (latest && latest.messagesVersion !== target.version) {
            target.version = latest.messagesVersion
            if (!eligible(target)) return
            continue
          }
          if (!hit || !current() || !previews.isCurrent(id, hit.revision) || Composer.Picker() || Dialog.AnyOpen()) return
          Composer.SetGhostText(hit.text, { kind: "suggestion" })
          ghost = { ...target, text: hit.text, revision: hit.revision }
          suggestedReply[id] = hit.reply
          changed.Fire()
          return
        }
      } catch {
        // An unavailable context is a cache miss. Never generate on open.
      } finally {
        if (restoring === target) restoring = undefined
      }
    })
  }

  function forgetSuggestion() {
    const visible = ghost
    if (previews && visible && visible.id === routedSessionId()) {
      task.spawn(async () => { await previews.forget(visible.id, visible.revision) })
    }
  }

  // Invalidate even when the user edits then erases, or switches away and back.
  function cancelSuggestion() {
    restoring = undefined
    restoreOnOpen = undefined
    scheduled = undefined
    pending = undefined
    if (ghost) {
      ghost = undefined
      Composer.ClearGhostText()
    }
    changed.Fire()
  }

  function eligible(target: Target) {
    if (disposed || !supportsGhost || !Server.IsLive() || !sameSuggestionModel(target.model, selectedModel())) return false
    const session = Sessions.Get(target.id)
    if (!session || session.messagesVersion !== target.version || !Composer.Active()) return false
    return canAutoSuggest({
      status: session.status,
      busy: session.busy,
      hasPendingQuestion: Boolean(activeForms[target.id]),
      composerEmpty: Composer.IsEmpty() && Composer.Text() === "",
      composing: Composer.Composing(),
      isRouted: routedSessionId() === target.id,
    })
  }

  function canAcceptTab() {
    // The host caches enabled predicates. Track changes to our window-local preview too.
    changed.Version()
    // In 1.22 Quotable excludes shell mode, where the host hides ghost text.
    return !!ghost &&
      Composer.Focused() &&
      Composer.Quotable() &&
      !Composer.Picker() &&
      !Dialog.AnyOpen() &&
      !Sessions.Get(ghost.id)?.busy &&
      eligible(ghost)
  }

  if (supportsGhost) {
    ctx.AddCommand({
      id: "accept-suggestion",
      title: "采纳下一条提示词建议",
      bind: "tab",
      editable: true,
      hidden: true,
      requiresSession: true,
      enabled: canAcceptTab,
      // Decline synchronously so the host can continue normal Tab handling.
      run: () => {
        if (!ghost || !canAcceptTab()) return false
        const text = ghost.text
        forgetSuggestion()
        cancelSuggestion()
        Composer.InsertText(text)
        return true
      },
    })
  }

  function composerComposing(): boolean {
    try {
      return typeof Composer.Composing === "function" ? Composer.Composing() : false
    } catch {
      return false
    }
  }

  function routedSessionId(): string | undefined {
    return Sessions.Routed()?.id ?? undefined
  }

  function suggestionErrorText(cause: unknown): string {
    if (cause instanceof NoSuggestionModelError) return cause.message
    const msg = cause instanceof Error && cause.message ? cause.message : String(cause)
    return "生成建议提示词失败：" + msg
  }

  function scheduleAutoSuggest(id: string) {
    if (ctx.options.autoSuggest === false || !supportsGhost || scheduled || pending || ghost || disposed) return
    const session = Sessions.Get(id)
    if (!session || !session.messages) return
    const target = { id, version: session.messagesVersion, model: selectedModel() }
    scheduled = target
    task.spawn(async () => {
      try {
        await new Promise<void>((resolve) => setTimeout(() => resolve(), 600))
        if (scheduled !== target || !eligible(target)) return
        startSuggestion(target, false)
      } catch {
        // Background suggestion failures are silent.
      } finally {
        if (scheduled === target) scheduled = undefined
      }
    })
  }

  function manualSuggest(id: string) {
    if (pending || disposed) return
    if (!supportsGhost) {
      Toast.Info("无法预览建议", "请使用支持 Ghost Text 的 OpenCode Desktop v2.6.7 或更高版本。")
      return
    }
    const session = Sessions.Get(id)
    if (!session) return
    const target = { id, version: session.messagesVersion, model: selectedModel() }
    if (!eligible(target)) {
      Toast.Info("暂时无法生成建议", "请确认服务已连接、会话空闲且输入框为空。")
      return
    }
    forgetSuggestion()
    const previous = ghost?.id === id ? ghost.text : undefined
    cancelSuggestion()
    // Return focus from the wand immediately. Never steal it when a response arrives.
    if (!Composer.Focused()) Composer.Focus()
    startSuggestion(target, true, previous)
  }

  function startSuggestion(target: Target, manual: boolean, previousSuggestion?: string) {
    pending = target
    changed.Fire()
    task.spawn(async () => {
      if (pending !== target) return
      try {
        if (!eligible(target)) return
        const result = await generateSuggestion(titleApi, target.id, {
          language: languageOption,
          previousSuggestion,
          selectedModel: target.model,
          auto: manual ? undefined : {
            idleTimeout: ctx.options.suggestionIdleTimeout,
            claimReply: (id) => {
              if (alreadySuggested(suggestedReply[target.id], id)) return false
              suggestedReply[target.id] = id
              return true
            },
          },
          isCurrent: () => pending === target && eligible(target),
        })
        if (pending !== target || !eligible(target) || result.stale) return
        if (!result.summary.hasUser) {
          if (manual) Toast.Info("还没有对话内容", "先和 Agent 对话一轮后，再猜下一句提示词。")
          return
        }
        if (!result.text) {
          if (manual) Toast.Info("暂无建议", "当前对话没有明确的下一步。")
          return
        }
        const text = result.text
        Composer.SetGhostText(text, { kind: "suggestion" })
        const revision = previewRevision()
        ghost = { ...target, text, revision }
        suggestedReply[target.id] = result.summary.latestAssistantID ?? String(target.version)
        if (previews) task.spawn(async () => { await previews.save(target.id, target.model, result.summary, text, revision) })
      } catch (cause) {
        if (manual && pending === target) {
          Toast.Show({ title: "猜一句提示词失败", description: suggestionErrorText(cause), variant: "error" })
        }
      } finally {
        if (pending === target) {
          pending = undefined
          changed.Fire()
        }
      }
    })
  }

  Server.OnEvent("session.model.selected").Connect((event) => {
    if (event.data?.sessionID === routedSessionId()) cancelSuggestion()
  })
  function dismissPreview() {
    forgetSuggestion()
    cancelSuggestion()
  }
  Composer.TextChanged.Connect((text) => {
    if (text || ghost || pending || scheduled || restoring) dismissPreview()
  })
  Composer.Submitted?.Connect(() => dismissPreview())
  ctx.Disposing.Connect(() => {
    disposed = true
    cancelSuggestion()
  })
  // Routing to a settled session or updating its metadata is not a completed turn.
  let runningSession = initial?.busy ? initial.id : undefined
  Server.Connected.Connect((connected) => {
    if (!connected) {
      runningSession = undefined
      cancelSuggestion()
    }
  })
  Sessions.Changed.Connect((session) => {
    if (!session?.id || session.id !== routedSessionId()) return
    if (session.busy || session.status === "busy") {
      restoreOnOpen = undefined
      restoring = undefined
    } else restoreSuggestion(session.id)
    const target = ghost ?? pending ?? scheduled
    if (target && !eligible(target)) cancelSuggestion()
    const finished = runningSession === session.id
    runningSession = session.busy || session.status === "busy" ? session.id : undefined
    if (finished && !runningSession && (session.status === "idle" || session.status === undefined)) {
      scheduleAutoSuggest(session.id)
    }
  })

  Sessions.RoutedChanged.Connect((session) => {
    cancelSuggestion()
    runningSession = session?.busy ? session.id : undefined
    restoreOnOpen = session?.id
    if (session?.id && !syncingSessions[session.id]) restoreSuggestion(session.id)
  })

  ctx.AddSlot({
    id: "suggest-prompt",
    at: "composer.toolbar",
    render: (view, props) => {
      const sessionId = props.sessionId
      if (!sessionId) return null
      const busy = pending?.id === sessionId || optimizing[wandKey(sessionId)] === true
      const ver = changed.Version()
      const mode = ghost?.id === sessionId ? "regenerate" : decideWandMode(Composer.Text(), undefined)
      const tip = wandTooltip(mode)
      return view.Memo("suggest-prompt-" + sessionId, ver + ":" + busy + ":" + mode, () => {
        if (busy) {
          return ui.row({ align: "center", px: 4, help: mode === "optimize" ? "正在优化提示词…" : "正在猜下一句提示词…" }, [ui.loader({ w: 14, h: 14 })])
        }
        return ui.button({
          icon: "wand",
          variant: "ghost",
          size: "small",
          help: tip,
          label: tip,
          onPress: view.Handler(() => onWandPress(sessionId)),
        })
      })
    },
  })

})
