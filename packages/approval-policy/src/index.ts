import { createHash } from 'node:crypto'
import { canonicalJson } from './canonical.ts'
import type {
  ApprovalBinding,
  ApprovalRequest,
  ApprovalResult,
  ApprovalSelection,
  EffectScope,
  EvidenceReference,
  HostApprovalState,
  NativeReason,
  ReviewReference,
  ScopedHostEvidence,
  ToolCall,
} from './types.ts'

export type * from './types.ts'

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,255}$/.test(value)
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Versioned SHA-256 of the entire supported call envelope. */
export function fingerprintToolCall(call: ToolCall): string | null {
  const canonical = canonicalJson(call)
  if (
    canonical === null ||
    !call ||
    Object.keys(call).length !== 5 ||
    !['workspaceId', 'toolId', 'operationId', 'effectId', 'arguments'].every((key) =>
      Object.hasOwn(call, key),
    ) ||
    !identifier(call.workspaceId) ||
    !identifier(call.toolId) ||
    !identifier(call.operationId) ||
    !identifier(call.effectId)
  ) {
    return null
  }
  return (
    'sha256:' +
    createHash('sha256')
      .update('ih-neo/tool-call/v1\0' + canonical)
      .digest('hex')
  )
}

export function bindApprovalRequest(
  request: ApprovalRequest,
  policyRevision: string,
): ApprovalBinding | null {
  if (
    !request ||
    !identifier(policyRevision) ||
    !identifier(request.requestId) ||
    !identifier(request.sessionId) ||
    !identifier(request.startId) ||
    !timestamp(request.startedAt) ||
    !timestamp(request.expiresAt) ||
    request.expiresAt <= request.startedAt
  ) {
    return null
  }
  const callDigest = fingerprintToolCall(request.call)
  if (callDigest === null) return null
  const { workspaceId, toolId, operationId, effectId } = request.call
  return {
    version: 1,
    requestId: request.requestId,
    sessionId: request.sessionId,
    startId: request.startId,
    policyRevision,
    startedAt: request.startedAt,
    expiresAt: request.expiresAt,
    workspaceId,
    toolId,
    operationId,
    effectId,
    callDigest,
  }
}

function sameMetadata(expected: object, candidate: unknown): boolean {
  const canonical = canonicalJson(expected)
  return canonical !== null && canonicalJson(candidate) === canonical
}

export function matchesApprovalBinding(expected: ApprovalBinding, candidate: unknown): boolean {
  return sameMetadata(expected, candidate)
}

function validSelection(selection: ApprovalSelection): boolean {
  return (
    selection?.kind === 'native' ||
    selection?.kind === 'full-access' ||
    (selection?.kind === 'model-review' && identifier(selection.reviewerId))
  )
}

function sameScope(scope: EffectScope, binding: ApprovalBinding): boolean {
  return (
    !!scope &&
    scope.workspaceId === binding.workspaceId &&
    scope.toolId === binding.toolId &&
    scope.operationId === binding.operationId &&
    scope.effectId === binding.effectId
  )
}

function scopedEvidenceMatches(evidence: ScopedHostEvidence, binding: ApprovalBinding, now: number): boolean {
  return (
    identifier(evidence.evidenceId) &&
    timestamp(evidence.issuedAt) &&
    timestamp(evidence.expiresAt) &&
    evidence.issuedAt <= now &&
    now < evidence.expiresAt &&
    evidence.sessionId === binding.sessionId &&
    evidence.startId === binding.startId &&
    evidence.policyRevision === binding.policyRevision &&
    sameScope(evidence.scope, binding)
  )
}

function decisionMatches(
  decision: EvidenceReference & { readonly binding: ApprovalBinding },
  binding: ApprovalBinding,
  now: number,
): boolean {
  return (
    identifier(decision.evidenceId) &&
    timestamp(decision.issuedAt) &&
    binding.startedAt <= decision.issuedAt &&
    decision.issuedAt <= now &&
    matchesApprovalBinding(binding, decision.binding)
  )
}

function reference({ evidenceId, issuedAt }: EvidenceReference): EvidenceReference {
  return { evidenceId, issuedAt }
}

function nativeRoute(
  binding: ApprovalBinding,
  host: HostApprovalState,
  reason: NativeReason,
  review?: ReviewReference,
): ApprovalResult {
  const decision = host.nativeDecision
  const context = review ? { binding, review } : { binding }
  if (decision === undefined) return { outcome: 'ask', route: 'native-user', reason, ...context }
  if (
    decision?.kind !== 'native-user' ||
    (decision.verdict !== 'allow' && decision.verdict !== 'deny') ||
    !decisionMatches(decision, binding, host.now) ||
    decision.inReplyToReviewId !== review?.evidenceId ||
    (review !== undefined && decision.issuedAt < review.issuedAt)
  ) {
    return { outcome: 'ask', route: 'native-user', reason: 'native-decision-mismatch', ...context }
  }
  return { outcome: decision.verdict, source: 'native-user', evidence: reference(decision), ...context }
}

function unexpectedDecision(binding: ApprovalBinding): ApprovalResult {
  return { outcome: 'ask', route: 'unresolved', reason: 'unexpected-decision', binding }
}

function modelRoute(binding: ApprovalBinding, host: HostApprovalState, reviewerId: string): ApprovalResult {
  const decision = host.reviewDecision
  if (decision === undefined) {
    if (host.nativeDecision !== undefined) return unexpectedDecision(binding)
    return { outcome: 'ask', route: 'model-review', reason: 'review-selected', binding, reviewerId }
  }
  if (
    decision?.kind !== 'model-review' ||
    decision.reviewerId !== reviewerId ||
    !decisionMatches(decision, binding, host.now) ||
    (decision.verdict !== 'allow' && decision.verdict !== 'deny' && decision.verdict !== 'ask')
  ) {
    // Reissue through the native channel after the host drops the failed review
    // and selects a fresh revision/request. An old native receipt cannot resolve this state.
    return { outcome: 'ask', route: 'unresolved', reason: 'review-decision-mismatch', binding }
  }
  const review = { ...reference(decision), reviewerId, verdict: decision.verdict }
  if (decision.verdict === 'ask') return nativeRoute(binding, host, 'review-asked', review)
  if (host.nativeDecision !== undefined) return unexpectedDecision(binding)
  return { outcome: decision.verdict, source: 'model-review', binding, review }
}

/** Evaluate only against a pending request and evidence originating from the trusted host. */
export function evaluateApproval(request: ApprovalRequest, host: HostApprovalState): ApprovalResult {
  if (!host || !identifier(host.policyRevision) || !timestamp(host.now) || !validSelection(host.selection)) {
    return { outcome: 'ask', route: 'unresolved', reason: 'invalid-host-state', binding: null }
  }
  const binding = bindApprovalRequest(request, host.policyRevision)
  if (binding === null) return { outcome: 'ask', route: 'unresolved', reason: 'invalid-request', binding }
  if (!matchesApprovalBinding(binding, host.activeBinding)) {
    return { outcome: 'ask', route: 'unresolved', reason: 'active-binding-mismatch', binding }
  }
  if (host.requestStatus !== 'pending') {
    return { outcome: 'ask', route: 'unresolved', reason: 'request-closed', binding }
  }
  if (host.now < binding.startedAt || host.now >= binding.expiresAt) {
    return { outcome: 'ask', route: 'unresolved', reason: 'request-outside-window', binding }
  }
  if (host.scope === 'escalation-required') {
    return { outcome: 'deny', source: 'policy', reason: 'escalation-required', binding }
  }
  const operation = host.operation
  if (
    !operation ||
    operation.toolId !== binding.toolId ||
    operation.operationId !== binding.operationId ||
    typeof operation.requiresExplicitHuman !== 'boolean' ||
    typeof operation.allowsModelReview !== 'boolean'
  ) {
    return { outcome: 'ask', route: 'unresolved', reason: 'unknown-operation', binding }
  }
  if (host.scope !== 'within-scope') {
    return { outcome: 'ask', route: 'unresolved', reason: 'unknown-scope', binding }
  }

  if (operation.requiresExplicitHuman) {
    return nativeRoute(binding, host, 'explicit-human-required')
  }

  const grant = host.priorGrant
  if (grant !== undefined) {
    if (host.reviewDecision !== undefined) return unexpectedDecision(binding)
    if (
      grant?.kind !== 'host-grant' ||
      grant.issuedAt > binding.startedAt ||
      !scopedEvidenceMatches(grant, binding, host.now)
    ) {
      return nativeRoute(binding, host, 'host-evidence-mismatch')
    }
    if (host.nativeDecision !== undefined) return unexpectedDecision(binding)
    return { outcome: 'allow', source: 'host-grant', binding, evidence: reference(grant) }
  }
  if (host.selection.kind === 'model-review' && operation.allowsModelReview) {
    return modelRoute(binding, host, host.selection.reviewerId)
  }
  if (host.reviewDecision !== undefined) return unexpectedDecision(binding)

  if (host.selection.kind === 'full-access') {
    const capability = host.fullAccess
    if (capability === undefined) return nativeRoute(binding, host, 'full-access-unattested')
    if (capability?.kind !== 'host-full-access' || !scopedEvidenceMatches(capability, binding, host.now)) {
      return nativeRoute(binding, host, 'host-evidence-mismatch')
    }
    if (host.nativeDecision !== undefined) return unexpectedDecision(binding)
    return { outcome: 'allow', source: 'host-full-access', binding, evidence: reference(capability) }
  }
  return nativeRoute(
    binding,
    host,
    host.selection.kind === 'model-review' ? 'operation-not-reviewable' : 'native-selected',
  )
}

/** Recheck persisted metadata against the current request and reauthenticated host evidence. */
export function matchesApprovalRecord(
  record: unknown,
  request: ApprovalRequest,
  host: HostApprovalState,
): boolean {
  return sameMetadata(evaluateApproval(request, host), record)
}

export function approvalTemplate(result: ApprovalResult) {
  if (result.outcome !== 'ask') return null
  switch (result.route) {
    case 'unresolved':
      return { kind: 'unresolved', reason: result.reason, binding: result.binding } as const
    case 'native-user':
      return {
        kind: 'native-user',
        reason: result.reason,
        binding: result.binding,
        ...(result.review && { inReplyToReviewId: result.review.evidenceId }),
        answers: ['allow', 'deny'],
        instruction: 'Present the exact pending action and effect for native confirmation.',
      } as const
    case 'model-review':
      return {
        kind: 'model-review',
        binding: result.binding,
        reviewerId: result.reviewerId,
        answers: ['allow', 'deny', 'ask'],
        instruction:
          'Assess this one in-scope operation. Use ask when the metadata is insufficient or human consent is needed. Allow applies only to this request within the current host scope.',
      } as const
  }
}
