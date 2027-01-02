// The timeline may start in the middle of a tool batch. This is a hint to load a card,
// never evidence of ownership. The workspace separately verifies the original receipts.
const writes = new Set([
  'edit_file',
  'create_file',
  'apply_patch',
  'apply_symbol_rename',
  'edit_source_file',
  'create_source_file',
  'apply_source_patch',
  // Workspace chats edit files in place; the same turn card and live chip review those writes.
  'edit_workspace_file',
  'create_workspace_file',
])
const terminal = new Set(['turn/end', 'turn/stopped', 'turn/interrupted', 'turn/failed'])

// Extract paths only from successful host receipts, before the timeline
// shortens arguments and program details. The turn review independently
// verifies that the same paths are present in the recorded changes.
export function verifiedEditTargets(call, fact, programReceipts, visibleCalls) {
  if (!call || call.id !== fact?.callId) return
  const targets = []
  const valid = path => typeof path === 'string' && path.trim() && !/[\x00-\x1f\x7f]/.test(path)
  function single(call, result, index) {
    if (result.errorCode || result.outcomeUnknown) return
    const workspace = call.name === 'edit_workspace_file' || call.name === 'create_workspace_file'
    if (!workspace && (index || !['edit_file', 'create_file'].includes(call.name))) return
    const args = JSON.parse(call.argumentsJson)
    const receipt = JSON.parse(result.content)
    if (!valid(receipt?.path) || args?.path !== receipt.path || typeof receipt.version !== 'string' || !receipt.version) return
    if (!workspace && (!receipt.operation || !receipt.revision || !receipt.ref)) return
    targets.push({ path: receipt.path, ...(index && { index, tool: call.name }) })
  }
  try {
    if (call.name === 'run_code') {
      // A later failure, timeout or unknown sibling cannot identify which
      // edit succeeded. Require the broker's own receipt for each visible row.
      if (!visibleCalls?.length || fact.errorCode === 'PTC_RECORD_UNCONFIRMED') return
      const steps = programReceipts(call, fact)
      if (!steps) return
      for (const { index, tool, state } of visibleCalls) {
        const step = steps[index - 1]
        if (state === 'success' && step?.effect === 'write' && step.index === index && step.call.name === tool)
          single(step.call, step.result, index)
      }
    } else if (call.name === 'apply_patch' && !fact.errorCode && !fact.outcomeUnknown) {
      const args = JSON.parse(call.argumentsJson)
      const receipt = JSON.parse(fact.content)
      if (!receipt?.operation || !receipt.ref || !receipt.revision || !receipt.parent ||
          receipt.parent !== args?.revision || !Array.isArray(receipt.changes)) return
      const paths = new Set()
      for (const change of receipt.changes) {
        if (!valid(change?.path) || !['create', 'edit', 'delete', 'move'].includes(change.kind)) return
        paths.add(change.path)
        if (change.kind === 'move') {
          if (!valid(change.to)) return
          paths.add(change.to)
        }
      }
      for (const path of paths) targets.push({ path })
    } else single(call, fact)
  } catch { return }
  if (targets.length) return targets
}

function resultCall(f, lookup) {
  const request = lookup(f.request)?.record
  if (request?.revision !== f.request || request?.fact.type !== 'tool/request' ||
      request.fact.inputId !== f.inputId || request.fact.start !== f.start) return
  return request.fact.calls.find((c) => c.id === f.callId)
}

function wrote(call, f, programEdits) {
  if (call?.name === 'run_code') return programEdits?.(call, f) === true
  if (f.errorCode || !writes.has(call?.name)) return false
  if (call.name !== 'apply_symbol_rename') return true
  try {
    return JSON.parse(f.content).created !== false
  } catch {
    return false
  }
}

function acceptedAssignment(call, result) {
  if ((call.name !== 'subagent' && call.name !== 'send_message') ||
      result.errorCode || result.notStarted || result.outcomeUnknown) return false
  try {
    return JSON.parse(result.content)?.accepted === true
  } catch {
    return false
  }
}

function mayHaveAssignment(call, result, programReceipts) {
  if (call.name !== 'run_code') return acceptedAssignment(call, result)
  // Only broker receipts, never guest output. The workspace can also reconcile
  // a dispatched message whose reply was lost, using the original child turn.
  return programReceipts?.(call, result)?.some(({ call, result, effect }) =>
    acceptedAssignment(call, result) || (call.name === 'send_message' && effect === 'execute' &&
      result.outcomeUnknown && !result.notStarted && result.content === 'abandoned'))
}

// Search the original history once, including results before the visible page.
// An assignment can prompt a summary read, never a live chip or a write revision.
export function turnChangeHints(record, lookup, programEdits, programReceipts) {
  if (!lookup) return
  const { fact, revision } = record
  if (fact.type === 'tool/result') {
    if (wrote(resultCall(fact, lookup), fact, programEdits)) return { changeRevision: revision }
    return
  }
  if (!terminal.has(fact.type) || !Number.isSafeInteger(fact.start) || fact.start < 1) return
  const answered = fact.type === 'turn/end' && fact.answer?.trim()
  let teamReview = false
  for (let i = revision - 1; i > fact.start; i--) {
    const result = lookup(i)?.record?.fact
    if (result?.type !== 'tool/result' || result.start !== fact.start || result.inputId !== fact.inputId) continue
    const call = resultCall(result, lookup)
    if (!call) continue
    if (wrote(call, result, programEdits)) return { changeRevision: i }
    if (answered && !teamReview && mayHaveAssignment(call, result, programReceipts)) teamReview = true
  }
  if (teamReview) return { teamReview: true }
}

export function changeRevision(record, lookup, programEdits) {
  return turnChangeHints(record, lookup, programEdits)?.changeRevision
}

export function turnTab({ birth, start, inputId }) {
  return 'turn:' + JSON.stringify([birth, start, inputId])
}

// Never count a user's staged work as the assistant's activity. An anchor
// selects a recorded turn. The host still verifies all individual receipts.
export function lastDirectoryEdit(view) {
  if (!view?.workspaceEdits || view.proposal || !view.birth) return
  if (view.live?.changeRevision) {
    const { start, inputId, changeRevision } = view.live
    if (Number.isSafeInteger(start) && inputId) return { start, inputId, changeRevision }
  }
  const last = view.records?.findLast((row) => row.changeRevision && terminal.has(row.fact.type))
  if (last) return { start: last.fact.start, inputId: last.fact.inputId, changeRevision: last.changeRevision }
}
export function turnAnchor(key) {
  if (typeof key !== 'string' || !key.startsWith('turn:')) return
  try {
    const [birth, start, inputId] = JSON.parse(key.slice(5))
    if (
      typeof birth !== 'string' ||
      !/^[a-f0-9]{64}$/.test(birth) ||
      !Number.isSafeInteger(start) ||
      start < 1 ||
      typeof inputId !== 'string' ||
      !inputId
    )
      return
    const anchor = { birth, start, inputId }
    if (key === turnTab(anchor)) return anchor
  } catch {}
}
