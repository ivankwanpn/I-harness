import { scheduler } from 'node:timers/promises'
import { proposalOperationId } from '@ih-neo/git-workspace'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { localFailure } from './resource.mjs'

const invalid = () => localFailure('INVALID_TURN_REVIEW_REQUEST', '請重新選取這個回合。')
const unconfirmed = () => localFailure('TURN_REVIEW_UNCONFIRMED', '無法核對這個回合的提案修改。')
const terminal = new Set(['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'])
const writes = new Set(['apply_patch', 'edit_file', 'create_file', 'apply_symbol_rename'])

function recordedStep(binding, sessionId, call, fact) {
  let args, receipt
  try {
    args = JSON.parse(call.argumentsJson)
    receipt = JSON.parse(fact.content)
  } catch {
    throw unconfirmed()
  }
  if (!args || !receipt || typeof args.revision !== 'string') throw unconfirmed()
  const { inputId, start, request, callId } = fact
  let ctx = { sessionId, inputId, start, request, callId }
  if (call.name === 'apply_symbol_rename') {
    // A replay or an older receipt can prove that a preview was published, but not who published it.
    if (receipt.created !== true) return
    if (
      receipt.status !== 'published' ||
      args.id !== receipt.id ||
      args.digest !== receipt.digest ||
      receipt.base !== args.revision
    )
      throw unconfirmed()
    ctx = { sessionId, inputId: 'symbol-rename/' + args.id, start: 1, request: 1, callId: 'publish' }
  } else if (
    receipt.ref !== binding.ref ||
    (call.name === 'apply_patch' ? receipt.parent !== args.revision : receipt.path !== args.path)
  ) {
    throw unconfirmed()
  }
  if (receipt.operation !== proposalOperationId(binding, ctx)) throw unconfirmed()
  return { parent: args.revision, revision: receipt.revision, operation: receipt.operation }
}

// Only the host's original admitted call and its persisted result may select Git objects.
// Never use renderer-supplied commit ranges, or the (possibly reduced) model-facing output.
async function readSteps(log, history, inputId, start, live, signal) {
  const turn = history.entryAt(start)?.record.fact
  if (turn?.type !== 'turn/start' || turn.inputId !== inputId) throw invalid()
  const steps = []
  let partial = false
  const binding = log.header().proposal
  for (let i = start + 1; i <= history.headRevision; i++) {
    if ((i & 255) === 0) {
      await scheduler.yield()
      signal.throwIfAborted()
    }
    const f = history.entryAt(i).record.fact
    if (f.inputId !== inputId || f.start !== start) continue
    if (terminal.has(f.type)) {
      if (live) throw invalid()
      return { steps, partial }
    }
    if (f.type !== 'tool/result' || f.errorCode) continue
    const origin = history.entryAt(f.request)?.record.fact
    if (origin?.type !== 'tool/request' || origin.inputId !== inputId || origin.start !== start)
      throw unconfirmed()
    const call = origin.calls.find((c) => c.id === f.callId)
    if (!call) throw unconfirmed()
    if (!writes.has(call.name)) continue
    if (call.name === 'apply_symbol_rename') {
      let created
      try {
        created = JSON.parse(f.content).created
      } catch {
        throw unconfirmed()
      }
      if (typeof created !== 'boolean') partial = true
    }
    const step = recordedStep(binding, log.sessionId, call, f)
    if (step) steps.push(step)
  }
  if (!live) throw invalid()
  return { steps, partial }
}

export function turnChanges(withProposal) {
  return function review(request, live, signal) {
    const { sessionId, birth, start, inputId, path, version } = request
    if (
      Object.keys(request).some(
        (k) => !['sessionId', 'birth', 'start', 'inputId', 'path', 'version'].includes(k),
      ) ||
      typeof inputId !== 'string' ||
      !inputId ||
      typeof birth !== 'string' ||
      !Number.isSafeInteger(start) ||
      start < 1 ||
      (path !== undefined && (typeof path !== 'string' || !path || typeof version !== 'string')) ||
      (path === undefined && version !== undefined)
    )
      throw invalid()
    return withProposal(sessionId, false, signal, async (proposal, log) => {
      if (log.records()[0].digest !== birth) throw invalid()
      const history = openTextEventHistory(log)
      const { steps, partial } = await readSteps(log, history, inputId, start, live, signal)
      if (!steps.length) {
        if (path !== undefined) throw unconfirmed()
        return partial ? { partial: true, canRewind: false } : null
      }
      const result = await proposal.reviewTurn({ steps, path, version }, signal)
      if (path !== undefined) return result
      if (!result.statistics.files) return null
      const canRewind =
        !partial &&
        !live &&
        !history.inputs.some((i) => i.status === 'started' || i.status === 'queued') &&
        (await proposal.status()).revision === result.revision
      signal.throwIfAborted()
      return { ...result, parent: steps[0].parent, canRewind, ...(partial && { partial }) }
    })
  }
}
