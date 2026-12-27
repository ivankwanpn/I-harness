import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { goalV3RoundInputId } from './goal-v3-coordinator.mjs'
import { GOAL_V3_TOOL_ERROR_CODES, goalClosingReply } from './goal-v3-tools.mjs'
import { programReceipts } from './ptc-receipts.mjs'

const verification = GOAL_V3_TOOL_ERROR_CODES.verificationRequired
const suffix = ' The goal remains open. Inspect the original evidence before taking further action.'
const conditions = new Map([
  ['needs a complete baseline read from an earlier turn of this objective.', 'missing-baseline'],
  ['needs a complete read in the current turn to compare with the earlier version.', 'missing-current-read'],
  ['has no confirmed read receipt.', 'missing-read'],
  ['has no confirmed read receipt in this objective. Check the read_file result and version.', 'missing-read'],
  ['has no confirmed write receipt.', 'missing-write'],
  ['has no confirmed write receipt in this objective.', 'missing-write'],
  ['needs a complete read at one version. Read all pages starting at offset 0.', 'incomplete-read'],
  ['was not read at the requested version.', 'version-mismatch'],
  ['changed between the recorded reads. The versions do not match.', 'version-mismatch'],
  ['changed since the recorded version. Read it again.', 'version-mismatch'],
  ['could not be read back at the recorded version.', 'readback-failed'],
  ['does not match the recorded contents at that version.', 'content-mismatch'],
])

function safeFile(name) {
  return name && name.length <= 180 && /\.[a-z0-9_-]+$/i.test(name) &&
    name.split('/').every(part => /^[\p{L}\p{N}\p{M}_. -]+$/u.test(part) &&
      part === part.trim() && !part.endsWith('.') && !/^\.git$/i.test(part) &&
      !/^(?:con|prn|aux|nul|com\d|lpt\d) *(?:\.|$)/i.test(part.normalize('NFKC')))
}

// Translate only known host diagnostics. Never forward a free-form refusal,
// the program source, the goal text or an inferred filename to the renderer.
function diagnostic(message) {
  const text = message.endsWith(suffix) ? message.slice(0, -suffix.length) : message
  if (text === 'Read back the complete delivered file at its current version before closing the goal.')
    return { reason: 'incomplete-read' }
  if (text === 'The delivered contents do not match the recorded version.')
    return { reason: 'content-mismatch' }
  const match = /^(?:The requested file|File "([^"\r\n]+)") (.+)$/u.exec(text)
  const reason = match && conditions.get(match[2])
  if (!reason) return { reason: 'verification-required' }
  return { reason, ...(safeFile(match[1]) && { path: match[1] }) }
}

const parse = value => { try { return JSON.parse(value) } catch { return undefined } }

// An automatic round can commit the goal and then lose its final response.
// Look across page boundaries at the native result or a verified inner call,
// never at program output, a neighbouring turn, or the current goal alone.
export function committedGoalOutcome(input, through, entryAt) {
  if (!input?.start || input.origin?.kind !== 'goal') return
  const { inputId, start, origin } = input
  for (let i = through; i > start; --i) {
    const result = entryAt(i)?.record.fact
    if (result?.type !== 'tool/result' || result.inputId !== inputId || result.start !== start) continue
    const batch = entryAt(result.request)?.record.fact
    if (batch?.type !== 'tool/request' || batch.inputId !== inputId || batch.start !== start) continue
    const call = batch.calls.find(c => c.id === result.callId)
    if (!call) continue
    const calls = call.name === 'run_code' ? programReceipts(call, result) : [{ call, result }]
    for (const op of calls ?? []) {
      if (op.call.name !== 'update_goal' || op.result.errorCode) continue
      const args = parse(op.call.argumentsJson)
      if (!['complete', 'blocked'].includes(args?.action) || args.goal_id !== origin.goalId ||
          !Number.isSafeInteger(args.revision) || args.revision < origin.revision) continue
      // The admission revision stays fixed across an in-place edit.
      // The status is established only by the original successful call.
      const ticket = { ...input, origin: { ...origin, revision: args.revision } }
      if (goalClosingReply(ticket, op.result, args.action, op.result)) return args.action
    }
  }
}
const completing = (args, goalId, revision) =>
  args?.action === 'complete' && args.goal_id === goalId && args.revision === revision

function failedCompletion(call, fact, goalId, revision) {
  if (call?.name === 'update_goal' && fact.errorCode === verification &&
      completing(parse(call.argumentsJson), goalId, revision)) return diagnostic(fact.content)
  if (call?.name !== 'run_code') return
  // programReceipts verifies the outer call, script size/digest and unique
  // inner call IDs. Its generic error projection omits the host message, so
  // read only a settled handler's error from that same verified record.
  const run = parse(fact.content)
  if (run?.registry !== true || run.recording || typeof run.partial !== 'boolean' ||
      typeof run.runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(run.runId) ||
      !Array.isArray(run.calls) || !run.calls.some(step => step?.tool === 'update_goal') ||
      !((run.status === 'completed' && !fact.errorCode) ||
        (run.status === 'failed' && fact.errorCode === 'PTC_RUN_FAILED') ||
        (run.status === 'cancelled' && ['PTC_RUN_CANCELLED', 'PTC_RUN_TIMEOUT'].includes(fact.errorCode))) ||
      !programReceipts(call, fact)) return
  const prefix = verification + ': '
  for (let i = run.calls.length - 1; i >= 0; i--) {
    const step = run.calls[i]
    const error = step.outcome.error
    if (step.tool !== 'update_goal' || step.effect !== 'write' || step.concurrencySafe !== false || step.status !== 'settled' ||
        step.dispatched !== true || step.handlerInvoked !== true || step.started !== true ||
        step.ignoredSettlement !== false || !completing(step.args, goalId, revision) ||
        step.outcome.kind !== 'error' || error?.code !== 'tool-error' ||
        typeof error.message !== 'string' || !error.message.startsWith(prefix)) continue
    return diagnostic(error.message.slice(prefix.length))
  }
}

/** Passive, session-bound explanation for the blocked goal's last admitted round. */
export function goalVerificationDiagnostic(log, { birth, goal }) {
  try {
    if (goal?.status !== 'blocked' || !log?.open || log.sessionId !== goal.ref?.sessionId ||
        !birth || log.records()[0]?.digest !== birth || !Number.isSafeInteger(goal.ref.revision)) return
    // Blocking advances the lifecycle revision by one. Metering and closing
    // a round do not. Do not reach behind a resume/edit or into an older round.
    const goalId = goal.ref.id, revision = goal.ref.revision - 1, round = goal.roundsStarted
    const inputId = goalV3RoundInputId({ sessionId: log.sessionId, birth, goalId, revision, round })
    const history = openTextEventHistory(log)
    const turn = history.inputs.find(item => item.inputId === inputId)
    const origin = turn?.origin
    if (!turn?.start || origin?.kind !== 'goal' || origin.goalId !== goalId ||
        origin.revision !== revision || origin.round !== round) return
    for (let i = history.headRevision; i > turn.start; i--) {
      const fact = history.entryAt(i).record.fact
      if (fact.type !== 'tool/result' || fact.inputId !== inputId || fact.start !== turn.start) continue
      const request = history.entryAt(fact.request)?.record.fact
      if (request?.type !== 'tool/request' || request.inputId !== inputId || request.start !== turn.start) continue
      const call = request.calls.find(item => item.id === fact.callId)
      const result = failedCompletion(call, fact, goalId, revision)
      if (result) return result
    }
  } catch { /* Missing or invalid history cannot establish a reason. */ }
}
