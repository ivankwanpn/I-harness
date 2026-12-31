import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isProxy } from 'node:util/types'
import {
  CHILD_TEAMMATE_ROLES,
  ROOT_NAME,
  ROOT_ROLE,
  TEAMMATE_CAPABILITIES,
  TEAMMATE_ROLE_CATALOG,
  deriveCapabilities,
} from './roles.ts'
import type { ChildTeammateRole, TeammateCapability, TeammateRole } from './roles.ts'

/** Protocol version written to every durable event and state projection. */
export const TEAMMATES_PROTOCOL_VERSION = 1
/** Prefix reserved for deterministic protocol-generated member, message and wake ids. */
export const TEAMMATES_GENERATED_ID_PREFIX = '~tm-'
/** Immutable description of the root coordinator created with a team. */
export const TEAMMATES_ROOT_DESCRIPTION = 'Team coordinator'

// Distinct opaque string roles. None of these are host session ids by themselves;
// the host maps sessionId / rootSessionId to its own durable session storage.
export type TeamId = string
export type MemberId = string
export type SessionId = string
export type MessageId = string
export type InputId = string
export type TurnId = string
export type OperationId = string
export type RequestId = string
export type TeammateWakeId = string

export interface TeammatesLimits {
  /** Default concurrent child limit. Retains the original journal header key. */
  readonly maxMembers: number
  /** Maximum child name length in UTF-16 code units. Default 64; minimum 1. */
  readonly maxNameChars: number
  /** Maximum description length after trimming. Default 1024; minimum 1. */
  readonly maxDescriptionChars: number
  /** Maximum initial brief length in UTF-16 code units. Default 16384; minimum 1. */
  readonly maxBriefChars: number
  /** Maximum direct message body length in UTF-16 code units. Default 16384; minimum 32. */
  readonly maxMessageChars: number
  /** Maximum terminal summary length. Default 8192; minimum 1. */
  readonly maxSummaryChars: number
}

export const TEAMMATES_DEFAULT_LIMITS: TeammatesLimits = Object.freeze({
  maxMembers: 8,
  maxNameChars: 64,
  maxDescriptionChars: 1024,
  maxBriefChars: 16_384,
  maxMessageChars: 16_384,
  maxSummaryChars: 8_192,
})

const LIMIT_KEYS = [
  'maxMembers',
  'maxNameChars',
  'maxDescriptionChars',
  'maxBriefChars',
  'maxMessageChars',
  'maxSummaryChars',
] as const

const LIMIT_MINIMUMS: TeammatesLimits = Object.freeze({
  maxMembers: 1,
  maxNameChars: 1,
  maxDescriptionChars: 1,
  maxBriefChars: 1,
  maxMessageChars: 32,
  maxSummaryChars: 1,
})

export interface TeammatesPolicy {
  /** Ceiling explicitly authorized by the host's root session. Never inferred from a member name. */
  readonly rootAuthorizedCapabilities: readonly TeammateCapability[]
  /** Capabilities currently available in the host runtime. */
  readonly availableCapabilities: readonly TeammateCapability[]
}

export interface TeammatesOptions {
  readonly teamId: TeamId
  /** Host-owned identity of the root session; must not start with the generated-id prefix. */
  readonly rootId: MemberId
  /** Opaque host session/continuation reference for the root. */
  readonly rootSessionId: SessionId
  readonly rootAuthorizedCapabilities?: readonly TeammateCapability[]
  readonly availableCapabilities?: readonly TeammateCapability[]
  readonly limits?: Partial<TeammatesLimits>
}

export type TeammateMemberStatus = 'accepted' | 'idle' | 'running' | 'offline' | 'dead'

/** Host-attested reasons a member is quarantined instead of treated as live. */
export const TEAMMATE_RECOVERY_CODES = Object.freeze(['orphan-running', 'dispatch-ambiguous'] as const)

export type TeammateRecoveryCode = (typeof TEAMMATE_RECOVERY_CODES)[number]

/**
 * Host-only marker preserving the last verified status. The identifier comes
 * from the active turn or an independent input awaiting a start receipt.
 */
export interface TeammateRecovery {
  readonly code: TeammateRecoveryCode
  readonly turnId: TurnId
}

export const TEAMMATE_DISPOSITION_OUTCOME = 'abandoned-unknown' as const
export const TEAMMATE_DISPOSITION_MAX_REASON = 2000
export interface TeammateDisposition {
  readonly outcome: typeof TEAMMATE_DISPOSITION_OUTCOME
  readonly code: TeammateRecoveryCode
  readonly turnId: TurnId
  readonly operatorId: string
  readonly reason: string
}
export interface TeammateLateTerminalFact {
  readonly turnId: TurnId
  readonly status: TeammateTerminalStatus
  readonly summary: string | null
}

export interface TeammateMember {
  readonly id: MemberId
  readonly name: string
  readonly role: TeammateRole
  readonly parentId: MemberId | null
  readonly depth: number
  readonly description: string
  /** Initial brief retained as an immutable spawn fact. */
  readonly brief: string | null
  readonly spawnOperationId: OperationId | null
  /** Opaque host session reference. Null until the host confirms member-launched. */
  readonly sessionId: SessionId | null
  readonly status: TeammateMemberStatus
  readonly activeTurnId: TurnId | null
  /** Durable wake request; cleared only by turn-started or dispose. */
  readonly wakeId: TeammateWakeId | null
  /** Null unless a host quarantined this member. Member commands cannot change it. */
  readonly recovery: TeammateRecovery | null
  /** Additive host-operator disposition; never clears status/activeTurnId/recovery. */
  readonly disposition: TeammateDisposition | null
  /** Additive audit of a real late terminal after disposition; never a receipt. */
  readonly lateTerminalFact: TeammateLateTerminalFact | null
}

export type TeammateMessageKind = 'message' | 'initial' | 'completion' | 'operator-disposition'
export type TeammateMessageStatus = 'pending' | 'acknowledged' | 'cancelled'
export type TeammateTerminalStatus = 'completed' | 'failed' | 'stopped' | 'interrupted'

export interface TeammateDelivery {
  /** Target session input id committed in the target's own durable history. */
  readonly inputId: InputId
  readonly turnId: TurnId | null
  /** The host committed this child input to an independent turn. Absent on legacy deliveries. */
  readonly separateTurn?: true
  /** The root stored a completion or child progress report without requesting another turn. */
  readonly reportOnly?: true
}

export interface TeammateCompletion {
  readonly outcome: TeammateTerminalStatus
  readonly summary: string | null
}

export interface TeammateDispositionNotice {
  readonly outcome: typeof TEAMMATE_DISPOSITION_OUTCOME
  readonly memberId: MemberId
  readonly turnId: TurnId
  readonly code: TeammateRecoveryCode
  readonly operatorId: string
  readonly reason: string
}

export interface TeammateMessage {
  readonly id: MessageId
  readonly kind: TeammateMessageKind
  readonly from: MemberId
  readonly to: MemberId
  readonly body: string
  /** The root explicitly marked this assignment as a separate work context. */
  readonly newTask?: true
  readonly status: TeammateMessageStatus
  readonly delivery: TeammateDelivery | null
  readonly completion: TeammateCompletion | null
  readonly notice: TeammateDispositionNotice | null
}

export interface TeammateTurnReceipt {
  readonly memberId: MemberId
  readonly turnId: TurnId
  readonly status: TeammateTerminalStatus
  readonly summary: string | null
}

export type TeammateInterruptStatus = 'pending' | 'interrupted' | 'not-interrupted' | 'ended' | 'cancelled'

export interface TeammateInterrupt {
  readonly requestId: RequestId
  readonly requestedBy: MemberId
  readonly targetId: MemberId
  readonly turnId: TurnId
  readonly status: TeammateInterruptStatus
}

export interface TeammateState {
  readonly version: 1
  readonly teamId: TeamId
  readonly rootId: MemberId
  /** Number of applied events; equals event seq and revision. */
  readonly revision: number
  readonly policy: TeammatesPolicy
  readonly limits: TeammatesLimits
  readonly members: readonly TeammateMember[]
  readonly messages: readonly TeammateMessage[]
  readonly receipts: readonly TeammateTurnReceipt[]
  readonly interrupts: readonly TeammateInterrupt[]
}

/** Host-attested principal supplied separately from model arguments. */
export type TeammateActor = { readonly kind: 'host' } | { readonly kind: 'member'; readonly id: MemberId }

/** Model-facing target convenience: a live name is resolved against the current catalog. */
export type TeammateTarget =
  | { readonly kind: 'id'; readonly id: MemberId }
  | { readonly kind: 'name'; readonly name: string }

interface CommandBase {
  readonly expectedRevision: number
}

export interface SpawnTeammateCommand extends CommandBase {
  readonly type: 'spawn'
  readonly operationId: OperationId
  readonly name: string
  readonly role: ChildTeammateRole
  readonly description: string
  readonly brief?: string
  /** Only fresh sessions are supported by this protocol slice. */
  readonly kind: 'fresh'
}

export interface LaunchTeammateCommand extends CommandBase {
  readonly type: 'member-launched'
  readonly operationId: OperationId
  readonly memberId: MemberId
  readonly sessionId: SessionId
}

export interface SendMessageCommand extends CommandBase {
  readonly type: 'send'
  readonly messageId: MessageId
  readonly target: TeammateTarget
  readonly body: string
  readonly newTask?: true
}

export interface AckMessageCommand extends CommandBase {
  readonly type: 'message-acked'
  readonly messageId: MessageId
  readonly memberId: MemberId
  readonly inputId: InputId
  readonly turnId?: TurnId
  readonly separateTurn?: true
  readonly reportOnly?: true
}

export interface StartTurnCommand extends CommandBase {
  readonly type: 'turn-started'
  readonly memberId: MemberId
  readonly turnId: TurnId
}

export interface CompletedTurnCommand extends CommandBase {
  readonly type: 'turn-completed'
  readonly memberId: MemberId
  readonly turnId: TurnId
  readonly summary?: string
}

export interface FailedTurnCommand extends CommandBase {
  readonly type: 'turn-failed'
  readonly memberId: MemberId
  readonly turnId: TurnId
  readonly summary?: string
}

export interface StoppedTurnCommand extends CommandBase {
  readonly type: 'turn-stopped'
  readonly memberId: MemberId
  readonly turnId: TurnId
  readonly summary?: string
}

export interface InterruptedTurnCommand extends CommandBase {
  readonly type: 'turn-interrupted'
  readonly memberId: MemberId
  readonly turnId: TurnId
  readonly summary?: string
}

export interface OfflineMemberCommand extends CommandBase {
  readonly type: 'member-offline'
  readonly memberId: MemberId
}

export interface InterruptCommand extends CommandBase {
  readonly type: 'interrupt'
  readonly requestId: RequestId
  readonly target: TeammateTarget
}

export interface InterruptResultCommand extends CommandBase {
  readonly type: 'interrupt-result'
  readonly requestId: RequestId
  readonly outcome: 'interrupted' | 'not-interrupted'
  readonly summary?: string
}

export interface DisposeMemberCommand extends CommandBase {
  readonly type: 'dispose'
  readonly memberId: MemberId
}

export interface RecoverQuarantineCommand extends CommandBase {
  readonly type: 'recover-quarantine'
  readonly memberId: MemberId
  readonly code: TeammateRecoveryCode
}

export interface OperatorAbandonQuarantineCommand extends CommandBase {
  readonly type: 'operator-abandon-quarantine'
  readonly memberId: MemberId
  readonly turnId: TurnId
  readonly code: TeammateRecoveryCode
  readonly reason: string
  readonly operatorId: string
}

export type TeammateCommand =
  | SpawnTeammateCommand
  | LaunchTeammateCommand
  | SendMessageCommand
  | AckMessageCommand
  | StartTurnCommand
  | CompletedTurnCommand
  | FailedTurnCommand
  | StoppedTurnCommand
  | InterruptedTurnCommand
  | OfflineMemberCommand
  | InterruptCommand
  | InterruptResultCommand
  | DisposeMemberCommand
  | RecoverQuarantineCommand
  | OperatorAbandonQuarantineCommand

export interface TeammateEvent {
  readonly version: 1
  readonly teamId: TeamId
  readonly seq: number
  readonly revision: number
  readonly actor: TeammateActor
  readonly command: TeammateCommand
  /** Host override at admission. Absent for the header default and legacy events. */
  readonly maxActiveSubagents?: number
}

export interface TeammateCapacity {
  readonly active: number
  readonly limit: number
}

export type TeammateEffect =
  | {
      readonly type: 'launch-member'
      readonly operationId: OperationId
      readonly memberId: MemberId
      readonly name: string
      readonly role: ChildTeammateRole
      readonly description: string
      readonly brief: string | null
      readonly kind: 'fresh'
    }
  | {
      readonly type: 'deliver-message'
      /** Stable idempotency key for committing this message into the target session. */
      readonly deliveryKey: string
      readonly messageId: MessageId
      readonly kind: TeammateMessageKind
      readonly fromMemberId: MemberId
      readonly toMemberId: MemberId
      readonly sessionId: SessionId
      readonly body: string
      readonly newTask?: true
      readonly resume: boolean
    }
  | {
      readonly type: 'start-turn'
      readonly wakeId: TeammateWakeId
      readonly memberId: MemberId
      readonly sessionId: SessionId
      readonly resume: boolean
      /** Pending mail and acknowledged child inputs still awaiting their own turns, in creation order. */
      readonly pendingMessageIds: readonly MessageId[]
    }
  | {
      readonly type: 'interrupt-turn'
      readonly requestId: RequestId
      readonly targetMemberId: MemberId
      readonly sessionId: SessionId
      readonly turnId: TurnId
    }

export type TeammateRejectionCode =
  | 'invalid-command'
  | 'invalid-actor'
  | 'invalid-role'
  | 'invalid-name'
  | 'invalid-description'
  | 'invalid-brief'
  | 'invalid-body'
  | 'invalid-summary'
  | 'invalid-operation'
  | 'invalid-session'
  | 'invalid-turn'
  | 'invalid-request'
  | 'invalid-input'
  | 'invalid-message'
  | 'invalid-member'
  | 'stale-revision'
  | 'unauthorized'
  | 'root-required'
  | 'member-not-found'
  | 'member-not-live'
  | 'member-not-ready'
  | 'duplicate-operation'
  | 'duplicate-message'
  | 'duplicate-turn'
  | 'duplicate-request'
  | 'capacity'
  | 'name-reserved'
  | 'name-taken'
  | 'session-in-use'
  | 'operation-mismatch'
  | 'invalid-transition'
  | 'target-not-found'
  | 'target-unavailable'
  | 'target-not-ready'
  | 'target-not-running'
  | 'self-message'
  | 'not-ancestor'
  | 'interrupt-not-found'
  | 'interrupt-not-pending'
  | 'interrupt-pending'
  | 'message-not-found'
  | 'message-not-pending'
  | 'not-recipient'
  | 'input-already-used'
  | 'turn-already-active'
  | 'turn-not-active'
  | 'member-busy'
  | 'has-live-descendants'
  | 'already-quarantined'
  | 'member-quarantined'
  | 'target-quarantined'
  | 'root-protected'
  | 'not-quarantined'
  | 'already-disposed'
  | 'recovery-mismatch'
  | 'invalid-reason'
  | 'invalid-operator'

export interface TeammateApplied {
  readonly kind: 'applied'
  readonly event: TeammateEvent
  readonly state: TeammateState
  /** Complete idempotent outbox after applying, identical to planTeammates(state). */
  readonly effects: readonly TeammateEffect[]
}

export interface TeammateRejected {
  readonly kind: 'rejected'
  readonly code: TeammateRejectionCode
  readonly reason: string
  readonly capacity?: TeammateCapacity
}

export type TeammateTransition = TeammateApplied | TeammateRejected

// ---------------------------------------------------------------------------
// Plain-data readers. Never invoke getters while validating or replaying.
// ---------------------------------------------------------------------------

function data(object: object, key: string): boolean {
  const field = Object.getOwnPropertyDescriptor(object, key)
  return field?.enumerable === true && Object.hasOwn(field, 'value') && field.value !== undefined
}

function record(value: unknown, keys?: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || isProxy(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  return Reflect.ownKeys(value).every(
    (key) => typeof key === 'string' && (!keys || keys.includes(key)) && data(value, key),
  )
}

function list(value: unknown): value is readonly unknown[] {
  if (
    isProxy(value) ||
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    return false
  for (let index = 0; index < value.length; index++) if (!data(value, String(index))) return false
  return true
}

function nonnegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function positiveSafeInteger(value: unknown): value is number {
  return nonnegativeSafeInteger(value) && value > 0
}

function wellFormedText(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed()
}

function nonblankText(value: unknown): value is string {
  return wellFormedText(value) && value.trim().length > 0
}

/** Opaque, trimmed, whitespace-free identifier up to 256 UTF-16 code units. */
function isOpaqueId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    value.length >= 1 &&
    value.length <= 256 &&
    value.trim() === value &&
    !/[\s\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  )
}

function isClientMessageId(value: unknown): value is string {
  return isOpaqueId(value) && !value.startsWith(TEAMMATES_GENERATED_ID_PREFIX)
}

function validChildName(value: unknown, maxChars: number): value is string {
  return typeof value === 'string' && value.length <= maxChars && /^[a-z][a-z0-9_-]*$/.test(value)
}

function readLimits(value: unknown): TeammatesLimits {
  if (value === undefined) return TEAMMATES_DEFAULT_LIMITS
  if (!record(value, LIMIT_KEYS)) throw new TypeError('Invalid teammates limits')
  const limits: Record<string, number> = { ...TEAMMATES_DEFAULT_LIMITS }
  for (const key of LIMIT_KEYS) {
    if (!Object.hasOwn(value, key)) continue
    const selected = value[key]
    if (!positiveSafeInteger(selected) || selected < LIMIT_MINIMUMS[key])
      throw new TypeError(`Invalid teammates limit: ${key}`)
    limits[key] = selected
  }
  return Object.freeze(limits as unknown as TeammatesLimits)
}

function readCapabilitiesOption(value: unknown, label: string): readonly TeammateCapability[] {
  if (value === undefined) return Object.freeze([])
  if (!list(value)) throw new TypeError(`${label} must be a plain array of known capabilities`)
  const known = new Set<unknown>(TEAMMATE_CAPABILITIES)
  const selected = new Set<TeammateCapability>()
  for (const item of value) {
    if (!known.has(item)) throw new TypeError(`Unknown capability in ${label}`)
    selected.add(item as TeammateCapability)
  }
  return Object.freeze(TEAMMATE_CAPABILITIES.filter((capability) => selected.has(capability)))
}

function readActor(value: unknown): TeammateActor | undefined {
  if (!record(value)) return undefined
  if (record(value, ['kind']) && value.kind === 'host') return Object.freeze({ kind: 'host' as const })
  if (record(value, ['kind', 'id']) && value.kind === 'member' && isOpaqueId(value.id))
    return Object.freeze({ kind: 'member' as const, id: value.id })
  return undefined
}

function readTarget(value: unknown): TeammateTarget | undefined {
  if (!record(value)) return undefined
  if (record(value, ['kind', 'id']) && value.kind === 'id' && typeof value.id === 'string')
    return Object.freeze({ kind: 'id' as const, id: value.id })
  if (record(value, ['kind', 'name']) && value.kind === 'name' && typeof value.name === 'string')
    return Object.freeze({ kind: 'name' as const, name: value.name })
  return undefined
}

function readCommand(input: unknown): TeammateCommand | undefined {
  if (!record(input) || typeof input.type !== 'string' || !nonnegativeSafeInteger(input.expectedRevision))
    return undefined
  const expectedRevision = input.expectedRevision
  const { type } = input

  if (type === 'spawn') {
    if (
      !record(input, ['type', 'expectedRevision', 'operationId', 'name', 'role', 'description', 'brief', 'kind']) ||
      typeof input.operationId !== 'string' ||
      typeof input.name !== 'string' ||
      typeof input.role !== 'string' ||
      typeof input.description !== 'string' ||
      input.kind !== 'fresh' ||
      (input.brief !== undefined && typeof input.brief !== 'string')
    )
      return undefined
    const brief = input.brief as string | undefined
    return Object.freeze({
      type: 'spawn' as const,
      expectedRevision,
      operationId: input.operationId,
      name: input.name,
      role: input.role as ChildTeammateRole,
      description: input.description.trim(),
      ...(brief !== undefined ? { brief } : {}),
      kind: 'fresh' as const,
    })
  }

  if (type === 'member-launched') {
    if (
      !record(input, ['type', 'expectedRevision', 'operationId', 'memberId', 'sessionId']) ||
      typeof input.operationId !== 'string' ||
      typeof input.memberId !== 'string' ||
      typeof input.sessionId !== 'string'
    )
      return undefined
    return Object.freeze({
      type: 'member-launched' as const,
      expectedRevision,
      operationId: input.operationId,
      memberId: input.memberId,
      sessionId: input.sessionId,
    })
  }

  if (type === 'send') {
    if (
      !record(input, ['type', 'expectedRevision', 'messageId', 'target', 'body', 'newTask']) ||
      (Object.hasOwn(input, 'newTask') && input.newTask !== true) ||
      typeof input.messageId !== 'string' ||
      typeof input.body !== 'string'
    )
      return undefined
    const target = readTarget(input.target)
    if (!target) return undefined
    return Object.freeze({
      type: 'send' as const,
      expectedRevision,
      messageId: input.messageId,
      target,
      body: input.body,
      ...(Object.hasOwn(input, 'newTask') && { newTask: true as const }),
    })
  }

  if (type === 'message-acked') {
    if (
      !record(input, ['type', 'expectedRevision', 'messageId', 'memberId', 'inputId', 'turnId', 'separateTurn', 'reportOnly']) ||
      (input.separateTurn !== undefined && (input.separateTurn !== true || input.turnId !== input.inputId)) ||
      (input.reportOnly !== undefined && (input.reportOnly !== true || input.turnId !== undefined)) ||
      typeof input.messageId !== 'string' ||
      typeof input.memberId !== 'string' ||
      typeof input.inputId !== 'string' ||
      (input.turnId !== undefined && typeof input.turnId !== 'string')
    )
      return undefined
    const turnId = input.turnId as string | undefined
    return Object.freeze({
      type: 'message-acked' as const,
      expectedRevision,
      messageId: input.messageId,
      memberId: input.memberId,
      inputId: input.inputId,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(input.separateTurn === true && { separateTurn: true as const }),
      ...(input.reportOnly === true && { reportOnly: true as const }),
    })
  }

  if (type === 'turn-started') {
    if (
      !record(input, ['type', 'expectedRevision', 'memberId', 'turnId']) ||
      typeof input.memberId !== 'string' ||
      typeof input.turnId !== 'string'
    )
      return undefined
    return Object.freeze({
      type: 'turn-started' as const,
      expectedRevision,
      memberId: input.memberId,
      turnId: input.turnId,
    })
  }

  if (
    type === 'turn-completed' ||
    type === 'turn-failed' ||
    type === 'turn-stopped' ||
    type === 'turn-interrupted'
  ) {
    if (
      !record(input, ['type', 'expectedRevision', 'memberId', 'turnId', 'summary']) ||
      typeof input.memberId !== 'string' ||
      typeof input.turnId !== 'string' ||
      (input.summary !== undefined && typeof input.summary !== 'string')
    )
      return undefined
    const summary = input.summary as string | undefined
    return Object.freeze({
      type,
      expectedRevision,
      memberId: input.memberId,
      turnId: input.turnId,
      ...(summary !== undefined ? { summary: summary.trim() } : {}),
    }) as TeammateCommand
  }

  if (type === 'member-offline') {
    if (!record(input, ['type', 'expectedRevision', 'memberId']) || typeof input.memberId !== 'string')
      return undefined
    return Object.freeze({ type: 'member-offline' as const, expectedRevision, memberId: input.memberId })
  }

  if (type === 'interrupt') {
    if (!record(input, ['type', 'expectedRevision', 'requestId', 'target']) || typeof input.requestId !== 'string')
      return undefined
    const target = readTarget(input.target)
    if (!target) return undefined
    return Object.freeze({ type: 'interrupt' as const, expectedRevision, requestId: input.requestId, target })
  }

  if (type === 'interrupt-result') {
    if (
      !record(input, ['type', 'expectedRevision', 'requestId', 'outcome', 'summary']) ||
      typeof input.requestId !== 'string' ||
      (input.outcome !== 'interrupted' && input.outcome !== 'not-interrupted') ||
      (input.summary !== undefined && typeof input.summary !== 'string')
    )
      return undefined
    const summary = input.summary as string | undefined
    return Object.freeze({
      type: 'interrupt-result' as const,
      expectedRevision,
      requestId: input.requestId,
      outcome: input.outcome,
      ...(summary !== undefined ? { summary: summary.trim() } : {}),
    })
  }

  if (type === 'dispose') {
    if (!record(input, ['type', 'expectedRevision', 'memberId']) || typeof input.memberId !== 'string')
      return undefined
    return Object.freeze({ type: 'dispose' as const, expectedRevision, memberId: input.memberId })
  }

  if (type === 'recover-quarantine') {
    if (
      !record(input, ['type', 'expectedRevision', 'memberId', 'code']) ||
      typeof input.memberId !== 'string' ||
      typeof input.code !== 'string' ||
      !(TEAMMATE_RECOVERY_CODES as readonly string[]).includes(input.code)
    )
      return undefined
    return Object.freeze({
      type: 'recover-quarantine' as const,
      expectedRevision,
      memberId: input.memberId,
      code: input.code as TeammateRecoveryCode,
    })
  }

  if (type === 'operator-abandon-quarantine') {
    if (
      !record(input, [
        'type',
        'expectedRevision',
        'memberId',
        'turnId',
        'code',
        'reason',
        'operatorId',
      ]) ||
      typeof input.memberId !== 'string' ||
      typeof input.turnId !== 'string' ||
      typeof input.code !== 'string' ||
      typeof input.reason !== 'string' ||
      typeof input.operatorId !== 'string'
    )
      return undefined
    return Object.freeze({
      type: 'operator-abandon-quarantine' as const,
      expectedRevision,
      memberId: input.memberId,
      turnId: input.turnId,
      code: input.code as TeammateRecoveryCode,
      reason: input.reason.trim(),
      operatorId: input.operatorId,
    })
  }

  return undefined
}

// ---------------------------------------------------------------------------
// Freezing, ids and small builders.
// ---------------------------------------------------------------------------

const states = new WeakSet<object>()

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (field && Object.hasOwn(field, 'value')) deepFreeze(field.value)
    }
    Object.freeze(value)
  }
  return value
}

function snapshot(state: TeammateState): TeammateState {
  const frozen = deepFreeze(state)
  states.add(frozen)
  return frozen
}

function requireState(state: unknown): asserts state is TeammateState {
  if (typeof state !== 'object' || state === null || !states.has(state))
    throw new TypeError('Expected a teammates state projection')
}

function digest(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
}

function makeMemberId(teamId: TeamId, operationId: OperationId): MemberId {
  return `${TEAMMATES_GENERATED_ID_PREFIX}m-${digest(['ih-neo/teammates/v1/member', teamId, operationId])}`
}

function makeInitialMessageId(teamId: TeamId, memberId: MemberId): MessageId {
  return `${TEAMMATES_GENERATED_ID_PREFIX}i-${digest(['ih-neo/teammates/v1/initial', teamId, memberId])}`
}

export function makeCompletionMessageId(teamId: TeamId, memberId: MemberId, turnId: TurnId): MessageId {
  return `${TEAMMATES_GENERATED_ID_PREFIX}c-${digest(['ih-neo/teammates/v1/completion', teamId, memberId, turnId])}`
}

function makeDispositionMessageId(
  teamId: TeamId,
  memberId: MemberId,
  turnId: TurnId,
  recipientId: MemberId,
): MessageId {
  return `${TEAMMATES_GENERATED_ID_PREFIX}d-${digest(['ih-neo/teammates/v1/operator-disposition', teamId, memberId, turnId, recipientId])}`
}

function makeWakeId(teamId: TeamId, memberId: MemberId, revision: number): TeammateWakeId {
  return `${TEAMMATES_GENERATED_ID_PREFIX}w-${digest(['ih-neo/teammates/v1/wake', teamId, memberId, revision])}`
}

function rejected(code: TeammateRejectionCode, reason: string): TeammateRejected {
  return Object.freeze({ kind: 'rejected' as const, code, reason })
}

function freezeMember(member: TeammateMember): TeammateMember {
  return Object.freeze(member)
}

function freezeMessage(message: TeammateMessage): TeammateMessage {
  return Object.freeze(message)
}

function freezeInterrupt(interrupt: TeammateInterrupt): TeammateInterrupt {
  return Object.freeze(interrupt)
}

type TargetLookup =
  | { readonly ok: true; readonly member: TeammateMember }
  | { readonly ok: false; readonly code: 'target-not-found' | 'target-unavailable' }

function lookupTarget(state: TeammateState, target: TeammateTarget): TargetLookup {
  if (target.kind === 'id') {
    const member = state.members.find((item) => item.id === target.id)
    if (!member) return { ok: false, code: 'target-not-found' }
    if (member.status === 'dead') return { ok: false, code: 'target-unavailable' }
    return { ok: true, member }
  }
  const active = state.members.filter((item) => item.status !== 'dead' && item.name === target.name)
  if (active.length === 1) return { ok: true, member: active[0]! }
  if (state.members.some((item) => item.status === 'dead' && item.name === target.name))
    return { ok: false, code: 'target-unavailable' }
  return { ok: false, code: 'target-not-found' }
}

function ancestorCheck(state: TeammateState, ancestorId: MemberId, descendantId: MemberId): boolean {
  if (ancestorId === descendantId) return false
  const visited = new Set<MemberId>()
  let current = state.members.find((item) => item.id === descendantId)
  while (current && current.parentId !== null) {
    if (visited.has(current.id)) return false
    visited.add(current.id)
    if (current.parentId === ancestorId) return true
    const parentId = current.parentId
    current = state.members.find((item) => item.id === parentId)
  }
  return false
}

function isLiveMember(member: TeammateMember | undefined): member is TeammateMember {
  return (
    member !== undefined &&
    member.recovery === null &&
    (member.status === 'idle' || member.status === 'running')
  )
}

/** Deterministic operator-disposition recipients: root always; healthy distinct non-root parent if any. */
export function operatorDispositionRecipients(
  state: { readonly rootId: MemberId; readonly members: readonly TeammateMember[] },
  member: TeammateMember,
): readonly MemberId[] {
  const recipients = [state.rootId]
  if (member.parentId !== null && member.parentId !== state.rootId) {
    const parent = state.members.find((item) => item.id === member.parentId)
    if (
      parent &&
      parent.status !== 'dead' &&
      parent.status !== 'accepted' &&
      parent.recovery === null &&
      parent.disposition === null
    )
      recipients.push(parent.id)
  }
  return Object.freeze(recipients)
}

function pendingFor(state: { readonly messages: readonly TeammateMessage[] }, memberId: MemberId): TeammateMessage[] {
  return state.messages.filter((message) => message.status === 'pending' && message.to === memberId)
}

// Acknowledging delivery stops redelivery. A child host can also bind each
// committed input to its own turn, which still needs a wake until it settles.
// Keep ordinary acknowledgements and root notifications on their existing path.
function turnMail(state: TeammateState, memberId: MemberId, finishing?: TurnId): TeammateMessage[] {
  if (memberId === state.rootId) return pendingFor(state, memberId)
  const finished = new Set(state.receipts.filter(r => r.memberId === memberId).map(r => r.turnId))
  if (finishing !== undefined) finished.add(finishing)
  return state.messages.filter(({ to, status, delivery }) => to === memberId && (
    status === 'pending' ||
    (status === 'acknowledged' && delivery?.separateTurn === true && !finished.has(delivery.inputId))
  ))
}

function reservedTurnId(state: TeammateState, member: TeammateMember): TurnId | null {
  if (member.parentId === null || (member.status !== 'idle' && member.status !== 'offline')) return null
  // The old local actor only stored inputId. Allow a host to quarantine an
  // unmatched commitment without changing the effects of any old V1 event.
  const finished = new Set(state.receipts.filter(r => r.memberId === member.id).map(r => r.turnId))
  return state.messages.find(m => m.to === member.id && m.status === 'acknowledged' &&
    m.delivery && (m.delivery.separateTurn || (m.delivery.turnId === null && m.delivery.inputId === m.id)) &&
    !finished.has(m.delivery.inputId))?.delivery?.inputId ?? null
}

// ---------------------------------------------------------------------------
// Initial state and public read helpers.
// ---------------------------------------------------------------------------

/** Create the frozen revision-0 projection for one team. Only events are durable. */
export function createTeammates(options: TeammatesOptions): TeammateState {
  if (
    !record(options, [
      'teamId',
      'rootId',
      'rootSessionId',
      'rootAuthorizedCapabilities',
      'availableCapabilities',
      'limits',
    ])
  )
    throw new TypeError('Invalid teammates options')
  const { teamId, rootId, rootSessionId } = options
  if (!isOpaqueId(teamId)) throw new TypeError('teamId must be an opaque id')
  if (!isOpaqueId(rootId) || rootId.startsWith(TEAMMATES_GENERATED_ID_PREFIX))
    throw new TypeError('rootId must be an opaque host id outside the generated-id namespace')
  if (!isOpaqueId(rootSessionId)) throw new TypeError('rootSessionId must be an opaque id')
  const policy: TeammatesPolicy = Object.freeze({
    rootAuthorizedCapabilities: readCapabilitiesOption(
      options.rootAuthorizedCapabilities,
      'rootAuthorizedCapabilities',
    ),
    availableCapabilities: readCapabilitiesOption(options.availableCapabilities, 'availableCapabilities'),
  })
  const limits = readLimits(options.limits)
  const root: TeammateMember = freezeMember({
    id: rootId,
    name: ROOT_NAME,
    role: ROOT_ROLE,
    parentId: null,
    depth: 0,
    description: TEAMMATES_ROOT_DESCRIPTION,
    brief: null,
    spawnOperationId: null,
    sessionId: rootSessionId,
    status: 'idle',
    activeTurnId: null,
    wakeId: null,
    recovery: null,
    disposition: null,
    lateTerminalFact: null,
  })
  return snapshot({
    version: 1,
    teamId,
    rootId,
    revision: 0,
    policy,
    limits,
    members: Object.freeze([root]),
    messages: Object.freeze([]),
    receipts: Object.freeze([]),
    interrupts: Object.freeze([]),
  })
}

/** Return a member by exact identity, including dead tombstones. */
export function getMember(state: TeammateState, memberId: MemberId): TeammateMember | undefined {
  requireState(state)
  if (typeof memberId !== 'string') return undefined
  return state.members.find((member) => member.id === memberId)
}

/** Resolve a target against the current non-dead catalog. Dead names never resolve. */
export function resolveMember(state: TeammateState, target: TeammateTarget): TeammateMember | undefined {
  requireState(state)
  const parsed = readTarget(target)
  if (!parsed) return undefined
  const result = lookupTarget(state, parsed)
  return result.ok ? result.member : undefined
}

/** True only for a strict ancestor in the structural parent chain. */
export function isAncestor(state: TeammateState, ancestorId: MemberId, descendantId: MemberId): boolean {
  requireState(state)
  if (typeof ancestorId !== 'string' || typeof descendantId !== 'string') return false
  return ancestorCheck(state, ancestorId, descendantId)
}

/** Strict ancestors of a member, nearest parent first. */
export function getAncestors(state: TeammateState, memberId: MemberId): readonly TeammateMember[] {
  requireState(state)
  const result: TeammateMember[] = []
  const self = state.members.find((member) => member.id === memberId)
  if (!self) return Object.freeze([])
  const seen = new Set<MemberId>([self.id])
  let current: TeammateMember | undefined = self
  while (current && current.parentId !== null) {
    if (seen.has(current.parentId)) break
    const parent = state.members.find((member) => member.id === current!.parentId)
    if (!parent) break
    result.push(parent)
    seen.add(parent.id)
    current = parent
  }
  return Object.freeze(result)
}

/** All structural descendants in creation order, including dead tombstones. */
export function getDescendants(state: TeammateState, memberId: MemberId): readonly TeammateMember[] {
  requireState(state)
  if (typeof memberId !== 'string') return Object.freeze([])
  return Object.freeze(state.members.filter((member) => ancestorCheck(state, memberId, member.id)))
}

/** Derived ceiling intersection for a non-dead member. Dead or unknown members get none. */
export function effectiveCapabilities(state: TeammateState, memberId: MemberId): readonly TeammateCapability[] {
  requireState(state)
  const member = state.members.find((item) => item.id === memberId)
  if (!member || member.status === 'dead') return Object.freeze([])
  return deriveCapabilities({
    role: member.role,
    rootAuthorized: state.policy.rootAuthorizedCapabilities,
    available: state.policy.availableCapabilities,
  })
}

/** Pending (accepted, not acknowledged) messages for a recipient in creation order. Pure read. */
export function pendingMessages(state: TeammateState, memberId: MemberId): readonly TeammateMessage[] {
  requireState(state)
  if (typeof memberId !== 'string') return Object.freeze([])
  return Object.freeze(pendingFor(state, memberId))
}

/**
 * Pure wait helper for a host-authenticated member. Returns that member's own
 * pending messages in creation order. It never acknowledges, consumes, wakes,
 * mutates state, or performs I/O.
 */
export function waitMessages(state: TeammateState, actorInput: TeammateActor): readonly TeammateMessage[] {
  requireState(state)
  const actor = readActor(actorInput)
  if (!actor || actor.kind !== 'member') return Object.freeze([])
  const member = state.members.find((item) => item.id === actor.id)
  if (!member || member.status === 'dead' || member.recovery !== null || member.disposition !== null)
    return Object.freeze([])
  return pendingMessages(state, actor.id)
}

/**
 * Complete pure outbox. Every call recomputes all outstanding, idempotent host
 * effects from durable state; it never dispatches anything. Order: launch, mail
 * delivery (creation order), start-turn (member creation order), interrupts.
 */
export function planTeammates(state: TeammateState): readonly TeammateEffect[] {
  requireState(state)
  const effects: TeammateEffect[] = []

  for (const member of state.members) {
    if (
      member.status !== 'accepted' ||
      member.spawnOperationId === null ||
      member.recovery !== null ||
      member.disposition !== null
    )
      continue
    effects.push(
      Object.freeze({
        type: 'launch-member' as const,
        operationId: member.spawnOperationId,
        memberId: member.id,
        name: member.name,
        role: member.role as ChildTeammateRole,
        description: member.description,
        brief: member.brief,
        kind: 'fresh' as const,
      }),
    )
  }

  for (const message of state.messages) {
    if (message.status !== 'pending') continue
    const target = state.members.find((member) => member.id === message.to)
    if (
      !target ||
      target.sessionId === null ||
      target.status === 'dead' ||
      target.status === 'accepted' ||
      target.recovery !== null ||
      target.disposition !== null
    )
      continue
    effects.push(
      Object.freeze({
        type: 'deliver-message' as const,
        deliveryKey: `${TEAMMATES_GENERATED_ID_PREFIX}deliver:${message.id}`,
        messageId: message.id,
        kind: message.kind,
        fromMemberId: message.from,
        toMemberId: target.id,
        sessionId: target.sessionId,
        body: message.body,
        ...(message.newTask && { newTask: true as const }),
        resume: target.status === 'offline',
      }),
    )
  }

  for (const member of state.members) {
    if (
      member.wakeId === null ||
      member.sessionId === null ||
      member.recovery !== null ||
      member.disposition !== null ||
      (member.status !== 'idle' && member.status !== 'offline')
    )
      continue
    const pendingIds = turnMail(state, member.id).map((message) => message.id)
    effects.push(
      Object.freeze({
        type: 'start-turn' as const,
        wakeId: member.wakeId,
        memberId: member.id,
        sessionId: member.sessionId,
        resume: member.status === 'offline',
        pendingMessageIds: Object.freeze(pendingIds),
      }),
    )
  }

  for (const interrupt of state.interrupts) {
    if (interrupt.status !== 'pending') continue
    const target = state.members.find((member) => member.id === interrupt.targetId)
    if (!target || target.sessionId === null || target.recovery !== null || target.disposition !== null) continue
    effects.push(
      Object.freeze({
        type: 'interrupt-turn' as const,
        requestId: interrupt.requestId,
        targetMemberId: target.id,
        sessionId: target.sessionId,
        turnId: interrupt.turnId,
      }),
    )
  }

  return Object.freeze(effects)
}

// ---------------------------------------------------------------------------
// Pure decision machine.
// ---------------------------------------------------------------------------

interface TerminalResult {
  readonly ok: true
  readonly members: readonly TeammateMember[]
  readonly messages: readonly TeammateMessage[]
  readonly receipts: readonly TeammateTurnReceipt[]
  readonly interrupts: readonly TeammateInterrupt[]
}
type TerminalOutcome = TerminalResult | { readonly ok: false; readonly rejection: TeammateRejected }

function validSummary(summary: string | undefined, limits: TeammatesLimits): boolean {
  if (summary === undefined) return true
  return (
    wellFormedText(summary) &&
    summary.trim().length > 0 &&
    summary.length <= Math.min(limits.maxSummaryChars, limits.maxMessageChars)
  )
}

/**
 * Apply one host-attested terminal turn fact. Records one receipt, resolves a
 * pending interrupt for the same turn, optionally wakes the finishing member for
 * pending mail, and derives exactly one parent completion notification.
 */
function appendTerminal(
  state: TeammateState,
  member: TeammateMember,
  turnId: TurnId,
  status: TeammateTerminalStatus,
  summary: string | undefined,
  nextRevision: number,
): TerminalOutcome {
  const pending = turnMail(state, member.id, turnId)
  let members = state.members.slice()
  let messages = state.messages.slice()
  const childWake =
    pending.length > 0 ? (member.wakeId ?? makeWakeId(state.teamId, member.id, nextRevision)) : null
  const updatedTarget = freezeMember({
    ...member,
    status: 'idle' as const,
    activeTurnId: null,
    wakeId: childWake,
    recovery: null,
  })

  if (member.parentId !== null) {
    const parentIndex = members.findIndex((item) => item.id === member.parentId)
    const parent = members[parentIndex]
    if (!parent || parent.status === 'dead' || parent.status === 'accepted')
      throw new Error('Teammates invariant: a live descendant requires a continuable parent')
    const messageId = makeCompletionMessageId(state.teamId, member.id, turnId)
    if (!state.messages.some((message) => message.id === messageId)) {
      messages.push(
        freezeMessage({
          id: messageId,
          kind: 'completion',
          from: member.id,
          to: parent.id,
          body: summary ?? status,
          status: 'pending',
          delivery: null,
          completion: Object.freeze({ outcome: status, summary: summary ?? null }),
          notice: null,
        }),
      )
      if ((parent.status === 'idle' || parent.status === 'offline') && parent.wakeId === null) {
        members[parentIndex] = freezeMember({
          ...parent,
          wakeId: makeWakeId(state.teamId, parent.id, nextRevision),
        })
      }
    }
  }

  const targetIndex = members.findIndex((item) => item.id === member.id)
  members[targetIndex] = updatedTarget
  const frozenMembers = Object.freeze(members)
  const frozenMessages = Object.freeze(messages)
  const receipt: TeammateTurnReceipt = Object.freeze({
    memberId: member.id,
    turnId,
    status,
    summary: summary ?? null,
  })
  const receipts = Object.freeze([...state.receipts, receipt])
  const interrupts = Object.freeze(
    state.interrupts.map((interrupt) =>
      interrupt.status === 'pending' && interrupt.targetId === member.id && interrupt.turnId === turnId
        ? freezeInterrupt({ ...interrupt, status: status === 'interrupted' ? 'interrupted' : 'ended' })
        : interrupt,
    ),
  )
  return { ok: true, members: frozenMembers, messages: frozenMessages, receipts, interrupts }
}

/** A committed wake owns one slot across launch, delivery, interruption and queued follow-ups. */
export function occupiesTeammateSlot(member: TeammateMember): boolean {
  return member.parentId !== null && member.status !== 'dead' && !member.disposition &&
    (member.status === 'accepted' || member.status === 'running' || member.wakeId !== null || member.recovery !== null)
}

/** Observe the same slots used by the command planner, without reserving one. */
export function teammateCapacity(state: TeammateState, maxActiveSubagents?: number): TeammateCapacity {
  requireState(state)
  const limit = maxActiveSubagents === undefined ? state.limits.maxMembers : maxActiveSubagents
  if (!positiveSafeInteger(limit)) throw new TypeError('maxActiveSubagents must be a positive safe integer')
  return Object.freeze({ active: state.members.filter(occupiesTeammateSlot).length, limit })
}

function finish(
  state: TeammateState,
  actor: TeammateActor,
  command: TeammateCommand,
  next: {
    readonly members: readonly TeammateMember[]
    readonly messages: readonly TeammateMessage[]
    readonly receipts?: readonly TeammateTurnReceipt[]
    readonly interrupts?: readonly TeammateInterrupt[]
  },
  // Only transitions acquiring a new child slot pass a limit. Settlements
  // and already reserved work remain legal if the operator lowers it.
  admissionLimit?: number,
): TeammateTransition {
  if (admissionLimit !== undefined) {
    const capacity = teammateCapacity(state, admissionLimit)
    if (capacity.active >= capacity.limit)
      return Object.freeze({
        ...rejected('capacity',
          'Active subagent limit reached (' + capacity.active + '/' + capacity.limit + '). ' +
          'Use list_agents to check capacity. Wait for a running teammate with wait_agent or continue with the active team.'),
        capacity,
      })
  }
  const revision = state.revision + 1
  const nextState = snapshot({
    version: 1,
    teamId: state.teamId,
    rootId: state.rootId,
    revision,
    policy: state.policy,
    limits: state.limits,
    members: next.members,
    messages: next.messages,
    receipts: next.receipts ?? state.receipts,
    interrupts: next.interrupts ?? state.interrupts,
  })
  const event: TeammateEvent = deepFreeze({
    version: 1,
    teamId: state.teamId,
    seq: revision,
    revision,
    actor,
    command,
    ...(admissionLimit !== undefined && admissionLimit !== state.limits.maxMembers &&
      { maxActiveSubagents: admissionLimit }),
  })
  return Object.freeze({
    kind: 'applied' as const,
    event,
    state: nextState,
    effects: planTeammates(nextState),
  })
}

function decide(
  state: TeammateState, actor: TeammateActor, command: TeammateCommand,
  maxActiveSubagents = state.limits.maxMembers,
): TeammateTransition {
  if (command.expectedRevision !== state.revision)
    return rejected('stale-revision', `Expected revision ${state.revision}, got ${command.expectedRevision}`)
  const revision = state.revision + 1

  if (command.type === 'spawn') {
    if (actor.kind !== 'member') return rejected('unauthorized', 'Only a member actor can spawn')
    if (actor.id !== state.rootId) return rejected('root-required', 'Only the root lead may spawn teammates')
    const root = state.members.find((member) => member.id === state.rootId)
    if (root && root.recovery !== null)
      return rejected('member-quarantined', 'A quarantined root cannot spawn while recovery is pending')
    if (!isLiveMember(root)) return rejected('member-not-live', 'The root lead is not live')
    if (!isOpaqueId(command.operationId)) return rejected('invalid-operation', 'Invalid spawn operation id')
    if (!validChildName(command.name, state.limits.maxNameChars))
      return rejected('invalid-name', 'Child names must match ^[a-z][a-z0-9_-]*$ and fit maxNameChars')
    if (command.name === ROOT_NAME) return rejected('name-reserved', 'The name lead is reserved for the root')
    if (
      typeof command.role !== 'string' ||
      !(CHILD_TEAMMATE_ROLES as readonly string[]).includes(command.role)
    )
      return rejected('invalid-role', 'Only spawnable child roles are accepted')
    if (
      !nonblankText(command.description) ||
      command.description.length > state.limits.maxDescriptionChars
    )
      return rejected('invalid-description', 'Description must be nonblank and fit maxDescriptionChars')
    if (
      command.brief !== undefined &&
      (!nonblankText(command.brief) || command.brief.length > state.limits.maxBriefChars)
    )
      return rejected('invalid-brief', 'Brief must be nonblank and fit maxBriefChars')
    if (state.members.some((member) => member.spawnOperationId === command.operationId))
      return rejected('duplicate-operation', 'Spawn operationId was already accepted')
    if (state.members.some((member) => member.status !== 'dead' && member.name === command.name))
      return rejected('name-taken', 'An active member already uses this name')
    const memberId = makeMemberId(state.teamId, command.operationId)
    if (state.members.some((member) => member.id === memberId))
      return rejected('duplicate-operation', 'Generated member id already exists')
    const member = freezeMember({
      id: memberId,
      name: command.name,
      role: command.role,
      parentId: actor.id,
      depth: root.depth + 1,
      description: command.description,
      brief: command.brief ?? null,
      spawnOperationId: command.operationId,
      sessionId: null,
      status: 'accepted' as const,
      activeTurnId: null,
      wakeId: null,
      recovery: null,
      disposition: null,
      lateTerminalFact: null,
    })
    const members = Object.freeze([...state.members, member])
    let messages = state.messages
    if (command.brief !== undefined) {
      const messageId = makeInitialMessageId(state.teamId, memberId)
      if (state.messages.some((message) => message.id === messageId))
        return rejected('duplicate-message', 'Generated initial message id already exists')
      messages = Object.freeze([
        ...state.messages,
        freezeMessage({
          id: messageId,
          kind: 'initial',
          from: actor.id,
          to: memberId,
          body: command.brief,
          status: 'pending',
          delivery: null,
          completion: null,
          notice: null,
        }),
      ])
    }
    return finish(state, actor, command, { members, messages }, maxActiveSubagents)
  }

  if (command.type === 'member-launched') {
    if (actor.kind !== 'host') return rejected('unauthorized', 'Only host facts can confirm launch')
    if (!isOpaqueId(command.memberId)) return rejected('invalid-member', 'Invalid member id')
    if (!isOpaqueId(command.operationId)) return rejected('invalid-operation', 'Invalid launch operation id')
    if (!isOpaqueId(command.sessionId)) return rejected('invalid-session', 'Invalid session id')
    const member = state.members.find((item) => item.id === command.memberId)
    if (!member) return rejected('member-not-found', 'Member does not exist')
    if (member.status === 'dead') return rejected('member-not-live', 'Member is dead')
    if (member.status !== 'accepted') return rejected('invalid-transition', 'Member is already launched')
    if (member.spawnOperationId !== command.operationId)
      return rejected('operation-mismatch', 'Launch operationId does not match the accepted spawn')
    if (state.members.some((item) => item.sessionId === command.sessionId))
      return rejected('session-in-use', 'Session id is already bound to a member')
    const pending = pendingFor(state, member.id)
    const wakeId = pending.length > 0 ? makeWakeId(state.teamId, member.id, revision) : null
    const updated = freezeMember({
      ...member,
      sessionId: command.sessionId,
      status: 'idle' as const,
      wakeId,
    })
    const members = Object.freeze(state.members.map((item) => (item.id === member.id ? updated : item)))
    return finish(state, actor, command, { members, messages: state.messages })
  }

  if (command.type === 'send') {
    if (actor.kind !== 'member') return rejected('unauthorized', 'Only a member actor can send')
    const sender = state.members.find((member) => member.id === actor.id)
    if (sender && sender.recovery !== null)
      return rejected('member-quarantined', 'A quarantined sender cannot issue commands')
    if (!isLiveMember(sender)) return rejected('member-not-live', 'Sender must be a live idle or running member')
    if (!isClientMessageId(command.messageId))
      return rejected('invalid-message', 'Message id must be opaque and outside the generated-id namespace')
    if (state.messages.some((message) => message.id === command.messageId))
      return rejected('duplicate-message', 'Message id already exists')
    if (!nonblankText(command.body) || command.body.length > state.limits.maxMessageChars)
      return rejected('invalid-body', 'Message body must be nonblank and fit maxMessageChars')
    const lookup = lookupTarget(state, command.target)
    if (!lookup.ok) return rejected(lookup.code, 'Target does not resolve to a non-dead member')
    const target = lookup.member
    if (target.id === actor.id) return rejected('self-message', 'Members cannot message themselves')
    if (command.newTask && actor.id !== state.rootId)
      return rejected('root-required', 'Only the root lead can start a new task on a teammate')
    if (target.recovery !== null)
      return rejected('target-quarantined', 'Target is quarantined and cannot receive new messages')
    if (target.status === 'accepted')
      return rejected('target-not-ready', 'Target has not been launched yet')
    if (target.sessionId === null) return rejected('target-not-ready', 'Target has no session')
    if (command.newTask && (target.status !== 'idle' || target.wakeId !== null ||
        target.disposition !== null || turnMail(state, target.id).length > 0))
      return rejected('target-not-ready', 'New work requires an idle teammate without outstanding work')
    const message = freezeMessage({
      id: command.messageId,
      ...(command.newTask && { newTask: true as const }),
      kind: 'message',
      from: actor.id,
      to: target.id,
      body: command.body,
      status: 'pending',
      delivery: null,
      completion: null,
      notice: null,
    })
    const messages = Object.freeze([...state.messages, message])
    let members = state.members
    if ((target.status === 'idle' || target.status === 'offline') && target.wakeId === null) {
      const updated = freezeMember({ ...target, wakeId: makeWakeId(state.teamId, target.id, revision) })
      members = Object.freeze(state.members.map((item) => (item.id === target.id ? updated : item)))
      if (target.parentId !== null)
        return finish(state, actor, command, { members, messages }, maxActiveSubagents)
    }
    return finish(state, actor, command, { members, messages })
  }

  if (command.type === 'message-acked') {
    if (actor.kind !== 'host') return rejected('unauthorized', 'Only host facts can acknowledge delivery')
    if (!isOpaqueId(command.messageId)) return rejected('invalid-message', 'Invalid message id')
    if (!isOpaqueId(command.memberId)) return rejected('invalid-member', 'Invalid member id')
    if (!isOpaqueId(command.inputId)) return rejected('invalid-input', 'Invalid target input id')
    if (command.turnId !== undefined && !isOpaqueId(command.turnId))
      return rejected('invalid-turn', 'Invalid turn id')
    const message = state.messages.find((item) => item.id === command.messageId)
    if (!message) return rejected('message-not-found', 'Message does not exist')
    if (message.to !== command.memberId)
      return rejected('not-recipient', 'Acknowledging member is not the message recipient')
    if (command.reportOnly) {
      const progress = message.kind === 'message' && /^teammate-report-[a-f0-9]{32}$/.test(message.id) &&
        state.members.some(sender => sender.id === message.from && sender.parentId === state.rootId)
      if (message.to !== state.rootId || (message.kind !== 'completion' && !progress))
        return rejected('invalid-message', 'Only a completion or direct child progress report to the root can be delivered without a turn')
    }
    if (command.separateTurn && message.to === state.rootId)
      return rejected('invalid-message', 'Only child inputs can request a separate turn')
    if (message.status !== 'pending')
      return rejected('message-not-pending', `Message is ${message.status}, not pending`)
    const member = state.members.find((item) => item.id === command.memberId)
    if (!member) return rejected('member-not-found', 'Member does not exist')
    if (member.status === 'dead') return rejected('member-not-live', 'Target member is dead')
    if (member.status === 'accepted') return rejected('member-not-ready', 'Target member is not launched')
    if (
      state.messages.some(
        (item) => item.to === command.memberId && item.delivery?.inputId === command.inputId,
      )
    )
      return rejected('input-already-used', 'Target input id already acknowledges another message')
    const acked = freezeMessage({
      ...message,
      status: 'acknowledged' as const,
      delivery: Object.freeze({
        inputId: command.inputId,
        turnId: command.turnId ?? null,
        ...(command.separateTurn && { separateTurn: true as const }),
        ...(command.reportOnly && { reportOnly: true as const }),
      }),
    })
    const messages = Object.freeze(state.messages.map((item) => (item.id === message.id ? acked : item)))
    // The root host has explicitly retired this wake. Do not start a phantom
    // turn or consume a wake still needed for another pending delivery.
    const retire = command.reportOnly && member.wakeId !== null &&
      !messages.some((item) => item.to === member.id && item.status === 'pending')
    const members = retire
      ? Object.freeze(state.members.map((item) => item.id === member.id ? freezeMember({ ...item, wakeId: null }) : item))
      : state.members
    return finish(state, actor, command, { members, messages })
  }

  if (command.type === 'turn-started') {
    if (actor.kind !== 'host') return rejected('unauthorized', 'Only host facts can start a turn')
    if (!isOpaqueId(command.memberId)) return rejected('invalid-member', 'Invalid member id')
    if (!isOpaqueId(command.turnId)) return rejected('invalid-turn', 'Invalid turn id')
    const member = state.members.find((item) => item.id === command.memberId)
    if (!member) return rejected('member-not-found', 'Member does not exist')
    if (member.status === 'dead') return rejected('member-not-live', 'Member is dead')
    if (member.recovery !== null)
      return rejected('member-quarantined', 'A quarantined member cannot start or resume a turn')
    if (member.status === 'accepted') return rejected('member-not-ready', 'Member is not launched')
    if (member.status === 'running') return rejected('turn-already-active', 'Member already has an active turn')
    if (
      state.receipts.some((receipt) => receipt.memberId === member.id && receipt.turnId === command.turnId)
    )
      return rejected('duplicate-turn', 'Turn id was already used by this member')
    const updated = freezeMember({
      ...member,
      status: 'running' as const,
      activeTurnId: command.turnId,
      wakeId: null,
    })
    const members = Object.freeze(state.members.map((item) => (item.id === member.id ? updated : item)))
    const needsSlot = member.parentId !== null && member.wakeId === null
    return finish(state, actor, command, { members, messages: state.messages }, needsSlot ? maxActiveSubagents : undefined)
  }

  if (
    command.type === 'turn-completed' ||
    command.type === 'turn-failed' ||
    command.type === 'turn-stopped' ||
    command.type === 'turn-interrupted'
  ) {
    if (actor.kind !== 'host') return rejected('unauthorized', 'Only host facts can finish a turn')
    if (!isOpaqueId(command.memberId)) return rejected('invalid-member', 'Invalid member id')
    if (!isOpaqueId(command.turnId)) return rejected('invalid-turn', 'Invalid turn id')
    const member = state.members.find((item) => item.id === command.memberId)
    if (!member) return rejected('member-not-found', 'Member does not exist')
    if (member.status === 'dead') return rejected('member-not-live', 'Member is dead')
    if (member.status !== 'running' || member.activeTurnId !== command.turnId)
      return rejected('turn-not-active', 'Turn is not active for this member')
    if (!validSummary(command.summary, state.limits))
      return rejected('invalid-summary', 'Summary must be nonblank Unicode within summary and message bounds')
    const status: TeammateTerminalStatus =
      command.type === 'turn-completed'
        ? 'completed'
        : command.type === 'turn-failed'
          ? 'failed'
          : command.type === 'turn-stopped'
            ? 'stopped'
            : 'interrupted'
    if (member.disposition !== null) {
      if (command.turnId !== member.disposition.turnId || command.turnId !== member.activeTurnId)
        return rejected('turn-not-active', 'Late terminal turn does not match the retained disposed turn')
      const late = Object.freeze({
        turnId: command.turnId,
        status,
        summary: command.summary ?? null,
      })
      if (member.lateTerminalFact !== null) {
        const previous = member.lateTerminalFact
        if (
          previous.turnId === late.turnId &&
          previous.status === late.status &&
          previous.summary === late.summary
        )
          return rejected('duplicate-turn', 'Late terminal fact was already recorded identically')
        return rejected('duplicate-turn', 'Conflicting late terminal fact for the disposed turn')
      }
      const updated = freezeMember({ ...member, lateTerminalFact: late })
      const members = Object.freeze(state.members.map((item) => (item.id === member.id ? updated : item)))
      return finish(state, actor, command, {
        members,
        messages: state.messages,
        receipts: state.receipts,
        interrupts: state.interrupts,
      })
    }
    const result = appendTerminal(state, member, command.turnId, status, command.summary, revision)
    if (!result.ok) return result.rejection
    return finish(state, actor, command, result)
  }

  if (command.type === 'member-offline') {
    if (actor.kind !== 'host') return rejected('unauthorized', 'Only host facts can mark a member offline')
    if (!isOpaqueId(command.memberId)) return rejected('invalid-member', 'Invalid member id')
    const member = state.members.find((item) => item.id === command.memberId)
    if (!member) return rejected('member-not-found', 'Member does not exist')
    if (member.status === 'dead') return rejected('member-not-live', 'Member is dead')
    if (member.recovery !== null)
      return rejected('member-quarantined', 'Quarantine can only be cleared by a matching terminal settlement')
    if (member.status !== 'idle')
      return rejected('invalid-transition', 'Only an idle, non-running member can become offline')
    const updated = freezeMember({ ...member, status: 'offline' as const })
    const members = Object.freeze(state.members.map((item) => (item.id === member.id ? updated : item)))
    return finish(state, actor, command, { members, messages: state.messages })
  }

  if (command.type === 'interrupt') {
    if (actor.kind !== 'member') return rejected('unauthorized', 'Only a member actor can request an interrupt')
    const requester = state.members.find((member) => member.id === actor.id)
    if (requester && requester.recovery !== null)
      return rejected('member-quarantined', 'A quarantined member cannot issue commands')
    if (!isLiveMember(requester)) return rejected('member-not-live', 'Requester must be a live idle or running member')
    if (!isOpaqueId(command.requestId)) return rejected('invalid-request', 'Invalid interrupt request id')
    const lookup = lookupTarget(state, command.target)
    if (!lookup.ok) return rejected(lookup.code, 'Target does not resolve to a non-dead member')
    const target = lookup.member
    if (!ancestorCheck(state, actor.id, target.id))
      return rejected('not-ancestor', 'Only a strict ancestor may interrupt a member')
    if (target.recovery !== null)
      return rejected('target-quarantined', 'Target is quarantined and cannot receive new interrupt requests')
    if (target.status !== 'running' || target.activeTurnId === null)
      return rejected('target-not-running', 'Target has no running turn')
    if (state.interrupts.some((interrupt) => interrupt.requestId === command.requestId))
      return rejected('duplicate-request', 'Interrupt request id already exists')
    if (
      state.interrupts.some(
        (interrupt) => interrupt.status === 'pending' && interrupt.targetId === target.id,
      )
    )
      return rejected('interrupt-pending', 'Target already has a pending interrupt request')
    const interrupt = freezeInterrupt({
      requestId: command.requestId,
      requestedBy: actor.id,
      targetId: target.id,
      turnId: target.activeTurnId,
      status: 'pending' as const,
    })
    const interrupts = Object.freeze([...state.interrupts, interrupt])
    return finish(state, actor, command, {
      members: state.members,
      messages: state.messages,
      interrupts,
    })
  }

  if (command.type === 'interrupt-result') {
    if (actor.kind !== 'host') return rejected('unauthorized', 'Only host facts can report an interrupt result')
    if (!isOpaqueId(command.requestId)) return rejected('invalid-request', 'Invalid interrupt request id')
    const interrupt = state.interrupts.find((item) => item.requestId === command.requestId)
    if (!interrupt) return rejected('interrupt-not-found', 'Interrupt request does not exist')
    if (interrupt.status !== 'pending')
      return rejected('interrupt-not-pending', `Interrupt request is already ${interrupt.status}`)
    const target = state.members.find((item) => item.id === interrupt.targetId)
    if (!target || target.status !== 'running' || target.activeTurnId !== interrupt.turnId)
      return rejected('turn-not-active', 'Interrupt target turn is not active')
    if (command.outcome === 'not-interrupted') {
      if (target.recovery !== null)
        return rejected('member-quarantined', 'A quarantined target cannot resume; record the matching terminal receipt')
      if (command.summary !== undefined)
        return rejected('invalid-summary', 'A not-interrupted result cannot carry a terminal summary')
      const interrupts = Object.freeze(
        state.interrupts.map((item) =>
          item.requestId === interrupt.requestId
            ? freezeInterrupt({ ...item, status: 'not-interrupted' as const })
            : item,
        ),
      )
      return finish(state, actor, command, {
        members: state.members,
        messages: state.messages,
        interrupts,
      })
    }
    if (!validSummary(command.summary, state.limits))
      return rejected('invalid-summary', 'Summary must be nonblank Unicode within summary and message bounds')
    const result = appendTerminal(state, target, interrupt.turnId, 'interrupted', command.summary, revision)
    if (!result.ok) return result.rejection
    return finish(state, actor, command, result)
  }

  if (command.type === 'dispose') {
    if (actor.kind !== 'host') return rejected('unauthorized', 'Only host facts can dispose a member')
    if (!isOpaqueId(command.memberId)) return rejected('invalid-member', 'Invalid member id')
    const member = state.members.find((item) => item.id === command.memberId)
    if (!member) return rejected('member-not-found', 'Member does not exist')
    if (member.status === 'dead') return rejected('member-not-live', 'Member is already dead')
    if (member.recovery !== null)
      return rejected('member-quarantined', 'Resolve quarantine through a matching terminal settlement before disposing')
    if (member.activeTurnId !== null || member.status === 'running')
      return rejected('member-busy', 'Interrupt and record the terminal turn receipt before disposing')
    if (state.members.some((item) => item.status !== 'dead' && ancestorCheck(state, member.id, item.id)))
      return rejected('has-live-descendants', 'Dispose non-dead descendants before their ancestor')
    const updated = freezeMember({
      ...member,
      status: 'dead' as const,
      activeTurnId: null,
      wakeId: null,
    })
    const members = Object.freeze(state.members.map((item) => (item.id === member.id ? updated : item)))
    const messages = Object.freeze(
      state.messages.map((message) =>
        message.to === member.id && message.status === 'pending'
          ? freezeMessage({ ...message, status: 'cancelled' as const })
          : message,
      ),
    )
    const interrupts = Object.freeze(
      state.interrupts.map((interrupt) =>
        interrupt.status === 'pending' && interrupt.targetId === member.id
          ? freezeInterrupt({ ...interrupt, status: 'ended' as const })
          : interrupt,
      ),
    )
    return finish(state, actor, command, { members, messages, interrupts })
  }

  if (command.type === 'recover-quarantine') {
    if (actor.kind !== 'host') return rejected('unauthorized', 'Only host facts can quarantine a running member')
    if (!isOpaqueId(command.memberId)) return rejected('invalid-member', 'Invalid member id')
    const member = state.members.find((item) => item.id === command.memberId)
    if (!member) return rejected('member-not-found', 'Member does not exist')
    if (member.status === 'dead') return rejected('member-not-live', 'Member is dead')
    if (member.recovery !== null)
      return rejected('already-quarantined', 'Member already has a quarantine marker')
    // A crash between the start intent and its receipt can leave an already
    // committed child turn without a start fact. Retain only that reserved
    // identity under quarantine, without asserting it ran or issuing a wake.
    const turnId = member.status === 'running'
      ? member.activeTurnId
      : command.code === 'dispatch-ambiguous' ? reservedTurnId(state, member) : null
    if (turnId === null)
      return rejected('invalid-transition', 'Only a running or independently queued turn can be quarantined')
    const updated = freezeMember({
      ...member,
      recovery: Object.freeze({ code: command.code, turnId }),
    })
    const members = Object.freeze(state.members.map((item) => (item.id === member.id ? updated : item)))
    return finish(state, actor, command, { members, messages: state.messages })
  }

  if (command.type === 'operator-abandon-quarantine') {
    if (actor.kind !== 'host')
      return rejected('unauthorized', 'Only host facts can disposition a quarantined member')
    if (!isOpaqueId(command.memberId)) return rejected('invalid-member', 'Invalid member id')
    if (command.memberId === state.rootId)
      return rejected('root-protected', 'The root lead cannot be abandoned by operator disposition')
    if (!isOpaqueId(command.operatorId))
      return rejected('invalid-operator', 'Operator id must be an opaque host-attested identifier')
    if (!nonblankText(command.reason) || command.reason.length > TEAMMATE_DISPOSITION_MAX_REASON)
      return rejected('invalid-reason', 'Reason must be nonblank well-formed text within 2000 characters')
    const member = state.members.find((item) => item.id === command.memberId)
    if (!member) return rejected('member-not-found', 'Member does not exist')
    if (!isOpaqueId(command.turnId)) return rejected('invalid-turn', 'Invalid turn id')
    if (member.disposition !== null)
      return rejected('already-disposed', 'Member already has an operator disposition')
    if (member.recovery === null)
      return rejected('not-quarantined', 'Operator disposition applies only to a quarantined member')
    if (
      member.recovery.code !== command.code ||
      member.recovery.turnId !== command.turnId ||
      (member.activeTurnId ?? reservedTurnId(state, member)) !== command.turnId
    )
      return rejected('recovery-mismatch', 'Code and turn must exactly match the retained quarantine marker')
    const disposition: TeammateDisposition = Object.freeze({
      outcome: TEAMMATE_DISPOSITION_OUTCOME,
      code: member.recovery.code,
      turnId: member.recovery.turnId,
      operatorId: command.operatorId,
      reason: command.reason,
    })
    const updated = freezeMember({ ...member, wakeId: null, disposition })
    const members = Object.freeze(state.members.map((item) => (item.id === member.id ? updated : item)))
    const messages = state.messages.map((message) =>
      message.to === member.id && message.status === 'pending'
        ? freezeMessage({ ...message, status: 'cancelled' as const })
        : message,
    )
    const interrupts = state.interrupts.map((interrupt) =>
      interrupt.status === 'pending' && interrupt.targetId === member.id
        ? freezeInterrupt({ ...interrupt, status: 'cancelled' as const })
        : interrupt,
    )
    const recipients = operatorDispositionRecipients(state, member)
    const notice: TeammateDispositionNotice = Object.freeze({
      outcome: TEAMMATE_DISPOSITION_OUTCOME,
      memberId: member.id,
      turnId: disposition.turnId,
      code: disposition.code,
      operatorId: disposition.operatorId,
      reason: disposition.reason,
    })
    const body =
      `Operator disposition recorded for teammate ${member.name} (${member.id}), turn ${disposition.turnId}: ` +
      `outcome ${disposition.outcome}, quarantine code ${disposition.code}. This is a host-authored operator disposition, ` +
      `NOT a successful completion and NOT a terminal turn receipt. The turn was abandoned without verified completion: ` +
      `side effects are unknown and may have occurred, and token cost is unknown. Do not retry as if no side effects occurred. ` +
      `Operator: ${disposition.operatorId}. Reason: ${disposition.reason}`
    let nextMembers = members
    for (const recipientId of recipients) {
      const messageId = makeDispositionMessageId(state.teamId, member.id, disposition.turnId, recipientId)
      if (!messages.some((message) => message.id === messageId))
        messages.push(
          freezeMessage({
            id: messageId,
            kind: 'operator-disposition',
            from: member.id,
            to: recipientId,
            body,
            status: 'pending',
            delivery: null,
            completion: null,
            notice,
          }),
        )
      const recipientIndex = nextMembers.findIndex((item) => item.id === recipientId)
      const recipient = nextMembers[recipientIndex]
      if (
        recipient &&
        (recipient.status === 'idle' || recipient.status === 'offline') &&
        recipient.wakeId === null
      ) {
        nextMembers = nextMembers.map((item) =>
          item.id === recipientId
            ? freezeMember({ ...item, wakeId: makeWakeId(state.teamId, item.id, revision) })
            : item,
        )
      }
    }
    return finish(state, actor, command, {
      members: Object.freeze(nextMembers),
      messages: Object.freeze(messages),
      interrupts: Object.freeze(interrupts),
    })
  }

  return rejected('invalid-command', 'Unsupported command')
}

/**
 * Pure command planner. Returns an applied event/state/effects snapshot or a
 * rejection. The domain never dispatches effects, starts turns or touches I/O;
 * the host commits the event under CAS and executes idempotent effects itself.
 */
export function transitionTeammates(
  state: TeammateState,
  actorInput: TeammateActor,
  commandInput: TeammateCommand,
  maxActiveSubagents?: number,
): TeammateTransition {
  requireState(state)
  if (maxActiveSubagents !== undefined && !positiveSafeInteger(maxActiveSubagents))
    throw new TypeError('maxActiveSubagents must be a positive safe integer')
  const actor = readActor(actorInput)
  if (!actor) return rejected('invalid-actor', 'Actor must be {kind:"host"} or {kind:"member",id}')
  const command = readCommand(commandInput)
  if (!command) return rejected('invalid-command', 'Command does not match the protocol shape')
  return decide(state, actor, command, maxActiveSubagents)
}

/**
 * Strictly replay ordered version-1 events onto the same revision-0 initial
 * projection. seq and revision must both start at 1 and stay contiguous. Exact
 * repeats of an already-applied event are idempotent; a conflicting reuse,
 * gap, invalid command, mixed team, unknown version or rejected history throws.
 */
export function replayTeammates(initial: TeammateState, events: readonly unknown[] = []): TeammateState {
  requireState(initial)
  if (initial.revision !== 0) throw new TypeError('Expected a revision-0 teammates initial state')
  if (!list(events)) throw new TypeError('Events must be a plain array')
  let state = initial
  const appliedEvents: TeammateEvent[] = []
  for (const raw of events) {
    if (
      !record(raw, ['version', 'teamId', 'seq', 'revision', 'actor', 'command', 'maxActiveSubagents']) ||
      raw.version !== 1 ||
      raw.teamId !== state.teamId
    )
      throw new TypeError('Invalid teammates event')
    const seq = raw.seq
    const revision = raw.revision
    if (
      typeof seq !== 'number' ||
      typeof revision !== 'number' ||
      !Number.isSafeInteger(seq) ||
      !Number.isSafeInteger(revision) ||
      seq < 1 ||
      seq !== revision
    )
      throw new TypeError('Invalid teammates event sequence')
    const actor = readActor(raw.actor)
    if (!actor) throw new TypeError('Invalid teammates event actor')
    const command = readCommand(raw.command)
    if (!command) throw new TypeError('Invalid teammates event command')
    const limit = raw.maxActiveSubagents
    if (limit !== undefined && !positiveSafeInteger(limit)) throw new TypeError('Invalid teammates admission limit')
    const candidate: TeammateEvent = deepFreeze({
      version: 1 as const,
      teamId: state.teamId,
      seq,
      revision,
      actor,
      command,
      ...(limit !== undefined && { maxActiveSubagents: limit }),
    })
    if (seq <= appliedEvents.length) {
      if (!isDeepStrictEqual(candidate, appliedEvents[seq - 1]))
        throw new TypeError('Conflicting teammates event at an existing sequence')
      continue
    }
    if (seq !== appliedEvents.length + 1) throw new TypeError('Non-contiguous teammates event sequence')
    const result = decide(state, actor, command, limit)
    if (result.kind !== 'applied' || result.event.seq !== seq || result.event.revision !== revision ||
        result.event.maxActiveSubagents !== limit)
      throw new TypeError('Inconsistent teammates history')
    appliedEvents.push(result.event)
    state = result.state
  }
  return state
}
