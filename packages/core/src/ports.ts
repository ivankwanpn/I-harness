import type { InputReference } from './references.ts'
import type {
  ApprovalPolicy,
  AsidePhase,
  HistoryWindow,
  InputImage,
  InputModelBinding,
  Message,
  ModelActivityPhase,
  ModelExtensionCapability,
  ModelExtensionLookup,
  ModelExtensionOptions,
  ModelExtensionPort,
  ModelExtensionRequest,
  ModelSize,
  ToolCall,
  TurnOrigin,
} from '@ih-neo/contracts'
export type {
  AsidePhase,
  CompletedTurn,
  HistoryWindow,
  InputModelBinding,
  Message,
  ModelActivityPhase,
  ModelExtensionCapability,
  ModelExtensionLookup,
  ModelExtensionOptions,
  ModelExtensionPort,
  ModelExtensionRequest,
  ModelReply,
  ModelRequest,
  ModelSize,
  PreparedTextStep,
  TextModel,
  TurnOrigin,
} from '@ih-neo/contracts'
export { copyTurnOrigin, isTurnOrigin, modelActivityPhases, sameTurnOrigin } from '@ih-neo/contracts'

export const turnStopSources = ['operator', 'compaction', 'shutdown', 'goal-control', 'authority'] as const
export type TurnStopSource = (typeof turnStopSources)[number]

/** A writer is scoped to one session. Revisions start at 1. */
export type TurnFact =
  | {
      readonly type: 'input/admitted'
      readonly approval?: ApprovalPolicy
      readonly inputId: string
      readonly text: string
      readonly binding?: InputModelBinding
      readonly images?: readonly InputImage[]
      readonly references?: readonly InputReference[]
      /** Host-attested origin. Absent on legacy facts and therefore unknown/untrusted. */
      readonly origin?: TurnOrigin
    }
  | { readonly type: 'input/cancelled'; readonly inputId: string }
  // A fresh user turn or resumed goal may precede a restored queue.
  // Bind the exception to its exact dormant head so normal replay stays FIFO.
  | { readonly type: 'turn/start'; readonly inputId: string; readonly beforeQueued?: number }
  | {
      readonly type: 'turn/approval-policy'
      readonly inputId: string
      readonly start: number
      readonly previousRevision: number
      readonly policy: ApprovalPolicy
      /** Only needed for a revoked question or a legacy implicit dispatch without a decision receipt. */
      readonly call?: {
        readonly request: number
        readonly callId: string
        readonly phase: 'pending' | 'dispatched'
      }
    }
  | {
      readonly type: 'steer/admitted'
      readonly inputId: string
      readonly start: number
      readonly steerId: string
      readonly text: string
      /** Validated references only, requiring a host-attested human origin. */
      readonly images?: readonly InputImage[]
      readonly origin?: TurnOrigin
    }
  | {
      readonly type: 'steer/cancelled'
      readonly inputId: string
      readonly start: number
      readonly steerId: string
    }
  | {
      readonly type: 'steer/applied'
      readonly inputId: string
      readonly start: number
      readonly after: number
      readonly steerIds: readonly string[]
      readonly priorAnswer?: string
    }
  | {
      readonly type: 'aside/admitted'
      readonly inputId: string
      readonly start: number
      readonly asideId: string
      readonly text: string
      readonly through: number
    }
  | {
      readonly type: 'aside/end'
      readonly inputId: string
      readonly start: number
      readonly asideId: string
      readonly answer: string
    }
  | {
      readonly type: 'aside/failed'
      readonly inputId: string
      readonly start: number
      readonly asideId: string
      readonly code: string
    }
  | {
      readonly type: 'aside/stopped'
      readonly inputId: string
      readonly start: number
      readonly asideId: string
    }
  | {
      readonly type: 'turn/end'
      readonly inputId: string
      readonly start: number
      readonly answer: string
      /** Versioned opaque native replay metadata; absent on legacy/portable-only turns. */
      readonly providerContinuation?: unknown
    }
  | {
      readonly type: 'turn/failed'
      readonly inputId: string
      readonly start: number
      readonly code: string
      readonly component?: 'tool' | 'session'
    }
  | { readonly type: 'turn/stopped'; readonly inputId: string; readonly start: number; readonly stopSource?: TurnStopSource }
  | { readonly type: 'turn/interrupted'; readonly inputId: string; readonly start: number }
  | {
      readonly type: 'tool/request'
      readonly inputId: string
      readonly start: number
      readonly text: string
      readonly calls: readonly ToolCall[]
      /** Versioned opaque native replay metadata; absent on legacy/portable-only turns. */
      readonly providerContinuation?: unknown
    }
  | {
      readonly type: 'tool/approval'
      readonly inputId: string
      readonly start: number
      readonly request: number
      readonly callId: string
      readonly decision: 'allow' | 'deny'
      /** Present together after the first policy change in this turn. */
      readonly policy?: ApprovalPolicy
      readonly source?: 'responder' | 'policy'
    }
  | {
      readonly type: 'tool/result'
      readonly inputId: string
      readonly start: number
      readonly request: number
      readonly callId: string
      readonly content: string
      readonly modelContext?: string
      readonly errorCode?: string
      readonly outcomeUnknown?: true
      readonly images?: readonly InputImage[]
    }

export interface Committed {
  readonly revision: number
  readonly fact: TurnFact
}

export interface TurnJournal {
  readonly sessionId: string
  readonly supportsResultContext?: boolean
  /** An older text-only journal remains readable and writable for ordinary prompts. */
  readonly supportsToolFacts?: boolean
  readonly supportsModelBindings?: boolean
  readonly supportsSteering?: boolean
  /** Only a schema-4 writer durably stores host-attested turn origins. */
  readonly supportsTurnOrigin?: boolean
  /** One ordered, committed prefix. Reading has no execution side effects. */
  read(): Promise<readonly Committed[]>
  /** Compare the current revision and commit one entire fact under the original writer. */
  append(after: number, fact: TurnFact): Promise<Committed>
  /** Ordered post-commit notifications. Overlap with read() or an append receipt is allowed. */
  subscribe(listener: (record: Committed) => void): () => void
}

export interface ApprovalState {
  readonly inputId: string
  readonly start: number
  readonly revision: number
  readonly policy: ApprovalPolicy
}

export interface InputState {
  readonly approval?: ApprovalPolicy
  readonly inputId: string
  readonly images?: readonly InputImage[]
  readonly references?: readonly InputReference[]
  readonly binding?: InputModelBinding
  /** Host-attested origin at admission. Missing means unknown/untrusted. */
  readonly origin?: TurnOrigin
  readonly text: string
  readonly admitted: number
  readonly status: 'queued' | 'started' | 'completed' | 'failed' | 'cancelled' | 'stopped' | 'interrupted'
  readonly start?: number
  readonly answer?: string
  readonly code?: string
  readonly component?: 'tool' | 'session'
}

export interface SessionSnapshot {
  readonly revision: number
  readonly inputs: readonly InputState[]
  /** Only completed turns, including their committed tool exchanges, enter subsequent turns. */
  readonly messages: readonly Message[]
  readonly steering?: readonly SteeringState[]
  readonly asides?: readonly AsideState[]
}

export interface AsideState {
  readonly asideId: string
  readonly inputId: string
  readonly start: number
  readonly admitted: number
  readonly through: number
  readonly text: string
  readonly status: 'asking' | 'completed' | 'failed' | 'stopped'
  readonly resolved?: number
  readonly answer?: string
  readonly code?: string
}

/** Applied means present in the committed model context. Remote delivery is observed separately. */
export interface SteeringState {
  readonly steerId: string
  readonly inputId: string
  readonly start: number
  readonly text: string
  readonly images?: readonly InputImage[]
  readonly origin?: TurnOrigin
  readonly admitted: number
  readonly status: 'pending' | 'applied' | 'cancelled' | 'unapplied'
  readonly resolved?: number
}

export class TurnError extends Error {
  readonly component: 'journal' | 'model' | 'tool' | 'session' | 'observer'
  readonly code: string
  readonly sessionId: string
  readonly inputId?: string

  constructor(
    component: TurnError['component'],
    code: string,
    sessionId: string,
    inputId?: string,
    cause?: unknown,
  ) {
    super(`${component}: ${code}`, { cause })
    this.name = 'TurnError'
    this.component = component
    this.code = code
    this.sessionId = sessionId
    this.inputId = inputId
  }
}

export type SessionNotice =
  | {
      readonly type: 'tool/notice'
      readonly inputId: string
      readonly start: number
      readonly request: number
      readonly revision: number
      readonly context: string
    }
  | {
      readonly type: 'aside/preview'
      readonly asideId: string
      readonly inputId: string
      readonly start: number
      readonly phase: AsidePhase
      readonly offset: number
      readonly text: string
    }
  | { readonly type: 'committed'; readonly record: Committed }
  | {
      readonly type: 'model/size'
      readonly toolResultExcerpts?: number
      readonly inputId: string
      readonly start: number
      readonly step: number
      readonly measurement: ModelSize
      readonly preparations: number
      readonly decision: 'selected' | 'blocked'
      readonly activeContext?: import('@ih-neo/contracts').ActiveContextReading
      readonly contextRetry?: 1
      readonly maxRequestBytes?: number
    }
  | {
      readonly type: 'context/window'
      readonly inputId: string
      readonly start: number
      readonly window: HistoryWindow
    }
  | {
      readonly type: 'model/activity'
      readonly inputId: string
      readonly start: number
      readonly step: number
      readonly phase: ModelActivityPhase
    }
  | {
      readonly type: 'assistant/chunk'
      readonly inputId: string
      readonly start: number
      /** Revision of the committed fact that dispatched this model step. */
      readonly step: number
      readonly text: string
    }
  | { readonly type: 'fault'; readonly error: TurnError }
