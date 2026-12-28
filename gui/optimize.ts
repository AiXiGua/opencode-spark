import {
  extractText,
  planTitleModels,
  readSessionInfo,
  type ModelRefLike,
  type TitleApi,
} from "./title-generate.js"
import { NoSuggestionModelError, summarizeConversation } from "./suggestion.js"

export const MAX_OPTIMIZED_LENGTH = 4000
const MAX_ATTEMPTS = 4

export type WandMode = "suggest" | "regenerate" | "optimize"

/** Decides what the desktop wand button does for the current composer text. */
export function decideWandMode(composerText: string, lastSuggestion: string | undefined): WandMode {
  const text = composerText.trim()
  if (!text) return "suggest"
  if (lastSuggestion !== undefined && text === lastSuggestion.trim()) return "regenerate"
  return "optimize"
}

export function wandTooltip(mode: WandMode): string {
  if (mode === "optimize") return "优化提示词"
  if (mode === "regenerate") return "换一句建议提示词"
  return "猜一句提示词"
}

export interface OptimizePromptOptions {
  readonly language?: string
  /** Plain-text conversation context, when the session has history. */
  readonly transcript?: string
}

export function buildOptimizePrompt(draft: string, options: OptimizePromptOptions = {}): string {
  const languageHint = options.language
    ? "Write the optimized prompt in " + options.language + "."
    : "如果指定了语言则使用该语言；否则跟随用户草稿本身的语言：中文草稿用中文，英文草稿用英文。Follow the draft's own language: optimize a Chinese draft in Chinese and an English draft in English."
  const transcript = options.transcript?.trim()
  return [
    "You rewrite and optimize a user's draft prompt so it is clearer, more specific, well structured, and ready to send to a coding agent.",
    "You are NOT the coding agent. Do not answer the draft, do not carry out the task, and do not add commentary.",
    "IMPORTANT: Do NOT call any tools and do NOT take any actions.",
    "重要要求：你是在改写和优化用户的提示词，不是在执行任务，也不要回答草稿里的问题。请勿调用任何工具，也不要执行任何操作。",
    "Faithfully keep the user's intent and constraints, and keep every identifier exactly as written, including file names, function names, module names, error messages, and branch or PR numbers.",
    "Do not invent requirements the user did not mention.",
    ...(transcript
      ? ["Use the conversation context only to resolve references in the draft, such as \"刚才那个\" or \"that file\"."]
      : []),
    "Output only the optimized prompt. No preamble, no label such as \"优化后的提示词：\" or \"Optimized prompt:\", no surrounding quotes.",
    languageHint,
    ...(transcript ? ["", "Conversation context:", "", "<conversation>", transcript, "</conversation>"] : []),
    "",
    "User draft prompt:",
    "",
    "<draft>",
    draft,
    "</draft>",
    "",
    "Reply with only the optimized prompt.",
  ].join("\n")
}

const LABEL = /^(?:优化后的提示词|优化后|优化结果|优化后的 prompt|optimized prompt|improved prompt|rewritten prompt|prompt)\s*[:：]\s*/i

/** Cleans an optimized prompt while keeping meaningful line breaks. */
export function sanitizeOptimizedPrompt(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null
  let text = raw.replace(/\r\n?/g, "\n").trim()
  if (!text) return null
  // Remove an outermost fenced code block.
  const fence = /^\x60\x60\x60[^\n]*\n([\s\S]*?)\n?\x60\x60\x60$/
  const match = fence.exec(text)
  if (match) text = match[1].trim()
  text = text.replace(LABEL, "").trim()
  const pairs: Array<[string, string]> = [
    ['"', '"'],
    ["“", "”"],
    ["「", "」"],
    ["『", "』"],
  ]
  for (const [open, close] of pairs) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
      const inner = text.slice(open.length, text.length - close.length)
      // Only strip when the closing quote is the matching outer pair.
      if (!inner.includes(close)) {
        text = inner.trim()
        break
      }
    }
  }
  text = text.replace(LABEL, "").trim()
  text = text.replace(/\n{3,}/g, "\n\n")
  if (!text) return null
  const chars = Array.from(text)
  if (chars.length > MAX_OPTIMIZED_LENGTH) text = chars.slice(0, MAX_OPTIMIZED_LENGTH).join("").trimEnd()
  return text || null
}

/** Whether an optimized prompt may replace the composer text. */
export function canApplyOptimized(input: {
  readonly sameTarget: boolean
  readonly composing: boolean
  readonly textAtClick: string
  readonly textNow: string
}): boolean {
  return input.sameTarget && !input.composing && input.textNow === input.textAtClick
}

async function optional<T>(promise: Promise<T>): Promise<T | undefined> {
  try {
    return await promise
  } catch {
    return undefined
  }
}

export interface OptimizeResult {
  readonly text: string | null
}

/**
 * Optimizes a draft prompt. Works for existing sessions and for new-session drafts (no sessionID),
 * using the directory to list models. Reuses the title model order and fallback; never changes session.model.
 */
export async function optimizePrompt(
  api: TitleApi,
  input: { sessionID?: string; directory?: string; draft: string; language?: string },
): Promise<OptimizeResult> {
  let directory = input.directory
  let sessionModel: ModelRefLike | undefined
  let transcript = ""
  if (input.sessionID) {
    const session = readSessionInfo(await api.getSession(input.sessionID))
    directory = session.directory ?? directory
    sessionModel = session.model
    const context = await optional(api.getContext(input.sessionID))
    transcript = summarizeConversation(context).transcript
  }

  const prompt = buildOptimizePrompt(input.draft, { language: input.language, transcript })
  const models = await optional(api.listModels(directory))
  if (models === undefined) {
    if (!input.sessionID) throw new NoSuggestionModelError("无法读取可用模型列表，已保留输入框原有内容。")
    return { text: sanitizeOptimizedPrompt(extractText(await api.generateInSession(input.sessionID, prompt))) }
  }
  const [defaultModel, titleAgent] = await Promise.all([
    optional(api.defaultModel(directory)),
    optional(api.getAgent("title", directory)),
  ])
  const candidates = planTitleModels({ models, defaultModel, titleAgent, sessionModel })
  if (candidates.length === 0) throw new NoSuggestionModelError("没有可用的模型来优化提示词，请检查模型服务商的登录或配置。")

  let lastError: unknown
  let sawResponse = false
  for (const candidate of candidates.slice(0, MAX_ATTEMPTS)) {
    try {
      const result = await api.generateText({
        prompt,
        model: {
          providerID: candidate.providerID,
          id: candidate.id,
          ...(candidate.variant ? { variant: candidate.variant } : {}),
        },
      })
      sawResponse = true
      const text = sanitizeOptimizedPrompt(extractText(result))
      if (text) return { text }
    } catch (cause) {
      lastError = cause
    }
  }
  if (!sawResponse && lastError !== undefined) throw lastError
  return { text: null }
}
