export const SESSION_DIAGNOSTICS_QUEUE_CAP: 99

export type SessionDiagnosticsObserver = 'live' | 'journal-only' | 'unavailable'
export type SessionDiagnosticsActive = 'idle' | 'started' | 'tool-result-pending' | 'outcome-unconfirmed'
export type SessionDiagnosticsHold = 'none' | 'held' | 'approval' | 'question'
export type SessionDiagnosticsComposer = 'empty' | 'editing' | 'attempted'
export type SessionDiagnosticsDraftReceipt = 'matched' | 'mismatch' | 'no-admission-observed'
export type SessionDiagnosticsModelStage =
  | 'requesting'
  | 'receiving'
  | 'reasoning'
  | 'tool-arguments'
  | 'quiet'
  | 'retry-wait'
  | 'retrying'
  | 'answering'
export type SessionDiagnosticsFault =
  | 'admission'
  | 'session'
  | 'journal'
  | 'observer'
  | 'host'
  | 'model'
  | 'tool'
  | 'tool-timeout'
  | 'tool-outcome-unconfirmed'
  | 'unclassified'

/** Evidence from the caller's already-selected session snapshot. */
export interface SessionDiagnosticsEvidence {
  readonly observer: SessionDiagnosticsObserver
  /** Durable inputs admitted without a start or cancellation. */
  readonly queuedCount?: number
  readonly active?: SessionDiagnosticsActive
  readonly queueDormant?: boolean
  readonly hold?: SessionDiagnosticsHold
  /** An independent local composer observation, even when the session observer is unavailable. */
  readonly composer?: SessionDiagnosticsComposer
  /** Compare the exact draft within the same session scope before supplying this. */
  readonly draftReceipt?: SessionDiagnosticsDraftReceipt
  /** Only used with a live observer and a started turn. Correlate it to that turn and step. */
  readonly modelStage?: SessionDiagnosticsModelStage
  /** Supply a locally classified fault. With an unavailable observer, only observation faults apply. */
  readonly fault?: SessionDiagnosticsFault
}

export interface SessionDiagnosticsReport {
  readonly schema: 1
  readonly observer: SessionDiagnosticsObserver
  /** Null means unknown. The cap represents that many or more. */
  readonly queuedCount: number | null
  readonly active: SessionDiagnosticsActive | 'unknown'
  readonly queueDormant: boolean | null
  readonly hold: SessionDiagnosticsHold | 'unknown'
  readonly composer: SessionDiagnosticsComposer | 'unknown'
  readonly draftReceipt: SessionDiagnosticsDraftReceipt | 'unknown'
  readonly modelStage: SessionDiagnosticsModelStage | 'unknown'
  readonly fault: SessionDiagnosticsFault | 'unknown'
  /** Past work, billing, and external effects are outside the report's verification scope. */
  readonly completedWork: 'not-checked'
}

export function projectSessionDiagnostics(
  input: SessionDiagnosticsEvidence | SessionDiagnosticsReport,
): SessionDiagnosticsReport
export function serializeSessionDiagnostics(input: SessionDiagnosticsEvidence | SessionDiagnosticsReport): string
