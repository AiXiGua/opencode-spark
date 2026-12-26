import { normalizeQuestionForm, questionFormSignature, type FormLike, type NormalizedQuestion } from "./question.js"

/**
 * Clamps a selected question index into `0 .. count - 1`.
 * Non-finite values (NaN, Infinity) fall back to 0; an empty form yields 0.
 */
export function clampQuestionIndex(index: number, count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0
  if (!Number.isFinite(index)) return 0
  const i = Math.trunc(index)
  if (i < 0) return 0
  if (i > count - 1) return count - 1
  return i
}

/** Moves the selection by `delta` (+1 / -1), wrapping around at both ends. */
export function stepQuestionIndex(index: number, delta: number, count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0
  const current = clampQuestionIndex(index, count)
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0
  return ((current + step) % count + count) % count
}

/** Returns the selected question (index clamped), or undefined when the form has no questions. */
export function getSelectedQuestion(form: FormLike, questionIndex: number): NormalizedQuestion | undefined {
  const questions = normalizeQuestionForm(form).questions
  if (questions.length === 0) return undefined
  return questions[clampQuestionIndex(questionIndex, questions.length)]
}

/**
 * Cache key for one question of a form: `<formSignature>::<index>:<questionKey>`.
 * Each question of a multi-question form is cached independently.
 */
export function questionCacheKey(form: FormLike, questionIndex: number): string {
  const questions = normalizeQuestionForm(form).questions
  const index = clampQuestionIndex(questionIndex, questions.length)
  const key = questions[index]?.key ?? ""
  return `${questionFormSignature(form)}::${index}:${key}`
}

/** True when `cacheKey` belongs to the given form id (signature starts with `<formID>:`). */
export function cacheKeyBelongsToForm(cacheKey: string, formID: string): boolean {
  return cacheKey.startsWith(`${formID}:`)
}

/** Short human label for the switcher: the question header, else its prompt, truncated. */
export function questionSwitcherLabel(question: NormalizedQuestion | undefined, maxLength = 24): string {
  if (!question) return ""
  const raw = (question.header ?? question.prompt).replace(/\s+/g, " ").trim()
  if (raw.length <= maxLength) return raw
  return raw.slice(0, Math.max(1, maxLength - 1)).trimEnd() + "…"
}

/** "2/3" style position text (1-based). */
export function questionPositionText(questionIndex: number, count: number): string {
  if (count <= 0) return "0/0"
  return `${clampQuestionIndex(questionIndex, count) + 1}/${count}`
}
