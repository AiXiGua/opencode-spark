import { sanitizeSuggestion, summarizeConversation, type ConversationSummary } from "./suggestion.js"
import type { ModelRefLike } from "./title-generate.js"

interface Storage {
  latest(): string
  // The adapter must read and apply the edit together, against the host's latest value.
  mutate(edit: (raw: string) => string): Promise<void>
}

export function previewRevision() {
  return Date.now() + "-" + Math.random().toString(36).slice(2)
}

interface Entry {
  revision: string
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
      let result: T | undefined
      await storage.mutate((raw) => {
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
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
        for (const entry of entries) {
          if (!entry.revision) entry.revision = previewRevision()
        }
        result = edit(entries)
        return JSON.stringify(entries.slice(-200))
      })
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
    // An LRU update may have yielded to disk I/O after the context check.
    isCurrent(session: string, revision: string) {
      try {
        const entries: Entry[] = JSON.parse(storage.latest())
        return entries.some((entry) => entry.session === session && entry.revision === revision)
      } catch {
        return false
      }
    },
    save(session: string, model: ModelRefLike | undefined, summary: ConversationSummary, text: string, revision = previewRevision()) {
      const reply = replyID(summary)
      return update((entries) => {
        remove(entries, session)
        if (reply) entries.push({ revision, session, reply, selection: selection(model), text, created: Date.now() })
      })
    },
    forget(session: string, revision: string) {
      return update((entries) => {
        if (entries.some((item) => item.session === session && item.revision === revision)) remove(entries, session)
      })
    },
    async restore(session: string, model: ModelRefLike | undefined, context: () => Promise<unknown>, currentRequest = () => true) {
      const hit = await update((entries) => entries.find((item) => item.session === session && item.selection === selection(model)))
      if (!hit || !currentRequest()) return
      const summary = summarizeConversation(await context())
      const reply = replyID(summary)
      // Re-read after the async context check in case of a concurrent edit.
      return update((entries) => {
        const current = entries.find((item) => item.session === session)
        if (!currentRequest() || current?.revision !== hit.revision) return
        if (reply) remove(entries, session)
        if (reply !== hit.reply) return
        entries.push(current)
        return current
      })
    },
  }
}
