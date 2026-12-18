import type { JsonValue } from './canonical.ts'

export type { JsonValue } from './canonical.ts'

export interface EffectScope {
  readonly workspaceId: string
  readonly toolId: string
  readonly operationId: string
  readonly effectId: string
}

export interface ToolCall extends EffectScope {
  readonly arguments: JsonValue
}

export interface ApprovalRequest {
  readonly requestId: string
  readonly sessionId: string
  readonly startId: string
  readonly startedAt: number
  readonly expiresAt: number
  readonly call: ToolCall
}

interface SessionBinding {
  readonly sessionId: string
  readonly startId: string
  readonly policyRevision: string
}

export interface ApprovalBinding extends SessionBinding, EffectScope {
  readonly version: 1
  readonly requestId: string
  readonly startedAt: number
  readonly expiresAt: number
  readonly callDigest: string
}

export type ApprovalSelection =
  | { readonly kind: 'native' }
  | { readonly kind: 'full-access' }
  | { readonly kind: 'model-review'; readonly reviewerId: string }

export interface RegisteredOperation {
  readonly toolId: string
  readonly operationId: string
  readonly requiresExplicitHuman: boolean
  readonly allowsModelReview: boolean
}

interface EvidenceTime {
  readonly evidenceId: string
  readonly issuedAt: number
}

export interface ScopedHostEvidence extends SessionBinding, EvidenceTime {
  readonly scope: EffectScope
  readonly expiresAt: number
}

/** Snapshots from two separate, host-authenticated capability sources. */
export interface PriorGrant extends ScopedHostEvidence {
  readonly kind: 'host-grant'
}

export interface FullAccessAttestation extends ScopedHostEvidence {
  readonly kind: 'host-full-access'
}

export type ReviewVerdict = 'allow' | 'deny' | 'ask'

export interface NativeDecision extends EvidenceTime {
  readonly kind: 'native-user'
  readonly binding: ApprovalBinding
  readonly verdict: 'allow' | 'deny'
  readonly inReplyToReviewId?: string
}

export interface ReviewDecision extends EvidenceTime {
  readonly kind: 'model-review'
  readonly binding: ApprovalBinding
  readonly reviewerId: string
  readonly verdict: ReviewVerdict
}

/**
 * Host-owned inputs, including the current pending state and already verified evidence.
 * The request and its arguments never populate this channel.
 */
export interface HostApprovalState {
  readonly now: number
  readonly policyRevision: string
  readonly requestStatus: 'pending' | 'closed'
  readonly activeBinding: ApprovalBinding
  readonly operation: RegisteredOperation | null
  readonly scope: 'within-scope' | 'escalation-required' | 'unknown'
  readonly selection: ApprovalSelection
  readonly priorGrant?: PriorGrant
  readonly fullAccess?: FullAccessAttestation
  readonly nativeDecision?: NativeDecision
  readonly reviewDecision?: ReviewDecision
}

export type EvidenceReference = EvidenceTime

export interface ReviewReference extends EvidenceReference {
  readonly reviewerId: string
  readonly verdict: ReviewVerdict
}

export type UnresolvedReason =
  | 'invalid-request'
  | 'invalid-host-state'
  | 'active-binding-mismatch'
  | 'request-closed'
  | 'request-outside-window'
  | 'unknown-operation'
  | 'unknown-scope'
  | 'unexpected-decision'
  | 'review-decision-mismatch'

export type NativeReason =
  | 'explicit-human-required'
  | 'native-selected'
  | 'full-access-unattested'
  | 'host-evidence-mismatch'
  | 'operation-not-reviewable'
  | 'native-decision-mismatch'
  | 'review-asked'

export type ApprovalResult =
  | {
      readonly outcome: 'ask'
      readonly route: 'unresolved'
      readonly reason: UnresolvedReason
      readonly binding: ApprovalBinding | null
    }
  | {
      readonly outcome: 'deny'
      readonly source: 'policy'
      readonly reason: 'escalation-required'
      readonly binding: ApprovalBinding
    }
  | {
      readonly outcome: 'ask'
      readonly route: 'model-review'
      readonly reason: 'review-selected'
      readonly binding: ApprovalBinding
      readonly reviewerId: string
    }
  | {
      readonly outcome: 'ask'
      readonly route: 'native-user'
      readonly reason: NativeReason
      readonly binding: ApprovalBinding
      readonly review?: ReviewReference
    }
  | {
      readonly outcome: 'allow'
      readonly source: 'host-grant' | 'host-full-access'
      readonly binding: ApprovalBinding
      readonly evidence: EvidenceReference
    }
  | {
      readonly outcome: 'allow' | 'deny'
      readonly source: 'native-user'
      readonly binding: ApprovalBinding
      readonly evidence: EvidenceReference
      readonly review?: ReviewReference
    }
  | {
      readonly outcome: 'allow' | 'deny'
      readonly source: 'model-review'
      readonly binding: ApprovalBinding
      readonly review: ReviewReference
    }

/**
 * Host-attested identity of one host-brokered nested tool call inside a single outer PTC
 * tool request. Nested calls have no top-level durable tool/approval fact and are never
 * repeatable, granted, session-scoped, full-access, or model-reviewed.
 */
export interface NestedApprovalRequest {
  readonly requestId: string
  readonly sessionId: string
  /** Outer PTC input id. */
  readonly inputId: string
  /** Outer turn start revision. */
  readonly start: number
  /** Outer PTC tool-request revision. */
  readonly request: number
  /** Outer PTC model tool call id when the host observed the enclosing call; null otherwise. */
  readonly outerCallId: string | null
  /** Exact nested call id, e.g. ptc:run-<run>:c1. */
  readonly callId: string
  readonly startedAt: number
  readonly expiresAt: number
  /** Exact nested call envelope, including its arguments. */
  readonly call: ToolCall
}

export interface NestedApprovalBinding {
  readonly version: 1
  readonly kind: 'nested-tool'
  readonly requestId: string
  readonly sessionId: string
  readonly inputId: string
  readonly start: number
  readonly request: number
  readonly outerCallId: string | null
  readonly callId: string
  readonly policyRevision: string
  readonly startedAt: number
  readonly expiresAt: number
  readonly workspaceId: string
  readonly toolId: string
  readonly operationId: string
  readonly effectId: string
  readonly callDigest: string
  /** A nested decision is always consumed once; session/repeat grants cannot be bound. */
  readonly repeat: 'once'
}

export interface NestedApprovalDecision extends EvidenceTime {
  readonly kind: 'nested-native-user'
  readonly binding: NestedApprovalBinding
  readonly verdict: 'allow' | 'deny'
}

/** Host-owned inputs for a nested approval. There are deliberately no grant/review slots. */
export interface NestedApprovalHostState {
  readonly now: number
  readonly policyRevision: string
  readonly requestStatus: 'pending' | 'closed'
  readonly activeBinding: NestedApprovalBinding
  readonly decision?: NestedApprovalDecision
}

export type NestedApprovalResult =
  | {
      readonly outcome: 'ask'
      readonly route: 'unresolved'
      readonly reason: UnresolvedReason
      readonly binding: NestedApprovalBinding | null
    }
  | {
      readonly outcome: 'ask'
      readonly route: 'native-user'
      readonly reason: 'nested-one-shot' | 'nested-decision-mismatch'
      readonly binding: NestedApprovalBinding
    }
  | {
      readonly outcome: 'allow' | 'deny'
      readonly source: 'native-user'
      readonly binding: NestedApprovalBinding
      readonly evidence: EvidenceReference
      readonly repeat: 'once'
    }

/** Host-issued one-shot evidence receipt returned when a nested decision is accepted. */
export interface NestedApprovalReceipt {
  readonly decision: NestedApprovalDecision
  readonly result: Extract<NestedApprovalResult, { readonly outcome: 'allow' | 'deny' }>
}
