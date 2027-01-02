import { isUnconfirmedToolCode } from '@ih-neo/core'
import { teammateChildSessionId } from './teammates-actor-host.mjs'
import { recordedMessageId } from './teammates-tools.mjs'

const present = value => typeof value === 'string' && value.trim().length > 0
const terminal = new Set(['completed', 'failed', 'stopped', 'interrupted'])

// A roster can arrive after the assignment and show only the latest receipt.
// Use it to identify the target, never to choose a follow-up turn. A reused
// name, an id/name collision or a contradictory owner cannot be disambiguated.
function roster(root, items) {
  const received = new Map()
  const targets = new Map()
  const names = new Map()
  for (const { name, result, value, ref } of items) {
    if ((name !== 'wait_agent' && name !== 'list_agents') || ref.memberId || result.errorCode ||
        result.outcomeUnknown || result.notStarted || !Array.isArray(value?.agents)) continue
    for (const agent of value.agents) {
      const id = agent?.parentId === root.sessionId && !agent.isRoot && agent.id !== root.sessionId && present(agent.id)
        ? agent.id : null
      for (const key of [agent?.id, agent?.name]) {
        if (present(key)) targets.set(key, targets.has(key) && targets.get(key) !== id ? null : id)
      }
      if (!id) continue
      if (present(agent.name)) {
        if (names.has(id) && names.get(id) !== agent.name) targets.set(id, null)
        names.set(id, agent.name)
      }
      if (!agent.lastReceipt?.turnId) continue
      if (!received.has(id)) received.set(id, new Set())
      received.get(id).add(agent.lastReceipt.turnId)
    }
  }
  return { received, resolve(target) {
    const id = targets.get(target)
    if (id && targets.get(id) === id) return id
  } }
}

// Read only transcripts in this parent generation. A lost reply does not
// authorize a retry, synthesize an acceptance or change any original receipt.
export async function assignedTurns(source, root, items, signal) {
  const { received, resolve } = roster(root, items)
  const assignments = []
  for (const { name, value, args, result, ref, pending, abandonedMessage, conflictingDispatch } of items) {
    if ((name !== 'subagent' && name !== 'send_message') || ref.memberId) continue
    if (pending || conflictingDispatch) return
    let memberId, turnId
    if (result.outcomeUnknown || isUnconfirmedToolCode(result.errorCode)) {
      // Only a host-recorded dispatch can be reconciled. The projected callId
      // is the nested ptc:<runId>:<callId>, not the outer model tool call.
      if (name !== 'send_message' || !abandonedMessage || result.notStarted) return
      memberId = resolve(args?.target)
      turnId = recordedMessageId({ ...result, sessionId: root.sessionId })
      if (!memberId || !turnId) return
    } else {
      if (result.errorCode || result.notStarted || value?.accepted !== true) continue
      const member = name === 'subagent' ? value.member : value.target
      if (member?.parentId !== root.sessionId || !present(member.id)) continue
      memberId = member.id
      turnId = name === 'subagent' ? null : value.messageId
      if (name === 'send_message' && !present(turnId)) return
    }
    const message = name === 'subagent' ? args?.prompt : args?.message
    if (!present(message) || !present(ref.anchor)) return
    assignments.push({ memberId, turnId, message, assignment: ref.anchor, assignmentIndex: ref.index })
  }

  const snapshots = new Map()
  const rows = []
  for (const { memberId, turnId, message, assignment, assignmentIndex } of assignments) {
    if (!present(root.sessionId) || !present(root.birth)) return
    const id = teammateChildSessionId(root, memberId)
    if (!snapshots.has(id)) {
      try {
        const child = await source.activityGeneration(id, signal)
        if (!child || (child.sessionId !== undefined && child.sessionId !== id) || !source.isTeammateTranscript(id, child)) return
        const history = child.history()
        const inputs = new Map(history.inputs.map(turn => [turn.inputId, turn]))
        if (inputs.size !== history.inputs.length) return
        snapshots.set(id, { history, inputs })
      } catch {
        signal?.throwIfAborted()
        return
      }
    }
    const { history, inputs } = snapshots.get(id)
    const turn = turnId === null ? history.inputs[0] : inputs.get(turnId)
    if (turn?.origin?.kind !== 'host' || turn.origin.purpose !== 'teammate' || turn.text !== message ||
        !present(turn.inputId) || !Number.isSafeInteger(turn.start) || turn.start < 1 || !terminal.has(turn.status)) return
    // An observed receipt must agree with the initial turn or an independently
    // linked follow-up. No observation is required for an offline completion.
    if (turnId === null && received.has(memberId) && !received.get(memberId).has(turn.inputId) &&
        !assignments.some(a => a.memberId === memberId && received.get(memberId).has(a.turnId))) return
    rows.push({ memberId, turnId: turn.inputId, assignment, assignmentIndex, history, turn })
  }
  return rows
}
