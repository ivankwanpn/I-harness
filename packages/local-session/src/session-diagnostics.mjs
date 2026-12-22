import { sameImages, isUnconfirmedToolCode as outcomeUnconfirmed } from '@ih-neo/core'
import { projectSessionDiagnostics } from '@ih-neo/session-diagnostics'

const factFault = (code, component) => {
  if (outcomeUnconfirmed(code)) return 'tool-outcome-unconfirmed'
  if (code === 'TOOL_TIMEOUT') return 'tool-timeout'
  if (code === 'MODEL_FAILED') return 'model'
  if (code === 'TOOL_FAILED') return 'tool'
  if (code === 'TURN_OUTCOME_UNKNOWN') return 'session'
  if (code === 'APPEND_FAILED' || code === 'INVALID_RECEIPT') return 'journal'
  // A committed component is provenance. Arbitrary producer strings never leave as fault codes.
  if (component === 'tool' || component === 'session') return component
  return code === undefined ? undefined : 'unclassified'
}

function receipt(snapshot, actualBirth, expectedBirth, draft) {
  if (
    !draft ||
    expectedBirth !== actualBirth ||
    typeof draft.text !== 'string' ||
    (draft.attemptBirth !== undefined && draft.attemptBirth !== actualBirth)
  )
    return
  const ids = ['inputId', 'steerId', 'asideId'].filter(
    (key) => typeof draft[key] === 'string' && draft[key].length,
  )
  if (ids.length !== 1) return
  const key = ids[0]
  const list = key === 'inputId' ? snapshot.inputs : key === 'steerId' ? snapshot.steering : snapshot.asides
  const entry = list?.find((value) => value[key] === draft[key])
  if (!entry) return 'no-admission-observed'
  if (entry.text !== draft.text) return 'mismatch'
  if (key !== 'inputId' && draft.ifStartedAt !== undefined && entry.start !== draft.ifStartedAt)
    return 'mismatch'
  if (key === 'inputId') {
    if (
      !sameImages(entry.images, draft.images) ||
      (draft.approval !== undefined && (entry.approval ?? 'scoped') !== draft.approval)
    )
      return 'mismatch'
    if (draft.selection) {
      if (!entry.binding) return
      if (
        entry.binding.profile !== draft.selection.profile ||
        entry.binding.model !== draft.selection.model ||
        entry.binding.reasoningEffort !== draft.selection.reasoningEffort
      )
        return 'mismatch'
    }
  }
  return 'matched'
}

// Only inspect facts belonging to this turn. Admissions, asides and later queue entries do not advance its model step.
function frontier(snapshot, input) {
  const returned = new Set()
  let batchResult, step, terminal
  if (input?.start !== undefined)
    for (let i = snapshot.headRevision; i >= input.start; i--) {
      const f = snapshot.entryAt(i)?.record.fact
      if (
        !f ||
        f.inputId !== input.inputId ||
        f.type.startsWith('aside/') ||
        (f.start !== undefined && f.start !== input.start)
      )
        continue
      if (f.type === 'turn/failed') terminal = f
      if (f.type === 'tool/result') {
        if (!batchResult || batchResult.request === f.request) {
          returned.add(f.callId)
          // A skipped sibling can follow an uncertain write in the same batch.
          // Keep the fault of that write and the step of the latest result.
          if (!batchResult || f.outcomeUnknown || outcomeUnconfirmed(f.errorCode)) batchResult = f
        }
        step ??= i
      } else if (f.type === 'tool/request') {
        const missing = new Set(f.calls.filter((c) => !returned.has(c.id)).map((c) => c.id))
        return { batchResult, terminal, step: step ?? i, request: i, missing }
      } else if (f.type === 'turn/start' || f.type === 'steer/applied') step ??= i
    }
  return { batchResult, terminal, step: step ?? input?.start }
}

/** All identity checks stay with the host. Only coarse evidence crosses the public report boundary. */
export function reportFromSnapshot(snapshot, { birth, expectedBirth, draft, composer, owner }) {
  const { inputs } = snapshot
  const active = inputs.find((s) => s.status === 'started')
  const latest =
    active ??
    inputs.reduce(
      (last, s) => (s.start !== undefined && (!last || s.start > last.start) ? s : last),
      undefined,
    )
  const edge = frontier(snapshot, latest)
  const unresolved = edge.batchResult?.outcomeUnknown || outcomeUnconfirmed(edge.batchResult?.errorCode)
  const queuedCount = inputs.reduce((n, s) => n + Number(s.status === 'queued'), 0)
  const live = owner?.progress
  const sameTurn = active && live?.inputId === active.inputId && live.start === active.start
  // A recorded uncertain effect can be followed by another model step on
  // the same live turn. A journal alone cannot establish that ownership.
  const heldClaim = active && (owner?.unconfirmed === active.inputId || (unresolved && !sameTurn))
  const activeState = active
    ? heldClaim
      ? 'outcome-unconfirmed'
      : edge.missing?.size
        ? 'tool-result-pending'
        : 'started'
    : 'idle'
  const approval = owner?.approval,
    question = owner?.question?.scope
  let hold = heldClaim ? 'held' : undefined
  if (owner && !hold) {
    const pending = (callId) => edge.missing?.has(callId)
    if (
      active &&
      approval?.sessionId === owner.sessionId &&
      approval.inputId === active.inputId &&
      approval.start === active.start &&
      approval.request === edge.request &&
      pending(approval.callId)
    )
      hold = 'approval'
    else if (
      active &&
      question?.sessionId === owner.sessionId &&
      question.inputId === active.inputId &&
      question.startId === active.start + '.' + edge.request &&
      pending(question.callId)
    )
      hold = 'question'
    else hold = 'none'
  }
  const modelStage = sameTurn && live.step === edge.step ? live.phase : undefined
  const fault = edge.terminal
    ? factFault(edge.terminal.code, edge.terminal.component)
    : unresolved ? 'tool-outcome-unconfirmed' : factFault(edge.batchResult?.errorCode)
  return projectSessionDiagnostics({
    observer: owner ? 'live' : 'journal-only',
    queuedCount,
    active: activeState,
    hold,
    ...(owner && { queueDormant: owner.queueDormant }),
    composer,
    draftReceipt: receipt(snapshot, birth, expectedBirth, draft),
    modelStage,
    fault,
  })
}

export const unavailableReport = (composer, fault) =>
  projectSessionDiagnostics({ observer: 'unavailable', composer, fault })

/** @typedef {{birth?:string,composer?:import('@ih-neo/session-diagnostics').SessionDiagnosticsComposer,draft?:{inputId?:string,steerId?:string,asideId?:string,ifStartedAt?:number,text:string,attemptBirth?:string,images?:readonly import('@ih-neo/contracts').InputImage[],approval?:string,selection?:{profile?:string,model?:string,reasoningEffort?:string}},signal?:AbortSignal}} DiagnosticOptions */
/** @typedef {import('@ih-neo/session-diagnostics').SessionDiagnosticsReport} DiagnosticReport */
/** A local host may borrow its already-open text session for the duration of a capture.
 * @typedef {{log:Parameters<typeof import('@ih-neo/commit-log-journal').openTextEventHistory>[0], session:Pick<import('@ih-neo/core').TextSession,'snapshot'|'unconfirmedTurn'|'queueDormant'>, entryAt:(revision:number)=>{record:import('@ih-neo/core').Committed}|undefined, fenced?:boolean, progress?:{inputId:string,start:number,step:number,phase?:string}, approval?:{sessionId:string,inputId:string,start:number,request:number,callId:string}, question?:{scope:{sessionId:string,inputId:string,startId:string,callId:string}}}} DiagnosticOwner
 */

/** Use native verification or a verified owner snapshot; never open a writer or reconcile a draft here. */
export async function takeSessionDiagnostics(id, options, ports, live) {
  const { birth: expectedBirth, draft, composer, signal } = options
  if (
    expectedBirth !== undefined &&
    (typeof expectedBirth !== 'string' || !/^[0-9a-f]{64}$/.test(expectedBirth))
  )
    return unavailableReport(composer)
  try {
    signal?.throwIfAborted()
    await ports.authorize()
    const owner = live?.()
    if (owner?.log?.open && owner.log.sessionId === id && !owner.fenced) {
      const log = owner.log
      const birth = log.records()[0]?.digest
      if (!birth || (expectedBirth !== undefined && expectedBirth !== birth))
        return unavailableReport(composer)
      ports.check(log.header())
      const state = owner.session.snapshot()
      // An owner with an unpublished or superseded head supplies no live evidence for this capture.
      if (state.revision === log.records().length - 1)
        return reportFromSnapshot(
          {
            inputs: state.inputs,
            steering: state.steering,
            asides: state.asides,
            headRevision: state.revision,
            entryAt: owner.entryAt,
          },
          {
            birth,
            expectedBirth,
            draft,
            composer,
            owner: {
              sessionId: id,
              progress: owner.progress,
              approval: owner.approval,
              question: owner.question,
              unconfirmed: owner.session.unconfirmedTurn,
              queueDormant: owner.session.queueDormant,
            },
          },
        )
    }
    signal?.throwIfAborted()
    const log = await ports.read(signal)
    if (!log || log.sessionId !== id) return unavailableReport(composer)
    const birth = log.records()[0]?.digest
    if (!birth || (expectedBirth !== undefined && expectedBirth !== birth)) return unavailableReport(composer)
    ports.check(log.header())
    const snapshot = log.history()
    signal?.throwIfAborted()
    await ports.authorize()
    return reportFromSnapshot(snapshot, { birth, expectedBirth, draft, composer })
  } catch (cause) {
    if (signal?.aborted || cause?.code === 'DIAGNOSTIC_GENERATION_UNSTABLE')
      return unavailableReport(composer, 'observer')
    if (
      ['INVALID_SESSION_ID', 'WORKSPACE_MISMATCH', 'WORKSPACE_CHANGED', 'SESSION_LOCATION_CONFLICT'].includes(
        cause?.code,
      )
    )
      return unavailableReport(composer)
    return unavailableReport(composer, 'journal')
  }
}
