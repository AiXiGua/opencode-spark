// Self-contained pure helpers for the OpenCode Desktop GUI plugin folder.
// Desktop only loads files inside the folder containing plugin.toml.

export interface GuiFormOption {
  readonly value: string
  readonly label: string
  readonly description?: string
}

export interface GuiFormField {
  readonly key: string
  readonly type: string
  readonly title?: string
  readonly description?: string
  readonly options?: readonly GuiFormOption[]
  readonly custom?: boolean
  readonly hidden?: boolean
}

export interface GuiForm {
  readonly id: string
  readonly sessionID: string
  readonly title: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly fields: readonly GuiFormField[]
}

export interface GuiNormalizedQuestion {
  readonly index: number
  readonly key: string
  readonly header?: string
  readonly prompt: string
  readonly multiple: boolean
  readonly allowCustom: boolean
  readonly options: readonly { readonly label: string; readonly description?: string }[]
}

export type GuiExplainStatus = "idle" | "loading" | "ready" | "error"

export interface GuiExplainEntry {
  readonly status: GuiExplainStatus
  readonly text?: string
  readonly error?: string
  readonly attempt: number
}

const SYSTEM_RULES = [
  "You are explaining a pending interactive question that the coding agent just asked the user in this session.",
  "IMPORTANT: Do NOT call any tools and do NOT take any actions. Answer directly in concise, clear Markdown using only the existing session context and the question details below.",
  "重要要求：请勿调用任何工具，也不要执行任何修改操作，直接基于当前会话上下文用清晰的 Markdown 文本回答。",
].join("\n")

export function isQuestionForm(form: unknown): form is GuiForm {
  if (!form || typeof form !== "object") return false
  const f = form as Partial<GuiForm>
  if (typeof f.id !== "string" || typeof f.sessionID !== "string") return false
  if (!f.metadata || f.metadata.kind !== "question") return false
  return Array.isArray(f.fields) && f.fields.length > 0
}

export function pickActiveQuestionForm(forms: unknown): GuiForm | null {
  if (!Array.isArray(forms)) return null
  for (const item of forms) {
    if (isQuestionForm(item)) return item
  }
  return null
}

export function normalizeQuestionForm(form: GuiForm): readonly GuiNormalizedQuestion[] {
  const visible = form.fields.filter((field) => !field.hidden && field.type !== "external")
  return visible.map((field, index) => {
    const header = field.title?.trim() || undefined
    const description = field.description?.trim() || undefined
    const prompt = description ?? header ?? field.key
    const options = (field.options ?? []).map((opt) => ({
      label: opt.label.trim() || opt.value.trim(),
      description: opt.description?.trim() || undefined,
    }))
    return {
      index: index + 1,
      key: field.key,
      header: header && header !== prompt ? header : undefined,
      prompt,
      multiple: field.type === "multiselect",
      allowCustom: field.custom === true,
      options,
    }
  })
}

export function questionFormSignature(form: GuiForm): string {
  const questions = normalizeQuestionForm(form)
  return `${form.id}:${questions.length}:${questions
    .map((q) => `${q.key}=${q.prompt}|${q.options.map((o) => o.label).join(",")}`)
    .join(";")}`
}

export function buildExplainPrompt(form: GuiForm, language?: string): string {
  const questions = normalizeQuestionForm(form)
  const languageHint = language
    ? `请使用 ${language} 回复。`
    : "请默认使用简体中文回复（如果当前会话主要使用其他语言，则跟随会话语言）。"

  const blocks = questions.map((q) => {
    const lines: string[] = []
    const heading = q.header ? `问题 ${q.index}（${q.header}）` : `问题 ${q.index}`
    lines.push(`### ${heading}`)
    lines.push(`- 题目：${q.prompt}`)
    lines.push(`- 选择方式：${q.multiple ? "多选" : "单选"}${q.allowCustom ? "（允许自定义输入）" : ""}`)
    if (q.options.length > 0) {
      lines.push("- 选项：")
      for (let i = 0; i < q.options.length; i++) {
        const opt = q.options[i]
        const desc = opt.description ? ` — ${opt.description}` : ""
        lines.push(`  ${i + 1}. **${opt.label}**${desc}`)
      }
    } else {
      lines.push("- 选项：无预设选项（自由输入）")
    }
    return lines.join("\n")
  })

  return [
    SYSTEM_RULES,
    "",
    languageHint,
    "",
    "请结合当前会话里正在做的事情，用通俗易懂的方式帮我解释下面这个待回答的问题：",
    "1. **问题背景与意图**：Agent 为什么现在问这个问题？这个决定会影响接下来的什么行为或代码改动？",
    "2. **各个选项的含义与影响**：逐个展开说明每个选项具体代表什么、有什么利弊/权衡，以及什么场景下适合选它。",
    "3. **选择建议**：结合当前上下文，如果有一个更稳妥或推荐的选择，简短说明理由；如果允许自定义输入，也简短说明什么情况下适合自己填。",
    "",
    "要求：结构紧凑、重点突出、避免空话，方便我一边看一边直接做选择。",
    "",
    "---",
    "待解释的问题内容：",
    "",
    blocks.join("\n\n"),
  ].join("\n")
}

export function extractGenerateText(json: unknown): string | null {
  if (!json || typeof json !== "object") return null
  const record = json as Record<string, unknown>
  let raw: unknown = record.text
  if (typeof raw !== "string" && record.data && typeof record.data === "object") {
    raw = (record.data as Record<string, unknown>).text
  }
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function extractFormsList(json: unknown): unknown[] {
  if (Array.isArray(json)) return json
  if (json && typeof json === "object") {
    const data = (json as Record<string, unknown>).data
    if (Array.isArray(data)) return data
  }
  return []
}
