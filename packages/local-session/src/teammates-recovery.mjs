import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import {
  TEAMMATE_ACTOR_TERMINAL_FACTS,
  summarizeTeammateTurn,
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

/**
 * Passive recovery classification for one pure `running` child. It reads only
 * durable state, the actor binding journal and the child's committed text log
 * through a read-only handle. It never creates an actor, opens a writer,
 * executes model/tool work or appends any fact.
 *
 * Returns either:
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
      if (!input) readFailure = 'Active child input is missing from the committed text journal.'
    }
    if (input) usage = await loc.usage(log).catch(() => null)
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
    summary = summarizeTeammateTurn(input, usage, limits)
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
    usage: usage
      ? {
          knownInputTokens: usage.knownInputTokens ?? null,
          outputTokens: usage.outputTokens ?? null,
          totalTokens: usage.totalTokens ?? null,
        }
      : null,
    fact: Object.freeze({ type, memberId, turnId: member.activeTurnId, summary }),
  })
}
