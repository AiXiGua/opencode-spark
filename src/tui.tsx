import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { SyntaxStyle, TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { previewRevision, suggestionCache } from "./core/suggestion-cache.js"
import { createComputed, createRoot, untrack, createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import {
  buildExplainPrompt,
  decideTitleApply,
  sanitizeGeneratedTitle,
  generateTitleText,
  type TitleApi,
  generateSuggestion,
  sameSuggestionModel,
  NoSuggestionModelError,
  shouldShowSuggestionBar,
  clampQuestionIndex,
  ExplainCache,
  extractGenerateText,
  formatErrorMessage,
  getSelectedQuestion,
  normalizeQuestionForm,
  pickActiveQuestionForm,
  questionCacheKey,
  questionFormSignature,
  questionPositionText,
  questionSwitcherLabel,
  stepQuestionIndex,
  type ExplainEntry,
  type FormLike,
} from "./core/index.js"

const PLUGIN_ID = "opencode-spark"

function createMarkdownSyntaxStyle(
  theme: ReturnType<typeof usePlugin>["theme"],
  renderer: ReturnType<typeof usePlugin>["renderer"],
): SyntaxStyle {
  return SyntaxStyle.fromStyles(
    {
      default: { fg: theme.markdown.text },
      "markup.heading": { fg: theme.markdown.heading, bold: true },
      "markup.heading.1": { fg: theme.markdown.heading, bold: true },
      "markup.heading.2": { fg: theme.markdown.heading, bold: true },
      "markup.heading.3": { fg: theme.markdown.heading, bold: true },
      "markup.strong": { fg: theme.markdown.strong, bold: true },
      "markup.italic": { fg: theme.markdown.emph, italic: true },
      "markup.raw": { fg: theme.markdown.code },
      "markup.raw.inline": { fg: theme.markdown.code },
      "markup.list": { fg: theme.markdown.listItem },
      "markup.quote": { fg: theme.markdown.blockQuote, italic: true },
      "markup.link": { fg: theme.markdown.link, underline: true },
      "markup.link.url": { fg: theme.markdown.linkText },
    },
    renderer.nativeScene,
  )
}

function getActiveQuestionForm(
  context: ReturnType<typeof usePlugin>,
  sessionID: string,
): FormLike | undefined {
  const family = context.data.session.family(sessionID)
  const sessionIDs = family.length > 0 ? family : [sessionID]
  const allForms: FormLike[] = []
  for (const id of sessionIDs) {
    const list = context.data.session.form.list(id)
    if (list?.length) allForms.push(...list)
  }
  return pickActiveQuestionForm(allForms)
}

function questionCount(form: FormLike): number {
  return normalizeQuestionForm(form).questions.length
}

/** Title line for the dialog: "第 2/3 题 · 标题" for multi-question forms. */
function dialogTitle(form: FormLike, index: number): string {
  const count = questionCount(form)
  const selected = getSelectedQuestion(form, index)
  const label = questionSwitcherLabel(selected, 40)
  if (count > 1) {
    return `✨ 问题解释 · 第 ${questionPositionText(index, count)} 题${label ? ` · ${label}` : ""}`
  }
  return `✨ 问题解释${label ? ` · ${label}` : ""}`
}

export default Plugin.define({
  id: PLUGIN_ID,
  setup(context) {
    const cache = new ExplainCache()
    const [revision, setRevision] = createSignal(0)
    // Inline expansion is per form.
    const [expandedByForm, setExpandedByForm] = createSignal<Record<string, boolean>>({})
    // Selected question index is per form signature; a new form starts at 0.
    const [selectedByForm, setSelectedByForm] = createSignal<Record<string, number>>({})

    const bump = () => setRevision((v) => v + 1)

    const isExpanded = (formKey: string) => expandedByForm()[formKey] === true
    const setExpanded = (formKey: string, open: boolean) => {
      setExpandedByForm((prev) => ({ ...prev, [formKey]: open }))
    }

    const selectedIndex = (form: FormLike) => {
      const formKey = questionFormSignature(form)
      return clampQuestionIndex(selectedByForm()[formKey] ?? 0, questionCount(form))
    }
    const setSelectedIndex = (form: FormLike, index: number) => {
      const formKey = questionFormSignature(form)
      const next = clampQuestionIndex(index, questionCount(form))
      setSelectedByForm((prev) => ({ ...prev, [formKey]: next }))
    }

    const readEntry = (cacheKey: string): ExplainEntry => {
      revision()
      return cache.get(cacheKey)
    }

    const languageOption = () =>
      typeof context.options.language === "string" && context.options.language.trim()
        ? context.options.language.trim()
        : undefined

    const requestExplanation = async (form: FormLike, index: number, force = false): Promise<void> => {
      const key = questionCacheKey(form, index)
      if (!force && (cache.hasReady(key) || cache.isLoading(key))) return
      const attempt = cache.begin(key)
      bump()
      try {
        const prompt = buildExplainPrompt(form, index, { language: languageOption() })
        const result = await context.client.session.generate({
          sessionID: form.sessionID,
          prompt,
        })
        const text = extractGenerateText(result)
        if (!text) {
          cache.reject(key, attempt, "模型返回了空内容，请点击重试。")
        } else {
          cache.resolve(key, attempt, text)
        }
      } catch (cause) {
        cache.reject(key, attempt, formatErrorMessage(cause))
      } finally {
        bump()
      }
    }

    const ensureExplanation = (form: FormLike, index: number) => {
      const key = questionCacheKey(form, index)
      if (!cache.hasReady(key) && !cache.isLoading(key)) {
        void requestExplanation(form, index, false)
      }
    }

    const toggleExpanded = (form: FormLike) => {
      const formKey = questionFormSignature(form)
      const next = !isExpanded(formKey)
      setExpanded(formKey, next)
      if (next) ensureExplanation(form, selectedIndex(form))
    }

    // Switching while collapsed only changes the selection (no API call);
    // switching while expanded shows the cached explanation or generates it.
    const stepSelection = (form: FormLike, delta: number) => {
      const next = stepQuestionIndex(selectedIndex(form), delta, questionCount(form))
      setSelectedIndex(form, next)
      if (isExpanded(questionFormSignature(form))) ensureExplanation(form, next)
    }

    const openExplanationDialog = (form: FormLike) => {
      ensureExplanation(form, selectedIndex(form))
      context.ui.dialog.show(() => (
        <ExplainDialog
          form={form}
          selectedIndex={() => selectedIndex(form)}
          onStep={(delta) => stepSelection(form, delta)}
          entry={() => readEntry(questionCacheKey(form, selectedIndex(form)))}
          onRegenerate={() => void requestExplanation(form, selectedIndex(form), true)}
          onClose={() => context.ui.dialog.clear()}
        />
      ))
      context.ui.dialog.set({ size: "large", centered: true })
    }

    // Clean up cache/expanded/selection state when a form is replied or cancelled
    const cleanupForm = (formID: string) => {
      cache.deleteForm(formID)
      const prefix = `${formID}:`
      const drop = (prev: Record<string, unknown>) => {
        let changed = false
        const next: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (k.startsWith(prefix)) changed = true
          else next[k] = v
        }
        return changed ? next : prev
      }
      setExpandedByForm((prev) => drop(prev) as Record<string, boolean>)
      setSelectedByForm((prev) => drop(prev) as Record<string, number>)
      bump()
    }

    const stopCreated = context.data.on("form.created", () => bump())
    const stopReplied = context.data.on("form.replied", (event) => cleanupForm(event.data.id))
    const stopCancelled = context.data.on("form.cancelled", (event) => cleanupForm(event.data.id))

    // Session title regeneration: one in-flight request per session, bound to the session that started it.
    const titleJobs = new Set<string>()
    const [titleRevision, setTitleRevision] = createSignal(0)
    const bumpTitle = () => setTitleRevision((v) => v + 1)
    const isTitleGenerating = (sessionID: string) => {
      titleRevision()
      return titleJobs.has(sessionID)
    }
    const notifyTitle = (sessionID: string, variant: "success" | "error" | "info", message: string) => {
      context.ui.toast.show({ title: "重新生成标题", message, variant, sessionID })
    }

    const regenerateTitle = async (sessionID: string): Promise<void> => {
      if (!sessionID || titleJobs.has(sessionID)) return
      titleJobs.add(sessionID)
      bumpTitle()
      try {
        const before = await context.client.session.get({ sessionID })
        const titleAtStart = before.title
        const client = context.client
        const titleApi: TitleApi = {
          getSession: (id) => client.session.get({ sessionID: id }),
          getContext: (id) => client.session.context({ sessionID: id }),
          listModels: (directory) => client.model.list(directory ? { location: { directory } } : undefined),
          defaultModel: (directory) => client.model.default(directory ? { location: { directory } } : undefined),
          getAgent: (agentID, directory) =>
            client.agent.get({ agentID, ...(directory ? { location: { directory } } : {}) }),
          generateText: (input) => client.experimental.generate.text(input),
          generateInSession: (id, prompt) => client.session.generate({ sessionID: id, prompt }),
        }
        const result = await generateTitleText(titleApi, sessionID, {
          language: languageOption(),
          currentTitle: titleAtStart,
          session: before,
        })
        const generated = sanitizeGeneratedTitle(result.text)
        if (!generated) {
          notifyTitle(sessionID, "error", "模型返回了空内容，已保留原标题。")
          return
        }
        // Re-read right before writing so a manual rename during generation is not overwritten.
        const latest = await context.client.session.get({ sessionID })
        const decision = decideTitleApply(titleAtStart, latest.title, generated)
        if (decision === "renamed") {
          notifyTitle(sessionID, "info", "生成期间标题已被修改，已保留修改后的标题。")
          return
        }
        if (decision === "unchanged") {
          notifyTitle(sessionID, "info", `标题没有变化：${generated}`)
          return
        }
        await context.client.session.update({ sessionID, title: generated })
        notifyTitle(sessionID, "success", `新标题：${generated}`)
      } catch (cause) {
        notifyTitle(sessionID, "error", `生成标题失败，已保留原标题：${formatErrorMessage(cause)}`)
      } finally {
        titleJobs.delete(sessionID)
        bumpTitle()
      }
    }

    const stopTitleSlot = context.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => (
        <TitleRegenerateEntry sessionID={sessionID} generating={isTitleGenerating} onPress={regenerateTitle} />
      ),
    })

    const stopTopSlot = context.ui.slot({
      append: "session.composer.top",
      render: ({ sessionID }) => (
        <ExplainQuestionBar
          sessionID={sessionID}
          readEntry={readEntry}
          isExpanded={isExpanded}
          selectedIndex={selectedIndex}
          onToggle={toggleExpanded}
          onStep={stepSelection}
          onRegenerate={(form) => void requestExplanation(form, selectedIndex(form), true)}
          onOpenDialog={openExplanationDialog}
        />
      ),
    })


    // ---- Next-prompt suggestion bar (session.composer.top) ----
    type SuggestionState = { revision?: string; status: "idle" | "loading" | "ready"; text?: string }
    const client = context.client
    const suggestionApi: TitleApi = {
      getSession: (id) => client.session.get({ sessionID: id }),
      getContext: (id) => client.session.context({ sessionID: id }),
      listModels: (directory) => client.model.list(directory ? { location: { directory } } : undefined),
      defaultModel: (directory) => client.model.default(directory ? { location: { directory } } : undefined),
      getAgent: (agentID, directory) =>
        client.agent.get({ agentID, ...(directory ? { location: { directory } } : {}) }),
      generateText: (input) => client.experimental.generate.text(input),
      generateInSession: (id, prompt) => client.session.generate({ sessionID: id, prompt }),
    }
    const [suggestionRevision, setSuggestionRevision] = createSignal(0)
    const bumpSuggestion = () => setSuggestionRevision((v) => v + 1)
    const suggestionStates = new Map<string, SuggestionState>()
    const suggestedReplies = new Map<string, string>()
    const suggestionSending = new Set<string>()
    const suggestionTokens = new Map<string, number>()

    const suggestionState = (sessionID: string): SuggestionState => {
      suggestionRevision()
      return suggestionStates.get(sessionID) ?? { status: "idle" }
    }
    const setSuggestionState = (sessionID: string, state: SuggestionState) => {
      suggestionStates.set(sessionID, state)
      bumpSuggestion()
    }
    const hasPendingQuestion = (sessionID: string) => Boolean(getActiveQuestionForm(context, sessionID))

    const routedSession = () => {
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }
    const selectedModel = () => {
      const model = context.ui.model.current()
      if (!model) return undefined
      return { providerID: model.providerID, id: model.modelID, variant: model.variant }
    }

    const previews = (() => {
      if (context.options.suggestionCache === false || !context.storage) return
      try {
        const [data, mutate] = context.storage.store("suggestions-v1", { initial: { json: "[]" } })
        return suggestionCache({
          latest: () => data.json,
          mutate: (edit) => mutate((draft) => {
            const next = edit(draft.json)
            if (next !== draft.json) draft.json = next
          }),
        }, context.options.suggestionCacheTTL)
      } catch {
        return undefined
      }
    })()

    const requestSuggestion = async (sessionID: string, manual: boolean, previous?: string): Promise<void> => {
      if (routedSession() !== sessionID || suggestionState(sessionID).status === "loading") return
      const model = selectedModel()
      const token = (suggestionTokens.get(sessionID) ?? 0) + 1
      suggestionTokens.set(sessionID, token)
      const isCurrent = () =>
        suggestionTokens.get(sessionID) === token &&
        routedSession() === sessionID &&
        sameSuggestionModel(model, selectedModel()) &&
        context.data.session.status(sessionID) === "idle" &&
        !hasPendingQuestion(sessionID)
      const prior = suggestionState(sessionID)
      if (manual && prior.revision) void previews?.forget(sessionID, prior.revision)
      setSuggestionState(sessionID, { status: "loading" })
      try {
        const result = await generateSuggestion(suggestionApi, sessionID, {
          language: languageOption(),
          previousSuggestion: previous,
          selectedModel: model,
          auto: manual ? undefined : {
            idleTimeout: context.options.suggestionIdleTimeout,
            claimReply: (id) => {
              if (suggestedReplies.get(sessionID) === id) return false
              suggestedReplies.set(sessionID, id)
              return true
            },
          },
          isCurrent,
        })
        if (suggestionTokens.get(sessionID) !== token) return
        if (!isCurrent() || result.stale) return setSuggestionState(sessionID, { status: "idle" })
        if (!result.summary.hasUser) {
          setSuggestionState(sessionID, { status: "idle" })
          if (manual) context.ui.toast.show({ title: "猜一句提示词", message: "先和 Agent 对话一轮后，再猜下一句提示词。", variant: "info", sessionID })
          return
        }
        if (!result.text) {
          setSuggestionState(sessionID, previous ? prior : { status: "idle" })
          if (manual) context.ui.toast.show({ title: "猜一句提示词", message: "当前对话没有明确的下一步。", variant: "info", sessionID })
          return
        }
        const revision = previewRevision()
        void previews?.save(sessionID, model, result.summary, result.text, revision)
        setSuggestionState(sessionID, { status: "ready", text: result.text, revision })
      } catch (cause) {
        if (suggestionTokens.get(sessionID) !== token) return
        if (!isCurrent()) return setSuggestionState(sessionID, { status: "idle" })
        setSuggestionState(sessionID, previous ? prior : { status: "idle" })
        if (manual) {
          const message = cause instanceof NoSuggestionModelError ? cause.message : "生成建议提示词失败：" + formatErrorMessage(cause)
          context.ui.toast.show({ title: "猜一句提示词", message, variant: "error", sessionID })
        }
      }
    }

    // session.status and session.idle may both signal the end of one turn.
    let runningSession: string | undefined
    const autoSuggest = (sessionID: string) => {
      if (runningSession !== sessionID || context.data.session.status(sessionID) !== "idle") return
      runningSession = undefined
      if (context.options.autoSuggest === false || routedSession() !== sessionID || hasPendingQuestion(sessionID)) return
      void requestSuggestion(sessionID, false)
    }

    const sendSuggestion = async (sessionID: string): Promise<void> => {
      const state = suggestionState(sessionID)
      if (state.status !== "ready" || !state.text || suggestionSending.has(sessionID)) return
      if (routedSession() !== sessionID) return
      const token = suggestionTokens.get(sessionID)
      suggestionSending.add(sessionID)
      const text = state.text
      setSuggestionState(sessionID, { status: "idle" })
      try {
        await context.client.session.prompt({ sessionID, text })
        // A later turn can finish while prompt() is still pending.
        if (state.revision) void previews?.forget(sessionID, state.revision)
      } catch (cause) {
        if (suggestionTokens.get(sessionID) !== token || routedSession() !== sessionID ||
          context.data.session.status(sessionID) !== "idle" || hasPendingQuestion(sessionID)) return
        setSuggestionState(sessionID, state)
        context.ui.toast.show({ title: "发送建议失败", message: formatErrorMessage(cause), variant: "error", sessionID })
      } finally {
        suggestionSending.delete(sessionID)
      }
    }

    const dismissSuggestion = (sessionID: string) => {
      suggestionTokens.set(sessionID, (suggestionTokens.get(sessionID) ?? 0) + 1)
      setSuggestionState(sessionID, { status: "idle" })
    }

    const stopRestore = createRoot((dispose) => {
      let previous: string | undefined
      createComputed(() => {
        const id = routedSession()
        untrack(() => {
          if (previous === id) return
          if (previous) dismissSuggestion(previous)
          previous = id
          if (!id || !previews || context.options.autoSuggest === false || hasPendingQuestion(id) ||
            context.data.session.status(id) !== "idle" || suggestionSending.has(id)) return
          const model = selectedModel()
          const token = (suggestionTokens.get(id) ?? 0) + 1
          suggestionTokens.set(id, token)
          void previews.restore(id, model, () => suggestionApi.getContext(id)).then((hit) => {
            if (!hit || !previews.isCurrent(id, hit.revision) || suggestionTokens.get(id) !== token || routedSession() !== id ||
              !sameSuggestionModel(model, selectedModel()) || hasPendingQuestion(id) ||
              context.data.session.status(id) !== "idle") return
            suggestedReplies.set(id, hit.reply)
            setSuggestionState(id, { status: "ready", text: hit.text, revision: hit.revision })
          }).catch(() => {})
        })
      })
      return dispose
    })

    const stopModel = context.data.on("session.model.selected", (event) => {
      if (suggestionTokens.has(event.data.sessionID)) dismissSuggestion(event.data.sessionID)
    })
    const stopIdle = context.data.on("session.idle", (event) => {
      autoSuggest(event.data.sessionID)
    })
    const stopStatus = context.data.on("session.status", (event) => {
      const status = event.data.status as unknown
      const idle = status === "idle" || (typeof status === "object" && status !== null && (status as { type?: string }).type === "idle")
      const id = event.data.sessionID
      if (idle) autoSuggest(id)
      else {
        if (routedSession() === id) runningSession = id
        if (suggestionTokens.has(id)) dismissSuggestion(id)
      }
    })

    const stopSuggestionSlot = context.ui.slot({
      append: "session.composer.top",
      render: ({ sessionID }) => (
        <SuggestionBar
          sessionID={sessionID}
          state={() => suggestionState(sessionID)}
          hidden={() => hasPendingQuestion(sessionID)}
          onSend={() => void sendSuggestion(sessionID)}
          onRegenerate={() => {
            const current = suggestionState(sessionID)
            void requestSuggestion(sessionID, true, current.status === "ready" ? current.text : undefined)
          }}
          onDismiss={() => {
            const { revision } = suggestionState(sessionID)
            if (revision) void previews?.forget(sessionID, revision)
            dismissSuggestion(sessionID)
          }}
        />
      ),
    })

    const stopSuggestFooter = context.ui.slot({
      append: "prompt.footer",
      render: ({ sessionID }) => (
        <Show when={sessionID}>
          {(id) => (
            <SuggestionTrigger
              visible={() => suggestionState(id()).status === "idle" && !hasPendingQuestion(id())}
              onPress={() => void requestSuggestion(id(), true)}
            />
          )}
        </Show>
      ),
    })

    return () => {
      stopRestore()
      suggestionTokens.clear()
      stopModel()
      stopIdle()
      stopStatus()
      stopSuggestionSlot()
      stopSuggestFooter()
      stopCreated()
      stopReplied()
      stopCancelled()
      stopTopSlot()
      stopTitleSlot()
      titleJobs.clear()
      cache.clear()
    }
  },
})

function ExplainQuestionBar(props: {
  sessionID: string
  readEntry: (key: string) => ExplainEntry
  isExpanded: (key: string) => boolean
  selectedIndex: (form: FormLike) => number
  onToggle: (form: FormLike) => void
  onStep: (form: FormLike, delta: number) => void
  onRegenerate: (form: FormLike) => void
  onOpenDialog: (form: FormLike) => void
}) {
  const context = usePlugin()
  const [hovered, setHovered] = createSignal(false)
  const form = createMemo(() => getActiveQuestionForm(context, props.sessionID))
  const formKey = createMemo(() => {
    const current = form()
    return current ? questionFormSignature(current) : ""
  })
  const count = createMemo(() => {
    const current = form()
    return current ? questionCount(current) : 0
  })
  const index = createMemo(() => {
    const current = form()
    return current ? props.selectedIndex(current) : 0
  })
  const entryKey = createMemo(() => {
    const current = form()
    return current ? questionCacheKey(current, index()) : ""
  })
  const entry = createMemo(() => {
    const key = entryKey()
    return key ? props.readEntry(key) : ({ status: "idle", attempt: 0 } as ExplainEntry)
  })
  const expanded = createMemo(() => {
    const key = formKey()
    return key ? props.isExpanded(key) : false
  })
  const selectedLabel = createMemo(() => {
    const current = form()
    return current ? questionSwitcherLabel(getSelectedQuestion(current, index()), 24) : ""
  })
  const syntaxStyle = createMemo(() => createMarkdownSyntaxStyle(context.theme, context.renderer))
  onCleanup(() => {
    syntaxStyle().destroy()
  })

  const maxPanelHeight = createMemo(() => Math.max(6, Math.min(16, Math.floor(context.renderer.height * 0.32))))
  const multi = () => count() > 1

  return (
    <Show when={form()}>
      {(activeForm) => (
        <box
          backgroundColor={context.theme.background.raised.base}
          border={["left"]}
          borderColor={context.theme.text.action.primary.base}
          marginBottom={1}
        >
          <box
            flexDirection="row"
            justifyContent="space-between"
            paddingLeft={2}
            paddingRight={2}
            paddingTop={0}
            paddingBottom={0}
          >
            <box flexDirection="row" gap={1}>
              <box
                onMouseOver={() => setHovered(true)}
                onMouseOut={() => setHovered(false)}
                onMouseUp={() => props.onToggle(activeForm())}
              >
                <text
                  fg={hovered() ? context.theme.text.action.primary.hovered : context.theme.text.action.primary.base}
                  attributes={TextAttributes.BOLD}
                >
                  {expanded()
                    ? multi()
                      ? "✨ 收起这题解释"
                      : "✨ 收起解释"
                    : multi()
                      ? "✨ 解释这题"
                      : "✨ 解释这个问题"}
                </text>
              </box>
              <Show when={multi()}>
                <box flexDirection="row" gap={1}>
                  <text
                    fg={context.theme.text.action.primary.base}
                    onMouseUp={() => props.onStep(activeForm(), -1)}
                  >
                    ‹
                  </text>
                  <text fg={context.theme.text.base}>{questionPositionText(index(), count())}</text>
                  <text
                    fg={context.theme.text.action.primary.base}
                    onMouseUp={() => props.onStep(activeForm(), 1)}
                  >
                    ›
                  </text>
                  <Show when={selectedLabel()}>
                    <text fg={context.theme.text.muted}>· {selectedLabel()}</text>
                  </Show>
                </box>
              </Show>
            </box>
            <Show when={expanded()}>
              <box flexDirection="row" gap={2}>
                <Show when={entry().status === "ready" || entry().status === "error"}>
                  <text
                    fg={context.theme.text.muted}
                    onMouseUp={() => props.onRegenerate(activeForm())}
                  >
                    ↻ {entry().status === "error" ? "重试" : "重新生成"}
                  </text>
                </Show>
                <text
                  fg={context.theme.text.muted}
                  onMouseUp={() => props.onOpenDialog(activeForm())}
                >
                  ⤢ 弹窗查看
                </text>
              </box>
            </Show>
          </box>

          <Show when={expanded()}>
            <box paddingLeft={2} paddingRight={2} paddingBottom={1}>
              <Show when={entry().status === "loading"}>
                <text fg={context.theme.text.muted}>
                  {multi()
                    ? `正在结合当前会话上下文分析第 ${questionPositionText(index(), count())} 题与各选项含义…`
                    : "正在结合当前会话上下文分析题目与各选项含义…"}
                </text>
              </Show>
              <Show when={entry().status === "error"}>
                <text fg={context.theme.text.feedback.error.base}>
                  解释生成失败：{entry().error ?? "未知错误"}（点击上方“重试”重新生成）
                </text>
              </Show>
              <Show when={entry().status === "ready" && entry().text}>
                {(text) => (
                  <scrollbox
                    maxHeight={maxPanelHeight()}
                    contentOptions={{ minHeight: 0 }}
                    backgroundColor={context.theme.background.raised.high}
                    scrollbarOptions={{ visible: true }}
                  >
                    <box paddingLeft={1} paddingRight={1} paddingTop={0} paddingBottom={0}>
                      <markdown
                        syntaxStyle={syntaxStyle()}
                        content={text()}
                        conceal
                        fg={context.theme.markdown.text}
                        bg={context.theme.background.raised.high}
                      />
                    </box>
                  </scrollbox>
                )}
              </Show>
            </box>
          </Show>
        </box>
      )}
    </Show>
  )
}

function ExplainDialog(props: {
  form: FormLike
  selectedIndex: () => number
  onStep: (delta: number) => void
  entry: () => ExplainEntry
  onRegenerate: () => void
  onClose: () => void
}) {
  const context = usePlugin()
  const theme = createMemo(() => context.theme.surface("dialog"))
  const count = createMemo(() => questionCount(props.form))
  const multi = () => count() > 1
  const maxHeight = createMemo(() => Math.max(10, Math.floor(context.renderer.height * 0.6)))
  const syntaxStyle = createMemo(() => createMarkdownSyntaxStyle(theme(), context.renderer))
  let scroll: ScrollBoxRenderable | undefined

  onCleanup(() => {
    syntaxStyle().destroy()
  })

  context.keymap.layer(() => ({
    commands: [
      { bind: "escape", run: () => props.onClose() },
      { bind: "r", title: "重新生成", run: () => props.onRegenerate() },
      { bind: "j", title: "向下滚动", run: () => scroll?.scrollBy(2) },
      { bind: "down", title: "向下滚动", run: () => scroll?.scrollBy(2) },
      { bind: "k", title: "向上滚动", run: () => scroll?.scrollBy(-2) },
      { bind: "up", title: "向上滚动", run: () => scroll?.scrollBy(-2) },
      ...(multi()
        ? [
            { bind: "left", title: "上一题", run: () => props.onStep(-1) },
            { bind: "right", title: "下一题", run: () => props.onStep(1) },
          ]
        : []),
    ],
  }))

  createEffect(() => {
    props.selectedIndex()
    if (props.entry().status === "ready") {
      scroll?.scrollTo(0)
    }
  })

  return (
    <box
      flexDirection="column"
      backgroundColor={theme().background.raised.base}
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      paddingBottom={1}
      gap={1}
    >
      <box flexDirection="row" justifyContent="space-between">
        <box flexDirection="row" gap={1}>
          <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
            {dialogTitle(props.form, props.selectedIndex())}
          </text>
          <Show when={multi()}>
            <text fg={theme().text.action.primary.base} onMouseUp={() => props.onStep(-1)}>
              ‹
            </text>
            <text fg={theme().text.action.primary.base} onMouseUp={() => props.onStep(1)}>
              ›
            </text>
          </Show>
        </box>
        <box flexDirection="row" gap={2}>
          <text fg={theme().text.muted} onMouseUp={props.onRegenerate}>
            r 重新生成
          </text>
          <text fg={theme().text.muted} onMouseUp={props.onClose}>
            esc 关闭
          </text>
        </box>
      </box>

      <Show when={props.entry().status === "loading"}>
        <text fg={theme().text.muted}>正在结合当前会话上下文分析题目与各选项含义…</text>
      </Show>

      <Show when={props.entry().status === "error"}>
        <text fg={theme().text.feedback.error.base}>
          解释生成失败：{props.entry().error ?? "未知错误"}（按 r 重试）
        </text>
      </Show>

      <Show when={props.entry().status === "ready" && props.entry().text}>
        {(text) => (
          <scrollbox
            ref={(el: ScrollBoxRenderable) => (scroll = el)}
            maxHeight={maxHeight()}
            contentOptions={{ minHeight: 0 }}
            backgroundColor={theme().background.raised.high}
            scrollbarOptions={{ visible: true }}
          >
            <box paddingLeft={1} paddingRight={1} paddingTop={1} paddingBottom={1}>
              <markdown
                syntaxStyle={syntaxStyle()}
                content={text()}
                conceal
                fg={theme().markdown.text}
                bg={theme().background.raised.high}
              />
            </box>
          </scrollbox>
        )}
      </Show>
    </box>
  )
}

function TitleRegenerateEntry(props: {
  sessionID: string
  generating: (sessionID: string) => boolean
  onPress: (sessionID: string) => Promise<void>
}) {
  const context = usePlugin()
  const [hovered, setHovered] = createSignal(false)
  const busy = () => props.generating(props.sessionID)
  return (
    <box
      flexDirection="row"
      gap={1}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseUp={() => {
        if (!busy()) void props.onPress(props.sessionID)
      }}
    >
      <text
        fg={
          busy()
            ? context.theme.text.muted
            : hovered()
              ? context.theme.text.action.primary.hovered
              : context.theme.text.action.primary.base
        }
      >
        {busy() ? "✨ 正在生成标题…" : "✨"}
      </text>
    </box>
  )
}

function SuggestionBar(props: {
  sessionID: string
  state: () => { status: "idle" | "loading" | "ready"; text?: string }
  hidden: () => boolean
  onSend: () => void
  onRegenerate: () => void
  onDismiss: () => void
}) {
  const context = usePlugin()
  const [hovered, setHovered] = createSignal(false)
  const visible = () =>
    shouldShowSuggestionBar({
      hasPendingQuestion: props.hidden(),
      status: props.state().status,
    })
  return (
    <Show when={visible()}>
      <box flexDirection="row" gap={2} paddingLeft={1} paddingRight={1}>
        <Show
          when={props.state().status === "ready" && props.state().text}
          fallback={<text fg={context.theme.text.muted}>✨ 正在猜下一句提示词…</text>}
        >
          {(text) => (
            <>
              <box
                flexShrink={1}
                onMouseOver={() => setHovered(true)}
                onMouseOut={() => setHovered(false)}
                onMouseUp={props.onSend}
              >
                <text
                  fg={hovered() ? context.theme.text.action.primary.hovered : context.theme.text.action.primary.base}
                >
                  ✨ 建议：{text()}
                </text>
              </box>
              <text fg={context.theme.text.muted} onMouseUp={props.onSend}>
                发送
              </text>
              <text fg={context.theme.text.muted} onMouseUp={props.onRegenerate}>
                ↻
              </text>
              <text fg={context.theme.text.muted} onMouseUp={props.onDismiss}>
                ×
              </text>
            </>
          )}
        </Show>
        <Show when={props.state().status === "loading"}>
          <text fg={context.theme.text.muted} onMouseUp={props.onDismiss}>
            ×
          </text>
        </Show>
      </box>
    </Show>
  )
}

function SuggestionTrigger(props: { visible: () => boolean; onPress: () => void }) {
  const context = usePlugin()
  return (
    <Show when={props.visible()}>
      <text fg={context.theme.text.muted} onMouseUp={props.onPress}>
        ✨
      </text>
    </Show>
  )
}
