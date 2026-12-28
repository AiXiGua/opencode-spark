import { buildTitlePrompt, type TitlePromptOptions } from "./title.js"

export interface ModelRefLike {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

export interface ModelLike {
  readonly providerID: string
  readonly id: string
  readonly family?: string
  readonly status?: string
  readonly enabled?: boolean
  readonly capabilities?: {
    readonly input?: ReadonlyArray<string>
    readonly output?: ReadonlyArray<string>
  }
}

export interface TitleModelCandidate extends ModelRefLike {
  /** Why this model was picked, for diagnostics. */
  readonly source: "title-agent" | "small" | "session" | "default" | "available"
}

/** Minimal view of the OpenCode HTTP API used for title generation. */
export interface TitleApi {
  getSession(sessionID: string): Promise<unknown>
  getContext(sessionID: string): Promise<unknown>
  listModels(directory?: string): Promise<unknown>
  defaultModel(directory?: string): Promise<unknown>
  getAgent(agentID: string, directory?: string): Promise<unknown>
  /** POST /api/experimental/generate/text: stateless generation with an explicit model. */
  generateText(input: { prompt: string; model?: ModelRefLike }): Promise<unknown>
  /** POST /api/session/:id/generate: generation with session context, bound to the session model. */
  generateInSession(sessionID: string, prompt: string): Promise<unknown>
}

export class NoTitleModelError extends Error {
  constructor(message = "没有可用的模型来生成标题，请检查模型服务商的登录或配置。已保留原标题。") {
    super(message)
    this.name = "NoTitleModelError"
  }
}

const SMALL_FAMILIES = ["gpt-luna", "gemini-flash-lite", "gemini-flash", "claude-haiku"]
const MAX_CONTEXT_LENGTH = 8_000
const MAX_FIRST_MESSAGE_LENGTH = 2_000
const MAX_ATTEMPTS = 4

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined
}

/** Unwraps `{ data: ... }` envelopes and returns arrays as-is. */
export function unwrapData(value: unknown): unknown {
  const rec = record(value)
  if (rec && "data" in rec) return rec.data
  return value
}

function unwrapList(value: unknown): unknown[] {
  const data = unwrapData(value)
  return Array.isArray(data) ? data : []
}

export function readSessionInfo(value: unknown): {
  title?: string
  model?: ModelRefLike
  directory?: string
} {
  const info = record(unwrapData(value)) ?? {}
  const model = record(info.model)
  const location = record(info.location)
  return {
    title: typeof info.title === "string" ? info.title : undefined,
    model:
      model && typeof model.providerID === "string" && typeof model.id === "string"
        ? {
            providerID: model.providerID,
            id: model.id,
            ...(typeof model.variant === "string" ? { variant: model.variant } : {}),
          }
        : undefined,
    directory: location && typeof location.directory === "string" ? location.directory : undefined,
  }
}

function supportsText(model: ModelLike): boolean {
  if (model.enabled === false) return false
  if (model.status === "deprecated") return false
  const caps = model.capabilities
  if (caps?.input && !caps.input.some((item) => item.startsWith("text"))) return false
  if (caps?.output && !caps.output.some((item) => item.startsWith("text"))) return false
  return true
}

function toModels(value: unknown): ModelLike[] {
  return unwrapList(value).flatMap((item) => {
    const rec = record(item)
    if (!rec || typeof rec.providerID !== "string" || typeof rec.id !== "string") return []
    return [rec as unknown as ModelLike]
  })
}

function key(ref: ModelRefLike): string {
  return `${ref.providerID}/${ref.id}`
}

function smallModelOf(models: ModelLike[], providerID: string): ModelLike | undefined {
  const pool = models.filter((model) => model.providerID === providerID)
  for (const family of SMALL_FAMILIES) {
    const found = pool.find((model) => model.family === family)
    if (found) return found
  }
  return undefined
}

/**
 * Orders models for title generation:
 * title agent model -> small model of the session/default provider -> session model (if available)
 * -> default model -> other available text models (small families first).
 */
export function planTitleModels(input: {
  models: unknown
  defaultModel?: unknown
  titleAgent?: unknown
  sessionModel?: ModelRefLike
}): TitleModelCandidate[] {
  const models = toModels(input.models).filter(supportsText)
  const available = new Map(models.map((model) => [key(model), model]))
  const out: TitleModelCandidate[] = []
  const seen = new Set<string>()
  const push = (ref: ModelRefLike | undefined, source: TitleModelCandidate["source"]) => {
    if (!ref || seen.has(key(ref))) return
    seen.add(key(ref))
    out.push({ providerID: ref.providerID, id: ref.id, ...(ref.variant ? { variant: ref.variant } : {}), source })
  }

  const titleAgent = record(unwrapData(input.titleAgent))
  const titleModel = titleAgent ? record(titleAgent.model) : undefined
  if (titleModel && typeof titleModel.providerID === "string") {
    const id = typeof titleModel.id === "string" ? titleModel.id : typeof titleModel.model === "string" ? titleModel.model : undefined
    if (id && available.has(`${titleModel.providerID}/${id}`)) {
      push(
        {
          providerID: titleModel.providerID,
          id,
          ...(typeof titleModel.variant === "string" ? { variant: titleModel.variant } : {}),
        },
        "title-agent",
      )
    }
  }

  const defaultInfo = record(unwrapData(input.defaultModel))
  const defaultRef =
    defaultInfo && typeof defaultInfo.providerID === "string" && typeof defaultInfo.id === "string"
      ? { providerID: defaultInfo.providerID, id: defaultInfo.id }
      : undefined

  const sessionAvailable = input.sessionModel ? available.has(key(input.sessionModel)) : false
  const smallProvider = sessionAvailable
    ? input.sessionModel!.providerID
    : (defaultRef?.providerID ?? input.sessionModel?.providerID)
  if (smallProvider) {
    const small = smallModelOf(models, smallProvider)
    if (small) push({ providerID: small.providerID, id: small.id }, "small")
  }

  if (input.sessionModel && sessionAvailable) push(input.sessionModel, "session")
  if (defaultRef && available.has(key(defaultRef))) push(defaultRef, "default")

  for (const family of SMALL_FAMILIES) {
    for (const model of models) {
      if (model.family === family) push({ providerID: model.providerID, id: model.id }, "available")
    }
  }
  for (const model of models) push({ providerID: model.providerID, id: model.id }, "available")
  return out
}

function clipHead(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max)
}

function clipTail(text: string, max: number): string {
  if (max <= 0) return ""
  return text.length <= max ? text : text.slice(text.length - max)
}

/** Builds a bounded transcript: the original request plus the most recent conversation. */
export function buildTitleTranscript(context: unknown): string {
  const messages = unwrapList(context)
  let firstUser: { id?: string; text: string } | undefined
  const lines: string[] = []
  for (const item of messages) {
    const msg = record(item)
    if (!msg) continue
    if (msg.type === "user" && typeof msg.text === "string") {
      if (!firstUser) {
        firstUser = { id: typeof msg.id === "string" ? msg.id : undefined, text: msg.text }
        continue
      }
      if (msg.text.trim()) lines.push(`User: ${msg.text.trim()}`)
    } else if (msg.type === "assistant" && Array.isArray(msg.content)) {
      const text = msg.content
        .flatMap((part) => {
          const p = record(part)
          return p && p.type === "text" && typeof p.text === "string" && p.text.trim() ? [p.text.trim()] : []
        })
        .join("\n")
      if (text) lines.push(`Assistant: ${text}`)
    }
  }
  if (!firstUser) return ""
  const original = `Original request:\n${clipHead(firstUser.text.trim(), MAX_FIRST_MESSAGE_LENGTH)}`
  const recent = lines.join("\n\n")
  if (!recent) return original
  const prefix = `${original}\n\nRecent conversation:\n`
  return prefix + clipTail(recent, MAX_CONTEXT_LENGTH - prefix.length)
}

export function buildStandaloneTitlePrompt(transcript: string, options: TitlePromptOptions = {}): string {
  const base = buildTitlePrompt(options)
  if (!transcript) return base
  return `${base}\n\nHere is the conversation to name:\n\n<conversation>\n${transcript}\n</conversation>\n\nReply with only the title.`
}

export function extractText(value: unknown): string | null {
  const rec = record(value)
  if (!rec) return null
  if (typeof rec.text === "string") return rec.text.trim() || null
  const data = record(rec.data)
  if (data && typeof data.text === "string") return data.text.trim() || null
  return null
}

async function optional<T>(promise: Promise<T>): Promise<T | undefined> {
  try {
    return await promise
  } catch {
    return undefined
  }
}

export interface TitleGenerationResult {
  readonly text: string | null
  readonly model?: TitleModelCandidate
  readonly attempts: number
}

/**
 * Generates a title without depending on the session's saved model.
 * Uses stateless text generation with explicitly chosen models, trying the next candidate when one fails.
 * Falls back to session.generate only when the model list cannot be read.
 * Never changes the session's model.
 */
export async function generateTitleText(
  api: TitleApi,
  sessionID: string,
  options: { language?: string; currentTitle?: string; session?: unknown } = {},
): Promise<TitleGenerationResult> {
  const session = readSessionInfo(options.session ?? (await api.getSession(sessionID)))
  const directory = session.directory
  const promptOptions: TitlePromptOptions = { language: options.language, currentTitle: options.currentTitle ?? session.title }

  const models = await optional(api.listModels(directory))
  if (models === undefined) {
    // Cannot inspect models: keep the previous behavior (session context generate).
    const prompt = buildTitlePrompt(promptOptions)
    const text = extractText(await api.generateInSession(sessionID, prompt))
    return { text, attempts: 1 }
  }

  const [defaultModel, titleAgent, context] = await Promise.all([
    optional(api.defaultModel(directory)),
    optional(api.getAgent("title", directory)),
    optional(api.getContext(sessionID)),
  ])
  const candidates = planTitleModels({ models, defaultModel, titleAgent, sessionModel: session.model })
  if (candidates.length === 0) throw new NoTitleModelError()

  const prompt = buildStandaloneTitlePrompt(buildTitleTranscript(context), promptOptions)
  let attempts = 0
  let lastError: unknown
  let sawResponse = false
  for (const candidate of candidates.slice(0, MAX_ATTEMPTS)) {
    attempts++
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
      const text = extractText(result)
      if (text) return { text, model: candidate, attempts }
    } catch (cause) {
      lastError = cause
    }
  }
  if (!sawResponse && lastError !== undefined) throw lastError
  return { text: null, attempts }
}
