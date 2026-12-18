import { createHash } from 'node:crypto'
import {
  canReplayContinuation,
  encodeSdkCommandData,
  isAnthropicServerToolSearchMode,
  replayBlockOrder,
  validationCollector,
  type LLMMessage,
  type ProviderContinuation,
} from '@ih-neo/model-wire'
import type { AnthropicConfig } from '../types.ts'
import { anthropicCapabilities, hasInterleavedBeta } from './capabilities.ts'
import { describeCachedBody, type CacheEvidence } from './cache-evidence.ts'
import { ongoingAnthropicToolTurn } from './logical-turn.ts'
import type { ResolvedAnthropicToolSearch } from './native-search.ts'
import type { ResolvedAnthropicProgrammatic } from './native-programmatic.ts'
type Witness = NonNullable<Extract<ProviderContinuation, { kind: 'anthropic' }>['producerWitness']>
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
function digest(domain: string, value: unknown): string { return createHash('sha256').update(`i-harness:${domain}\0`).update(encodeSdkCommandData(value)).digest('hex') }
/** Only selected, final wire facts. Neither capability knowledge nor unrelated
 * output configuration/header/auth data participates in identity. */
export function anthropicWitness(body: Record<string, unknown>, config: AnthropicConfig): Witness {
  const thinking = record(body.thinking) ? body.thinking : undefined
  const type = thinking?.type
  const mode = body.thinking === undefined ? 'absent' : type === 'enabled' ? 'manual' : ['disabled', 'adaptive', 'between_tools'].includes(type as string) ? type as 'disabled' | 'adaptive' | 'between_tools' : 'unknown'
  const cap = anthropicCapabilities(config), beta = hasInterleavedBeta(config.headers)
  return Object.freeze({ version: 1, thinkingConfigId: digest('messages-thinking-v1', Object.hasOwn(body, 'thinking') ? ['present', body.thinking] : ['absent']), effortConfigId: digest('messages-effort-v1', record(body.output_config) && Object.hasOwn(body.output_config, 'effort') ? ['present', body.output_config.effort] : ['absent']), interleavedBeta: beta, mode, ...(mode === 'manual' && Number.isSafeInteger(thinking?.budget_tokens) && (thinking!.budget_tokens as number) > 0 ? { budgetTokens: thinking!.budget_tokens as number } : {}), interleaving: cap ? cap.manualInterleaving && beta ? 'enabled' : 'disabled' : 'unknown' })
}
/** Observe mapper preservation/degradation and compare producer wire facts only
 * inside the ongoing tool turn. Completed earlier turns may change mode. */
export function validateAnthropicNative(body: Record<string, unknown>, config: AnthropicConfig, source: readonly LLMMessage[], cache: CacheEvidence, check: ReturnType<typeof validationCollector>, native?: ResolvedAnthropicToolSearch, programmatic?: ResolvedAnthropicProgrammatic): void {
  const final = describeCachedBody(body, cache).semantic
  if (!Array.isArray(final.messages)) return
  const assistants = source.filter((message): message is Extract<LLMMessage, { role: 'assistant' }> => message.role === 'assistant')
  let ordinal = 0, preserved = false, unverified = false, incompatible = false
  const current = anthropicWitness(body, config)
  const turn = ongoingAnthropicToolTurn(final.messages)
  for (const [wireIndex, wire] of final.messages.entries()) {
    if (!record(wire) || wire.role !== 'assistant') continue
    const original = assistants[ordinal++]
    const originalContinuation = original?.providerContinuation as ProviderContinuation | undefined
    const originalNative = originalContinuation?.kind === 'anthropic' ? originalContinuation : undefined
    const declaredNative = originalNative !== undefined && (
      originalNative.nativeToolSearch !== undefined || originalNative.nativeItems !== undefined ||
      originalNative.contentOrder?.some(entry => entry.kind === 'native') === true
    )
    const replayingNative = declaredNative && native !== undefined && originalNative !== undefined &&
      isAnthropicServerToolSearchMode(originalNative.nativeToolSearch?.mode) &&
      originalNative.nativeToolSearch.mode === native.mode && canReplayContinuation(originalNative, config)
    if (replayingNative) {
      const expected = originalNative.nativeItems ?? []
      const wireNative = Array.isArray(wire.content)
        ? wire.content.filter(block => record(block) && (block.type === 'server_tool_use' || block.type === 'tool_search_tool_result'))
        : []
      if (!expected.length || encodeSdkCommandData(wireNative) !== encodeSdkCommandData(expected)) {
        check.issue('native-replay', 'native', 'native-replay'); incompatible = true; continue
      }
      preserved = true
    }
    const declaredProgrammatic = originalNative?.nativeProgrammatic?.mode === 'anthropic-hosted-code-execution'
    if (declaredProgrammatic) {
      const replayingProgrammatic = programmatic !== undefined && originalNative !== undefined && canReplayContinuation(originalNative, config)
      if (replayingProgrammatic) {
        const expected = originalNative.nativeItems ?? []
        const wireBlocks = Array.isArray(wire.content) ? wire.content.filter(record) : []
        const wireNative = wireBlocks.filter(block => block.type === 'server_tool_use' || block.type === 'code_execution_tool_result')
        const callers = new Map((originalNative.programCallers ?? []).map(entry => [entry.call_id, entry.caller]))
        const wireCalls = wireBlocks.filter(block => block.type === 'tool_use')
        const callsExpected = original?.toolCalls ?? []
        const callersMatch = wireCalls.length === callsExpected.length && wireCalls.every((block, index) => {
          const expectedCaller = callers.get(callsExpected[index]?.id ?? "")
          return encodeSdkCommandData(block.caller) === encodeSdkCommandData(expectedCaller)
        })
        if (encodeSdkCommandData(wireNative) !== encodeSdkCommandData(expected) || !callersMatch) {
          check.issue('native-replay', 'native', 'native-replay'); incompatible = true; continue
        }
        preserved = true
      } else {
        const wireBlocks = Array.isArray(wire.content) ? wire.content.filter(record) : []
        if (wireBlocks.some(block => block.type === 'server_tool_use' || block.type === 'code_execution_tool_result' || block.type === 'tool_use' && Object.hasOwn(block, 'caller'))) {
          check.issue('native-replay', 'native', 'native-replay'); incompatible = true; continue
        }
      }
    }
    if (!original?.thinkingBlocks?.length) continue
    const rawContinuation = original.providerContinuation as ProviderContinuation | undefined
    const continuation = rawContinuation?.kind === 'anthropic' ? rawContinuation : undefined
    const blocks = Array.isArray(wire.content) ? wire.content.filter(block => record(block) && ['thinking', 'redacted_thinking'].includes(block.type as string)) : []
    const retained = encodeSdkCommandData(blocks) === encodeSdkCommandData(original.thinkingBlocks)
    if (!retained) {
      // Portable visible text/calls already exists; opaque-only removal cannot
      // be represented as a successful portable projection.
      if (!original.content && !original.toolCalls?.length) { check.issue('native-replay', 'native', 'native-replay'); incompatible = true }
      else unverified = true
      continue
    }
    if (continuation && !canReplayContinuation(continuation, config)) { check.issue('native-replay', 'native', 'native-replay'); incompatible = true; continue }
    const tools = (original.toolCalls ?? []).map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.args }))
    const ordered = replayBlockOrder<unknown>(continuation?.contentOrder, original.content, original.thinkingBlocks, tools, text => ({ type: 'text', text }), original.toolCalls)
    const expected = ordered ?? [...original.thinkingBlocks, ...(original.content.trim() ? [{ type: 'text', text: original.content }] : []), ...tools]
    if (encodeSdkCommandData(wire.content) !== encodeSdkCommandData(expected)) { check.issue('native-replay', 'native', 'native-replay'); incompatible = true; continue }
    const witness = continuation?.producerWitness
    if (!witness) { unverified = true; continue }
    preserved = true
    if (turn?.assistantIndices.has(wireIndex)) {
      const cap = anthropicCapabilities(config)
      // The MODE is the producer identity the replay contract must preserve.
      // The budget is a generation knob clamped by each request's output cap
      // (body.ts clamps budget_tokens to max_tokens - 1), so it legitimately
      // differs between steps of the same thinking tool turn; hashing it made
      // every child turn fail when its selected cap changed.
      const changedMode = witness.mode !== 'unknown' && current.mode !== 'unknown' && witness.mode !== current.mode
      const effectiveBetaChanged = cap?.manualInterleaving === true && current.mode === 'manual' && witness.interleavedBeta !== current.interleavedBeta
      if (changedMode || effectiveBetaChanged) { check.issue('native-replay', 'native', 'native-replay'); incompatible = true }
      if (witness.effortConfigId !== current.effortConfigId) unverified = true
    }
  }
  if (incompatible) check.native('incompatible')
  else if (unverified) check.native()
  else if (preserved) check.native('preserved')
}
