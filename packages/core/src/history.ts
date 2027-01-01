import type {
  ApprovalState,
  Committed,
  CompletedTurn,
  InputModelBinding,
  InputState,
  Message,
  SessionSnapshot,
  SteeringState,
  AsideState,
  TurnFact,
} from './ports.ts'
import { allowsMissingToolApproval, copyCalls, isApprovalPolicy, validCode, type SessionOptions, type ToolCall } from './tools.ts'
import { turnStopSources } from './ports.ts'
import { inputImages, sameImages, toolOutputImages } from './images.ts'
import { inputReferences, referencedMessage, sameReferences } from './references.ts'
import {
  copyTurnOrigin,
  renderToolContent,
  readToolContext,
  sameTurnOrigin,
  type TurnOrigin,
} from '@ih-neo/contracts'

function bad(): never {
  throw new Error('Invalid text-session history')
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function savedOrigin(value: unknown, present: boolean): TurnOrigin | undefined {
  if (!present) return
  try {
    return copyTurnOrigin(value)
  } catch {
    return bad()
  }
}

function owned(original: object, fact: TurnFact): TurnFact {
  const keys = Object.keys(original)
  if (keys.length !== Object.keys(fact).length || keys.some((key) => !Object.hasOwn(fact, key))) return bad()
  return Object.freeze(fact)
}

const MAX_CONTINUATION_DEPTH = 64
const MAX_CONTINUATION_NODES = 50_000
const MAX_CONTINUATION_CHARS = 16 * 1024 * 1024
/** Own and freeze bounded plain JSON data for opaque provider continuation metadata. */
function savedContinuation(value: unknown, present: boolean): unknown | undefined {
  if (!present) return
  const seen = new Set<object>()
  const state = { nodes: 0, chars: 0 }
  const copy = (input: unknown, depth: number): unknown => {
    if (depth > MAX_CONTINUATION_DEPTH) return bad()
    if (++state.nodes > MAX_CONTINUATION_NODES) return bad()
    if (input === null || typeof input === 'boolean') return input
    if (typeof input === 'number') return Number.isFinite(input) ? input : bad()
    if (typeof input === 'string') {
      state.chars += input.length
      if (state.chars > MAX_CONTINUATION_CHARS) return bad()
      return input
    }
    if (!input || typeof input !== 'object') return bad()
    if (seen.has(input)) return bad()
    seen.add(input)
    try {
      const prototype = Object.getPrototypeOf(input)
      if (Array.isArray(input)) {
        if (prototype !== Array.prototype) return bad()
        const keys = Reflect.ownKeys(input)
        if (keys.length !== input.length + 1) return bad()
        const copyArray: unknown[] = []
        for (let index = 0; index < input.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(input, String(index))
          if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) return bad()
          copyArray.push(copy(descriptor.value, depth + 1))
        }
        return Object.freeze(copyArray)
      }
      if (prototype !== Object.prototype && prototype !== null) return bad()
      const output: Record<string, unknown> = {}
      for (const key of Reflect.ownKeys(input)) {
        if (typeof key !== 'string') return bad()
        const descriptor = Object.getOwnPropertyDescriptor(input, key)
        if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) return bad()
        Object.defineProperty(output, key, {
          value: copy(descriptor.value, depth + 1),
          enumerable: true,
          writable: false,
          configurable: false,
        })
      }
      return Object.freeze(output)
    } catch {
      return bad()
    } finally {
      seen.delete(input)
    }
  }
  const result = copy(value, 0)
  if (!result || typeof result !== 'object' || Array.isArray(result)) return bad()
  return result
}

function samePlainData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => samePlainData(value, right[index]))
  }
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && samePlainData(a[key], b[key]))
}

function savedBinding(value: unknown): InputModelBinding {
  if (!value || typeof value !== 'object') return bad()
  const b = value as Record<string, unknown>
  if (
    Object.keys(b).some(
      (k) =>
        !['version', 'profile', 'model', 'fingerprint', 'maxOutputTokens', 'reasoningEffort'].includes(k),
    ) ||
    (b.version !== 1 && b.version !== 2) ||
    (b.version === 1 && 'reasoningEffort' in b) ||
    (b.version === 2 &&
      (typeof b.reasoningEffort !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(b.reasoningEffort))) ||
    typeof b.model !== 'string' ||
    !b.model.trim() ||
    (b.profile !== null && (typeof b.profile !== 'string' || !b.profile.trim())) ||
    (b.fingerprint !== null &&
      (typeof b.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(b.fingerprint))) ||
    ('maxOutputTokens' in b && !positive(b.maxOutputTokens))
  )
    return bad()
  return Object.freeze({
    version: b.version,
    ...(b.version === 2 && { reasoningEffort: b.reasoningEffort as string }),
    profile: b.profile,
    model: b.model,
    fingerprint: b.fingerprint,
    ...('maxOutputTokens' in b && { maxOutputTokens: b.maxOutputTokens as number }),
  })
}

/** Own all retained data, including the calls in a model step. */
export function copyFact(value: unknown): TurnFact {
  if (!value || typeof value !== 'object' || !('type' in value) || !('inputId' in value)) return bad()
  const { type, inputId } = value
  if (typeof inputId !== 'string' || !inputId.trim()) return bad()
  switch (type) {
    case 'input/admitted': {
      if ('approval' in value && !isApprovalPolicy(value.approval)) return bad()
      const images = 'images' in value ? inputImages(value.images) : undefined
      const references = 'references' in value ? inputReferences(value.references) : undefined
      const origin = savedOrigin('origin' in value ? value.origin : undefined, 'origin' in value)
      if (!('text' in value) || typeof value.text !== 'string' || (!value.text.trim() && !images && !references))
        return bad()
      return owned(value, {
        type,
        inputId,
        text: value.text,
        ...('approval' in value && isApprovalPolicy(value.approval) && { approval: value.approval }),
        ...(images && { images }),
        ...(references && { references }),
        ...('binding' in value && { binding: savedBinding(value.binding) }),
        ...(origin && { origin }),
      })
    }
    case 'input/cancelled':
      return owned(value, { type, inputId })
    case 'turn/start':
      if (!('beforeQueued' in value)) return owned(value, { type, inputId })
      if (!positive(value.beforeQueued)) return bad()
      return owned(value, { type, inputId, beforeQueued: value.beforeQueued })
    case 'turn/approval-policy': {
      if (
        !('start' in value) ||
        !positive(value.start) ||
        !('previousRevision' in value) ||
        !positive(value.previousRevision) ||
        value.previousRevision < value.start ||
        !('policy' in value) ||
        !isApprovalPolicy(value.policy)
      )
        return bad()
      const { start, previousRevision, policy } = value
      if (!('call' in value)) return owned(value, { type, inputId, start, previousRevision, policy })
      const { call } = value
      if (
        !call ||
        typeof call !== 'object' ||
        Array.isArray(call) ||
        Object.keys(call).length !== 3 ||
        !['request', 'callId', 'phase'].every((key) => Object.hasOwn(call, key)) ||
        !('request' in call) ||
        !positive(call.request) ||
        !('callId' in call) ||
        typeof call.callId !== 'string' ||
        !call.callId.trim() ||
        !('phase' in call) ||
        (call.phase !== 'pending' && call.phase !== 'dispatched')
      )
        return bad()
      const { request, callId, phase } = call
      return owned(value, {
        type,
        inputId,
        start,
        previousRevision,
        policy,
        call: Object.freeze({ request, callId, phase }),
      })
    }
    case 'aside/admitted':
    case 'aside/end':
    case 'aside/failed':
    case 'aside/stopped': {
      if (
        !('start' in value) ||
        !positive(value.start) ||
        !('asideId' in value) ||
        typeof value.asideId !== 'string' ||
        !value.asideId.trim()
      )
        return bad()
      const { start, asideId } = value
      if (
        type === 'aside/admitted' &&
        'through' in value &&
        positive(value.through) &&
        'text' in value &&
        typeof value.text === 'string' &&
        value.text.trim()
      )
        return owned(value, { type, inputId, start, asideId, through: value.through, text: value.text })
      if (type === 'aside/end' && 'answer' in value && typeof value.answer === 'string')
        return owned(value, { type, inputId, start, asideId, answer: value.answer })
      if (type === 'aside/failed' && 'code' in value && validCode(value.code))
        return owned(value, { type, inputId, start, asideId, code: value.code })
      if (type === 'aside/stopped') return owned(value, { type, inputId, start, asideId })
      return bad()
    }
    case 'steer/admitted':
    case 'steer/cancelled': {
      if (
        !('start' in value) ||
        !positive(value.start) ||
        !('steerId' in value) ||
        typeof value.steerId !== 'string' ||
        !value.steerId.trim()
      )
        return bad()
      const { start, steerId } = value
      if (type === 'steer/cancelled') return owned(value, { type, inputId, start, steerId })
      const images = 'images' in value ? inputImages(value.images) : undefined
      if (!('text' in value) || typeof value.text !== 'string' || (!value.text.trim() && !images)) return bad()
      const origin = savedOrigin('origin' in value ? value.origin : undefined, 'origin' in value)
      if (images && origin?.kind !== 'human') return bad()
      return owned(value, {
        type,
        inputId,
        start,
        steerId,
        text: value.text,
        ...(images && { images }),
        ...(origin && { origin }),
      })
    }
    case 'steer/applied': {
      if (
        !('start' in value) ||
        !positive(value.start) ||
        !('after' in value) ||
        !positive(value.after) ||
        !('steerIds' in value) ||
        !Array.isArray(value.steerIds) ||
        !value.steerIds.length ||
        !value.steerIds.every((id) => typeof id === 'string' && id.trim()) ||
        ('priorAnswer' in value && typeof value.priorAnswer !== 'string')
      )
        return bad()
      return owned(value, {
        type,
        inputId,
        start: value.start,
        after: value.after,
        steerIds: Object.freeze([...value.steerIds]),
        ...('priorAnswer' in value && { priorAnswer: value.priorAnswer as string }),
      })
    }
    case 'turn/end':
    case 'turn/failed':
    case 'turn/stopped':
    case 'turn/interrupted':
    case 'tool/request':
    case 'tool/approval':
    case 'tool/result': {
      if (!('start' in value) || !positive(value.start)) return bad()
      const start = value.start
      if (
        type === 'tool/approval' &&
        'request' in value &&
        positive(value.request) &&
        'callId' in value &&
        typeof value.callId === 'string' &&
        value.callId.trim() &&
        'decision' in value &&
        (value.decision === 'allow' || value.decision === 'deny')
      ) {
        const { request, callId, decision } = value
        if (!('policy' in value) && !('source' in value))
          return owned(value, { type, inputId, start, request, callId, decision })
        if (
          !('policy' in value) ||
          !isApprovalPolicy(value.policy) ||
          !('source' in value) ||
          (value.source !== 'responder' && value.source !== 'policy') ||
          (value.source === 'policy' &&
            (decision !== 'allow' || (value.policy !== 'scoped' && value.policy !== 'ask-changes')))
        )
          return bad()
        const { policy, source } = value
        return owned(value, { type, inputId, start, request, callId, decision, policy, source })
      }
      if (type === 'tool/request' && 'text' in value && typeof value.text === 'string' && 'calls' in value) {
        const providerContinuation = savedContinuation(
          'providerContinuation' in value ? value.providerContinuation : undefined,
          'providerContinuation' in value,
        )
        return owned(value, {
          type,
          inputId,
          start,
          text: value.text,
          calls: copyCalls(value.calls),
          ...(providerContinuation !== undefined && { providerContinuation }),
        })
      }
      if (
        type === 'tool/result' &&
        'request' in value &&
        positive(value.request) &&
        'callId' in value &&
        typeof value.callId === 'string' &&
        value.callId.trim() &&
        'content' in value &&
        typeof value.content === 'string'
      ) {
        if ('errorCode' in value && !validCode(value.errorCode)) return bad()
        if ('outcomeUnknown' in value && (value.outcomeUnknown !== true || !('errorCode' in value))) return bad()
        if ('modelContext' in value && !readToolContext(value.modelContext)) return bad()
        let images
        if ('images' in value) {
          // Refusals, provider errors and held unknown outcomes never carry images.
          if ('errorCode' in value) return bad()
          try {
            images = toolOutputImages(value.images)
          } catch {
            return bad()
          }
          if (!images) return bad()
        }
        return owned(value, {
          type,
          inputId,
          start,
          request: value.request,
          callId: value.callId,
          content: value.content,
          ...('modelContext' in value && { modelContext: value.modelContext as string }),
          ...('errorCode' in value && { errorCode: value.errorCode as string }),
          ...('outcomeUnknown' in value && { outcomeUnknown: true as const }),
          ...(images && { images }),
        })
      }
      if (type === 'turn/stopped' && 'stopSource' in value) {
        const stopSource = turnStopSources.find(v => v === value.stopSource)
        if (!stopSource) return bad()
        return owned(value, { type, inputId, start, stopSource })
      }
      if (type === 'turn/stopped' || type === 'turn/interrupted')
        return owned(value, { type, inputId, start })
      if (type === 'turn/end' && 'answer' in value && typeof value.answer === 'string') {
        const providerContinuation = savedContinuation(
          'providerContinuation' in value ? value.providerContinuation : undefined,
          'providerContinuation' in value,
        )
        return owned(value, {
          type,
          inputId,
          start,
          answer: value.answer,
          ...(providerContinuation !== undefined && { providerContinuation }),
        })
      }
      if (type === 'turn/failed' && 'code' in value && typeof value.code === 'string' && value.code.length) {
        if ('component' in value && value.component !== 'tool' && value.component !== 'session') return bad()
        return owned(value, {
          type,
          inputId,
          start,
          code: value.code,
          ...('component' in value && { component: value.component as 'tool' | 'session' }),
        })
      }
      return bad()
    }
    default:
      return bad()
  }
}

export function sameFact(a: TurnFact, b: TurnFact): boolean {
  if (a === b) return true
  if (a.type !== b.type) return false
  if (a.type === 'turn/approval-policy' && b.type === 'turn/approval-policy')
    return (
      a.inputId === b.inputId &&
      a.start === b.start &&
      a.previousRevision === b.previousRevision &&
      a.policy === b.policy &&
      a.call?.request === b.call?.request &&
      a.call?.callId === b.call?.callId &&
      a.call?.phase === b.call?.phase
    )
  if (a.type === 'steer/applied' && b.type === 'steer/applied')
    return (
      a.inputId === b.inputId &&
      a.start === b.start &&
      a.after === b.after &&
      a.priorAnswer === b.priorAnswer &&
      a.steerIds.length === b.steerIds.length &&
      a.steerIds.every((id, i) => id === b.steerIds[i])
    )
  if (a.type === 'input/admitted' && b.type === 'input/admitted') {
    return (
      a.inputId === b.inputId &&
      a.text === b.text &&
      sameImages(a.images, b.images) &&
      sameReferences(a.references, b.references) &&
      sameTurnOrigin(a.origin, b.origin) &&
      a.approval === b.approval &&
      a.binding?.profile === b.binding?.profile &&
      a.binding?.model === b.binding?.model &&
      a.binding?.fingerprint === b.binding?.fingerprint &&
      a.binding?.reasoningEffort === b.binding?.reasoningEffort &&
      a.binding?.maxOutputTokens === b.binding?.maxOutputTokens
    )
  }
  if (a.type === 'steer/admitted' && b.type === 'steer/admitted') {
    return (
      a.inputId === b.inputId &&
      a.start === b.start &&
      a.steerId === b.steerId &&
      a.text === b.text &&
      sameImages(a.images, b.images) &&
      sameTurnOrigin(a.origin, b.origin)
    )
  }
  if (a.type === 'tool/request' && b.type === 'tool/request') {
    return (
      a.inputId === b.inputId &&
      a.start === b.start &&
      a.text === b.text &&
      a.calls.length === b.calls.length &&
      a.calls.every((call, i) => {
        const other = b.calls[i]!
        return call.id === other.id && call.name === other.name && call.argumentsJson === other.argumentsJson
      }) &&
      samePlainData(a.providerContinuation, b.providerContinuation)
    )
  }
  if (a.type === 'tool/result' && b.type === 'tool/result') {
    return (
      a.inputId === b.inputId &&
      a.start === b.start &&
      a.request === b.request &&
      a.callId === b.callId &&
      a.content === b.content &&
      a.modelContext === b.modelContext &&
      a.errorCode === b.errorCode &&
      a.outcomeUnknown === b.outcomeUnknown &&
      sameImages(a.images, b.images)
    )
  }
  const left: Readonly<Record<string, unknown>> = a,
    right: Readonly<Record<string, unknown>> = b
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length &&
    keys.every((key) => key === 'providerContinuation'
      ? samePlainData(left[key], right[key])
      : left[key] === right[key])
}

// The target turn owns both the initial images and any later steering images.
function userMessage(source: InputState | SteeringState): Message {
  return Object.freeze({
    role: 'user' as const,
    content: 'references' in source ? referencedMessage(source.text, source.references) : source.text,
    ...(source.images && { images: source.images, imageInputId: source.inputId }),
  })
}

export function toolMessage(fact: Extract<TurnFact, { type: 'tool/result' }>, content = fact.content) {
  return Object.freeze({
    role: 'tool' as const,
    content: renderToolContent(content, fact.modelContext),
    callId: fact.callId,
    ...(fact.errorCode !== undefined && { isError: true as const, errorCode: fact.errorCode }),
    ...(fact.images?.length && { images: fact.images }),
  })
}

export class TextHistory {
  private readonly records: Committed[] = []
  private readonly inputs = new Map<string, InputState>()
  private readonly queued = new Set<string>()
  private readonly steering = new Map<string, SteeringState>()
  private readonly asides = new Map<string, AsideState>()
  private readonly pendingSteering = new Set<string>()
  private readonly messages: Message[] = []
  private readonly completed?: CompletedTurn[]
  private readonly trackActiveRevisions: boolean
  private readonly completedContext?: SessionOptions['completedContext']
  private activeMessages: Message[] = []
  private activeRevisions?: number[]
  private tools?: {
    request: number
    calls: readonly ToolCall[]
    next: number
    decision?: 'allow' | 'deny'
    reevaluated?: boolean
  }
  active?: string
  approval?: ApprovalState
  effectRevision?: number

  constructor(
    trackCompletedTurns = false,
    trackToolExcerpts = false,
    inherited: readonly CompletedTurn[] = [],
    completedContext?: SessionOptions['completedContext'],
  ) {
    if (trackCompletedTurns) this.completed = [...inherited]
    for (const turn of inherited) for (const message of turn.messages) this.messages.push(message)
    this.completedContext = completedContext
    this.trackActiveRevisions = trackCompletedTurns || trackToolExcerpts || !!completedContext
  }

  get revision(): number {
    return this.records.length
  }
  next(): string | undefined {
    return this.queued.values().next().value
  }
  input(id: string): InputState | undefined {
    return this.inputs.get(id)
  }
  /** Only a later user-authorized revision of an existing goal may pass
   * a restored queue. Never authorize a first automatic turn this way. */
  resumedGoal(input: InputState): boolean {
    const origin = input.origin
    if (origin?.kind !== 'goal') return false
    for (const prior of this.inputs.values()) {
      if (prior.start && prior.start < input.admitted && prior.origin?.kind === 'goal' &&
          prior.origin.goalId === origin.goalId && prior.origin.revision < origin.revision &&
          prior.origin.round < origin.round) return true
    }
    return false
  }
  steerState(id: string) {
    return this.steering.get(id)
  }
  asideState(id: string) {
    return this.asides.get(id)
  }
  /** Public evidence from this turn only, bounded before it crosses a second model request. */
  progressSnapshot() {
    const excerpt = (text: string, max: number) => {
      let end = Math.min(max, text.length)
      if (
        end < text.length &&
        end > 0 &&
        /[\uD800-\uDBFF]/u.test(text[end - 1]!) &&
        /[\uDC00-\uDFFF]/u.test(text[end]!)
      )
        end--
      return { text: text.slice(0, end), truncated: end < text.length }
    }
    const pending = this.nextTool()
    return {
      throughRevision: this.revision,
      task: excerpt(this.activeMessages[0]?.content ?? '', 2048),
      recent: this.activeMessages.slice(Math.max(1, this.activeMessages.length - 6)).map((m) => ({
        role: m.role,
        ...excerpt(m.content, 512),
        ...(m.role === 'assistant' &&
          m.toolCalls && {
            requested: m.toolCalls.slice(0, 8).map((c) => c.name),
            callCount: m.toolCalls.length,
          }),
        ...(m.role === 'tool' && { callId: m.callId, errorCode: m.errorCode }),
      })),
      awaitingToolResult: pending
        ? {
            name: pending.call.name,
            callId: pending.call.id,
            requestRevision: pending.request,
            arguments: excerpt(pending.call.argumentsJson, 384),
          }
        : null,
    }
  }
  pendingSteerIds() {
    return [...this.pendingSteering]
  }
  /** Original journal coordinates in model display order. Steering may be admitted before its application. */
  activeEvidence(
    inputId: string,
    start: number,
    views?: ReadonlyMap<number, Message>,
  ): readonly import('@ih-neo/contracts').ActiveTurnEntry[] | undefined {
    if (
      this.active !== inputId ||
      this.inputs.get(inputId)?.start !== start ||
      this.tools ||
      !this.activeRevisions ||
      this.activeRevisions.length !== this.activeMessages.length
    )
      return
    return this.activeMessages.map((raw, i) => {
      const revision = this.activeRevisions![i]!,
        fact = this.records[revision - 1]?.fact
      return {
        revision,
        message: views?.get(revision) ?? raw,
        ...(raw.role === 'tool' &&
          fact?.type === 'tool/result' &&
          fact.inputId === inputId &&
          fact.start === start && {
            originalResult: {
              request: fact.request,
              callId: fact.callId,
              content: fact.content,
              ...(fact.outcomeUnknown && { outcomeUnknown: true as const }),
              ...(fact.errorCode && { errorCode: fact.errorCode }),
              ...(fact.images?.length && { images: fact.images }),
            },
          }),
      }
    })
  }
  activeContext(
    prior: readonly Message[] | undefined,
    views: ReadonlyMap<number, Message> | undefined,
    projection: readonly Message[],
    from: number,
  ) {
    const base = prior ?? this.messages
    return Object.freeze([
      ...base,
      ...projection,
      ...this.activeMessages.slice(from).map((m, i) => views?.get(this.activeRevisions![from + i]!) ?? m),
    ])
  }
  get completedMessageCount() {
    return this.messages.length
  }
  completedPrefix(): readonly CompletedTurn[] {
    return Object.freeze(this.completed?.slice() ?? [])
  }
  context(
    prior: readonly Message[] = this.messages,
    excerpts?: ReadonlyMap<number, Message>,
  ): readonly Message[] {
    if (!excerpts) return Object.freeze([...prior, ...this.activeMessages])
    const revisions = this.activeRevisions!
    return Object.freeze([
      ...prior,
      ...this.activeMessages.map((message, i) => excerpts.get(revisions[i]!) ?? message),
    ])
  }
  nextTool() {
    const batch = this.tools
    if (!batch) return
    return { request: batch.request, call: batch.calls[batch.next]!, reevaluated: batch.reevaluated === true }
  }
  projectToolResult(call: ToolCall, fact: Extract<TurnFact, { type: 'tool/result' }>, revision: number, context?: string) {
    // Apply projects before append; live recovery projects the committed copy.
    // In both cases scan only the 12 records preceding this exact revision.
    let previous
    if (this.completedContext?.toolResultText && (fact.errorCode || call.name === 'run_code')) {
      const end = revision - 1
      for (let i = end - 1; i >= fact.start && i >= end - 12; i--) {
        const result = this.records[i]!.fact
        if (result.type === 'steer/applied' || result.type === 'turn/start') break
        if (result.type !== 'tool/result') continue
        if (result.inputId !== fact.inputId || result.start !== fact.start) break
        const request = this.records[result.request - 1]?.fact
        const prior = request?.type === 'tool/request' && request.calls.find(c => c.id === result.callId)
        if (prior) previous = { call: prior, result }
        break
      }
    }
    const projected = this.completedContext?.toolResultText?.(call, fact, previous)
    return toolMessage(context ? { ...fact, modelContext: context } : fact, projected)
  }
  /** Whether an admitted but not yet committed call still belongs to the pending native batch. */
  pendingTool(request: number, call: ToolCall): boolean {
    const batch = this.tools
    if (!batch || batch.request !== request) return false
    return batch.calls
      .slice(batch.next)
      .some((pending) => pending.id === call.id && pending.name === call.name && pending.argumentsJson === call.argumentsJson)
  }
  eventsAfter(revision: number): readonly Committed[] {
    if (!Number.isSafeInteger(revision) || revision < 0 || revision > this.revision)
      throw RangeError('Invalid journal cursor')
    return Object.freeze(this.records.slice(revision))
  }
  snapshot(): SessionSnapshot {
    return Object.freeze({
      revision: this.revision,
      inputs: Object.freeze([...this.inputs.values()]),
      ...(this.steering.size > 0 && { steering: Object.freeze([...this.steering.values()]) }),
      ...(this.asides.size > 0 && { asides: Object.freeze([...this.asides.values()]) }),
      messages: Object.freeze([...this.messages]),
    })
  }

  // Forward compaction touches only the completed projection. The journal,
  // active requests, original tool evidence and their revisions stay intact.
  private retainContext() {
    const policy = this.completedContext
    const revisions = this.activeRevisions
    if (!policy || !revisions) return
    const messages = this.activeMessages
    let kept = 0,
      afterNotice = false
    for (let i = 0; i < messages.length; i++) {
      let msg = messages[i]!
      const revision = revisions[i]!
      if (msg.role === 'user') {
        const source = this.records[revision - 1]!.fact
        if (source.type !== 'input/admitted' && source.type !== 'steer/admitted') return bad()
        const content = policy.inputText(source)
        if (content !== undefined) {
          if (typeof content !== 'string' || !content.trim()) return bad()
          msg = Object.freeze({ ...msg, content })
          if (source.origin?.kind !== 'host' || source.origin.purpose !== 'teammate') afterNotice = true
        }
      } else if (
        msg.role === 'assistant' &&
        msg.toolCalls &&
        policy.omitToolBatch?.(msg.toolCalls, afterNotice)
      ) {
        // Applied steering cannot split a batch. Each complete request has
        // exactly one message per result, even if an approval was refused.
        i += msg.toolCalls.length
        if (!msg.content.trim()) continue
        msg = Object.freeze({ role: 'assistant', content: msg.content })
      }
      messages[kept] = msg
      revisions[kept++] = revision
    }
    messages.length = revisions.length = kept
  }

  apply(record: Committed): Committed | undefined {
    const { revision } = record
    if (!positive(revision) || revision > this.revision + 1) return bad()
    const fact = copyFact(record.fact)
    if (revision <= this.revision) {
      if (!sameFact(this.records[revision - 1]!.fact, fact)) return bad()
      return undefined
    }
    const input = this.input(fact.inputId)
    let updated: InputState
    switch (fact.type) {
      case 'aside/admitted':
        if (
          !input ||
          input.status !== 'started' ||
          this.active !== fact.inputId ||
          input.start !== fact.start ||
          fact.through !== revision - 1 ||
          this.asides.has(fact.asideId)
        )
          return bad()
        this.asides.set(
          fact.asideId,
          Object.freeze({
            asideId: fact.asideId,
            inputId: fact.inputId,
            start: fact.start,
            through: fact.through,
            admitted: revision,
            text: fact.text,
            status: 'asking',
          }),
        )
        updated = input
        break
      case 'aside/end':
      case 'aside/failed':
      case 'aside/stopped': {
        const prior = this.asides.get(fact.asideId)
        if (
          !input ||
          !prior ||
          prior.status !== 'asking' ||
          prior.inputId !== fact.inputId ||
          prior.start !== fact.start
        )
          return bad()
        this.asides.set(
          fact.asideId,
          Object.freeze({
            ...prior,
            resolved: revision,
            ...(fact.type === 'aside/end'
              ? { status: 'completed' as const, answer: fact.answer }
              : fact.type === 'aside/failed'
                ? { status: 'failed' as const, code: fact.code }
                : { status: 'stopped' as const }),
          }),
        )
        updated = input
        break
      }
      case 'input/admitted':
        if (input) return bad()
        updated = {
          inputId: fact.inputId,
          text: fact.text,
          admitted: revision,
          ...(fact.images && { images: fact.images }),
          ...(fact.references && { references: fact.references }),
          ...(fact.approval && { approval: fact.approval }),
          status: 'queued',
          ...(fact.binding && { binding: fact.binding }),
          ...(fact.origin && { origin: fact.origin }),
        }
        this.queued.add(fact.inputId)
        break
      case 'input/cancelled':
        if (input?.status !== 'queued') return bad()
        updated = { ...input, status: 'cancelled' }
        this.queued.delete(input.inputId)
        break
      case 'turn/start':
        if (this.active !== undefined || input?.status !== 'queued') return bad()
        if (fact.beforeQueued === undefined) {
          if (this.next() !== input.inputId) return bad()
        } else if ((input.origin?.kind !== 'human' && !this.resumedGoal(input)) || input.admitted <= fact.beforeQueued ||
          this.inputs.get(this.next()!)?.admitted !== fact.beforeQueued) return bad()
        updated = { ...input, status: 'started', start: revision }
        this.queued.delete(input.inputId)
        this.active = input.inputId
        this.approval = Object.freeze({
          inputId: input.inputId,
          start: revision,
          revision,
          policy: input.approval ?? 'scoped',
        })
        this.effectRevision = revision
        this.activeMessages = [userMessage(input)]
        if (this.trackActiveRevisions) this.activeRevisions = [input.admitted]
        break
      default:
        if (this.active !== fact.inputId || input?.status !== 'started' || input.start !== fact.start)
          return bad()
        if (fact.type === 'turn/approval-policy') {
          const prior = this.approval!
          if (prior.revision !== fact.previousRevision || prior.policy === fact.policy) return bad()
          const { call, inputId, start, policy } = fact
          if (call) {
            const batch = this.tools
            if (
              !batch ||
              batch.request !== call.request ||
              batch.calls[batch.next]?.id !== call.callId ||
              batch.decision ||
              batch.reevaluated
            )
              return bad()
            if (call.phase === 'pending') {
              if (prior.policy === 'scoped') return bad()
              batch.reevaluated = true
            } else {
              // Only a pre-switch implicit dispatch can lack its own decision receipt.
              if (prior.revision !== start || (prior.policy !== 'scoped' && prior.policy !== 'ask-changes'))
                return bad()
              batch.decision = 'allow'
            }
          }
          this.approval = Object.freeze({ inputId, start, revision, policy })
          updated = input
          break
        }
        if (fact.type === 'steer/admitted') {
          if (this.steering.has(fact.steerId)) return bad()
          this.steering.set(
            fact.steerId,
            Object.freeze({
              steerId: fact.steerId,
              inputId: fact.inputId,
              start: fact.start,
              text: fact.text,
              ...(fact.images && { images: fact.images }),
              admitted: revision,
              status: 'pending',
              ...(fact.origin && { origin: fact.origin }),
            }),
          )
          this.pendingSteering.add(fact.steerId)
          updated = input
          break
        }
        if (fact.type === 'steer/cancelled') {
          const steer = this.steering.get(fact.steerId)
          if (!steer || steer.start !== fact.start || !this.pendingSteering.delete(steer.steerId))
            return bad()
          this.steering.set(
            steer.steerId,
            Object.freeze({ ...steer, status: 'cancelled', resolved: revision }),
          )
          updated = input
          break
        }
        if (fact.type === 'steer/applied') {
          const ids = this.pendingSteerIds()
          if (
            this.tools ||
            fact.after !== this.effectRevision ||
            ids.length !== fact.steerIds.length ||
            !ids.every((id, i) => id === fact.steerIds[i])
          )
            return bad()
          if (fact.priorAnswer) {
            this.activeMessages.push(Object.freeze({ role: 'assistant', content: fact.priorAnswer }))
            this.activeRevisions?.push(revision)
          }
          for (const id of ids) {
            const steer = this.steering.get(id)!
            this.activeMessages.push(userMessage(steer))
            this.activeRevisions?.push(steer.admitted)
            this.steering.set(id, Object.freeze({ ...steer, status: 'applied', resolved: revision }))
          }
          this.pendingSteering.clear()
          this.effectRevision = revision
          updated = input
          break
        }
        if (fact.type === 'tool/request') {
          if (this.tools) return bad()
          this.tools = { request: revision, calls: fact.calls, next: 0 }
          this.activeRevisions?.push(revision)
          this.effectRevision = revision
          this.activeMessages.push(
            Object.freeze({
              role: 'assistant',
              content: fact.text,
              toolCalls: fact.calls,
              ...(fact.providerContinuation !== undefined && { providerContinuation: fact.providerContinuation }),
            }),
          )
          updated = input
          break
        }
        if (fact.type === 'tool/approval') {
          const batch = this.tools
          const { policy, revision: version } = this.approval!
          if (
            !batch ||
            batch.decision ||
            batch.request !== fact.request ||
            batch.calls[batch.next]?.id !== fact.callId
          )
            return bad()
          if (version === fact.start) {
            if (policy === 'scoped' || fact.policy !== undefined) return bad()
          } else if (
            fact.policy !== policy ||
            (batch.reevaluated && fact.source !== 'responder') ||
            (!batch.reevaluated && policy === 'scoped' && fact.source !== 'policy')
          )
            return bad()
          batch.decision = fact.decision
          updated = input
          break
        }
        if (fact.type === 'tool/result') {
          const batch = this.tools
          if (!batch || batch.request !== fact.request || batch.calls[batch.next]?.id !== fact.callId)
            return bad()
          if (batch.decision === 'deny' && fact.errorCode !== 'TOOL_APPROVAL_DENIED') return bad()
          if (
            (this.approval!.revision !== fact.start || input.approval === 'ask-all') &&
            !batch.decision &&
            !allowsMissingToolApproval(fact.errorCode)
          )
            return bad()
          delete batch.decision
          delete batch.reevaluated
          this.activeRevisions?.push(revision)
          this.activeMessages.push(this.projectToolResult(batch.calls[batch.next]!, fact, revision))
          if (++batch.next === batch.calls.length) this.tools = undefined
          this.effectRevision = revision
          updated = input
          break
        }
        if (fact.type === 'turn/end') {
          if (this.tools || this.pendingSteering.size) return bad()
          this.retainContext()
          this.activeMessages.push(Object.freeze({
            role: 'assistant',
            content: fact.answer,
            ...(fact.providerContinuation !== undefined && { providerContinuation: fact.providerContinuation }),
          }))
          this.activeRevisions?.push(revision)
          for (const message of this.activeMessages) this.messages.push(message)
          if (this.completed && this.activeRevisions)
            this.completed.push(
              Object.freeze({
                inputId: input.inputId,
                admitted: input.admitted,
                start: fact.start,
                end: revision,
                messages: Object.freeze(this.activeMessages),
                revisions: Object.freeze(this.activeRevisions),
                ...(input.origin && { origin: input.origin }),
              }),
            )
          updated = { ...input, status: 'completed', answer: fact.answer }
        } else if (fact.type === 'turn/failed') {
          updated = {
            ...input,
            status: 'failed',
            code: fact.code,
            ...(fact.component && { component: fact.component }),
          }
        } else {
          updated = { ...input, status: fact.type === 'turn/interrupted' ? 'interrupted' : 'stopped' }
        }
        for (const id of this.pendingSteering) {
          const steer = this.steering.get(id)!
          this.steering.set(id, Object.freeze({ ...steer, status: 'unapplied', resolved: revision }))
        }
        this.pendingSteering.clear()
        this.active = undefined
        this.approval = undefined
        this.effectRevision = undefined
        this.activeMessages = []
        this.activeRevisions = undefined
        this.tools = undefined
    }
    this.inputs.set(fact.inputId, Object.freeze(updated))
    const committed = Object.freeze({ revision, fact })
    this.records.push(committed)
    return committed
  }
}

/** Pure history rendering. Replaying even a turn/start never invokes a model. */
export function completedTextTurns(
  records: readonly Committed[],
  completedContext?: SessionOptions['completedContext'],
): readonly CompletedTurn[] {
  const history = new TextHistory(true, false, [], completedContext)
  for (const record of records) history.apply(record)
  return history.completedPrefix()
}
export function replayTextHistory(records: readonly Committed[]): SessionSnapshot {
  const history = new TextHistory()
  for (const record of records) history.apply(record)
  return history.snapshot()
}
