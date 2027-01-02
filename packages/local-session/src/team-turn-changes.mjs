import { isUnconfirmedToolCode } from '@ih-neo/core'
import { operations } from './goal-v3-evidence.mjs'
import { assignedTurns } from './teammates-assignments.mjs'
import { recoveryFileKey } from './tool-recovery.mjs'

const version = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

// A refusal is not a write. An unresolved dispatch or an incomplete success
// receipt, however, means we cannot publish a complete set of paths.
function collectPaths(paths, history, items) {
  let program
  for (const { name, args, value, result, pending, ref, sequence } of items) {
    if (pending && name === 'run_code') return false
    if (name !== 'create_workspace_file' && name !== 'edit_workspace_file') continue
    if (pending || result.outcomeUnknown || isUnconfirmedToolCode(result.errorCode)) return false
    if (result.errorCode || result.notStarted) continue
    const path = args?.path
    if (typeof path !== 'string' || !path || path.startsWith('/') || /[\\:\0]/.test(path) ||
        path.split('/').includes('..') || args.sourceId != null || value?.sourceId != null ||
        value?.path !== path || !version(value.version)) return false
    if (name === 'create_workspace_file') {
      if (typeof args.content !== 'string') return false
    } else if (!version(args.version) || typeof args.oldText !== 'string' || !args.oldText ||
        typeof args.newText !== 'string' || args.newText === args.oldText) return false
    if (ref.index) {
      // operations authenticated the broker slots; require a write effect for
      // the exact slot, as in the direct workspace review. Ignore guest output.
      if (program?.sequence !== sequence)
        program = { sequence, calls: JSON.parse(history.entryAt(sequence).record.fact.content).calls }
      if (program.calls[ref.index - 1]?.effect !== 'write') return false
    }
    paths.add(recoveryFileKey(name, args))
  }
  return true
}

// Only disclose cardinalities. Child transcripts never become review or undo
// inputs, and an unavailable child must not invalidate the direct review.
export async function teamTurnChanges(source, history, { sessionId, birth, start, inputId }, signal) {
  try {
    const turn = history.inputs.find(input => input.start === start && input.inputId === inputId)
    if (!turn) return
    const items = operations(history, turn)
    const children = await assignedTurns(source, { sessionId, birth }, items, signal)
    signal?.throwIfAborted()
    if (!children?.length) return
    const paths = new Set()
    if (!collectPaths(paths, history, items)) return
    const direct = paths.size
    const delegated = new Set()
    for (const { history: child, turn: assigned, ...owner } of children) {
      if (!collectPaths(delegated, child, operations(child, assigned, owner))) return
    }
    if (!delegated.size) return
    for (const key of delegated) paths.add(key)
    return { total: paths.size, direct, additional: paths.size - direct }
  } catch {
    signal?.throwIfAborted()
  }
}
