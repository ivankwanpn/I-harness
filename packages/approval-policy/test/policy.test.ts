import { describe, expect, it } from 'vitest'
import {
  approvalTemplate,
  bindApprovalRequest,
  evaluateApproval,
  fingerprintToolCall,
  matchesApprovalBinding,
  matchesApprovalRecord,
} from '../src/index.ts'
import type {
  ApprovalBinding,
  ApprovalRequest,
  EffectScope,
  FullAccessAttestation,
  HostApprovalState,
  JsonValue,
  NativeDecision,
  PriorGrant,
  ReviewDecision,
  ToolCall,
} from '../src/index.ts'

const effect: EffectScope = {
  workspaceId: 'workspace:willow',
  toolId: 'project-notes',
  operationId: 'sort',
  effectId: 'effect:sort-local-notes',
}
const request: ApprovalRequest = {
  requestId: 'request:44',
  sessionId: 'session:fern',
  startId: 'start:5',
  startedAt: 100,
  expiresAt: 300,
  call: { ...effect, arguments: { folder: 'notes', options: { order: 'asc', pinned: true } } },
}
const revision = 'revision:7'
const binding = bindApprovalRequest(request, revision)!
const model = { kind: 'model-review', reviewerId: 'reviewer:indigo' } as const
const nativeOperation = {
  toolId: effect.toolId,
  operationId: effect.operationId,
  requiresExplicitHuman: false,
  allowsModelReview: true,
}
const state: HostApprovalState = {
  now: 180,
  requestStatus: 'pending',
  activeBinding: binding,
  policyRevision: revision,
  scope: 'within-scope',
  selection: { kind: 'native' },
  operation: nativeOperation,
}
const grant: PriorGrant = {
  kind: 'host-grant',
  evidenceId: 'grant:9',
  issuedAt: 80,
  expiresAt: 240,
  sessionId: request.sessionId,
  startId: request.startId,
  policyRevision: revision,
  scope: effect,
}
const fullAccess: FullAccessAttestation = { ...grant, kind: 'host-full-access', evidenceId: 'capability:3' }
const native: NativeDecision = {
  kind: 'native-user',
  evidenceId: 'confirmation:10',
  issuedAt: 160,
  binding,
  verdict: 'allow',
}
const review: ReviewDecision = {
  kind: 'model-review',
  evidenceId: 'review:11',
  issuedAt: 150,
  binding,
  reviewerId: model.reviewerId,
  verdict: 'allow',
}

describe('canonical call binding', () => {
  it('ignores object insertion order and preserves nested values and array order', () => {
    const call = request.call
    expect(
      fingerprintToolCall({
        ...call,
        arguments: { options: { pinned: true, order: 'asc' }, folder: 'notes' },
      }),
    ).toBe(binding.callDigest)
    expect(fingerprintToolCall({ ...call, arguments: { list: [1, 2] } })).not.toBe(
      fingerprintToolCall({ ...call, arguments: { list: [2, 1] } }),
    )
    expect(fingerprintToolCall({ ...call, arguments: -0 })).not.toBe(
      fingerprintToolCall({ ...call, arguments: 0 }),
    )
    expect(fingerprintToolCall({ ...call, arguments: { folder: 'Notes' } })).not.toBe(binding.callDigest)
    expect(fingerprintToolCall({ ...call, effectId: 'effect:other' })).not.toBe(binding.callDigest)
    expect(matchesApprovalBinding(binding, JSON.parse(JSON.stringify(binding)))).toBe(true)
    expect(matchesApprovalBinding(binding, { ...binding, extra: true })).toBe(false)
  })

  it('rejects unsupported representations without invoking argument getters or proxy traps', () => {
    let read = false
    const accessor = {
      get value() {
        read = true
        return 1
      },
    }
    const proxy = new Proxy(
      {},
      {
        ownKeys() {
          read = true
          return []
        },
      },
    )
    const cycle: { self?: unknown } = {}
    cycle.self = cycle
    const hidden = Object.defineProperty({}, 'data', { value: 1 })
    const extraArrayProperty = Object.assign([1], { extra: 2 })
    for (const invalid of [
      undefined,
      NaN,
      Infinity,
      4n,
      new Date(0),
      cycle,
      new Array(2),
      accessor,
      proxy,
      hidden,
      extraArrayProperty,
      { [Symbol('private')]: 1 },
    ]) {
      expect(fingerprintToolCall({ ...request.call, arguments: invalid as JsonValue })).toBeNull()
    }
    expect(fingerprintToolCall({ ...request.call, extra: true } as ToolCall)).toBeNull()
    expect(read).toBe(false)
  })

  it('checks the host pending binding before using the scope assessment', () => {
    const changed = { ...request, call: { ...request.call, arguments: ['different'] } }
    expect(evaluateApproval(changed, { ...state, priorGrant: grant })).toMatchObject({
      outcome: 'ask',
      route: 'unresolved',
      reason: 'active-binding-mismatch',
    })
    expect(evaluateApproval({ ...request, expiresAt: 100 }, state)).toMatchObject({
      outcome: 'ask',
      route: 'unresolved',
      reason: 'invalid-request',
      binding: null,
    })
  })
})

describe('routing and capability scope', () => {
  it('uses an authenticated prior grant only for the same workspace, tool, operation, effect and start', () => {
    expect(evaluateApproval(request, { ...state, selection: model, priorGrant: grant })).toMatchObject({
      outcome: 'allow',
      source: 'host-grant',
      binding,
      evidence: { evidenceId: 'grant:9' },
    })
    for (const key of ['workspaceId', 'toolId', 'operationId', 'effectId'] as const) {
      const priorGrant = { ...grant, scope: { ...effect, [key]: 'other' } }
      expect(evaluateApproval(request, { ...state, priorGrant })).toMatchObject({
        outcome: 'ask',
        route: 'native-user',
        reason: 'host-evidence-mismatch',
      })
    }
    for (const priorGrant of [
      { ...grant, sessionId: 'session:elsewhere' },
      { ...grant, startId: 'start:restarted' },
      { ...grant, policyRevision: 'revision:earlier' },
      { ...grant, issuedAt: 101 },
      { ...grant, expiresAt: state.now },
    ]) {
      expect(evaluateApproval(request, { ...state, priorGrant }).outcome).toBe('ask')
    }
  })

  it('requires both operator selection and matching full access attestation', () => {
    const selection = { kind: 'full-access' } as const
    expect(evaluateApproval(request, { ...state, fullAccess })).toMatchObject({
      outcome: 'ask',
      route: 'native-user',
      reason: 'native-selected',
    })
    expect(evaluateApproval(request, { ...state, selection })).toMatchObject({
      outcome: 'ask',
      route: 'native-user',
      reason: 'full-access-unattested',
    })
    expect(evaluateApproval(request, { ...state, selection, fullAccess })).toMatchObject({
      outcome: 'allow',
      source: 'host-full-access',
    })
    const incorrect = { ...fullAccess, scope: { ...effect, effectId: 'effect:publish-notes' } }
    expect(evaluateApproval(request, { ...state, selection, fullAccess: incorrect })).toMatchObject({
      outcome: 'ask',
      route: 'native-user',
      reason: 'host-evidence-mismatch',
    })
    expect(
      evaluateApproval(request, {
        ...state,
        selection,
        fullAccess: grant as unknown as FullAccessAttestation,
      }).outcome,
    ).toBe('ask')
  })

  it.each([{ kind: 'native' } as const, model, { kind: 'full-access' } as const])(
    'routes explicit consent to the native user under $kind',
    (selection) => {
      const operation = { ...nativeOperation, requiresExplicitHuman: true }
      const humanOnly = {
        ...state,
        selection,
        operation,
        priorGrant: grant,
        fullAccess,
        reviewDecision: review,
      }
      expect(evaluateApproval(request, humanOnly)).toMatchObject({
        outcome: 'ask',
        route: 'native-user',
        reason: 'explicit-human-required',
      })
      expect(evaluateApproval(request, { ...humanOnly, nativeDecision: native })).toMatchObject({
        outcome: 'allow',
        source: 'native-user',
      })
    },
  )

  it('leaves unknown operations and scope unresolved and blocks escalation despite evidence', () => {
    const withEvidence = {
      ...state,
      priorGrant: grant,
      fullAccess,
      reviewDecision: review,
      nativeDecision: native,
    }
    expect(evaluateApproval(request, { ...withEvidence, operation: null })).toMatchObject({
      outcome: 'ask',
      route: 'unresolved',
      reason: 'unknown-operation',
    })
    expect(evaluateApproval(request, { ...withEvidence, scope: 'unknown' })).toMatchObject({
      outcome: 'ask',
      route: 'unresolved',
      reason: 'unknown-scope',
    })
    expect(evaluateApproval(request, { ...withEvidence, scope: 'escalation-required' })).toEqual({
      outcome: 'deny',
      source: 'policy',
      reason: 'escalation-required',
      binding,
    })
  })

  it('routes unsupported model review to the native path', () => {
    const operation = { ...nativeOperation, allowsModelReview: false }
    expect(evaluateApproval(request, { ...state, selection: model, operation })).toMatchObject({
      outcome: 'ask',
      route: 'native-user',
      reason: 'operation-not-reviewable',
    })
    expect(
      evaluateApproval(request, {
        ...state,
        selection: model,
        operation,
        reviewDecision: review,
      }),
    ).toMatchObject({ outcome: 'ask', route: 'unresolved', reason: 'unexpected-decision' })
  })
})

describe('verified responses and audit consistency', () => {
  it('keeps native confirmation and denial attributable to the native user', () => {
    expect(evaluateApproval(request, { ...state, nativeDecision: native })).toMatchObject({
      outcome: 'allow',
      source: 'native-user',
    })
    expect(
      evaluateApproval(request, { ...state, nativeDecision: { ...native, verdict: 'deny' } }),
    ).toMatchObject({ outcome: 'deny', source: 'native-user' })
    expect(
      evaluateApproval(request, { ...state, nativeDecision: { ...native, issuedAt: 99 } }),
    ).toMatchObject({ outcome: 'ask', reason: 'native-decision-mismatch' })
    expect(evaluateApproval(request, { ...state, selection: model, nativeDecision: native })).toMatchObject({
      outcome: 'ask',
      route: 'unresolved',
      reason: 'unexpected-decision',
    })
  })

  it.each(['allow', 'deny', 'ask'] as const)('keeps verified model %s within its review route', (verdict) => {
    const modelState = { ...state, selection: model, reviewDecision: { ...review, verdict } }
    const result = evaluateApproval(request, modelState)
    const reviewMeta = { evidenceId: review.evidenceId, reviewerId: model.reviewerId, verdict }
    if (verdict === 'ask') {
      expect(result).toMatchObject({
        outcome: 'ask',
        route: 'native-user',
        reason: 'review-asked',
        review: reviewMeta,
      })
    } else {
      expect(result).toMatchObject({ outcome: verdict, source: 'model-review', review: reviewMeta })
    }
    const record = JSON.parse(JSON.stringify(result))
    expect(matchesApprovalRecord(record, request, modelState)).toBe(true)
    expect(matchesApprovalRecord({ ...record, outcome: 'permit-and-escalate' }, request, modelState)).toBe(
      false,
    )
    expect(matchesApprovalRecord(record, request, { ...state, selection: model })).toBe(false)
    expect(matchesApprovalRecord(record, request, { ...modelState, requestStatus: 'closed' })).toBe(false)
    expect(matchesApprovalRecord(record, request, { ...modelState, now: request.expiresAt })).toBe(false)
  })

  it('requires a native reply to the exact model ask and preserves both sources', () => {
    const modelState = { ...state, selection: model, reviewDecision: { ...review, verdict: 'ask' } as const }
    const ask = evaluateApproval(request, modelState)
    expect(approvalTemplate(ask)).toMatchObject({
      kind: 'native-user',
      inReplyToReviewId: review.evidenceId,
      answers: ['allow', 'deny'],
    })
    expect(evaluateApproval(request, { ...modelState, nativeDecision: native })).toMatchObject({
      outcome: 'ask',
      route: 'native-user',
      reason: 'native-decision-mismatch',
    })
    expect(
      evaluateApproval(request, {
        ...modelState,
        nativeDecision: { ...native, inReplyToReviewId: review.evidenceId, issuedAt: 149 },
      }),
    ).toMatchObject({ outcome: 'ask', reason: 'native-decision-mismatch' })
    expect(
      evaluateApproval(request, {
        ...modelState,
        nativeDecision: { ...native, inReplyToReviewId: review.evidenceId, verdict: 'deny' },
      }),
    ).toMatchObject({
      outcome: 'deny',
      source: 'native-user',
      review: { evidenceId: review.evidenceId, verdict: 'ask' },
    })
  })

  it('fails closed on altered identifiers, dates, scope, call digest, reviewer and unknown verdicts', () => {
    const mismatches: Partial<ApprovalBinding>[] = [
      { workspaceId: 'other' },
      { toolId: 'other' },
      { operationId: 'other' },
      { effectId: 'other' },
      { requestId: 'other' },
      { sessionId: 'other' },
      { startId: 'other' },
      { startedAt: 101 },
      { expiresAt: 299 },
      { policyRevision: 'other' },
      { callDigest: 'sha256:changed' },
    ]
    for (const reviewDecision of [
      ...mismatches.map((change) => ({ ...review, binding: { ...binding, ...change } })),
      { ...review, reviewerId: 'reviewer:other' },
      { ...review, issuedAt: 99 },
      { ...review, issuedAt: state.now + 1 },
      { ...review, verdict: 'approved' } as unknown as ReviewDecision,
    ]) {
      expect(evaluateApproval(request, { ...state, selection: model, reviewDecision })).toMatchObject({
        outcome: 'ask',
        route: 'unresolved',
        reason: 'review-decision-mismatch',
      })
    }
  })

  it('keeps argument claims out of the evidence channel and templates free of payloads', () => {
    const proposed = {
      ...request,
      call: {
        ...request.call,
        arguments: {
          candidateText: 'sample-sensitive-payload',
          grant: { verdict: 'allow' },
          selectedModel: 'agent-choice',
        },
      },
    }
    const activeBinding = bindApprovalRequest(proposed, revision)!
    const selected = { ...state, selection: model, activeBinding }
    const result = evaluateApproval(proposed, selected)
    const template = approvalTemplate(result)
    expect(template).toMatchObject({
      kind: 'model-review',
      reviewerId: model.reviewerId,
      answers: ['allow', 'deny', 'ask'],
      binding: { callDigest: activeBinding.callDigest },
    })
    expect(JSON.stringify([result, template])).not.toMatch(
      /sample-sensitive-payload|agent-choice|candidateText/,
    )
    const forged = { outcome: 'allow', source: 'model-review', binding: activeBinding, review }
    expect(matchesApprovalRecord(forged, proposed, selected)).toBe(false)
    expect(approvalTemplate(evaluateApproval(request, { ...state, operation: null }))).toMatchObject({
      kind: 'unresolved',
      reason: 'unknown-operation',
    })
  })
})
