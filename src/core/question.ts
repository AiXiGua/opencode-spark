export interface FormOptionLike {
  readonly value: string
  readonly label: string
  readonly description?: string
}

export interface FormFieldLike {
  readonly key: string
  readonly type: string
  readonly title?: string
  readonly description?: string
  readonly options?: readonly FormOptionLike[]
  readonly custom?: boolean
  readonly hidden?: boolean
}

export interface FormLike {
  readonly id: string
  readonly sessionID: string
  readonly title: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly fields: readonly FormFieldLike[]
}

export interface NormalizedQuestionOption {
  readonly label: string
  readonly description?: string
}

export interface NormalizedQuestion {
  readonly index: number
  readonly key: string
  readonly header?: string
  readonly prompt: string
  readonly multiple: boolean
  readonly allowCustom: boolean
  readonly options: readonly NormalizedQuestionOption[]
}

export interface NormalizedQuestionForm {
  readonly id: string
  readonly sessionID: string
  readonly title: string
  readonly questions: readonly NormalizedQuestion[]
}

/**
 * OpenCode v2's built-in `question` tool submits a Form with `metadata.kind === "question"`.
 */
export function isQuestionForm(form: FormLike | null | undefined): form is FormLike {
  if (!form || typeof form !== "object") return false
  if (form.metadata?.kind !== "question") return false
  return Array.isArray(form.fields) && form.fields.length > 0
}

export function extractQuestionForms<T extends FormLike>(forms: readonly T[] | null | undefined): T[] {
  if (!Array.isArray(forms)) return []
  return forms.filter((form): form is T => isQuestionForm(form))
}

export function pickActiveQuestionForm<T extends FormLike>(forms: readonly T[] | null | undefined): T | undefined {
  return extractQuestionForms(forms)[0]
}

export function normalizeQuestionForm(form: FormLike): NormalizedQuestionForm {
  const visibleFields = form.fields.filter((field) => !field.hidden && field.type !== "external")
  const questions: NormalizedQuestion[] = visibleFields.map((field, index) => {
    const header = field.title?.trim() || undefined
    const description = field.description?.trim() || undefined
    const prompt = description ?? header ?? field.key
    const options: NormalizedQuestionOption[] = (field.options ?? []).map((opt) => ({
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

  return {
    id: form.id,
    sessionID: form.sessionID,
    title: form.title,
    questions,
  }
}

export function questionFormSignature(form: FormLike): string {
  const normalized = normalizeQuestionForm(form)
  return `${normalized.id}:${normalized.questions.length}:${normalized.questions
    .map((q) => `${q.key}=${q.prompt}|${q.options.map((o) => o.label).join(",")}`)
    .join(";")}`
}
