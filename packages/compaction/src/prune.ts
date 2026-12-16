import type { Message } from '@ih-neo/contracts'

/** Deterministic head/middle/tail pruning settings modeled on DSH's tool-result pruner. */
export interface ToolResultPruningPolicy {
  readonly thresholdChars: number
  readonly headChars: number
  readonly tailChars: number
}

export const DEFAULT_TOOL_RESULT_PRUNING: Readonly<ToolResultPruningPolicy> = Object.freeze({
  thresholdChars: 8_192,
  headChars: 4_096,
  tailChars: 1_024,
})

export const TOOL_RESULT_PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n'

const codePointLength = (text: string): number => Array.from(text).length

export function resolveToolResultPruningPolicy(
  policy: Partial<ToolResultPruningPolicy> = {},
): Readonly<ToolResultPruningPolicy> {
  const known = new Set(['thresholdChars', 'headChars', 'tailChars'])
  for (const key of Object.keys(policy))
    if (!known.has(key)) throw new TypeError(`Unknown tool-result pruning setting: ${key}`)
  const resolved = Object.freeze({
    thresholdChars: policy.thresholdChars ?? DEFAULT_TOOL_RESULT_PRUNING.thresholdChars,
    headChars: policy.headChars ?? DEFAULT_TOOL_RESULT_PRUNING.headChars,
    tailChars: policy.tailChars ?? DEFAULT_TOOL_RESULT_PRUNING.tailChars,
  })
  if (!Number.isSafeInteger(resolved.thresholdChars) || resolved.thresholdChars < 1)
    throw new RangeError('thresholdChars must be a positive integer.')
  if (!Number.isSafeInteger(resolved.headChars) || resolved.headChars < 0)
    throw new RangeError('headChars must be a non-negative integer.')
  if (!Number.isSafeInteger(resolved.tailChars) || resolved.tailChars < 0)
    throw new RangeError('tailChars must be a non-negative integer.')
  const emitted = resolved.headChars + codePointLength(TOOL_RESULT_PRUNE_MARKER) + resolved.tailChars
  if (emitted > resolved.thresholdChars)
    throw new RangeError('headChars + marker + tailChars must fit within thresholdChars.')
  return resolved
}

/**
 * Replace the over-budget middle of one tool result text. Slicing uses Unicode
 * code points, so retained boundaries never split a surrogate pair.
 */
export function pruneToolResultText(
  text: string,
  policy?: Partial<ToolResultPruningPolicy>,
): string | undefined {
  if (typeof text !== 'string') throw new TypeError('Expected tool result text.')
  const resolved = policy ? resolveToolResultPruningPolicy(policy) : DEFAULT_TOOL_RESULT_PRUNING
  const points = Array.from(text)
  if (points.length <= resolved.thresholdChars) return undefined
  const pruned =
    points.slice(0, resolved.headChars).join('') +
    TOOL_RESULT_PRUNE_MARKER +
    points.slice(points.length - resolved.tailChars).join('')
  return pruned
}

export interface PrunedToolResult {
  readonly message: Message
  readonly callId: string
  readonly charsBefore: number
  readonly charsAfter: number
}

export interface PruneToolResultsResult {
  readonly messages: readonly Message[]
  readonly pruned: readonly PrunedToolResult[]
  readonly charsRemoved: number
}

/** Prune only tool-result content; every other message stays untouched. */
export function pruneToolResults(
  messages: readonly Message[],
  policy?: Partial<ToolResultPruningPolicy>,
): PruneToolResultsResult {
  if (!Array.isArray(messages)) throw new TypeError('Expected public messages.')
  const resolved = policy ? resolveToolResultPruningPolicy(policy) : DEFAULT_TOOL_RESULT_PRUNING
  const pruned: PrunedToolResult[] = []
  const next = messages.map((message) => {
    if (!message || message.role !== 'tool') return message
    const text = pruneToolResultText(message.content, resolved)
    if (text === undefined) return message
    const callId = message.callId
    const result = Object.freeze({ ...message, content: text })
    pruned.push(
      Object.freeze({
        message: result,
        callId,
        charsBefore: codePointLength(message.content),
        charsAfter: codePointLength(text),
      }),
    )
    return result
  })
  return Object.freeze({
    messages: Object.freeze(next),
    pruned: Object.freeze(pruned),
    charsRemoved: pruned.reduce((total, item) => total + item.charsBefore - item.charsAfter, 0),
  })
}
