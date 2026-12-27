import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { completionUsage } from './teammate-usage.mjs'
import { localFailure } from './resource.mjs'
import { finishObservedIntent } from './teammates-ledger.mjs'
import {
  TEAMMATE_ACTOR_TERMINAL_FACTS,
  summarizeTeammateTurn,
  teammateTurnVerification,
} from './teammates-actor-host.mjs'

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function effectTargetsMember(effect, memberId) {
  if (!isRecord(effect)) return false
  switch (effect.type) {
    case 'launch-member':
    case 'start-turn':
      return effect.memberId === memberId
    case 'deliver-message':
      return effect.toMemberId === memberId
    case 'interrupt-turn':
      return effect.targetMemberId === memberId
    default:
      return false
  }
}

function freezeDecision(value) {
  return Object.freeze(value)
}

function matchesDelivery(input, message, memberId) {
  return message?.to === memberId && message.status === 'acknowledged' &&
    message.id === input.inputId && message.delivery?.inputId === input.inputId &&
    input.origin?.kind === 'host' && input.origin.purpose === 'teammate' && input.text === message.body
}

// A child's own queue may finish an input before the supervisor persists the
// matching turn-started fact. Resolve that boundary before opening any actor.
export async function recoverChildStarts({ supervisor, ledger, workspace, actorHost }) {
  let inspected = await supervisor.inspect()
  const quarantined = new Set()
  const verifiedQueues = new Map()
  for (const member of inspected.state.members) {
    if (!member.parentId || member.recovery || !['idle', 'offline'].includes(member.status)) continue
    const entry = inspected.dispatches.find(({ effect, dispatchId }) =>
      effect.type === 'start-turn' && effect.memberId === member.id && effect.wakeId === member.wakeId &&
      effect.sessionId === member.sessionId && inspected.unresolved.includes(dispatchId))
    let turnId = entry?.receipt?.turnId
    if (!turnId) {
      const finished = new Set(inspected.state.receipts.filter(r => r.memberId === member.id).map(r => r.turnId))
      const queue = inspected.state.messages.filter(m => m.to === member.id && m.status === 'acknowledged' &&
        m.delivery && (m.delivery.separateTurn || (m.delivery.turnId === null && m.delivery.inputId === m.id)) &&
        !finished.has(m.delivery.inputId))
      const [message] = queue
      if (!message) continue
      // An intent is not a start receipt. Only the exact committed terminal
      // input can confirm an interrupted dispatch without reissuing it.
      const canInspect = member.wakeId && message.delivery.separateTurn &&
        (!entry || (entry.status === 'intent' && entry.effect.pendingMessageIds[0] === message.id))
      const proof = canInspect && await classifyRunningChild({
        member: { ...member, activeTurnId: message.id },
        state: inspected.state,
        dispatches: inspected.dispatches.filter(d => d.dispatchId !== entry?.dispatchId),
        unresolved: inspected.unresolved,
        workspace, actorHost, limits: inspected.config.limits, coldQueue: entry ? undefined : queue,
      })
      if (proof?.kind === 'queued') {
        verifiedQueues.set(member.id, queue)
        continue
      }
      if (proof?.kind === 'terminal') {
        turnId = message.id
        if (entry) {
          const saved = await finishObservedIntent(ledger, entry, { kind: 'result', receipt: { turnId } })
          if (!saved) throw localFailure('TEAMMATE_RECOVERY_CONFLICT', '恢復時隊友的派送紀錄已變更。')
        }
      }
    }
    const fact = turnId
      ? { type: 'turn-started', memberId: member.id, turnId }
      : { type: 'recover-quarantine', memberId: member.id, code: 'dispatch-ambiguous' }
    const result = await supervisor.report({ ...fact, expectedRevision: inspected.revision }, { pump: false })
    if (result.status === 'rejected')
      throw localFailure('TEAMMATE_RECOVERY_CONFLICT', '無法核對隊友待恢復的回合。')
    if (!turnId) quarantined.add(member.id)
    inspected = await supervisor.inspect()
  }
  return { inspected, quarantined, verifiedQueues }
}

/**
 * Passive recovery classification for one running or queued child. It reads only
 * durable state, the actor binding journal and the child's committed text log
 * through a read-only handle. It never creates an actor, opens a writer,
 * executes model/tool work or appends any fact.
 *
 * Returns either:
 * - {kind:'queued', memberId} for a fully verified unstarted queue;
 * - {kind:'terminal', fact:{type,memberId,turnId,summary}, ...} when the active
 *   child input has a committed terminal status and there is no pending inbound
 *   mail residue or unresolved dispatch for the member; or
 * - {kind:'quarantine', memberId, code, reason} in every other uncertain case.
 */
export async function classifyRunningChild({
  member,
  state,
  dispatches,
  unresolved,
  workspace,
  actorHost,
  limits,
  coldQueue,
}) {
  const memberId = member.id
  const ambiguousDispatches = dispatches.filter(
    (entry) =>
      effectTargetsMember(entry.effect, memberId) &&
      (entry.status === 'intent' ||
        entry.status === 'ambiguous' ||
        (Array.isArray(unresolved) && unresolved.includes(entry.dispatchId))),
  )
  const pendingResidue = state.messages.some(
    (message) => message.to === memberId && message.status === 'pending',
  )
  const uncertainCode = (extraAmbiguous) =>
    extraAmbiguous || ambiguousDispatches.length > 0 || pendingResidue
      ? 'dispatch-ambiguous'
      : 'orphan-running'
  const quarantine = (code, reason) =>
    freezeDecision({ kind: 'quarantine', memberId, code, reason })

  if (pendingResidue && ambiguousDispatches.length === 0) {
    // A terminal turn with queued inbound mail would auto-wake a fresh paid turn
    // the moment the terminal fact is reported. Quarantine instead of waking.
    return quarantine('dispatch-ambiguous', 'Pending inbound mail residue cannot be resumed automatically.')
  }

  const bindingResult = await actorHost.readBinding(member)
  if (bindingResult.status !== 'valid') {
    return quarantine(
      uncertainCode(true),
      `Actor binding is ${bindingResult.status}${bindingResult.reason ? `: ${bindingResult.reason}` : '.'}`,
    )
  }
  const binding = bindingResult.binding
  if (member.sessionId !== binding.childSessionId) {
    return quarantine('dispatch-ambiguous', 'Pure member session binding does not match the durable actor binding.')
  }
  if (typeof member.activeTurnId !== 'string' || member.activeTurnId.length === 0) {
    return quarantine('orphan-running', 'Running member has no recorded active turn id.')
  }

  let loc
  let log
  let input
  let usage = null
  let verification
  let readFailure
  try {
    loc = workspace.location(binding.childSessionId, { workspaceEdits: binding.canEdit === true })
    log = await loc.read(true)
    if (!log) {
      readFailure = 'Child session commit log is missing.'
    } else {
      // Verifies the entire committed prefix through the core state machine.
      const history = openTextEventHistory(log)
      input = history.inputs.find((item) => item.inputId === member.activeTurnId)
      const message = state.messages.find(m => m.id === member.activeTurnId)
      if (!input) readFailure = 'Active child input is missing from the committed text journal.'
      else if (!matchesDelivery(input, message, memberId))
        readFailure = 'Committed child input does not match the queued assignment.'
      else if (coldQueue && input.status === 'queued') {
        // Opening core can drain every queued input before the next ledger
        // wake. Validate the entire ordered queue before allowing that open.
        const live = history.inputs.filter(i => i.status === 'started' || i.status === 'queued')
        if (live.length !== coldQueue.length || live.some((item, i) => item.status !== 'queued' ||
            !coldQueue[i].delivery?.separateTurn || !matchesDelivery(item, coldQueue[i], memberId)))
          readFailure = 'The committed queue does not match the independent assignments.'
      }
      else verification = teammateTurnVerification(member.role, history, input.inputId, input.start)
    }
    if (input) usage = await loc.turnUsage(log, input.inputId, input.start).catch(() => null)
  } catch (cause) {
    readFailure = `Child session log or actor binding could not be inspected safely (${typeof cause?.code === 'string' ? cause.code : 'read-error'}).`
  } finally {
    if (log) await log.close().catch(() => {})
  }

  if (ambiguousDispatches.length > 0) {
    return quarantine('dispatch-ambiguous', 'Supervisor dispatch journal has an unconfirmed or ambiguous attempt for this member.')
  }
  if (readFailure) return quarantine('dispatch-ambiguous', readFailure)
  if (input.status === 'queued') {
    if (coldQueue) return freezeDecision({ kind: 'queued', memberId })
    return quarantine('dispatch-ambiguous', 'Active child input is still queued; turn start is unconfirmed.')
  }
  if (input.status === 'started') {
    return quarantine('orphan-running', 'Active child input is still marked started without a committed terminal fact.')
  }
  const type = TEAMMATE_ACTOR_TERMINAL_FACTS[input.status]
  if (!type) {
    return quarantine('orphan-running', `Active child input has unsupported status ${String(input.status)}.`)
  }

  let summary
  try {
    summary = summarizeTeammateTurn(input, usage, limits, verification)
  } catch {
    return quarantine('orphan-running', 'Committed terminal child input could not be summarized safely.')
  }
  return freezeDecision({
    kind: 'terminal',
    memberId,
    name: member.name,
    role: member.role,
    turnId: member.activeTurnId,
    childStatus: input.status,
    usage: usage ? completionUsage(usage) : null,
    fact: Object.freeze({ type, memberId, turnId: member.activeTurnId, summary }),
  })
}
