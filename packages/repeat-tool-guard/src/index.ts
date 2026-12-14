import { createHash, type Hash } from 'node:crypto'

export interface RepeatToolGuardOptions {
  mode?: 'remind' | 'pause' | 'off'
  thresholds?: readonly number[]
  pauseAt?: number
  restartOnSuccess?: readonly string[]
}

export interface RepeatToolResult {
  readonly name: string
  readonly argumentsJson: string
  readonly content: string
  readonly errorCode?: string
  readonly effect: 'read' | 'write' | 'execute' | 'unclassified'
}

export interface RepeatToolBatch {
  readonly request: number
  readonly results: readonly RepeatToolResult[]
}

export interface RepeatToolNotice {
  readonly kind: 'repeat-tool'
  readonly level: 'remind' | 'pause'
  readonly count: number
  readonly firstRequest: number
  readonly request: number
  readonly batchSize: number
  readonly tools: readonly string[]
  readonly readOnly: boolean
}

export interface RepeatToolPreview {
  readonly notice?: RepeatToolNotice
  commit(): boolean
}

export interface RepeatToolGuard {
  prepare(batch: RepeatToolBatch): RepeatToolPreview
  reset(): void
}

interface Streak {
  readonly signature: string
  readonly count: number
  readonly firstRequest: number
}

interface State {
  readonly request: number
  readonly streak?: Streak
}

const maxNoticeTools = 4
const maxNoticeNameLength = 128
const { rawJSON } = JSON as JSON & { rawJSON(source: string): unknown }

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isThreshold(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 2
}

function hashField(hash: Hash, value: string): void {
  // Frame fields and preserve every UTF-16 code unit, including lone surrogates.
  hash.update(`${value.length}:`).update(value, 'utf16le')
}

function toolNameHash(name: string): string {
  return createHash('sha256').update(name, 'utf16le').digest('hex')
}

function canonicalNumber(source: string): string {
  // Use the original decimal digits so JSON.parse's IEEE-754 rounding cannot
  // make different numbers share a signature.
  const [mantissa = '', exponent = '0'] = source.toLowerCase().split('e')
  const [whole = '', fraction = ''] = mantissa.split('.')
  const sign = whole.startsWith('-') ? '-' : ''
  const digits = (whole.slice(sign.length) + fraction).replace(/^0+/, '')
  if (digits.length === 0) return `${sign}0`

  let end = digits.length
  while (digits[end - 1] === '0') end--
  const scale = BigInt(exponent) + BigInt(digits.length - end - fraction.length)
  return `${sign}${digits.slice(0, end)}e${scale}`
}

function canonicalArguments(source: string): string {
  const parsed: unknown = JSON.parse(source, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value === 'number') {
      if (context?.source === undefined) throw new TypeError('JSON number source is required')
      return rawJSON(canonicalNumber(context.source))
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, record[key]]),
      )
    }
    return value
  })
  return JSON.stringify(parsed)
}

function describeBatch(results: readonly RepeatToolResult[], restartNames: ReadonlySet<string>) {
  if (!Array.isArray(results) || results.length === 0) return undefined

  const batchSize = results.length
  const hash = createHash('sha256')
  hashField(hash, String(batchSize))
  const tools = new Set<string>()
  let readOnly = true

  for (let index = 0; index < batchSize; index++) {
    if (!Object.hasOwn(results, index)) return undefined
    const result: RepeatToolResult | undefined = results[index]
    if (result === null || typeof result !== 'object') return undefined
    const { name, argumentsJson, content, errorCode, effect } = result
    if (!isName(name) || typeof argumentsJson !== 'string' || typeof content !== 'string') return undefined
    if (errorCode !== undefined && !isName(errorCode)) return undefined
    if (effect !== 'read' && effect !== 'write' && effect !== 'execute') return undefined
    if (errorCode === undefined && restartNames.size > 0 && restartNames.has(toolNameHash(name)))
      return undefined

    let args: string
    try {
      args = canonicalArguments(argumentsJson)
    } catch {
      return undefined
    }

    hashField(hash, name)
    hashField(hash, args)
    hashField(hash, content)
    hashField(hash, errorCode ?? '')
    hashField(hash, effect)
    if (tools.size < maxNoticeTools) tools.add(name)
    readOnly &&= effect === 'read'
  }

  return {
    signature: hash.digest('hex'),
    batchSize,
    tools: Object.freeze(
      [...tools].map((name) =>
        name.length <= maxNoticeNameLength ? name : `${name.slice(0, maxNoticeNameLength - 1)}…`,
      ),
    ),
    readOnly,
  }
}

export function createRepeatToolGuard({
  mode = 'remind',
  thresholds = [3, 5, 8],
  pauseAt = 5,
  restartOnSuccess = [],
}: RepeatToolGuardOptions = {}): RepeatToolGuard {
  if (mode !== 'remind' && mode !== 'pause' && mode !== 'off') {
    throw new TypeError('mode must be remind, pause, or off')
  }
  if (!Array.isArray(thresholds) || thresholds.length === 0) {
    throw new TypeError('thresholds must be a nonempty array')
  }
  const reminders = new Set<number>()
  for (const threshold of thresholds) {
    if (!isThreshold(threshold) || reminders.has(threshold)) {
      throw new RangeError('thresholds must be distinct safe integers of at least 2')
    }
    reminders.add(threshold)
  }
  if (!isThreshold(pauseAt)) throw new RangeError('pauseAt must be a safe integer of at least 2')
  if (mode === 'pause' && ![...reminders].some((threshold) => threshold < pauseAt)) {
    throw new RangeError('pauseAt requires a lower reminder threshold')
  }
  if (!Array.isArray(restartOnSuccess)) throw new TypeError('restartOnSuccess must be an array')
  const restartNames = new Set<string>()
  for (const name of restartOnSuccess) {
    if (!isName(name)) throw new TypeError('restartOnSuccess must contain nonempty tool names')
    restartNames.add(toolNameHash(name))
  }

  let state: State = { request: 0 }

  function stage(previous: State, next: State, notice?: RepeatToolNotice): RepeatToolPreview {
    function commit(): boolean {
      if (state !== previous) return false
      state = next
      return true
    }

    return notice === undefined ? { commit } : { notice, commit }
  }

  return {
    prepare({ request, results }) {
      const previous = state
      if (!Number.isSafeInteger(request) || request <= previous.request) {
        return { commit: () => false }
      }

      const batch = mode === 'off' ? undefined : describeBatch(results, restartNames)
      if (batch === undefined) return stage(previous, { request })

      const { signature, batchSize, tools, readOnly } = batch
      const prior = previous.streak
      const streak =
        prior?.signature === signature
          ? { signature, count: prior.count + 1, firstRequest: prior.firstRequest }
          : { signature, count: 1, firstRequest: request }
      const { count, firstRequest } = streak
      const pause = mode === 'pause' && readOnly && count === pauseAt
      const notice: RepeatToolNotice | undefined =
        pause || reminders.has(count)
          ? {
              kind: 'repeat-tool',
              level: pause ? 'pause' : 'remind',
              count,
              firstRequest,
              request,
              batchSize,
              tools,
              readOnly,
            }
          : undefined

      return stage(previous, { request, streak }, notice)
    },

    reset() {
      state = { request: state.request }
    },
  }
}
