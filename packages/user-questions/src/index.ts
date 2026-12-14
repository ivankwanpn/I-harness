import { createHash } from 'node:crypto'

export interface RequestScope {
  readonly sessionId: string
  readonly inputId: string
  readonly startId: string
  readonly callId: string
}

export interface QuestionOption {
  readonly id: string
  readonly label: string
  readonly description: string
}

export interface Question {
  readonly id: string
  readonly label: string
  readonly question: string
  readonly options: readonly QuestionOption[]
}

export interface QuestionRequest {
  readonly requestId: string
  readonly scope: RequestScope
  readonly questions: readonly Question[]
}

export type Answer =
  | { readonly questionId: string; readonly kind: 'option'; readonly optionId: string }
  | { readonly questionId: string; readonly kind: 'text'; readonly text: string }

export type QuestionResult = { readonly requestId: string } & (
  | { readonly status: 'answered'; readonly answers: readonly Answer[] }
  | { readonly status: 'dismissed' | 'stopped'; readonly answers?: never }
)

const maxQuestions = 5
const maxOptions = 6
const maxId = 64
const maxLabel = 80
const maxQuestion = 1000
const maxDescription = 240
const maxReply = 8000
const idPattern = '^[A-Za-z0-9_-]+$'
const validId = new RegExp(idPattern)

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredText(value: unknown, path: string, limit: number): string {
  if (typeof value !== 'string' || value.length > limit || !value.trim()) {
    throw new TypeError(path + ' must be a non-blank string of at most ' + limit + ' characters')
  }
  return value.trim()
}

function readId(value: unknown, path: string): string {
  const id = requiredText(value, path, maxId)
  if (id !== value || !validId.test(id)) {
    throw new TypeError(path + ' must use only letters, digits, underscores or hyphens')
  }
  return id
}

function uniqueIds(items: readonly { readonly id: string }[], path: string): void {
  if (new Set(items.map((item) => item.id)).size !== items.length) {
    throw new TypeError(path + ' must have unique IDs')
  }
}

function readQuestion(value: unknown, index: number): Question {
  const path = 'questions[' + index + ']'
  if (!record(value)) throw new TypeError(path + ' must be an object')
  const options: unknown = value.options === undefined ? [] : value.options
  if (!Array.isArray(options) || options.length > maxOptions) {
    throw new TypeError(path + '.options must be an array of at most ' + maxOptions + ' options')
  }
  const normalizedOptions = Array.from(options, (option: unknown, optionIndex) => {
    const optionPath = path + '.options[' + optionIndex + ']'
    if (!record(option)) throw new TypeError(optionPath + ' must be an object')
    return Object.freeze({
      id: readId(option.id, optionPath + '.id'),
      label: requiredText(option.label, optionPath + '.label', maxLabel),
      description: requiredText(option.description, optionPath + '.description', maxDescription),
    })
  })
  uniqueIds(normalizedOptions, path + '.options')
  return Object.freeze({
    id: readId(value.id, path + '.id'),
    label: requiredText(value.label, path + '.label', maxLabel),
    question: requiredText(value.question, path + '.question', maxQuestion),
    options: Object.freeze(normalizedOptions),
  })
}

/** Normalize model JSON for an exact host tool invocation. Invalid input throws TypeError. */
export function request(input: unknown, scope: RequestScope): QuestionRequest {
  const { sessionId, inputId, startId, callId } = scope
  const boundScope = Object.freeze({ sessionId, inputId, startId, callId })
  for (const [field, value] of Object.entries(boundScope)) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new TypeError('scope.' + field + ' must be a non-blank string')
    }
  }
  if (
    !record(input) ||
    !Array.isArray(input.questions) ||
    input.questions.length < 1 ||
    input.questions.length > maxQuestions
  ) {
    throw new TypeError('questions must be an array of 1 to ' + maxQuestions + ' questions')
  }
  const questions = Object.freeze(Array.from(input.questions, readQuestion))
  uniqueIds(questions, 'questions')
  const requestId = createHash('sha256')
    .update(JSON.stringify(['user-questions/v1', boundScope, questions]))
    .digest('hex')
  return Object.freeze({ requestId, scope: boundScope, questions })
}

/** Validate a candidate reply for a request retained by the host. Null means keep waiting. */
export function readAnswers(pending: QuestionRequest, candidate: unknown): QuestionResult | null {
  if (!record(candidate) || candidate.requestId !== pending.requestId) return null
  const { status, requestId } = candidate
  if (status === 'dismissed' || status === 'stopped') {
    return 'answers' in candidate ? null : { requestId, status }
  }
  if (
    status !== 'answered' ||
    !Array.isArray(candidate.answers) ||
    candidate.answers.length !== pending.questions.length
  )
    return null

  const byQuestion = new Map<string, Record<string, unknown>>()
  for (const answer of candidate.answers) {
    if (!record(answer) || typeof answer.questionId !== 'string' || byQuestion.has(answer.questionId))
      return null
    byQuestion.set(answer.questionId, answer)
  }

  const answers: Answer[] = []
  for (const { id: questionId, options } of pending.questions) {
    const answer = byQuestion.get(questionId)
    if (!answer) return null
    if (
      answer.kind === 'option' &&
      !('text' in answer) &&
      typeof answer.optionId === 'string' &&
      options.some((option) => option.id === answer.optionId)
    ) {
      answers.push({ questionId, kind: 'option', optionId: answer.optionId })
    } else if (
      answer.kind === 'text' &&
      !('optionId' in answer) &&
      typeof answer.text === 'string' &&
      answer.text.length <= maxReply &&
      answer.text.trim()
    ) {
      answers.push({ questionId, kind: 'text', text: answer.text })
    } else {
      return null
    }
  }
  return { requestId, status, answers }
}

/** Model-facing tool metadata. The host chooses how to register the tool. */
export function disclosure() {
  const string = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength })
  const id = { ...string(maxId), pattern: idPattern }
  return {
    name: 'ask_user_questions',
    description:
      'Ask 1 to 5 named questions and wait for an explicit user response. Use unique stable question IDs. Each question accepts a free-text answer or one of its listed options. Dismissed and stopped mean no answer was given.',
    inputSchema: {
      type: 'object',
      required: ['questions'],
      properties: {
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: maxQuestions,
          items: {
            type: 'object',
            required: ['id', 'label', 'question'],
            properties: {
              id,
              label: string(maxLabel),
              question: string(maxQuestion),
              options: {
                type: 'array',
                maxItems: maxOptions,
                items: {
                  type: 'object',
                  required: ['id', 'label', 'description'],
                  properties: {
                    id: { ...id, description: 'Unique within this question.' },
                    label: string(maxLabel),
                    description: string(maxDescription),
                  },
                },
              },
            },
          },
        },
      },
    },
  }
}
