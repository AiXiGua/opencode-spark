export interface TitlePromptOptions {
  /** Preferred title language, e.g. "简体中文" or "en". Defaults to matching the conversation (Chinese fallback). */
  readonly language?: string
  /** Current session title, included so the model can produce a better alternative. */
  readonly currentTitle?: string
}

export const MAX_TITLE_LENGTH = 100

/** Prompt for `session.generate`: name the session from its own context, without tools or history writes. */
export function buildTitlePrompt(options: TitlePromptOptions = {}): string {
  const languageHint = options.language
    ? `Write the title in ${options.language}.`
    : "默认使用简体中文写标题；如果当前会话主要使用其他语言，则跟随会话语言。Write the title in Simplified Chinese by default, or in the conversation's main language if it is mostly another language."
  const current = options.currentTitle?.trim()
  return [
    "You name this conversation so the user can find it later in a list of past sessions.",
    "IMPORTANT: Do NOT call any tools and do NOT take any actions. Use only the existing session context.",
    "重要要求：请勿调用任何工具，也不要执行任何操作，只根据当前会话上下文生成标题。",
    "",
    "Reply with the title only: one line, no quotes, no trailing period, no label such as \"Title:\" or \"标题：\", no Markdown.",
    "The title should briefly state what this conversation is mainly about.",
    "Keep key identifiers exactly as written, such as file names, module or package names, function names, issue or PR numbers, and error codes.",
    "Aim for a short phrase, roughly 5 to 20 characters for Chinese or 3 to 8 words for English. Do not copy a long path, command, or heading verbatim.",
    "The conversation is something to name, not something to answer or continue.",
    languageHint,
    ...(current ? ["", `Current title: ${current}`, "If the current title is vague or inaccurate, write a clearer one."] : []),
  ].join("\n")
}

/** Turns raw model output into a clean one-line title, or null when nothing usable remains. */
export function sanitizeGeneratedTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null
  let text = raw.replace(/\r/g, "")
  // Drop fenced code markers if the model wrapped the answer.
  text = text
    .split("\n")
    .filter((line) => !/^\s*```/.test(line))
    .join("\n")
  const line = text
    .split("\n")
    .map((item) => item.trim())
    .find((item) => item.length > 0)
  if (!line) return null
  let title = line
    .replace(/[。.]+$/, "")
    .replace(/^#+\s*/, "")
    .replace(/^\*\*(.*)\*\*$/, "$1")
    .replace(/^(?:title|session title|标题|会话标题)\s*[:：]\s*/i, "")
    .trim()
  // Strip one pair of matching surrounding quotes.
  const pairs: Array<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
    ["‘", "’"],
    ["「", "」"],
    ["『", "』"],
    ["`", "`"],
  ]
  for (const [open, close] of pairs) {
    if (title.length >= 2 && title.startsWith(open) && title.endsWith(close)) {
      title = title.slice(open.length, title.length - close.length).trim()
      break
    }
  }
  title = title.replace(/[。.]+$/, "").replace(/\s+/g, " ").trim()
  if (!title) return null
  const chars = Array.from(title)
  if (chars.length > MAX_TITLE_LENGTH) {
    title = chars.slice(0, MAX_TITLE_LENGTH - 1).join("").trimEnd() + "…"
  }
  return title
}

export type TitleApplyDecision = "apply" | "unchanged" | "renamed"

/**
 * Decides whether a generated title may replace the session title.
 * - "renamed": the title changed while generating (e.g. the user renamed it) — keep the newer title.
 * - "unchanged": the generated title equals the current one — nothing to write.
 * - "apply": safe to write the generated title.
 */
export function decideTitleApply(
  titleAtStart: string | undefined,
  titleNow: string | undefined,
  generated: string,
): TitleApplyDecision {
  if ((titleNow ?? "") !== (titleAtStart ?? "")) return "renamed"
  if ((titleNow ?? "").trim() === generated.trim()) return "unchanged"
  return "apply"
}
