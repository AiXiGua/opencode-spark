import { normalizeQuestionForm, type FormLike, type NormalizedQuestion } from "./question.js"
import { clampQuestionIndex } from "./selection.js"

export interface ExplainPromptOptions {
  /** Preferred response language, e.g. "zh-CN" or "en". Defaults to matching the conversation (Chinese fallback). */
  readonly language?: string
}

const SYSTEM_RULES = [
  "You are explaining a pending interactive question that the coding agent just asked the user in this session.",
  "IMPORTANT: Do NOT call any tools and do NOT take any actions. Answer directly in concise, clear Markdown using only the existing session context and the question details below.",
  "重要要求：请勿调用任何工具，也不要执行任何修改操作，直接基于当前会话上下文用清晰的 Markdown 文本回答。",
].join("\n")

function formatQuestionBlock(q: NormalizedQuestion, heading: string): string {
  const lines: string[] = []
  lines.push(`### ${heading}`)
  lines.push(`- 题目：${q.prompt}`)
  lines.push(`- 选择方式：${q.multiple ? "多选" : "单选"}${q.allowCustom ? "（允许自定义输入）" : ""}`)
  if (q.options.length > 0) {
    lines.push("- 选项：")
    for (const [optIndex, opt] of q.options.entries()) {
      const desc = opt.description ? ` — ${opt.description}` : ""
      lines.push(`  ${optIndex + 1}. **${opt.label}**${desc}`)
    }
  } else {
    lines.push("- 选项：无预设选项（自由输入）")
  }
  return lines.join("\n")
}

/**
 * Builds the explanation prompt for ONE selected question of the form.
 * `questionIndex` is 0-based and clamped into `0 .. questions.length - 1`.
 */
export function buildExplainPrompt(form: FormLike, questionIndex = 0, options: ExplainPromptOptions = {}): string {
  const normalized = normalizeQuestionForm(form)
  const total = normalized.questions.length
  const index = clampQuestionIndex(questionIndex, total)
  const selected = normalized.questions[index]
  const languageHint = options.language
    ? `请使用 ${options.language} 回复。`
    : "请默认使用简体中文回复（如果当前会话主要使用其他语言，则跟随会话语言）。"

  const multi = total > 1
  const position = `第 ${index + 1} 题（共 ${total} 题）`
  const heading = selected
    ? selected.header
      ? `${position}：${selected.header}`
      : position
    : position

  const scopeRules = multi
    ? [
        `这个表单一次向用户提出了 ${total} 个问题。用户当前只想了解其中的${position}。`,
        `请只解释${position}，不要解释、总结或提及表单中的其他问题。`,
        `Explain ONLY question ${index + 1} of ${total}. Do not explain or discuss any other question in this form.`,
      ]
    : ["请只解释下面这一个问题。", "Explain ONLY the single question below."]

  const customHint = selected?.allowCustom
    ? "4. **自定义输入**：这个问题允许用户自己填写答案，请简短说明什么情况下适合自己填写。"
    : ""

  return [
    SYSTEM_RULES,
    ...scopeRules,
    "",
    languageHint,
    "",
    "请结合当前会话里正在做的事情，用通俗易懂的方式帮我解释下面这一个待回答的问题：",
    "1. **问题背景与意图**：Agent 为什么现在问这个问题？这个决定会影响接下来的什么行为或代码改动？",
    "2. **各个选项的含义与影响**：逐个展开说明每个选项具体代表什么、有什么利弊/权衡，以及什么场景下适合选它。",
    "3. **选择建议**：结合当前上下文，如果有一个更稳妥或推荐的选择，简短说明理由。",
    ...(customHint ? [customHint] : []),
    "",
    "要求：结构紧凑、重点突出、避免空话，方便我一边看一边直接做选择。",
    "",
    "---",
    `待解释的问题内容（只解释${multi ? position : "这一个问题"}）：`,
    "",
    selected ? formatQuestionBlock(selected, heading) : "（没有可解释的问题）",
  ].join("\n")
}

export function extractGenerateText(response: unknown): string | null {
  if (!response || typeof response !== "object") return null
  const record = response as Record<string, unknown>
  let raw: unknown = record.text
  if (typeof raw !== "string" && record.data && typeof record.data === "object") {
    raw = (record.data as Record<string, unknown>).text
  }
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function formatErrorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim()) return cause.message.trim()
  if (typeof cause === "string" && cause.trim()) return cause.trim()
  if (cause && typeof cause === "object" && "message" in cause) {
    const msg = (cause as { message?: unknown }).message
    if (typeof msg === "string" && msg.trim()) return msg.trim()
  }
  return "生成解释失败，请稍后重试。"
}
