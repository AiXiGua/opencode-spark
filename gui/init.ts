import plugin from "@opencode/plugin"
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

const DIALOG_ID = "explain-dialog"

export default plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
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
})
