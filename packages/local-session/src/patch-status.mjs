import { isDeepStrictEqual } from 'node:util'
import { scheduler } from 'node:timers/promises'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { openGitProposal } from '@ih-neo/git-workspace'
import { localFailure } from './resource.mjs'

/** Observe the original call and Git objects without acquiring a writer or dispatching a tool. */
export async function patchStatus(workspace, log, request, callId, signal) {
  if (!Number.isSafeInteger(request) || request < 1 || typeof callId !== 'string' || !callId.trim())
    throw localFailure('INVALID_ARGUMENT', 'Supply the original tool request revision and call ID.')
  const history = openTextEventHistory(log),
    fact = history.entryAt(request)?.record.fact
  const call =
    fact?.type === 'tool/request' && fact.calls.find((c) => c.id === callId && c.name === 'apply_patch')
  if (!call)
    throw localFailure('PATCH_REQUEST_NOT_FOUND', 'No apply_patch call matches this journal position.')
  const { inputId, start } = fact
  const input = history.inputs.find((i) => i.inputId === inputId)
  let decision,
    recorded,
    grantedBeforeSwitch = false
  for (let i = request + 1; i <= history.headRevision; i++) {
    if ((i & 255) === 0) {
      await scheduler.yield()
      signal.throwIfAborted()
    }
    const f = history.entryAt(i).record.fact
    if (f.inputId !== inputId || f.start !== start) continue
    if (f.request === request && f.callId === callId) {
      if (f.type === 'tool/approval') decision = f.decision
      if (f.type === 'tool/result') {
        recorded = f
        break
      }
    }
    if (
      f.type === 'turn/approval-policy' &&
      f.call?.request === request &&
      f.call.callId === callId &&
      f.call.phase === 'dispatched'
    )
      grantedBeforeSwitch = true
    if (['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(f.type)) break
  }
  const info = {
    sessionId: log.sessionId,
    inputId,
    start,
    request,
    callId,
    turnStatus: input?.status,
    resultRecorded: Boolean(recorded),
  }
  if (decision === 'deny') return { ...info, publication: 'rejected', code: 'TOOL_APPROVAL_DENIED' }
  if (recorded?.errorCode) {
    const uncertain = ['PATCH_RECEIPT_UNCONFIRMED', 'PROPOSAL_PUBLICATION_UNCONFIRMED'].includes(
      recorded.errorCode,
    )
    return { ...info, publication: uncertain ? 'unconfirmed' : 'rejected', code: recorded.errorCode }
  }
  if (['ask-all', 'ask-changes'].includes(input?.approval) && decision !== 'allow' && !grantedBeforeSwitch)
    return { ...info, publication: 'unconfirmed', code: 'PATCH_APPROVAL_NOT_RECORDED' }
  const binding = log.header().proposal
  if (!binding) throw localFailure('NO_PROPOSAL', 'This session has no Git proposal.')
  let receipt
  try {
    const proposal = await openGitProposal(workspace, binding)
    receipt = await proposal.observePatch(JSON.parse(call.argumentsJson), {
      sessionId: log.sessionId,
      inputId,
      start,
      request,
      callId,
      signal,
    })
  } catch (cause) {
    if (
      [
        'PATCH_RECEIPT_UNCONFIRMED',
        'PATCH_ID_CONFLICT',
        'PROPOSAL_REF_CHANGED',
        'PROPOSAL_REPOSITORY_CHANGED',
        'PROPOSAL_BASE_MISSING',
      ].includes(cause?.code)
    )
      return { ...info, publication: 'unconfirmed', code: cause.code }
    throw cause
  }
  if (!receipt) return { ...info, publication: 'unconfirmed', code: 'PATCH_PUBLICATION_NOT_CONFIRMED' }
  if (recorded) {
    const { cleanup, ...claimed } = JSON.parse(recorded.content)
    if (!isDeepStrictEqual(claimed, receipt))
      return { ...info, publication: 'unconfirmed', code: 'PATCH_RECEIPT_UNCONFIRMED' }
    if (cleanup) return { ...info, publication: 'confirmed', receipt, cleanup }
  }
  return { ...info, publication: 'confirmed', receipt }
}
