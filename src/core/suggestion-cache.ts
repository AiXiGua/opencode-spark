import { sanitizeSuggestion, summarizeConversation, type ConversationSummary } from "./suggestion.js"
import type { ModelRefLike } from "./title-generate.js"

interface Storage {
  read(): Promise<string | null>
  write(value: string): Promise<unknown>
}

interface Entry {
  session: string
  reply: string
  selection: string
  text: string
  created: number
}

function selection(model?: ModelRefLike) {
  return JSON.stringify([model?.providerID, model?.id, model?.variant])
}

function replyID(summary: ConversationSummary) {
  return summary.hasUser && summary.replyCompletedAt ? summary.latestAssistantID : undefined
}

// One entry per session, oldest access first. Serialize edits so a slow save
// cannot undo a subsequent dismissal. Storage failures never block generation.
export function suggestionCache(storage: Storage, timeout: unknown) {
  const ttl = (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : 604800) * 1000
  let tail = Promise.resolve()
  function update<T>(edit: (entries: Entry[]) => T) {
    const job = tail.then(async () => {
      const raw = await storage.read()
      let parsed: unknown
      try {
        parsed = raw && JSON.parse(raw)
      } catch {
        parsed = []
      }
      const now = Date.now()
      const entries: Entry[] = Array.isArray(parsed) ? parsed.filter((item) =>
        item && typeof item.session === "string" && typeof item.reply === "string" &&
        typeof item.selection === "string" && typeof item.text === "string" &&
        item.text && sanitizeSuggestion(item.text) === item.text &&
        typeof item.created === "number" && item.created <= now && now - item.created < ttl
      ) : []
      const result = edit(entries)
      const next = JSON.stringify(entries.slice(-200))
      if (next !== (raw || "[]")) await storage.write(next)
      return result
    }).catch(() => undefined)
    tail = job.then(() => {})
    return job
  }

  function remove(entries: Entry[], session: string) {
    const index = entries.findIndex((entry) => entry.session === session)
    if (index !== -1) entries.splice(index, 1)
  }

  return {
    save(session: string, model: ModelRefLike | undefined, summary: ConversationSummary, text: string) {
      const reply = replyID(summary)
      return update((entries) => {
        remove(entries, session)
        if (reply) entries.push({ session, reply, selection: selection(model), text, created: Date.now() })
      })
    },
    forget(session: string) {
      return update((entries) => remove(entries, session))
    },
    async restore(session: string, model: ModelRefLike | undefined, context: () => Promise<unknown>) {
      const hit = await update((entries) => entries.find((item) => item.session === session && item.selection === selection(model)))
      if (!hit) return
      const summary = summarizeConversation(await context())
      const reply = replyID(summary)
      // Re-read after the async context check in case of a concurrent edit.
      return update((entries) => {
        const current = entries.find((item) => item.session === session)
        if (!current || current.created !== hit.created || current.reply !== hit.reply ||
          current.text !== hit.text || current.selection !== hit.selection) return
        if (reply) remove(entries, session)
        if (reply !== hit.reply) return
        entries.push(current)
        return current
      })
    },
  }
}
