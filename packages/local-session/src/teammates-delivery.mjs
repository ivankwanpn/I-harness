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
  if (!call || result.errorCode || isPageableToolOutput(result.content)) return false
  const observer = (name) => name === 'wait_agent' || name === 'list_agents'
  if (observer(call.name)) return observed(JSON.parse(result.content), match)
  if (call.name !== 'run_code') return false
  const run = JSON.parse(result.content)
  if (run.status !== 'completed' || run.partial !== false || run.registry !== true || run.recording) return false
  let value = run.value
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return false }
  }
  if (!selected(value, match)) return false
  // A program may inspect any JSON. Require a matching real observation as
  // well as the delivered value. Intermediate calls alone are private.
  return programReceipts(call, result)?.some(({ call, result, effect }) =>
    observer(call.name) && effect === 'read' && !result.errorCode && observed(JSON.parse(result.content), match)) === true
}

export function isTeamCompletion(input) {
  return input.origin?.kind === 'host' && input.origin.purpose === 'teammate' &&
    /^teammate:~tm-c-[a-f0-9]{24}$/.test(input.inputId)
}

function queuedCompletion(input) {
  return input.status === 'queued' && isTeamCompletion(input) && !!input.text
}

function matchesNotice(root, teamId, input) {
  const messageId = input.inputId.slice('teammate:'.length)
  return (v) => exactReport(v, root, teamId, messageId, input.text)
}

// Associate each observation with the next model step and its committed
// outcome. A crash immediately after the result leaves no such pair.
function observationSteps(history, turn, pending) {
  const steps = new Map()
  let step, ids = new Set()
  for (let i = turn.start + 1; i <= history.headRevision; i++) {
    const f = history.entryAt(i).record.fact
    if (f.inputId !== turn.inputId || f.start !== turn.start) continue
    if (f.type === 'turn/interrupted') break
    if (f.type === 'tool/result') {
      step = i
      const call = history.entryAt(f.request).record.fact.calls.find(c => c.id === f.callId)
      if (!['wait_agent', 'list_agents', 'run_code'].includes(call?.name)) continue
      for (const [id, match] of pending) {
        if (readByModel(call, f, match)) ids.add(id)
      }
    } else if (f.type === 'steer/applied') {
      step = i
    } else if (f.type === 'tool/request' || f.type === 'turn/end') {
      if (ids.size) steps.set(step, { ids, outcome: f.type === 'turn/end' ? 'end' : 'tools' })
      if (f.type === 'turn/end') break
      ids = new Set()
    }
  }
  return steps
}

// A stopped or redirected wait must not let the previous assignment start a new
// foreground turn. Keep the child's report, cancel only its automatic wake.
// Bind this to the exact accepted child turn, never to a name or report text.
function heldTeamWakes(history, root, teamId) {
  const held = new Set()
  const applied = new Set(history.steering?.filter(s => s.status === 'applied' &&
    s.origin?.kind === 'human').map(s => s.steerId))
  if (!applied.size && !history.inputs.some(i => i.status === 'stopped')) return held
  const active = new Map()
  const redirected = new Map(), stopped = new Map()
  function observe(call, result) {
    if (!call) return
    if (call.name === 'run_code') {
      for (const entry of programReceipts(call, result) ?? []) observe(entry.call, entry.result)
      return
    }
    if (call.name === 'wait_agent' && ['TOOL_WAIT_INTERRUPTED', 'TEAMMATE_ABORTED'].includes(result.errorCode)) {
      const { targets } = JSON.parse(call.argumentsJson)
      if (targets !== undefined && (!Array.isArray(targets) || targets.some(t => typeof t !== 'string' || !t.trim()))) return
      const waits = result.errorCode === 'TEAMMATE_ABORTED' ? stopped : redirected
      const ids = waits.get(result.start) ?? new Set()
      for (const member of active.values()) {
        if (targets?.length && !targets.includes(member.id) && !targets.includes(member.name)) continue
        ids.add('teammate:' + makeCompletionMessageId(teamId, member.id, member.activeTurnId))
      }
      waits.set(result.start, ids)
      return
    }
    if (result.errorCode || !['subagent', 'send_message', 'list_agents', 'wait_agent'].includes(call.name)) return
    const data = JSON.parse(result.content)
    for (const member of data?.accepted ? [data.member ?? data.target] : data?.agents ?? []) {
      if (!member || member.parentId !== root || typeof member.id !== 'string') continue
      if (typeof member.activeTurnId === 'string' && member.activeTurnId) active.set(member.id, member)
      else active.delete(member.id)
    }
  }
  for (let i = 1; i <= history.headRevision; i++) {
    const f = history.entryAt(i)?.record.fact
    if (f?.type === 'turn/stopped')
      for (const id of stopped.get(f.start) ?? []) held.add(id)
    if (f?.type === 'steer/applied' && f.steerIds.some(id => applied.has(id)))
      for (const id of redirected.get(f.start) ?? []) held.add(id)
    if (f?.type !== 'tool/result') continue
    const batch = history.entryAt(f.request)?.record.fact
    if (batch?.type !== 'tool/request' || batch.start !== f.start || batch.inputId !== f.inputId) continue
    try { observe(batch.calls.find(c => c.id === f.callId), f) } catch { /* No verified association. */ }
  }
  return held
}

function presentedOutcome(row) {
  const meter = row?.inputMeter
  if (row?.status === 'completed' && meter?.attempts === 1 && !meter.unconfirmed &&
      !row.contextRetry && !row.activeContext) return meter.outcome
}

// The live queue predicate is synchronous. Keep only coordinates and the
// proven outcome of each journalled presentation, never the request body.
export function createTeamPresentationIndex() {
  const steps = new Map()
  return {
    observe(notice) {
      if (!['model/presentation', 'model/presentation-unconfirmed'].includes(notice?.type)) return
      const row = notice.type === 'model/presentation' ? notice.reading : notice
      if (!Number.isSafeInteger(row?.step)) return
      const outcome = notice.type === 'model/presentation' && !steps.has(row.step) && presentedOutcome(row)
      steps.set(row.step, outcome ? { inputId: row.inputId, start: row.start, outcome } : null)
    },
    confirms(turn, step, outcome) {
      const row = steps.get(step)
      return !!row && row.inputId === turn.inputId && row.start === turn.start && row.outcome === outcome
    },
  }
}

async function confirmedNotices(log, root, teamId, presentations, onlyTurn) {
  if (log.sessionId !== root || !teamId) return []
  const history = openTextEventHistory(log)
  const queued = history.inputs.filter(queuedCompletion)
  const pending = new Map(queued.map(input => [input.inputId, matchesNotice(root, teamId, input)]))
  if (!onlyTurn && pending.size)
    for (const id of heldTeamWakes(history, root, teamId)) pending.delete(id)
  // A notice may be admitted after its observation. Match its exact identity
  // across all settled turns, even after part of an earlier cleanup committed.
  for (const turn of history.inputs) {
    if (!pending.size) break
    if (!['completed', 'interrupted'].includes(turn.status)) continue
    if (onlyTurn && (turn.inputId !== onlyTurn.inputId || turn.start !== onlyTurn.start ||
        turn.status !== onlyTurn.status)) continue
    try {
      const steps = observationSteps(history, turn, pending)
      if (!steps.size) continue
      for (const row of await presentations.read([turn.inputId])) {
        if (row.inputId !== turn.inputId || row.start !== turn.start) continue
        const step = steps.get(row.step)
        if (!step) continue
        step.confirmed = step.confirmed === undefined && presentedOutcome(row) === step.outcome
      }
      for (const { ids, confirmed } of steps.values()) {
        if (confirmed) for (const id of ids) pending.delete(id)
      }
    } catch {
      // A missing or unverifiable reading cannot suppress this wake.
    }
  }
  if (queued.length === pending.size || !log.open) return []
  // Presentation reads can yield to a concurrent queue drain. Never hand a
  // stale cancellation target to a caller if the input has started or settled.
  const latest = openTextEventHistory(log)
  if (latest.entryAt(history.headRevision)?.anchor !== history.entryAt(history.headRevision)?.anchor) return []
  const remaining = new Set(latest.inputs.filter(queuedCompletion).map(input => input.inputId))
  return queued.filter(input => !pending.has(input.inputId) && remaining.has(input.inputId)).map(input => input.inputId)
}

export async function observedTeamNotices(log, root, teamId, turn, presentations) {
  if (turn.status !== 'interrupted') return []
  return confirmedNotices(log, root, teamId, presentations, turn).catch(() => [])
}

export async function settledTeamNoticeIds(log, root, teamId, presentations) {
  return confirmedNotices(log, root, teamId, presentations).catch(() => [])
}

export function handledTeamNotice(log, root, teamId, input, openedThrough = 0, live) {
  if (log.sessionId !== root || !teamId || !queuedCompletion(input)) return false
  try {
    const history = openTextEventHistory(log)
    if (heldTeamWakes(history, root, teamId).has(input.inputId)) return true
    if (!live) return false
    const pending = new Map([[input.inputId, matchesNotice(root, teamId, input)]])
    // Delivery may race an earlier observation and one or more newer turns.
    // Only steps presented by this actor can establish a live read.
    for (let i = history.headRevision; i > openedThrough; i--) {
      const end = history.entryAt(i)?.record.fact
      if (end?.type !== 'turn/end') continue
      for (const [step, { outcome }] of observationSteps(history, end, pending))
        if (live.confirms(end, step, outcome)) return true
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
