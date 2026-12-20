import { setTimeout as waitForActivity } from 'node:timers/promises'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { isPageableToolOutput } from '@ih-neo/history-context'
import { makeCompletionMessageId } from '@ih-neo/teammates'
import { programReceipts } from './ptc-receipts.mjs'

// A completion has a unique host ID per child turn. The same answer or file
// name from another child is insufficient evidence of delivery.
function exactReport(value, root, teamId, messageId, text) {
  if (!value || typeof value !== 'object') return false
  if (value.kind === 'completion' && value.to === root && value.id === messageId &&
      value.body === text) return true
  const receipt = value.lastReceipt
  return value.parentId === root && typeof value.id === 'string' &&
    typeof receipt?.turnId === 'string' && receipt.summary === text &&
    makeCompletionMessageId(teamId, value.id, receipt.turnId) === messageId
}

function observed(payload, match) {
  return (Array.isArray(payload?.messages) && payload.messages.some(match)) ||
    (Array.isArray(payload?.agents) && payload.agents.some(match))
}

function selected(value, match, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 32) return false
  if (match(value)) return true
  return Object.values(value).some((x) => selected(x, match, depth + 1))
}

function readByModel(call, result, match) {
  if (!call || result.errorCode) return false
  const observer = (name) => name === 'wait_agent' || name === 'list_agents'
  if (observer(call.name)) return !isPageableToolOutput(result.content) && observed(JSON.parse(result.content), match)
  if (call.name !== 'run_code') return false
  const run = JSON.parse(result.content)
  if (run.status !== 'completed' || run.partial || !run.registry) return false
  let value = run.value
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return false }
  }
  if (!selected(value, match)) return false
  // A program may inspect any JSON. Require a matching real observation as
  // well as the delivered value. Intermediate calls alone are private.
  return programReceipts(call, result)?.some(({ call, result }) =>
    observer(call.name) && !result.errorCode && observed(JSON.parse(result.content), match)) === true
}

// The user explicitly stopped while waiting. Keep later completion reports
// in the timeline but do not spend another model turn on this stopped work.
// An ordinary finish, a different foreground turn or an unrelated tool stop
// must not suppress the normal Team wake.
function stoppedDuringWait(history, end, revision) {
  for (let r = revision - 1; r > end.start; r--) {
    const result = history.entryAt(r)?.record.fact
    if (result?.type !== 'tool/result' || result.inputId !== end.inputId || result.start !== end.start) continue
    if (!['TEAMMATE_ABORTED', 'PTC_RUN_CANCELLED'].includes(result.errorCode)) continue
    const request = history.entryAt(result.request)?.record.fact
    if (request?.type !== 'tool/request' || request.inputId !== end.inputId || request.start !== end.start) continue
    const call = request.calls.find(c => c.id === result.callId)
    if (call?.name === 'wait_agent' && result.errorCode === 'TEAMMATE_ABORTED') return true
    if (call?.name !== 'run_code' || result.errorCode !== 'PTC_RUN_CANCELLED') continue
    const run = JSON.parse(result.content)
    if (run.type === 'ptc/run' && run.registry === true && run.status === 'cancelled' &&
        run.calls?.some(c => c.tool === 'wait_agent' && c.started === true &&
          ['abandoned', 'cancelled'].includes(c.outcome?.kind))) return true
  }
  return false
}

export function handledTeamNotice(log, root, teamId, input) {
  if (input.status !== 'queued' || input.origin?.kind !== 'host' || input.origin.purpose !== 'teammate' ||
      !input.inputId.startsWith('teammate:~tm-c-') || !input.text) return false
  const messageId = input.inputId.slice('teammate:'.length)
  const match = (v) => exactReport(v, root, teamId, messageId, input.text)
  try {
    const history = openTextEventHistory(log)
    // Look at completed turns while this notice was queued, plus the last
    // turn before admission if ledger delivery raced an already-finished wait.
    let latest = true
    for (let i = history.headRevision; i > 0; i--) {
      const end = history.entryAt(i)?.record.fact
      if (latest && end?.type === 'turn/stopped' && stoppedDuringWait(history, end, i)) return true
      if (end?.type?.startsWith('turn/')) latest = false
      if (end?.type !== 'turn/end') continue
      for (let r = i - 1; r > end.start; r--) {
        const f = history.entryAt(r)?.record.fact
        if (f?.type !== 'tool/result' || f.inputId !== end.inputId || f.start !== end.start) continue
        const request = history.entryAt(f.request)?.record.fact
        if (request?.type !== 'tool/request' || request.inputId !== end.inputId || request.start !== end.start)
          continue
        const tool = request.calls.find(c => c.id === f.callId)
        if (readByModel(tool, f, match)) return true
      }
      if (i < input.admitted) break
      i = end.start
    }
  } catch {
    // A missing or unverified observation must never discard a report.
  }
  return false
}

// Transient appends can invalidate an otherwise consistent passive capture.
// Retry the complete read. Never reuse a partial snapshot or retry a write.
export async function readTeamActivity(read, authorize, signal) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await read()
    } catch (error) {
      if (error?.code !== 'DIAGNOSTIC_GENERATION_UNSTABLE' || attempt >= 3) throw error
      await waitForActivity(20 * 2 ** attempt, undefined, { signal })
      await authorize()
    }
  }
}
