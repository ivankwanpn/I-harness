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

function wrote(record, lookup, programEdits) {
  const f = record?.fact
  if (f?.type !== 'tool/result') return false
  const request = lookup(f.request)?.record.fact
  if (request?.type !== 'tool/request' || request.inputId !== f.inputId || request.start !== f.start)
    return false
  const call = request.calls.find((c) => c.id === f.callId)
  if (call?.name === 'run_code') return programEdits?.(call, f) === true
  if (f.errorCode || !writes.has(call?.name)) return false
  if (call.name !== 'apply_symbol_rename') return true
  try {
    return JSON.parse(f.content).created !== false
  } catch {
    return false
  }
}

export function changeRevision(record, lookup, programEdits) {
  if (!lookup) return
  const { fact, revision } = record
  if (wrote(record, lookup, programEdits)) return revision
  if (!terminal.has(fact.type) || !Number.isSafeInteger(fact.start) || fact.start < 1) return
  for (let i = revision - 1; i > fact.start; i--) {
    const candidate = lookup(i)?.record
    if (
      candidate?.fact.start === fact.start &&
      candidate.fact.inputId === fact.inputId &&
      wrote(candidate, lookup, programEdits)
    )
      return i
  }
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
