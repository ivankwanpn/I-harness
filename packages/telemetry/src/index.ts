import {
  callCount,
  faultOf,
  field,
  literal,
  modelPhases,
  positive,
  projectDiagnostics,
  projectJob,
  toolOutcome,
} from './projection.ts'

function line(row: object) {
  return JSON.stringify(row) + '\n'
}

// Keys come exclusively from the finite vocabularies in the projections.
function counter<Label extends string>() {
  const counts: Partial<Record<Label, number>> = Object.create(null)
  return {
    add(label: Label) {
      counts[label] = (counts[label] ?? 0) + 1
    },
    snapshot: () => Object.freeze({ ...counts }),
  }
}

/** One host-selected session generation, in ascending commit order. */
export function createTelemetryReport() {
  const inputs = { admitted: 0, cancelled: 0 }
  const turns = { started: 0, completed: 0, stopped: 0, interrupted: 0, failed: 0 }
  const failures = counter<ReturnType<typeof faultOf>>()
  const decisions = counter<'allow' | 'deny' | 'unknown'>()
  const outcomes = counter<ReturnType<typeof toolOutcome>>()
  const activity = counter<(typeof modelPhases)[number] | 'unknown'>()
  const faults = counter<ReturnType<typeof faultOf>>()
  const jobStatuses = counter<ReturnType<typeof projectJob>['status']>()
  const unconfirmedAfter = counter<NonNullable<ReturnType<typeof projectJob>['lastObservedStatus']>>()
  const holds = counter<ReturnType<typeof projectDiagnostics>['hold']>()
  let latest = projectDiagnostics(undefined)
  let jobCount = 0
  let stopsRequested = 0
  let requests = 0
  let calls: number | null = 0
  let results = 0

  // The verified journal has one active turn and at most one open tool batch.
  // Only the local ordinal goes on the wire. Never retain an input or call ID.
  let revision = 0
  let partial = false
  let start = 0
  let request = 0
  let pending = 0

  function turnOf(value: unknown) {
    return start !== 0 && field(value, 'start') === start ? turns.started : null
  }

  function loseContinuity() {
    partial = true
    start = 0
    pending = 0
  }

  function committed(record: unknown): string | undefined {
    const next = field(record, 'revision')
    if (!positive(next)) {
      loseContinuity()
      return
    }
    // A subscription and the initial read can overlap.
    if (next <= revision) return
    if (next !== revision + 1) loseContinuity()
    revision = next
    const fact = field(record, 'fact')
    const type = field(fact, 'type')
    switch (type) {
      case 'input/admitted':
        inputs.admitted++
        return line({ type })
      case 'input/cancelled':
        inputs.cancelled++
        return line({ type })
      case 'turn/start':
        if (start) partial = true
        start = revision
        pending = 0
        return line({ type, turn: ++turns.started })
      case 'turn/end':
      case 'turn/failed':
      case 'turn/stopped':
      case 'turn/interrupted': {
        const turn = turnOf(fact)
        if (!turn || (type === 'turn/end' && pending)) partial = true
        start = 0
        pending = 0
        if (type === 'turn/failed') {
          turns.failed++
          const fault = faultOf(fact)
          failures.add(fault)
          return line({ type, turn, fault })
        }
        if (type === 'turn/end') turns.completed++
        else if (type === 'turn/stopped') turns.stopped++
        else turns.interrupted++
        return line({ type, turn })
      }
      case 'tool/request': {
        const turn = turnOf(fact)
        const count = callCount(fact)
        if (!turn || pending || count === null) partial = true
        requests++
        calls = calls === null || count === null ? null : calls + count
        request = revision
        pending = count ?? 0
        return line({ type, turn, calls: count })
      }
      case 'tool/approval':
      case 'tool/result': {
        const turn = turnOf(fact)
        if (!turn || !pending || field(fact, 'request') !== request) partial = true
        else if (type === 'tool/result') pending--
        if (type === 'tool/approval') {
          const decision = literal(field(fact, 'decision'), ['allow', 'deny'])
          decisions.add(decision)
          return line({ type, turn, decision })
        }
        results++
        const outcome = toolOutcome(fact)
        outcomes.add(outcome)
        return line({ type, turn, outcome })
      }
      case 'turn/approval-policy':
      case 'steer/admitted':
      case 'steer/applied':
      case 'steer/cancelled':
      case 'aside/admitted':
      case 'aside/end':
      case 'aside/failed':
      case 'aside/stopped':
        return
      default:
        // An unknown fact could be a missing turn or batch boundary.
        loseContinuity()
    }
  }

  /** One public background job observation, e.g. an item from jobs.list(). */
  function job(value: unknown): string {
    const row = projectJob(value)
    jobCount++
    jobStatuses.add(row.status)
    if (row.lastObservedStatus) unconfirmedAfter.add(row.lastObservedStatus)
    if (row.stopRequested) stopsRequested++
    return line({ type: 'job', ...row })
  }

  /** Committed or SessionNotice. Unreported events and overlaps produce no line. */
  function event(value: unknown): string | undefined {
    const type = field(value, 'type')
    switch (type) {
      case 'committed':
        return committed(field(value, 'record'))
      case 'model/activity': {
        const phase = literal(field(value, 'phase'), modelPhases)
        activity.add(phase)
        return line({ type, turn: turnOf(value), phase })
      }
      case 'fault': {
        const fault = faultOf(field(value, 'error') ?? value)
        faults.add(fault)
        return line({ type, fault })
      }
      case 'job':
        return job(field(value, 'job'))
      case undefined:
        if (field(value, 'revision') !== undefined || field(value, 'fact') !== undefined)
          return committed(value)
    }
  }

  /** One independently scoped diagnostics snapshot. */
  function diagnostics(value: unknown): string {
    latest = projectDiagnostics(value)
    holds.add(latest.hold)
    return line({ type: 'diagnostics', ...latest })
  }

  /** A detached snapshot. Counts describe observed evidence only. */
  function summary() {
    const prefix = revision > 0 && !partial
    return Object.freeze({
      schema: 1,
      type: 'summary',
      history: partial ? 'partial' : prefix ? 'prefix' : 'unknown',
      inputs: Object.freeze({ ...inputs }),
      turns: Object.freeze({
        ...turns,
        withoutEnd: prefix ? Number(start !== 0) : null,
        failures: failures.snapshot(),
      }),
      tools: Object.freeze({
        requests,
        calls,
        results,
        withoutResult: prefix && calls !== null ? calls - results : null,
        decisions: decisions.snapshot(),
        outcomes: outcomes.snapshot(),
      }),
      jobs: Object.freeze({
        observations: jobCount,
        stopsRequested,
        statuses: jobStatuses.snapshot(),
        unconfirmedAfter: unconfirmedAfter.snapshot(),
      }),
      modelActivity: activity.snapshot(),
      faults: faults.snapshot(),
      holds: holds.snapshot(),
      diagnostics: latest,
    } as const)
  }

  return Object.freeze({ event, job, diagnostics, summary })
}

export type TelemetryReport = ReturnType<typeof createTelemetryReport>
export type TelemetrySummary = ReturnType<TelemetryReport['summary']>
