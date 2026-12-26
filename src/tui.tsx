import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { SyntaxStyle, TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import {
  buildExplainPrompt,
  ExplainCache,
  extractGenerateText,
  formatErrorMessage,
  normalizeQuestionForm,
  pickActiveQuestionForm,
  questionFormSignature,
  type ExplainEntry,
  type FormLike,
} from "./core/index.js"

const PLUGIN_ID = "opencode.explain-question"
const COMMAND_TOGGLE_ID = "explain-question.toggle"
const COMMAND_DIALOG_ID = "explain-question.dialog"
const DEFAULT_BIND = "alt+q"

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

export default Plugin.define({
  id: PLUGIN_ID,
  setup(context) {
    const cache = new ExplainCache()
    const [revision, setRevision] = createSignal(0)
    const [expandedByForm, setExpandedByForm] = createSignal<Record<string, boolean>>({})

    const bump = () => setRevision((v) => v + 1)

    const isExpanded = (formKey: string) => expandedByForm()[formKey] === true
    const setExpanded = (formKey: string, open: boolean) => {
      setExpandedByForm((prev) => ({ ...prev, [formKey]: open }))
    }

    const readEntry = (formKey: string): ExplainEntry => {
      revision()
      return cache.get(formKey)
    }

    const languageOption = () =>
      typeof context.options.language === "string" && context.options.language.trim()
        ? context.options.language.trim()
        : undefined

    const requestExplanation = async (form: FormLike, force = false): Promise<void> => {
      const key = questionFormSignature(form)
      if (!force && (cache.hasReady(key) || cache.isLoading(key))) return
      const attempt = cache.begin(key)
      bump()
      try {
        const prompt = buildExplainPrompt(form, { language: languageOption() })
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

    const openExplanationDialog = (form: FormLike) => {
      const key = questionFormSignature(form)
      if (!cache.hasReady(key) && !cache.isLoading(key)) {
        void requestExplanation(form, false)
      }
      context.ui.dialog.show(() => (
        <ExplainDialog
          form={form}
          entry={() => readEntry(key)}
          onRegenerate={() => void requestExplanation(form, true)}
          onClose={() => context.ui.dialog.clear()}
        />
      ))
      context.ui.dialog.set({ size: "large", centered: true })
    }

    const toggleForCurrentSession = async (openInDialog = false) => {
      const route = context.ui.router.current()
      if (route.type !== "session") {
        context.ui.toast.show({ message: "请先打开一个会话再使用问题解释", variant: "warning" })
        return
      }
      await context.data.session.form.sync(route.sessionID).catch(() => {})
      const form = getActiveQuestionForm(context, route.sessionID)
      if (!form) {
        context.ui.toast.show({ message: "当前没有待回答的问题", variant: "info" })
        return
      }
      if (openInDialog) {
        openExplanationDialog(form)
        return
      }
      const key = questionFormSignature(form)
      const next = !isExpanded(key)
      setExpanded(key, next)
      if (next && !cache.hasReady(key) && !cache.isLoading(key)) {
        void requestExplanation(form, false)
      }
    }

    // Clean up cache/expanded state when a form is replied or cancelled
    const cleanupForm = (formID: string) => {
      const prefix = `${formID}:`
      setExpandedByForm((prev) => {
        let changed = false
        const next: Record<string, boolean> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (k.startsWith(prefix)) {
            cache.delete(k)
            changed = true
          } else {
            next[k] = v
          }
        }
        return changed ? next : prev
      })
      bump()
    }

    const stopCreated = context.data.on("form.created", () => bump())
    const stopReplied = context.data.on("form.replied", (event) => cleanupForm(event.data.id))
    const stopCancelled = context.data.on("form.cancelled", (event) => cleanupForm(event.data.id))

    const stopTopSlot = context.ui.slot({
      append: "session.composer.top",
      render: ({ sessionID }) => (
        <ExplainQuestionBar
          sessionID={sessionID}
          readEntry={readEntry}
          isExpanded={isExpanded}
          onToggle={(form) => {
            const key = questionFormSignature(form)
            const next = !isExpanded(key)
            setExpanded(key, next)
            if (next && !cache.hasReady(key) && !cache.isLoading(key)) {
              void requestExplanation(form, false)
            }
          }}
          onRegenerate={(form) => void requestExplanation(form, true)}
          onOpenDialog={openExplanationDialog}
        />
      ),
    })

    const bind =
      typeof context.options.keybind === "string" && context.options.keybind.trim()
        ? context.options.keybind.trim()
        : DEFAULT_BIND

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: COMMAND_TOGGLE_ID,
          title: "解释当前问题",
          description: "结合会话上下文展开解释当前 Agent 提问与各个选项的含义",
          group: "Question",
          bind,
          palette: true,
          slash: { name: "explain", aliases: ["explain-question"] },
          run: () => toggleForCurrentSession(false),
        },
        {
          id: COMMAND_DIALOG_ID,
          title: "弹窗查看问题解释",
          description: "在独立弹窗中查看当前 Agent 提问的详细解释",
          group: "Question",
          palette: true,
          run: () => toggleForCurrentSession(true),
        },
      ],
    }))

    return () => {
      stopCreated()
      stopReplied()
      stopCancelled()
      stopTopSlot()
      cache.clear()
    }
  },
})

function ExplainQuestionBar(props: {
  sessionID: string
  readEntry: (key: string) => ExplainEntry
  isExpanded: (key: string) => boolean
  onToggle: (form: FormLike) => void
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
  const entry = createMemo(() => {
    const key = formKey()
    return key ? props.readEntry(key) : ({ status: "idle", attempt: 0 } as ExplainEntry)
  })
  const expanded = createMemo(() => {
    const key = formKey()
    return key ? props.isExpanded(key) : false
  })
  const syntaxStyle = createMemo(() => createMarkdownSyntaxStyle(context.theme, context.renderer))
  onCleanup(() => {
    syntaxStyle().destroy()
  })

  const shortcutHint = createMemo(() => context.keymap.shortcuts(COMMAND_TOGGLE_ID)[0] ?? DEFAULT_BIND)
  const maxPanelHeight = createMemo(() => Math.max(6, Math.min(16, Math.floor(context.renderer.height * 0.32))))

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
            <box
              onMouseOver={() => setHovered(true)}
              onMouseOut={() => setHovered(false)}
              onMouseUp={() => props.onToggle(activeForm())}
            >
              <text
                fg={hovered() ? context.theme.text.action.primary.hovered : context.theme.text.action.primary.base}
                attributes={TextAttributes.BOLD}
              >
                {expanded() ? "✨ 收起解释" : "✨ 解释这个问题"}{" "}
                <span style={{ fg: context.theme.text.muted }}>
                  ({shortcutHint()} · /explain)
                </span>
              </text>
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
                <text fg={context.theme.text.muted}>正在结合当前会话上下文分析题目与各选项含义…</text>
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
  entry: () => ExplainEntry
  onRegenerate: () => void
  onClose: () => void
}) {
  const context = usePlugin()
  const theme = createMemo(() => context.theme.surface("dialog"))
  const normalized = createMemo(() => normalizeQuestionForm(props.form))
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
    ],
  }))

  createEffect(() => {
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
        <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
          ✨ 问题解释（共 {normalized().questions.length} 题）
        </text>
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
