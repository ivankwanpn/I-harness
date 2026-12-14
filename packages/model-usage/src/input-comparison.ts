import { createHash, createHmac, randomBytes } from 'node:crypto'
import { isUint8Array } from 'node:util/types'
import {
  modelInput,
  type InputImage,
  type Message,
  type ModelBody,
  type ModelRequest,
  type ToolDefinition,
} from '@ih-neo/contracts'
import { isValidContextRetry } from './context-retry.ts'

export interface InputCoordinate {
  readonly inputId: string
  readonly start: number
  readonly step: number
  readonly contextRetry?: 1
}

type RouteComparison = 'same' | 'changed' | 'unknown'

type CountsCheckpoint = {
  readonly state: 'first' | 'unconfirmed' | 'out-of-order' | 'unavailable'
  readonly elapsedMs?: never
}

type PreviousCheckpoint = {
  readonly state: 'continued' | 'restored'
  readonly elapsedMs?: number
}

export type InputComparisonCheckpoint = CountsCheckpoint | PreviousCheckpoint

export type InputComparison = {
  readonly version: 1
  readonly messages: number
  readonly tools: number
} & (
  | {
      readonly checkpoint?: CountsCheckpoint
      readonly previous?: never
      readonly previousMessages?: never
      readonly commonMessages?: never
      readonly instructionsChanged?: never
      readonly toolsChanged?: never
      readonly route?: never
    }
  | {
      readonly checkpoint?: PreviousCheckpoint
      readonly previous: InputCoordinate
      readonly previousMessages: number
      readonly commonMessages: number
      readonly instructionsChanged: boolean
      readonly toolsChanged: boolean
      readonly route: RouteComparison
    }
)

export interface ComparisonRoute {
  readonly model?: string | null
  /** Null denotes a route with no named profile. Omit when the profile is unknown. */
  readonly profile?: string | null
  readonly protocol?: string | null
  /** A public route fingerprint supplied by the caller. */
  readonly fingerprint?: string | null
}

const defaultMaxSeries = 16

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

// Require exactly these enumerable own data properties for the JSON baseline format.
function hasFields<K extends string>(value: unknown, fields: readonly K[]): value is Record<K, unknown> {
  if (!record(value) || Reflect.ownKeys(value).length !== fields.length) return false
  const prototype = Object.getPrototypeOf(value)
  return (
    (prototype === Object.prototype || prototype === null) &&
    fields.every((field) => {
      const property = Object.getOwnPropertyDescriptor(value, field)
      return property?.enumerable && 'value' in property
    })
  )
}

function readCoordinate(
  inputId: unknown,
  start: unknown,
  step: unknown,
  contextRetry?: unknown,
): InputCoordinate | undefined {
  if (
    typeof inputId === 'string' &&
    inputId.length &&
    count(start) &&
    start > 0 &&
    count(step) &&
    step >= start &&
    (contextRetry === undefined || contextRetry === 1)
  )
    return { inputId, start, step, ...(contextRetry === 1 && { contextRetry }) }
}

function readCountsCheckpoint(value: unknown): CountsCheckpoint | undefined {
  if (!hasFields(value, ['state'])) return undefined
  const { state } = value
  if (state === 'first' || state === 'unconfirmed' || state === 'out-of-order' || state === 'unavailable')
    return { state }
}

function readPreviousCheckpoint(value: unknown): PreviousCheckpoint | undefined {
  if (hasFields(value, ['state'])) {
    const { state } = value
    if (state === 'continued' || state === 'restored') return { state }
  } else if (hasFields(value, ['state', 'elapsedMs'])) {
    const { state, elapsedMs } = value
    if ((state === 'continued' || state === 'restored') && count(elapsedMs)) return { state, elapsedMs }
  }
}

/** Decode public fields. With the current dispatch, screen links involving a context recovery. */
export function readInputComparison(
  value: unknown,
  current?: InputCoordinate & { readonly purpose: InputComparisonPurpose },
): InputComparison | undefined {
  try {
    if (!record(value)) return undefined
    const {
      version,
      messages,
      tools,
      previous,
      previousMessages,
      commonMessages,
      instructionsChanged,
      toolsChanged,
      route,
    } = value
    if (version !== 1 || !count(messages) || !count(tools)) return undefined
    const base = { version: 1 as const, messages, tools }
    if (
      previous === undefined &&
      previousMessages === undefined &&
      commonMessages === undefined &&
      instructionsChanged === undefined &&
      toolsChanged === undefined &&
      route === undefined
    ) {
      if (!('checkpoint' in value)) return base
      const checkpoint = readCountsCheckpoint(value.checkpoint)
      return checkpoint && { ...base, checkpoint }
    }
    if (
      !record(previous) ||
      !count(previousMessages) ||
      !count(commonMessages) ||
      commonMessages > Math.min(messages, previousMessages) ||
      typeof instructionsChanged !== 'boolean' ||
      typeof toolsChanged !== 'boolean' ||
      (route !== 'same' && route !== 'changed' && route !== 'unknown')
    )
      return undefined
    const coordinate = readCoordinate(previous.inputId, previous.start, previous.step, previous.contextRetry)
    if (coordinate) {
      const hasCheckpoint = 'checkpoint' in value
      const checkpoint = hasCheckpoint ? readPreviousCheckpoint(value.checkpoint) : undefined
      if (hasCheckpoint && !checkpoint) return undefined
      if (
        current &&
        (current.contextRetry !== undefined || coordinate.contextRetry !== undefined) &&
        (!isValidContextRetry(current.contextRetry, current.purpose) ||
          !isValidContextRetry(coordinate.contextRetry, current.purpose) ||
          isInputCoordinateOutOfOrder(coordinate, current, current.purpose))
      )
        return { ...base, checkpoint: { state: 'unavailable' } }
      return {
        ...base,
        ...(checkpoint && { checkpoint }),
        previous: coordinate,
        previousMessages,
        commonMessages,
        instructionsChanged,
        toolsChanged,
        route,
      }
    }
  } catch {
    return undefined
  }
}

function inputString(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Expected a public model input string')
  return value
}

function optionalString(value: unknown): string | undefined {
  return value === undefined ? undefined : inputString(value)
}

function ordered<T, U>(items: readonly T[] | undefined, project: (item: T) => U): U[] {
  if (items === undefined) return []
  if (!Array.isArray(items)) throw new TypeError('Expected a public model input array')
  return Array.from(items, project)
}

function imageReference({ sha256, mediaType, bytes, width, height, name }: InputImage) {
  if (
    typeof sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(sha256) ||
    !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType) ||
    !count(bytes) ||
    bytes === 0 ||
    !count(width) ||
    width === 0 ||
    !count(height) ||
    height === 0
  )
    throw new TypeError('Invalid public model image reference')
  return [sha256, mediaType, bytes, width, height, optionalString(name)]
}

export function messageInput(message: Message): unknown[] {
  const { role, content } = message
  const text = inputString(content)
  switch (role) {
    case 'user':
      return [
        role,
        text,
        optionalString(message.source),
        ordered(message.images, imageReference),
        optionalString(message.imageInputId),
        optionalString(message.imageDelivery),
      ]
    case 'assistant':
      return [
        role,
        text,
        ordered(message.toolCalls, ({ id, name, argumentsJson }) => [
          inputString(id),
          inputString(name),
          inputString(argumentsJson),
        ]),
      ]
    case 'tool':
      if (message.isError !== undefined && message.isError !== true)
        throw new TypeError('Invalid public model tool result')
      return [role, text, inputString(message.callId), message.isError, optionalString(message.errorCode)]
    default:
      throw new TypeError('Invalid public model message role')
  }
}

/** Exact JSON used for byte accounting on the local public message projection. */
export function publicMessageJson(message: Message): string {
  messageInput(message)
  return JSON.stringify(message)
}

// Keep schema member order, including the order of properties offered to the model.
function schemaJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value))
    return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + Array.from(value, schemaJson).join(',') + ']'
  if (record(value)) {
    const prototype = Object.getPrototypeOf(value)
    if (prototype === null || prototype === Object.prototype) {
      return (
        '{' +
        Object.keys(value)
          .map((key) => JSON.stringify(key) + ':' + schemaJson(value[key]))
          .join(',') +
        '}'
      )
    }
  }
  throw new TypeError('Expected JSON in a public tool schema')
}

function toolInput({ name, description, inputSchema }: ToolDefinition) {
  if (!record(inputSchema)) throw new TypeError('Invalid public tool schema')
  return [inputString(name), inputString(description), schemaJson(inputSchema)]
}

type Digest = (value: unknown) => string

const routeFields = ['model', 'profile', 'protocol', 'fingerprint'] as const
type RouteField = (typeof routeFields)[number]
type RouteHashes = Readonly<Record<RouteField, string | null>>

function routeHashes(route: ComparisonRoute, hash: Digest) {
  const label = (value: string | null | undefined) => {
    const text = optionalString(value ?? undefined)
    return text ? hash(text) : null
  }
  return {
    model: label(route.model),
    profile: route.profile === null ? hash(null) : label(route.profile),
    protocol: label(route.protocol),
    fingerprint: label(route.fingerprint),
  }
}

function compareRoutes(previous: RouteHashes, current: RouteHashes): RouteComparison {
  if (
    (previous.model && current.model && previous.model !== current.model) ||
    (previous.profile && current.profile && previous.profile !== current.profile) ||
    (previous.protocol && current.protocol && previous.protocol !== current.protocol)
  )
    return 'changed'
  if (previous.fingerprint === null || current.fingerprint === null) return 'unknown'
  return previous.fingerprint === current.fingerprint ? 'same' : 'changed'
}

export type InputComparisonPurpose = NonNullable<ModelRequest['purpose']> | 'turn'

function isPurpose(value: unknown): value is InputComparisonPurpose {
  return value === 'turn' || value === 'aside' || value === 'review' || value === 'summary'
}

/** Match a dispatch within its session and purpose, including its context retry position. */
export function sameInputCoordinate(left: InputCoordinate, right: InputCoordinate): boolean {
  return (
    left.inputId === right.inputId &&
    left.start === right.start &&
    left.step === right.step &&
    left.contextRetry === right.contextRetry
  )
}

/** Whether the current dispatch is at or behind the predecessor in the same comparison series. */
export function isInputCoordinateOutOfOrder(
  previous: InputCoordinate,
  current: InputCoordinate,
  purpose: InputComparisonPurpose,
): boolean {
  if (purpose !== 'turn' && current.inputId !== previous.inputId) return false
  if (
    purpose === 'turn' &&
    previous.contextRetry === undefined &&
    current.contextRetry === 1 &&
    previous.inputId === current.inputId &&
    previous.start === current.start &&
    previous.step === current.step
  )
    return false
  return current.start < previous.start || current.step <= previous.step
}

function captureCoordinate(
  request: ModelRequest,
  purpose: InputComparisonPurpose,
): InputCoordinate | undefined {
  const { inputId, start, step = start, contextRetry } = request
  if (isValidContextRetry(contextRetry, purpose)) return readCoordinate(inputId, start, step, contextRetry)
}

interface SelectedInput {
  readonly messages: readonly string[]
  readonly toolCount: number
  readonly instructions: string
  readonly tools: string
  readonly route: RouteHashes
}

export function hashInputEnvelope(input: ModelBody, hash: Digest) {
  const tools = ordered(input.tools, toolInput)
  return {
    toolCount: tools.length,
    instructions: hash(optionalString(input.instructions) ?? ''),
    tools: hash(tools),
  }
}

function captureInput(route: ComparisonRoute, request: ModelRequest, hash: Digest): SelectedInput {
  const input = modelInput(request)
  const messages = ordered(input.messages, (message) => hash(messageInput(message)))
  return {
    messages,
    ...hashInputEnvelope(input, hash),
    route: routeHashes(route, hash),
  }
}

interface SeriesSnapshot extends SelectedInput {
  readonly coordinate: InputCoordinate
}

export interface PreparedInputBaseline {
  readonly coordinate: InputCoordinate
  readonly sessionId: string
  readonly purpose: InputComparisonPurpose
  readonly messages: number
  readonly tools: number
  materialize(key: Uint8Array, namespace: string): InputBaseline
}

const digestBytes = 32
const baselineDomain = 'ih-neo/model-usage/input-baseline/v1'

export interface InputBaseline {
  readonly version: 1
  readonly coordinate: InputCoordinate
  readonly messageCount: number
  readonly toolCount: number
  readonly seriesTag: string
  /** @internal Serialized keyed digests. Consume through the baseline functions. */
  readonly digests: {
    readonly messages: string
    readonly instructions: string
    readonly tools: string
    readonly route: RouteHashes
  }
}

const intermediateDigest: Digest = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('base64')

// Construct the method in a scope containing only detached metadata and digests.
function preparedBaseline(
  coordinate: InputCoordinate,
  sessionId: string,
  purpose: InputComparisonPurpose,
  input: SelectedInput,
): PreparedInputBaseline {
  const messages = input.messages.length
  const tools = input.toolCount
  return Object.freeze({
    coordinate,
    sessionId,
    purpose,
    messages,
    tools,
    materialize(key: Uint8Array, namespace: string): InputBaseline {
      if (!isUint8Array(key) || key.byteLength === 0 || typeof namespace !== 'string')
        throw new TypeError('Expected a nonempty byte key and a string baseline namespace')
      // Hash the byte key first so keys differing only by trailing zeroes remain distinct.
      const rootKey = createHash('sha256').update(key).digest()
      const seriesKey = createHmac('sha256', rootKey)
        .update(JSON.stringify([baselineDomain, namespace, sessionId, purpose]))
        .digest()
      const seriesTag = createHmac('sha256', seriesKey).update('series-tag').digest('base64')
      const digest = (field: string, value: string) =>
        createHmac('sha256', seriesKey).update(field).update('\0').update(value, 'base64')
      const packed = Buffer.alloc(messages * digestBytes)
      for (const [index, message] of input.messages.entries())
        digest('message', message)
          .digest()
          .copy(packed, index * digestBytes)
      const label = (field: RouteField) => {
        const value = input.route[field]
        return value === null ? null : digest('route:' + field, value).digest('base64')
      }
      return Object.freeze({
        version: 1,
        coordinate,
        messageCount: messages,
        toolCount: tools,
        seriesTag,
        digests: Object.freeze({
          messages: packed.toString('base64'),
          instructions: digest('instructions', input.instructions).digest('base64'),
          tools: digest('tools', input.tools).digest('base64'),
          route: Object.freeze({
            model: label('model'),
            profile: label('profile'),
            protocol: label('protocol'),
            fingerprint: label('fingerprint'),
          }),
        }),
      })
    },
  })
}

/** Capture the selected Neo input synchronously at dispatch, before any asynchronous key lookup. */
export function prepareInputBaseline(
  route: ComparisonRoute,
  request: ModelRequest,
): PreparedInputBaseline | undefined {
  try {
    const { sessionId, purpose = 'turn' } = request
    if (!isPurpose(purpose)) return undefined
    const coordinate = captureCoordinate(request, purpose)
    if (!coordinate || !inputString(sessionId)) return undefined
    const input = captureInput(route, request, intermediateDigest)
    return preparedBaseline(Object.freeze(coordinate), sessionId, purpose, input)
  } catch {
    return undefined
  }
}

function isPackedDigest(value: unknown, bytes = digestBytes): value is string {
  if (typeof value !== 'string' || value.length !== 4 * Math.ceil(bytes / 3)) return false
  const decoded = Buffer.from(value, 'base64')
  return decoded.length === bytes && decoded.toString('base64') === value
}

function readBaselineCoordinate(value: unknown): InputCoordinate | undefined {
  if (hasFields(value, ['inputId', 'start', 'step']))
    return readCoordinate(value.inputId, value.start, value.step)
  if (hasFields(value, ['inputId', 'start', 'step', 'contextRetry']) && value.contextRetry === 1)
    return readCoordinate(value.inputId, value.start, value.step, value.contextRetry)
}

/** Decode the exact JSON format and optionally match the coordinate asserted by the host. */
export function readInputBaseline(value: unknown, expected?: InputCoordinate): InputBaseline | undefined {
  try {
    if (!hasFields(value, ['version', 'coordinate', 'messageCount', 'toolCount', 'seriesTag', 'digests']))
      return undefined
    const { version, coordinate, messageCount, toolCount, seriesTag, digests } = value
    if (
      version !== 1 ||
      !count(messageCount) ||
      !count(toolCount) ||
      !isPackedDigest(seriesTag) ||
      !hasFields(digests, ['messages', 'instructions', 'tools', 'route'])
    )
      return undefined
    const checkedCoordinate = readBaselineCoordinate(coordinate)
    const { messages, instructions, tools, route } = digests
    if (
      !checkedCoordinate ||
      (expected && !sameInputCoordinate(checkedCoordinate, expected)) ||
      !isPackedDigest(messages, messageCount * digestBytes) ||
      !isPackedDigest(instructions) ||
      !isPackedDigest(tools) ||
      !hasFields(route, routeFields)
    )
      return undefined
    const { model, profile, protocol, fingerprint } = route
    const isRouteDigest = (digest: unknown): digest is string | null =>
      digest === null || isPackedDigest(digest)
    if (
      !isRouteDigest(model) ||
      !isRouteDigest(profile) ||
      !isRouteDigest(protocol) ||
      !isRouteDigest(fingerprint)
    )
      return undefined
    return Object.freeze({
      version,
      coordinate: Object.freeze(checkedCoordinate),
      messageCount,
      toolCount,
      seriesTag,
      digests: Object.freeze({
        messages,
        instructions,
        tools,
        route: Object.freeze({ model, profile, protocol, fingerprint }),
      }),
    })
  } catch {
    return undefined
  }
}

export interface InputComparisonWitness {
  readonly comparison: InputComparison
  readonly advance: boolean
}

/** Compare validated baselines. Pass null when a predecessor exists but could not be verified. */
export function compareInputBaselines(
  previous: InputBaseline | null | undefined,
  current: InputBaseline,
  purpose: InputComparisonPurpose,
): InputComparisonWitness {
  const base = { version: 1 as const, messages: current.messageCount, tools: current.toolCount }
  if (
    previous === null ||
    !isValidContextRetry(current.coordinate.contextRetry, purpose) ||
    !isValidContextRetry(previous?.coordinate.contextRetry, purpose)
  )
    return { comparison: { ...base, checkpoint: { state: 'unavailable' } }, advance: false }
  if (!previous) return { comparison: { ...base, checkpoint: { state: 'first' } }, advance: true }
  if (previous.seriesTag !== current.seriesTag)
    return { comparison: { ...base, checkpoint: { state: 'unconfirmed' } }, advance: false }
  if (isInputCoordinateOutOfOrder(previous.coordinate, current.coordinate, purpose))
    return { comparison: { ...base, checkpoint: { state: 'out-of-order' } }, advance: false }

  const oldMessages = Buffer.from(previous.digests.messages, 'base64')
  const newMessages = Buffer.from(current.digests.messages, 'base64')
  const limit = Math.min(oldMessages.length, newMessages.length)
  let offset = 0
  while (offset < limit) {
    const end = offset + digestBytes
    if (oldMessages.compare(newMessages, offset, end, offset, end) !== 0) break
    offset = end
  }
  return {
    comparison: {
      ...base,
      checkpoint: { state: 'continued' },
      previous: { ...previous.coordinate },
      previousMessages: previous.messageCount,
      commonMessages: offset / digestBytes,
      instructionsChanged: previous.digests.instructions !== current.digests.instructions,
      toolsChanged: previous.digests.tools !== current.digests.tools,
      route: compareRoutes(previous.digests.route, current.digests.route),
    },
    advance: true,
  }
}

/**
 * Compare selected public Neo inputs at dispatch within the same scope, session and purpose.
 * The LRU retains one snapshot per series.
 * The default capacity is 16 series. Zero keeps counts only.
 */
export function createInputComparisonTracker(opts?: { readonly maxSeries?: number }) {
  const maxSeries = count(opts?.maxSeries) ? opts.maxSeries : defaultMaxSeries
  const key = randomBytes(32)
  const hash: Digest = (value) => createHmac('sha256', key).update(JSON.stringify(value)).digest('hex')
  const series = new Map<string, SeriesSnapshot>()

  return {
    observe(scope: string, route: ComparisonRoute, request: ModelRequest): InputComparison | undefined {
      try {
        const { sessionId, purpose = 'turn' } = request
        if (!isPurpose(purpose)) return undefined
        const coordinate = captureCoordinate(request, purpose)
        if (!coordinate || !inputString(scope) || !inputString(sessionId)) return undefined
        const seriesId = hash([scope, sessionId, purpose])
        const previous = series.get(seriesId)

        const current = { coordinate, ...captureInput(route, request, hash) }
        const { messages, toolCount } = current
        const base = { version: 1 as const, messages: messages.length, tools: toolCount }
        // A repeated or out-of-order dispatch must not replace a newer baseline.
        if (previous && isInputCoordinateOutOfOrder(previous.coordinate, coordinate, purpose)) return base

        if (maxSeries > 0) {
          series.delete(seriesId)
          series.set(seriesId, current)
          if (series.size > maxSeries) {
            const oldest = series.keys().next()
            if (!oldest.done) series.delete(oldest.value)
          }
        }
        if (!previous) return base

        let commonMessages = 0
        const limit = Math.min(previous.messages.length, messages.length)
        while (commonMessages < limit && previous.messages[commonMessages] === messages[commonMessages])
          commonMessages++
        return {
          ...base,
          previous: { ...previous.coordinate },
          previousMessages: previous.messages.length,
          commonMessages,
          instructionsChanged: previous.instructions !== current.instructions,
          toolsChanged: previous.tools !== current.tools,
          route: compareRoutes(previous.route, current.route),
        }
      } catch {
        return undefined
      }
    },
  }
}
