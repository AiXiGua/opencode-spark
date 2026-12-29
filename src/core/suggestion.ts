import {
  extractText,
  planTitleModels,
  readSessionInfo,
  unwrapData,
  type ModelRefLike,
  type TitleApi,
  type TitleModelCandidate,
} from "./title-generate.js"

export const MAX_SUGGESTION_LENGTH = 160
const MAX_MANUAL_ATTEMPTS = 4
const DEFAULT_IDLE_SECONDS = 300
const MAX_CONTEXT_LENGTH = 8_000
const MAX_FIRST_MESSAGE_LENGTH = 2_000

export class NoSuggestionModelError extends Error {
  constructor(message = "没有可用的模型来生成建议提示词，请检查模型服务商的登录或配置。") {
    super(message)
    this.name = "NoSuggestionModelError"
  }
}

export interface SuggestionPromptOptions {
  readonly language?: string
  /** A suggestion already shown; the model should propose a different one. */
  readonly previousSuggestion?: string
}

/** Prompt asking the model to predict the user's next message, in the user's voice. */
export function buildSuggestionPrompt(transcript: string, options: SuggestionPromptOptions = {}): string {
  const languageHint = options.language
    ? "Write the prompt in " + options.language + "."
    : "默认使用简体中文；如果当前会话主要使用其他语言，则跟随会话语言。Use Simplified Chinese by default, or the conversation's main language if it is mostly another language."
  const previous = options.previousSuggestion?.trim()
  return [
    "Predict the next message the USER is most likely to send to the coding agent in this conversation.",
    "Write it from the user's first-person perspective, as a short, specific instruction or question. Never assume approval for actions.",
    "Base it on what the agent just did or asked, and on what remains to be done.",
    "IMPORTANT: Do NOT call any tools and do NOT take any actions. Use only this conversation.",
    "重要要求：请勿调用任何工具，也不要执行任何操作，只根据当前对话内容预测。",
    "Do not answer the agent as if you were the agent, and do not continue the agent's work yourself.",
    "If the task is complete or there is no clear next message, output only NO_SUGGESTION. Do not invent more work.",
    "Otherwise output exactly one line: the prompt itself. No quotes, no prefixes such as \"建议：\" or \"Prompt:\", no Markdown, no explanation.",
    "Keep it short, usually under 40 Chinese characters or 20 English words.",
    languageHint,
    ...(previous ? ["", "Previous suggestion: " + previous, "Propose a different next prompt from the previous suggestion."] : []),
    ...(transcript ? ["", "Here is the conversation so far:", "", "<conversation>", transcript, "</conversation>"] : []),
    "",
    "Reply with only the user's next prompt or NO_SUGGESTION.",
  ].join("\n")
}

const PREFIX = /^(?:建议|建议提示词|提示词|下一步|下一条|用户|next prompt|suggested prompt|suggestion|prompt|user)\s*[:：]\s*/i

/** Cleans model output into a single-line suggestion, or null when nothing usable remains. */
export function sanitizeSuggestion(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null
  const lines = raw
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\x60\x60\x60/.test(line))
  let text = lines[0]
  if (!text) return null
  text = text
    .replace(/^#+\s*/, "")
    .replace(/^[-*]\s+/, "")
    .replace(/^\*\*(.*)\*\*$/, "$1")
    .replace(/[。.]+$/, "")
    .trim()
  text = text.replace(PREFIX, "").trim()
  const pairs: Array<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
    ["‘", "’"],
    ["「", "」"],
    ["『", "』"],
    ["\x60", "\x60"],
  ]
  for (const [open, close] of pairs) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
      text = text.slice(open.length, text.length - close.length).trim()
      break
    }
  }
  text = text.replace(PREFIX, "").replace(/\s+/g, " ").trim()
  if (!text) return null
  if (/^(?:NO_SUGGESTION|[-—…。.]+)$/i.test(text)) return null
  const chars = Array.from(text)
  if (chars.length > MAX_SUGGESTION_LENGTH) text = chars.slice(0, MAX_SUGGESTION_LENGTH).join("").trimEnd() + "…"
  return text
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined
}

function list(value: unknown): unknown[] {
  const data = unwrapData(value)
  return Array.isArray(data) ? data : []
}

export interface ConversationSummary {
  /** Transcript text for the prompt; empty when there is no user message. */
  readonly transcript: string
  readonly hasUser: boolean
  readonly hasAssistant: boolean
  /** Id of the latest assistant message, used to avoid suggesting twice for the same reply. */
  readonly latestAssistantID?: string
  /** Only a settled reply after the last user message can seed an automatic suggestion. */
  readonly replyCompletedAt?: number
  /** True when the latest assistant message finished (has completed time or finish reason) or completion is unknown. */
  readonly latestAssistantCompleted: boolean
}

function clipHead(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max)
}
function clipTail(text: string, max: number): string {
  if (max <= 0) return ""
  return text.length <= max ? text : text.slice(text.length - max)
}

export function summarizeConversation(context: unknown): ConversationSummary {
  const messages = list(context)
  let firstUser: string | undefined
  let hasAssistant = false
  let latestAssistantID: string | undefined
  let replyCompletedAt: number | undefined
  let latestAssistantCompleted = true
  const lines: string[] = []
  for (const item of messages) {
    const msg = record(item)
    if (!msg) continue
    if (msg.type === "user" && typeof msg.text === "string") {
      replyCompletedAt = undefined
      if (firstUser === undefined) {
        firstUser = msg.text
        continue
      }
      if (msg.text.trim()) lines.push("User: " + msg.text.trim())
    } else if (msg.type === "assistant") {
      const text = Array.isArray(msg.content)
        ? msg.content
            .flatMap((part) => {
              const p = record(part)
              return p && p.type === "text" && typeof p.text === "string" && p.text.trim() ? [p.text.trim()] : []
            })
            .join("\n")
        : ""
      hasAssistant = true
      latestAssistantID = typeof msg.id === "string" ? msg.id : undefined
      const time = record(msg.time)
      replyCompletedAt =
        typeof time?.completed === "number" && !msg.error && msg.finish !== "error" && msg.finish !== "tool-calls"
          ? time.completed
          : undefined
      latestAssistantCompleted = Boolean(time?.completed) || typeof msg.finish === "string" || !time
      if (text) lines.push("Assistant: " + text)
    }
  }
  if (firstUser === undefined) {
    return { transcript: "", hasUser: false, hasAssistant, latestAssistantID, latestAssistantCompleted }
  }
  const original = "User: " + clipHead(firstUser.trim(), MAX_FIRST_MESSAGE_LENGTH)
  const recent = lines.join("\n\n")
  const transcript = recent ? original + "\n\n" + clipTail(recent, MAX_CONTEXT_LENGTH - original.length - 2) : original
  return { transcript, hasUser: true, hasAssistant, latestAssistantID, latestAssistantCompleted, replyCompletedAt }
}

export interface SuggestionResult {
  readonly text: string | null
  readonly stale?: boolean
  readonly model?: TitleModelCandidate
  readonly summary: ConversationSummary
}

async function optional<T>(promise: Promise<T>): Promise<T | undefined> {
  try {
    return await promise
  } catch {
    return undefined
  }
}

export function sameSuggestionModel(a?: ModelRefLike, b?: ModelRefLike): boolean {
  return a?.providerID === b?.providerID && a?.id === b?.id && a?.variant === b?.variant
}

function recentModel(context: unknown): ModelRefLike | undefined {
  const messages = list(context)
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = record(messages[i])
    if (message?.type !== "assistant" && message?.type !== "model-switched") continue
    const model = readSessionInfo(message).model
    if (model) return model
  }
}

// A freshness heuristic, not a provider cache hit signal. OpenCode timestamps are Unix ms.
export function recentReply(completed: number | undefined, timeout: unknown, now = Date.now()): boolean {
  const seconds = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_IDLE_SECONDS
  return completed !== undefined && completed > 0 && completed <= now && now - completed < seconds * 1000
}

interface SuggestionOptions extends SuggestionPromptOptions {
  readonly auto?: {
    readonly idleTimeout?: unknown
    readonly claimReply: (id: string) => boolean
  }
  readonly selectedModel?: ModelRefLike
  readonly isCurrent?: () => boolean
}

export async function generateSuggestion(
  api: TitleApi,
  sessionID: string,
  options: SuggestionOptions = {},
): Promise<SuggestionResult> {
  const session = readSessionInfo(await api.getSession(sessionID))
  const context = await optional(api.getContext(sessionID))
  const summary = summarizeConversation(context)
  const empty = { text: null, summary }
  const current = () => options.isCurrent?.() !== false
  if (!summary.hasUser || !current()) return empty

  const auto = options.auto
  if (auto) {
    if (!summary.latestAssistantID || !recentReply(summary.replyCompletedAt, auto.idleTimeout)) return empty
    if (!auto.claimReply(summary.latestAssistantID)) return empty
  }

  const recent = recentModel(context)
  const preferred = options.selectedModel ?? session.model ?? recent
  const models = await optional(api.listModels(session.directory))
  const candidates: TitleModelCandidate[] = []
  if (models !== undefined) {
    const [defaultModel, titleAgent] = await Promise.all([
      optional(api.defaultModel(session.directory)),
      optional(api.getAgent("title", session.directory)),
    ])
    const available = planTitleModels({ models, defaultModel, titleAgent, sessionModel: session.model ?? preferred })
    // Preserve the selected variant even if a title/small model has the same id.
    for (const ref of [options.selectedModel, session.model, recent, ...available]) {
      if (!ref) continue
      const matches = (item: ModelRefLike) => item.providerID === ref.providerID && item.id === ref.id
      if (!available.some(matches) || candidates.some(matches)) continue
      candidates.push({ source: "session", ...ref })
      if (auto || candidates.length === MAX_MANUAL_ATTEMPTS) break
    }
    if (!candidates.length) throw new NoSuggestionModelError()
  } else if (preferred) {
    candidates.push({ ...preferred, source: "session" })
  }

  let lastError: unknown
  let sawResponse = false
  // With no catalog and no known model, let the host resolve the session once.
  for (const candidate of candidates.length ? candidates : [undefined]) {
    if (!current() || (auto && !recentReply(summary.replyCompletedAt, auto.idleTimeout))) return empty
    const model = candidate && {
      providerID: candidate.providerID,
      id: candidate.id,
      ...(candidate.variant ? { variant: candidate.variant } : {}),
    }
    let text: string | null | undefined
    try {
      // session.generate already supplies the native transcript and cannot override the model.
      const result = sameSuggestionModel(model, session.model)
        ? await api.generateInSession(sessionID, buildSuggestionPrompt("", options))
        : await api.generateText({ model, prompt: buildSuggestionPrompt(summary.transcript, options) })
      text = sanitizeSuggestion(extractText(result))
      sawResponse = true
    } catch (cause) {
      lastError = cause
    }
    if (!current()) return empty
    const latest = readSessionInfo(await api.getSession(sessionID))
    if (!current() || !sameSuggestionModel(session.model, latest.model)) return { ...empty, stale: true }
    // An intentional abstention is a final answer, not a failed provider request.
    if (text === null) return empty
    if (text && text !== options.previousSuggestion?.trim()) return { text, model: candidate, summary }
  }
  if (!sawResponse && lastError !== undefined) throw lastError
  return empty
}

export interface AutoSuggestState {
  readonly status?: string
  readonly busy?: boolean
  readonly hasPendingQuestion: boolean
  readonly composerEmpty: boolean
  readonly composing: boolean
  readonly isRouted: boolean
}

/** Whether desktop auto-fill may start for the routed session. */
export function canAutoSuggest(state: AutoSuggestState): boolean {
  if (!state.isRouted) return false
  if (state.hasPendingQuestion) return false
  if (state.status !== undefined ? state.status !== "idle" : state.busy === true) return false
  if (!state.composerEmpty || state.composing) return false
  return true
}

/** Whether a generated suggestion may be written into the composer. */
export function canApplySuggestion(input: {
  readonly startedSessionID: string
  readonly routedSessionID?: string
  readonly composerEmpty: boolean
  readonly composing: boolean
}): boolean {
  return input.routedSessionID === input.startedSessionID && input.composerEmpty && !input.composing
}

/** Same reply should not trigger auto suggestion twice. */
export function alreadySuggested(previousKey: string | undefined, replyKey: string | undefined): boolean {
  return previousKey !== undefined && replyKey !== undefined && previousKey === replyKey
}

/** TUI: whether the suggestion bar may be shown (hidden while a question form is pending). */
export function shouldShowSuggestionBar(input: {
  readonly hasPendingQuestion: boolean
  readonly status: "idle" | "loading" | "ready" | "error"
}): boolean {
  if (input.hasPendingQuestion) return false
  return input.status === "loading" || input.status === "ready"
}
