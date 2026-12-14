import type { ModelTokenUsage } from '@ih-neo/contracts'
import { count } from './receipts.ts'

const record = (value: unknown): value is object =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

// Read only the reported JSON fields. The response may also carry media and tool history.
function field(source: object | undefined, key: string): unknown {
  if (source) return Object.getOwnPropertyDescriptor(source, key)?.value
}

/** Project one Responses API result onto one physical attempt, including tool-only responses. */
export function videoUsage(response: unknown): ModelTokenUsage {
  const source = record(response) ? response : undefined
  const usage = field(source, 'usage')
  if (usage == null) return {}
  if (!record(usage)) return { measurementValidity: 'invalid' }

  // VideoResponseError removes unsafe provider values before exposing its usage.
  let invalid = field(source, 'invalidUsage') === true
  function details(source: object | undefined, key: string) {
    const value = field(source, key)
    if (value === undefined || record(value)) return value
    invalid = true
  }
  function tokens(source: object | undefined, key: string) {
    const value = field(source, key)
    if (value === undefined || count(value)) return value
    invalid = true
  }

  const input = tokens(usage, 'input_tokens')
  const output = tokens(usage, 'output_tokens')
  const inputDetails = details(usage, 'input_tokens_details')
  const read = tokens(inputDetails, 'cached_tokens')
  const write = tokens(inputDetails, 'cache_write_tokens')

  // Breakdowns and totals can contradict a report, but cannot supply missing counters.
  const writes = details(inputDetails, 'cache_write_tokens_details')
  const short = tokens(writes, 'ttl_30m_tokens')
  const long = tokens(writes, 'ttl_12h_tokens')
  const split = (short ?? 0) + (long ?? 0)
  if (write !== undefined && split > write) invalid = true
  if (write !== undefined && short !== undefined && long !== undefined && split !== write) invalid = true

  const cacheMinimum = (read ?? 0) + (write ?? split)
  const reasoning = tokens(details(usage, 'output_tokens_details'), 'reasoning_tokens')
  if (input !== undefined && cacheMinimum > input) invalid = true
  if (output !== undefined && reasoning !== undefined && reasoning > output) invalid = true

  const total = tokens(usage, 'total_tokens')
  if (total !== undefined) {
    if (input !== undefined && output !== undefined) invalid ||= total !== input + output
    else if (total < (input ?? cacheMinimum) + (output ?? reasoning ?? 0)) invalid = true
  }

  return {
    ...(input !== undefined && { inputTokens: input, inputTokenSemantics: 'includes-cache' }),
    ...(output !== undefined && { outputTokens: output }),
    ...(read !== undefined && { cacheReadTokens: read }),
    ...(write !== undefined && { cacheCreationTokens: write }),
    ...(invalid && { measurementValidity: 'invalid' }),
  }
}
