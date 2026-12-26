export type ExplainStatus = "idle" | "loading" | "ready" | "error"

export interface ExplainEntry {
  readonly status: ExplainStatus
  readonly text?: string
  readonly error?: string
  readonly attempt: number
  readonly updatedAt?: number
}

const IDLE_ENTRY: ExplainEntry = Object.freeze({
  status: "idle",
  attempt: 0,
})

/**
 * Per-question explanation cache (keyed by questionCacheKey) with stale-attempt protection.
 * Errors are never treated as cached ready results so retry works immediately.
 */
export class ExplainCache {
  private readonly entries = new Map<string, ExplainEntry>()

  get(key: string): ExplainEntry {
    return this.entries.get(key) ?? IDLE_ENTRY
  }

  hasReady(key: string): boolean {
    const entry = this.entries.get(key)
    return entry?.status === "ready" && typeof entry.text === "string" && entry.text.length > 0
  }

  isLoading(key: string): boolean {
    return this.entries.get(key)?.status === "loading"
  }

  begin(key: string): number {
    const prev = this.entries.get(key)
    const attempt = (prev?.attempt ?? 0) + 1
    this.entries.set(key, {
      status: "loading",
      text: prev?.text,
      attempt,
      updatedAt: prev?.updatedAt,
    })
    return attempt
  }

  resolve(key: string, attempt: number, text: string): boolean {
    const current = this.entries.get(key)
    if (!current || current.attempt !== attempt) return false
    const trimmed = text.trim()
    if (!trimmed) {
      this.entries.set(key, {
        status: "error",
        error: "模型返回了空内容，请点击重试。",
        attempt,
        updatedAt: Date.now(),
      })
      return true
    }
    this.entries.set(key, {
      status: "ready",
      text: trimmed,
      attempt,
      updatedAt: Date.now(),
    })
    return true
  }

  reject(key: string, attempt: number, error: string): boolean {
    const current = this.entries.get(key)
    if (!current || current.attempt !== attempt) return false
    this.entries.set(key, {
      status: "error",
      text: current.text,
      error: error.trim() || "生成解释失败，请稍后重试。",
      attempt,
      updatedAt: Date.now(),
    })
    return true
  }

  delete(key: string): void {
    this.entries.delete(key)
  }

  /** All keys currently held (including loading/error entries). */
  keys(): string[] {
    return [...this.entries.keys()]
  }

  /** Deletes every entry whose key belongs to the given form id. Returns true when anything was removed. */
  deleteForm(formID: string): boolean {
    let removed = false
    for (const key of this.entries.keys()) {
      if (key.startsWith(`${formID}:`)) {
        this.entries.delete(key)
        removed = true
      }
    }
    return removed
  }

  prune(activeKeys: ReadonlySet<string>): void {
    for (const key of this.entries.keys()) {
      if (!activeKeys.has(key)) {
        this.entries.delete(key)
      }
    }
  }

  clear(): void {
    this.entries.clear()
  }
}

