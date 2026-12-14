import { protocolError, type ActiveContextReset } from './active-context.ts'
import type { NativeMeasurement } from './measurement.ts'

const routes = new Map([
  [
    'openai-responses',
    { contract: 'responses-v1', packetKind: 'http-json-body', outputParameter: 'optional' },
  ],
  ['openai-compatible', { contract: 'chat-v1', packetKind: 'http-json-body', outputParameter: 'optional' }],
  [
    'anthropic-messages',
    { contract: 'anthropic-v1', packetKind: 'http-json-body', outputParameter: 'required' },
  ],
  ['gemini', { contract: 'gemini-v1', packetKind: 'http-json-body', outputParameter: 'optional' }],
  ['bedrock', { contract: 'bedrock-v1', packetKind: 'sdk-command-estimate', outputParameter: 'optional' }],
  [
    'openai-responses-subscription',
    {
      contract: 'subscription-v1',
      packetKind: 'http-json-body',
      outputParameter: 'unsupported',
    },
  ],
])
const subscription = 'openai-responses-subscription'
const pricingOnly = new Set(['image-token-cost', 'route-output-floor-unverified'])

export type GatewayResetEvidence =
  | { readonly source: 'direct'; readonly protocol: string }
  | { readonly source: 'named-profile'; readonly protocol: string; readonly budgetBinding?: unknown }

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** The caller supplies provenance from a Gateway factory or the selected public runtime binding. */
export function activeContextResetForGateway(evidence: GatewayResetEvidence): ActiveContextReset | undefined {
  const { protocol } = evidence
  if (!routes.has(protocol) || protocol === subscription) return
  if (evidence.source === 'direct') return 'stateless'
  if (evidence.source !== 'named-profile') return
  const binding = record(evidence.budgetBinding)
  const capability = record(binding?.capability)
  if (binding?.version !== 1 || capability?.version !== 1) return
  const route = capability.route
  if (route !== protocol && !(protocol === 'openai-responses' && route === subscription)) return
  const known = routes.get(route)!
  if (
    capability.evidenceId !== `adapter-budget-v1:${route}` ||
    capability.packetKind !== known.packetKind ||
    capability.outputParameter !== known.outputParameter
  )
    return
  return route === subscription ? 'request-scope' : 'stateless'
}

export function resetRoute(protocol: string | undefined, reset: ActiveContextReset | undefined) {
  if (reset === 'request-scope' && protocol === 'openai-responses') return subscription
  if (reset === 'stateless' && protocol && protocol !== subscription && routes.has(protocol)) return protocol
}

export interface PreparedResetEvidence {
  readonly measurement?: NativeMeasurement
  readonly validation?: unknown
}

function localEvidence(route: string | undefined, prepared: PreparedResetEvidence) {
  const known = route && routes.get(route)
  const measurement = prepared.measurement
  const input = measurement?.input
  const validation = record(prepared.validation)
  const gaps = validation?.gaps
  const checked =
    Array.isArray(gaps) &&
    ((validation?.status === 'checked' && gaps.length === 0) ||
      (validation?.status === 'partial' && gaps.length > 0))
  // Gateway publishes the final-wire validation beside the token measurement.
  // An extension may have complete token coverage while its semantics remain unchecked.
  // The native field covers provider-private replay. Ordinary tool roles are
  // checked by the protocol validator as paired calls and results.
  if (
    !known ||
    measurement?.packet?.sizeKind !== known.packetKind ||
    input?.version !== 1 ||
    input.protocol !== route ||
    input.coverage !== 'complete' ||
    typeof input.modelId !== 'string' ||
    !input.modelId ||
    input.modelId !== input.expectedModelId ||
    (route === 'bedrock' && /:prompt\//i.test(input.modelId)) ||
    !Array.isArray(input.overriddenInputFields) ||
    input.overriddenInputFields.length !== 0 ||
    !Array.isArray(input.uncertainties) ||
    !input.uncertainties.every((value) => pricingOnly.has(value)) ||
    validation?.version !== 1 ||
    validation.route !== route ||
    validation.contract !== known.contract ||
    !checked ||
    validation.coverage !== 'final-protocol' ||
    validation.native !== 'absent' ||
    !Array.isArray(validation.issues) ||
    validation.issues.length !== 0 ||
    validation.omittedIssueCount !== 0 ||
    (measurement.packet.signatureBytes ?? 0) > 0
  ) {
    return
  }
  return { measurement, input, gaps }
}

export function hasResetEvidence(route: string | undefined, prepared: PreparedResetEvidence) {
  const local = localEvidence(route, prepared)
  return (
    !!local && (local.gaps.length === 0 || (local.gaps.length === 1 && local.gaps[0] === 'limit-unverified'))
  )
}

export function supportsResetReference(route: string | undefined) {
  return route === 'anthropic-messages' || route === 'gemini'
}

function packetWitness(route: string | undefined, prepared: PreparedResetEvidence) {
  const local = localEvidence(route, prepared)
  if (!local || !supportsResetReference(route)) return
  const { gaps, measurement, input } = local
  const identity = measurement.payloadIdentity
  const packet = measurement.packet
  const bytes = packet?.bodyBytes
  // These findings are ambiguous on their own. Only a byte-identical packet
  // built by the sealed client makes them eligible for the reference path.
  if (
    ![...gaps].every(
      (gap) =>
        gap === 'limit-unverified' ||
        gap === 'protocol-contract-unavailable' ||
        (route === 'gemini' && gap === 'extension-unchecked'),
    ) ||
    identity?.version !== 2 ||
    identity.kind !== 'http-json-body' ||
    typeof identity.id !== 'string' ||
    !/^[a-f0-9]{64}$/.test(identity.id) ||
    typeof bytes !== 'number' ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    packet?.signatureBytes !== 0 ||
    input.uncertainties?.length !== 0 ||
    input.components?.replayedReasoning?.heuristicTokens !== 0 ||
    input.components?.opaqueContinuation?.heuristicTokens !== 0
  )
    return
  return { id: identity.id, bytes, model: input.modelId }
}

export function assertMatchingResetReference(
  route: string | undefined,
  prepared: PreparedResetEvidence,
  reference: PreparedResetEvidence,
) {
  const original = packetWitness(route, prepared)
  const sealed = packetWitness(route, reference)
  if (
    !original ||
    !sealed ||
    original.id !== sealed.id ||
    original.bytes !== sealed.bytes ||
    original.model !== sealed.model
  )
    throw protocolError('MODEL_ACTIVE_CONTEXT_RESET_UNVERIFIED')
}
