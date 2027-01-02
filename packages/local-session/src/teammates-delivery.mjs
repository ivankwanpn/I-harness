import { setTimeout as waitForActivity } from 'node:timers/promises'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { isPageableToolOutput } from '@ih-neo/history-context'
import { makeCompletionMessageId } from '@ih-neo/teammates'
import { programReceipts } from './ptc-receipts.mjs'
import { programResultText } from './ptc-registry.mjs'
import { explicitStopRequested } from './operator-stop.mjs'

// A completion has a unique host ID per child turn. The same answer or file
// name from another child is insufficient evidence of delivery.
function report(value, root, teamId) {
  if (!value || typeof value !== 'object') return
  if (value.to === root && typeof value.body === 'string' && typeof value.id === 'string' &&
      ((value.kind === 'completion' && /^~tm-c-[a-f0-9]{24}$/.test(value.id)) ||
       (value.kind === 'message' && /^teammate-report-[a-f0-9]{32}$/.test(value.id))))
    return { inputId: 'teammate:' + value.id, text: value.body }
  const receipt = value.lastReceipt
  if (value.parentId === root && typeof value.id === 'string' &&
      typeof receipt?.turnId === 'string' && typeof receipt.summary === 'string')
    return { inputId: 'teammate:' + makeCompletionMessageId(teamId, value.id, receipt.turnId), text: receipt.summary }
}

function* reports(payload, root, teamId) {
  for (const rows of [payload?.messages, payload?.agents]) {
    if (!Array.isArray(rows)) continue
    for (const row of rows) {
      const item = report(row, root, teamId)
      if (item) yield item
    }
  }
}

function selected(value, match, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 32) return false
  if (match(value)) return true
  return Object.values(value).some((x) => selected(x, match, depth + 1))
}

function* readByModel(call, result, root, teamId) {
  if (!call || result.errorCode || result.outcomeUnknown) return
  const observer = (name) => name === 'wait_agent' || name === 'list_agents'
  if (observer(call.name) && !isPageableToolOutput(result.content))
    yield* reports(JSON.parse(result.content), root, teamId)
  if (call.name !== 'run_code') return
  const observations = programReceipts(call, result)?.filter(entry =>
    observer(entry.call.name) && entry.effect === 'read' && !entry.result.errorCode)
  if (!observations?.length) return
  // The host sends registry projections inline regardless of size. Only
  // reports included in the inspected value can count as delivered.
  const projected = programResultText(call, result)
  if (!projected) return
  const run = JSON.parse(projected)
  if (run.status !== 'completed' || run.partial !== false || run.recording) return
  let value = run.value
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return }
  }
  // Only a matching real observation AND its fully inspected value count.
  // An uninspected intermediate receipt stays private.
  for (const entry of observations) {
    for (const item of reports(JSON.parse(entry.result.content), root, teamId)) {
      if (selected(value, candidate => {
        const view = report(candidate, root, teamId)
        return view?.inputId === item.inputId && view.text === item.text
      })) yield item
    }
  }
}

export function isTeamCompletion(input) {
  return input.origin?.kind === 'host' && input.origin.purpose === 'teammate' &&
    /^teammate:~tm-c-[a-f0-9]{24}$/.test(input.inputId)
}

function isProgress(input) {
  return input.origin?.kind === 'host' && input.origin.purpose === 'teammate' &&
    /^teammate:teammate-report-[a-f0-9]{32}$/.test(input.inputId)
}

function queuedCompletion(input) {
  return input.status === 'queued' && isTeamCompletion(input) && !!input.text
}

// Admission order can differ from execution order after a queue resume.
export function latestLead(inputs, humanOnly = false) {
  let last
  for (const input of inputs) {
    if (input.start > (last?.start ?? 0) &&
        (humanOnly ? input.origin?.kind === 'human' : input.origin?.kind !== 'host')) last = input
  }
  return last
}

// A human turn can overtake a notification after it was bound. Keep the
// report visible, but never send the newer transcript to its old route.
export function supersededTeamNotice(input, inputs) {
  if (!inputs || input.status !== 'queued' || input.origin?.kind !== 'host' ||
      input.origin.purpose !== 'teammate' || !input.binding) return false
  const lead = latestLead(inputs)
  if (!lead || lead.binding?.fingerprint === input.binding.fingerprint) return false
  // A cold reopen can still have the intended human turn ahead in the queue.
  return !inputs.some(i => i.status === 'queued' && i.origin?.kind === 'human' &&
    lead.start < i.admitted && i.admitted < input.admitted && i.binding?.fingerprint === input.binding.fingerprint)
}

// Associate each observation with the next model step and its committed
// outcome. A crash immediately after the result leaves no such pair.
function observationSteps(history, turn, root, teamId, wanted, pending) {
  const steps = new Map()
  const mail = new Map()
  // Record the actual effect cursor that produced each subsequent tools
  // response. A steer can advance the cursor past the last complete result.
  const toolSteps = new Map()
  let step, lastResult, ids = new Map()
  for (let i = turn.start + 1; i <= history.headRevision; i++) {
    const f = history.entryAt(i).record.fact
    if (f.inputId !== turn.inputId || f.start !== turn.start) continue
    if (['turn/interrupted', 'turn/failed', 'turn/stopped'].includes(f.type)) break
    if (f.type === 'tool/result') {
      lastResult = step = i
      const request = history.entryAt(f.request)?.record.fact
      if (request?.type !== 'tool/request' || request.inputId !== turn.inputId || request.start !== turn.start) continue
      const call = request.calls.find(c => c.id === f.callId)
      if (!['wait_agent', 'list_agents', 'run_code'].includes(call?.name)) continue
      try {
        for (const item of readByModel(call, f, root, teamId)) {
          if (wanted(item)) ids.set(item.inputId, { text: item.text })
        }
      } catch { /* An invalid observation cannot consume a mailbox entry. */ }
    } else if (f.type === 'steer/admitted' && f.origin?.kind === 'host' && f.origin.purpose === 'teammate') {
      mail.set(f.steerId, { text: f.text, revision: i })
    } else if (f.type === 'steer/applied') {
      for (const inputId of f.steerIds) {
        const entry = mail.get(inputId)
        if (!entry?.text || !wanted({ inputId, text: entry.text })) continue
        const { text, revision } = entry
        // Progress is retired even when unread. Use its original admission
        // for display attribution only, never as a new wake/delivery rule.
        const queued = history.inputs?.find(q => q.inputId === inputId)
        const lead = history.inputs?.find(t => t.inputId === turn.inputId && t.start === turn.start)
        const progress = queued?.status === 'cancelled' && isProgress(queued)
        const matched = lead && queued && (isTeamCompletion(queued) || progress) && queued.admitted < revision &&
          queued.text === text && queued.binding?.fingerprint === lead.binding?.fingerprint
        if (progress && (!matched || !lead.binding)) continue
        ids.set(inputId, { text, ...(matched && { steer: { admitted: revision, toolSteps } }) })
      }
      step = i
    } else if (f.type === 'tool/request' || f.type === 'turn/end') {
      if (f.type === 'tool/request' && lastResult) toolSteps.set(step, lastResult)
      if (ids.size) steps.set(step, { ids, outcome: f.type === 'turn/end' ? 'end' : 'tools' })
      if (f.type === 'turn/end') break
      ids = new Map()
    }
  }
  // These complete observations are already part of the upcoming request.
  // Only a confirmed presentation of that request retires their queued wake.
  if (pending) for (const id of ids.keys()) pending.delete(id)
  return steps
}

// Called only at a normal model boundary. Never wait on the team dispatcher
// here: it can itself be waiting for the root's submission queue.
export function inlineTeamInputs(log, root, teamId, active, notices, live, openedThrough = 0) {
  const pending = new Map()
  if (active.origin?.kind !== 'human' && active.origin?.kind !== 'goal' &&
      !isTeamCompletion(active)) return new Set()
  for (const input of notices) {
    if (!queuedCompletion(input) && !isProgress(input)) continue
    if (live.remembered(input)) continue
    if (input.binding?.fingerprint !== active.binding?.fingerprint) continue
    pending.set(input.inputId, input.text)
  }
  if (!pending.size) return new Set()
  const history = openTextEventHistory(log)
  for (const id of heldTeamWakes(history, root, teamId)) pending.delete(id)
  const matches = item => pending.get(item.inputId) === item.text
  // A human input may have overtaken an already observed report or a
  // completed turn may have read it before the dispatcher reached us.
  for (const turn of history.inputs) {
    if (!pending.size) break
    const current = turn.inputId === active.inputId && turn.start === active.start
    if (!current && (!turn.start || turn.status === 'started' || turn.start <= openedThrough)) continue
    const observed = observationSteps(history, turn, root, teamId, matches, current ? pending : undefined)
    for (const [step, { ids, outcome }] of observed) {
      for (const [id, item] of ids) if (live.confirms(turn, step, outcome, item.steer)) pending.delete(id)
    }
  }
  return new Set(pending.keys())
}

// Display only. Resolve ownership from the same presentation evidence used
// for delivery. Reopening reads only turns which could have seen a report.
export function retiredTeamReports(history, root, teamId) {
  const held = heldTeamWakes(history, root, teamId)
  const reports = new Map()
  const pending = new Map()
  for (const input of history.inputs) {
    if (input.status !== 'cancelled' || input.origin?.kind !== 'host' || input.origin.purpose !== 'teammate') continue
    const row = { text: input.text, ...(isTeamCompletion(input) && { only: true }) }
    reports.set(input.inputId, row)
    if (!held.has(input.inputId) && (isTeamCompletion(input) || isProgress(input))) pending.set(input.inputId, input.text)
  }
  const retiredAt = new Map()
  for (let i = history.headRevision; i > 0 && retiredAt.size < pending.size; i--) {
    const fact = history.entryAt(i).record.fact
    if (fact.type === 'input/cancelled' && pending.has(fact.inputId)) retiredAt.set(fact.inputId, i)
  }
  const candidates = []
  const last = retiredAt.values().next().value
  for (const turn of history.inputs) {
    if (!(turn.start < last) || turn.status === 'started') continue
    const seen = observationSteps(history, turn, root, teamId, item => pending.get(item.inputId) === item.text)
    for (const [step, { ids, outcome }] of seen) for (const [id, item] of ids) {
      if (step < retiredAt.get(id)) candidates.push({ id, turn, step, outcome, steer: item.steer })
    }
  }
  function resolve(index) {
    for (const { id, turn, step, outcome, steer } of candidates.sort((a, b) => a.step - b.step)) {
      if (!pending.has(id) || !index?.confirms(turn, step, outcome, steer)) continue
      pending.delete(id)
      if (turn.status === 'completed') reports.set(id, { text: reports.get(id).text, parent: turn.inputId })
    }
    return reports
  }
  return {
    resolve,
    async read(store) {
      if (!candidates.length) return reports
      const index = createTeamPresentationIndex()
      const rows = await store.read(candidates.map(c => c.turn.inputId)).catch(() => [])
      for (const reading of rows) index.observe({ type: 'model/presentation', reading })
      return resolve(index)
    },
  }
}

// Bind to the exact accepted child turn, never to a name or report text.
export function teamAssignmentStart(snapshot, entryAt, root, teamId, inputId) {
  if (!inputId.startsWith('teammate:~tm-c-')) return
  const assignments = new Map()
  heldTeamWakes({ ...snapshot, headRevision: snapshot.revision, entryAt }, root, teamId, assignments)
  for (const [start, ids] of assignments) if (ids.has(inputId)) return start
}

// A stopped or redirected wait must not start a new foreground turn.
function heldTeamWakes(history, root, teamId, tracked) {
  const held = new Set()
  const applied = new Map(history.steering?.filter(s => s.status === 'applied' &&
    s.origin?.kind === 'human').map(s => [s.steerId, s]))
  if (!tracked && !applied.size && !history.inputs.some(i => i.status === 'stopped')) return held
  const active = new Map()
  const redirected = new Map(), stopped = new Map(), assignments = tracked ?? new Map()
  function observe(call, result, revision) {
    if (!call) return
    if (call.name === 'run_code') {
      for (const entry of programReceipts(call, result) ?? []) observe(entry.call, entry.result, revision)
      return
    }
    if (call.name === 'wait_agent' && ['TOOL_WAIT_INTERRUPTED', 'TEAMMATE_ABORTED'].includes(result.errorCode)) {
      // A cancelled steer followed by a different request must not retire
      // this notification. Match the direction that actually broke the wait.
      if (result.errorCode === 'TOOL_WAIT_INTERRUPTED' && ![...applied.values()].some(s =>
        s.start === result.start && s.admitted < revision && revision < s.resolved)) return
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
      // A follow-up has its own input ID, even when its recipient is busy.
      const turnId = call.name === 'send_message' ? data.messageId : member.activeTurnId
      if (data.accepted && typeof turnId === 'string' && turnId) {
        const ids = assignments.get(result.start) ?? new Set()
        ids.add('teammate:' + makeCompletionMessageId(teamId, member.id, turnId))
        assignments.set(result.start, ids)
      }
    }
  }
  for (let i = 1; i <= history.headRevision; i++) {
    const f = history.entryAt(i)?.record.fact
    if (f?.type === 'turn/stopped')
      for (const id of stopped.get(f.start) ?? assignments.get(f.start) ?? []) held.add(id)
    if (f?.type === 'steer/applied') {
      const directions = f.steerIds.map(id => applied.get(id)).filter(Boolean)
      if (directions.length) {
        const targets = redirected.get(f.start) ??
          (directions.some(s => explicitStopRequested(s.text)) ? assignments.get(f.start) : undefined)
        for (const id of targets ?? []) held.add(id)
        redirected.delete(f.start)
      }
    }
    if (f?.type !== 'tool/result') continue
    const batch = history.entryAt(f.request)?.record.fact
    if (batch?.type !== 'tool/request' || batch.start !== f.start || batch.inputId !== f.inputId) continue
    try { observe(batch.calls.find(c => c.id === f.callId), f, i) } catch { /* No verified association. */ }
  }
  return held
}

function presentation(row) {
  const meter = row?.inputMeter
  if (row?.status !== 'completed' || meter?.attempts !== 1 || meter.unconfirmed || row.contextRetry ||
      !['tools', 'end'].includes(meter.outcome)) return null
  const { inputId, start, activeContext: view } = row
  const proof = { inputId, start, outcome: meter.outcome }
  if (view === undefined) return proof
  // A carried detached view is not a fresh reduction. Never infer visibility
  // from coverage alone: the complete prefix through view.step was projected.
  if (view?.mode !== 'detached' || view.contextRetry ||
      !['estimated-input', 'request-bytes'].includes(view.reason) ||
      !Number.isSafeInteger(view.epoch) || view.epoch < 1 || !Number.isSafeInteger(view.step) ||
      !Number.isSafeInteger(view.throughRevision) || !(start < view.throughRevision &&
        view.throughRevision <= view.step && view.step <= row.step)) return null
  return { ...proof, cut: view.step, through: view.throughRevision, epoch: view.epoch, reason: view.reason }
}

// The live queue predicate is synchronous. Keep only coordinates and the
// proven outcome of each journalled presentation, never the request body.
export function createTeamPresentationIndex() {
  const steps = new Map()
  // A late delivery can be checked before admission, then inspected more
  // than once by the queue. Keep the exact match for this execution only.
  const arrivals = new Map()
  let held = new Set()
  return {
    open(verified, stopped) {
      for (const [id, text] of verified) arrivals.set(id, text)
      held = stopped
    },
    remembered(input) {
      return held.has(input.inputId) || arrivals.get(input.inputId) === input.text
    },
    observe(notice) {
      if (!['model/presentation', 'model/presentation-unconfirmed'].includes(notice?.type)) return
      const row = notice.type === 'model/presentation' ? notice.reading : notice
      if (!Number.isSafeInteger(row?.step)) return
      // Duplicates and unconfirmed readings invalidate their own coordinate.
      steps.set(row.step, notice.type === 'model/presentation' && !steps.has(row.step) ? presentation(row) : null)
    },
    confirms(turn, step, outcome, steer) {
      const row = steps.get(step)
      if (!row || row.inputId !== turn.inputId || row.start !== turn.start || row.outcome !== outcome) return false
      if (row.cut === undefined) return true
      // Only a matching host steer appended *after* an independently confirmed
      // cut is intact in the next request. A roster or wait result sharing the
      // step is not a steer. Never mark the whole step as delivered.
      if (!steer || !(row.cut < steer.admitted && steer.admitted < step) ||
          steer.toolSteps.get(row.cut) !== row.through) return false
      const cut = steps.get(row.cut)
      return cut?.inputId === row.inputId && cut.start === row.start && cut.outcome === 'tools' &&
        cut.cut === row.cut && cut.epoch === row.epoch && cut.through === row.through && cut.reason === row.reason
    },
  }
}

async function confirmedNotices(log, root, teamId, presentations, onlyTurn, live) {
  if (log.sessionId !== root || !teamId) return []
  const history = openTextEventHistory(log)
  const candidate = input => queuedCompletion(input) ||
    (!onlyTurn && input.status === 'queued' && (isProgress(input) || supersededTeamNotice(input, history.inputs)))
  const queued = history.inputs.filter(candidate)
  // Progress alone must never start a model on reopen.
  const pending = new Map(queued.filter(queuedCompletion).map(input => [input.inputId, input.text]))
  // While the writer is opening, also capture fully delivered reports whose
  // host notifications have not arrived yet. No history snapshot escapes.
  const admitted = live && new Set(history.inputs.map(input => input.inputId))
  const held = !onlyTurn && (pending.size || live) ? heldTeamWakes(history, root, teamId) : new Set()
  if (!onlyTurn) for (const input of queued) if (supersededTeamNotice(input, history.inputs)) held.add(input.inputId)
  for (const id of held) pending.delete(id)
  const late = new Map()
  const wanted = item => pending.get(item.inputId) === item.text || (live && !admitted.has(item.inputId))
  for (const turn of history.inputs) {
    if (!pending.size && !live) break
    if (!['completed', 'interrupted', 'failed', 'stopped'].includes(turn.status)) continue
    if (onlyTurn && (turn.inputId !== onlyTurn.inputId || turn.start !== onlyTurn.start ||
        turn.status !== onlyTurn.status)) continue
    try {
      const steps = observationSteps(history, turn, root, teamId, wanted)
      if (!steps.size) continue
      const index = createTeamPresentationIndex()
      // As in live delivery, conflicting coordinates invalidate the step.
      // Check its owner in confirms(), not before detecting duplicates.
      for (const reading of await presentations.read([turn.inputId]))
        index.observe({ type: 'model/presentation', reading })
      for (const [step, { ids, outcome }] of steps) {
        for (const [id, { text, steer }] of ids) {
          if (!index.confirms(turn, step, outcome, steer)) continue
          if (live && !admitted.has(id)) late.set(id, text)
          else pending.delete(id)
        }
      }
    } catch {
      // A missing or unverifiable reading cannot suppress this wake.
    }
  }
  if (!log.open) return []
  // Presentation reads can yield to an admission or queue drain. Rebuild
  // the validated state only if the writer actually advanced.
  let latest = history
  if (late.size || queued.length !== pending.size) {
    const rows = log.records()
    if (rows.length !== history.headRevision + 1 ||
        history.entryAt(history.headRevision)?.anchor !== history.headRevision + '.' + rows.at(-1)?.digest) {
      latest = openTextEventHistory(log)
      if (latest.entryAt(history.headRevision)?.anchor !== history.entryAt(history.headRevision)?.anchor) return []
    }
  }
  if (live) {
    for (const { inputId } of latest.inputs) {
      late.delete(inputId)
      held.delete(inputId)
    }
    live.open(late, held)
  }
  if (queued.length === pending.size) return []
  const remaining = new Set(latest.inputs.filter(candidate).map(input => input.inputId))
  return queued.filter(input => !pending.has(input.inputId) && remaining.has(input.inputId)).map(input => input.inputId)
}

export async function observedTeamNotices(log, root, teamId, turn, presentations) {
  if (turn.status !== 'interrupted') return []
  return confirmedNotices(log, root, teamId, presentations, turn).catch(() => [])
}

export async function settledTeamNoticeIds(log, root, teamId, presentations, live) {
  return confirmedNotices(log, root, teamId, presentations, undefined, live).catch(() => [])
}

export function handledTeamNotice(log, root, teamId, input, openedThrough = 0, live, eventsAfter) {
  if (input.status === 'queued' && isProgress(input)) return true
  if (log.sessionId !== root || !teamId || !queuedCompletion(input)) return false
  try {
    // The active session has already validated the opening prefix and its
    // appends. A fresh stop/redirect can reference a pre-existing assignment.
    const tail = eventsAfter?.(openedThrough)
    if (input.admitted > openedThrough) {
      if (tail) {
        const entry = tail[input.admitted - openedThrough - 1]
        if (entry?.revision !== input.admitted || entry.fact.type !== 'input/admitted' ||
            !isTeamCompletion(entry.fact) || entry.fact.inputId !== input.inputId || entry.fact.text !== input.text) return false
      }
      if (live?.remembered?.(input)) return true
    }
    let history
    if (tail && !tail.some(({ fact }) => fact.type === 'turn/stopped' || fact.type === 'steer/applied')) {
      history = {
        headRevision: openedThrough + tail.length,
        entryAt(i) {
          const record = tail[i - openedThrough - 1]
          if (record?.revision === i) return { record }
        },
      }
    } else {
      history = openTextEventHistory(log)
      if (heldTeamWakes(history, root, teamId).has(input.inputId)) return true
    }
    if (!live) return false
    const matches = item => item.inputId === input.inputId && item.text === input.text
    // Delivery may race an earlier observation and one or more newer turns.
    // Only steps presented by this actor can establish a live read.
    for (let i = history.headRevision; i > openedThrough; i--) {
      const end = history.entryAt(i)?.record.fact
      if (!['turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted'].includes(end?.type)) continue
      const start = history.entryAt(end.start)?.record.fact
      if (start?.type !== 'turn/start' || start.inputId !== end.inputId) continue
      for (const [step, { outcome, ids }] of observationSteps(history, end, root, teamId, matches))
        if (live.confirms(end, step, outcome, ids.get(input.inputId)?.steer)) return true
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
