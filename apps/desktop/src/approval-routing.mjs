import { permitted } from './window-approvals.mjs'

const localProgress = new Set(['todo_write', 'update_todos', 'team_task_create', 'team_task_update'])
const externalReads = new Set(['web_search', 'web_fetch', 'read_official_docs'])

// A reviewer handles exceptions. Do not send routine activity or the body
// of a brokered program to a second model. Each nested call re-enters here.
export function alreadyApproved(call, effect, source, original) {
  if (source.confirmEachCall || source.service || source.reevaluated) return false
  if (effect !== 'read' && !(effect === 'write' && localProgress.has(call.name))) return false
  if (externalReads.has(call.name)) return false
  try {
    return permitted(call.name, effect, JSON.parse(call.argumentsJson), source, original)
  } catch {
    return false
  }
}

// Only the conversation owner can supply instructions. Host notifications,
// tool output, assistant text and an automatic round prompt confer no rights.
// Keep later constraints intact. The reviewer declines oversized packets.
export function reviewInstructions(snapshot, ctx, authority) {
  const current = snapshot.inputs.find(i => i.inputId === ctx.inputId && i.start === ctx.start)
  if (!current || current.status !== 'started') return []
  const goal = current.origin?.kind === 'goal' && authority?.goalV3
  const owner = goal
    ? snapshot.inputs.find(i => i.inputId === authority.humanInputId)
    : current
  const direct = owner?.origin?.kind === 'human'
  const objective = goal && !owner && authority.humanObjective
  if (!direct && !objective) return []
  const first = direct ? owner.admitted : snapshot.inputs.find(i =>
    i.origin?.kind === 'goal' && i.origin.goalId === current.origin.goalId)?.admitted
  if (!Number.isSafeInteger(first)) return []
  const messages = [...snapshot.inputs, ...(snapshot.steering ?? [])]
    .filter(i => i.origin?.kind === 'human' && i.admitted >= first &&
      (i.status === 'applied' || (i.start && i.start <= current.start && i.status !== 'queued')))
    .sort((a,b) => a.admitted - b.admitted)
    .map(i => ({ origin: { kind: 'human' }, text: i.text }))
  if (objective) messages.unshift({ origin: { kind: 'human' }, text: objective })
  return messages
}

// Never acquire a broader grant by replaying an old goal. A live, explicit
// policy change can narrow its next round without changing its model route.
export function nextGoalPolicy(original, current) {
  if (!current || current === original) return original
  if (current === 'full-access') return original
  if (current === 'ask-all') return current
  if (original === 'ask-all') return original
  if (original === 'scoped' && current === 'delegate') return 'ask-changes'
  return current
}
