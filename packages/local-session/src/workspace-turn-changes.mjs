import { createHash } from 'node:crypto'
import { scheduler } from 'node:timers/promises'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { localFailure } from './resource.mjs'

// Turn changes for workspace chats. Workspace edits change files in place and
// leave no Git proposal, so the review is derived from the committed tool
// receipts of the turn: the exact replaced text of `edit_workspace_file` and
// the content of `create_workspace_file`. Nothing is read from the disk here.
const invalid = () => localFailure('INVALID_TURN_REVIEW_REQUEST', '請重新選取這個回合。')
const unconfirmed = () => localFailure('TURN_REVIEW_UNCONFIRMED', '無法核對這個回合的檔案變更。')
const changed = () => localFailure('REVIEW_CHANGED', '請重新整理此回合的檢閱清單。')
const terminal = new Set(['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'])
const workspaceWrites = new Set(['create_workspace_file', 'edit_workspace_file'])
// Above this many line pairs the shortest edit script is not attempted; the
// replacement is shown as one removed block followed by one added block.
const lineBudget = 4_000_000

/** Lines of a text block. A single trailing line break does not add an empty line. */
function textLines(text) {
  if (text === '') return []
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return body.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

function backtrack(trace, before, after, offset, distance) {
  const edits = []
  let x = before.length,
    y = after.length
  for (let step = distance; step > 0; step--) {
    const v = trace[step]
    const k = x - y
    const prevK =
      k === -step || (k !== step && v[offset + k - 1] < v[offset + k + 1]) ? k + 1 : k - 1
    const prevX = v[offset + prevK]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      edits.push({ kind: 'same', text: before[x - 1] })
      x--
      y--
    }
    if (x > prevX) {
      edits.push({ kind: 'removed', text: before[x - 1] })
      x--
    } else {
      edits.push({ kind: 'added', text: after[y - 1] })
      y--
    }
  }
  while (x > 0 && y > 0) {
    edits.push({ kind: 'same', text: before[x - 1] })
    x--
    y--
  }
  while (x > 0) {
    edits.push({ kind: 'removed', text: before[x - 1] })
    x--
  }
  while (y > 0) {
    edits.push({ kind: 'added', text: after[y - 1] })
    y--
  }
  return edits.reverse()
}

/** Myers shortest edit script for two line arrays. */
function middleEdits(before, after) {
  const n = before.length,
    m = after.length
  if (n === 0) return after.map((text) => ({ kind: 'added', text }))
  if (m === 0) return before.map((text) => ({ kind: 'removed', text }))
  if (n * m > lineBudget)
    return [
      ...before.map((text) => ({ kind: 'removed', text })),
      ...after.map((text) => ({ kind: 'added', text })),
    ]
  const max = n + m,
    offset = max
  const v = new Int32Array(2 * max + 1)
  const trace = []
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) x = v[offset + k + 1]
      else x = v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && before[x] === after[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) return backtrack(trace, before, after, offset, d)
    }
  }
  return []
}

/** Line edit script after trimming the shared prefix and suffix. */
function lineEdits(before, after) {
  let head = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head++
  let endBefore = before.length,
    endAfter = after.length
  while (endBefore > head && endAfter > head && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--
    endAfter--
  }
  const edits = []
  for (let i = 0; i < head; i++) edits.push({ kind: 'same', text: before[i] })
  edits.push(...middleEdits(before.slice(head, endBefore), after.slice(head, endAfter)))
  for (let i = endBefore; i < before.length; i++) edits.push({ kind: 'same', text: before[i] })
  return edits
}

function readWorkspaceStep(call, result) {
  let args, receipt
  try {
    args = JSON.parse(call.argumentsJson)
    receipt = JSON.parse(result.content)
  } catch {
    throw unconfirmed()
  }
  if (!args || typeof args.path !== 'string' || !args.path) throw unconfirmed()
  if (!receipt || typeof receipt !== 'object' || receipt.path !== args.path) throw unconfirmed()
  if (call.name === 'create_workspace_file') {
    if (typeof args.content !== 'string') throw unconfirmed()
    return { kind: 'create', path: args.path, content: args.content }
  }
  if (typeof args.oldText !== 'string' || !args.oldText || typeof args.newText !== 'string')
    throw unconfirmed()
  return {
    kind: 'edit',
    path: args.path,
    oldText: args.oldText,
    newText: args.newText,
    // Receipts written by this build record the 1-based line of the match in
    // the file as read. Older receipts fall back to a block-relative hunk.
    ...(Number.isSafeInteger(receipt.line) && receipt.line >= 1 ? { line: receipt.line } : {}),
  }
}

function stepDiff(step) {
  const before = step.kind === 'create' ? [] : textLines(step.oldText),
    after = step.kind === 'create' ? textLines(step.content) : textLines(step.newText)
  const edits =
    step.kind === 'create'
      ? after.map((text) => ({ kind: 'added', text }))
      : lineEdits(before, after)
  let insertions = 0,
    deletions = 0
  const lines = []
  for (const edit of edits) {
    if (edit.kind === 'added') {
      insertions++
      lines.push({ kind: 'add', text: edit.text })
    } else if (edit.kind === 'removed') {
      deletions++
      lines.push({ kind: 'delete', text: edit.text })
    } else lines.push({ kind: 'context', text: edit.text })
  }
  const start = step.kind === 'create' ? 0 : (step.line ?? 1)
  return {
    oldStart: start,
    oldLines: before.length,
    newStart: step.kind === 'create' ? 1 : start,
    newLines: after.length,
    lines,
    insertions,
    deletions,
  }
}

const hunkSign = { add: '+', delete: '-', context: ' ' }
function stepHunk(step) {
  const hunk = stepDiff(step)
  return {
    insertions: hunk.insertions,
    deletions: hunk.deletions,
    lines: [
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      ...hunk.lines.map(({ kind, text }) => hunkSign[kind] + text),
    ],
  }
}

const displayLines = 2000,
  displayBytes = 200_000,
  displayLine = 2000

/**
 * File diff for one workspace edit, shaped for the tool row's inline preview.
 * `read_file` and result receipts remain the only evidence; nothing is read from disk.
 * @param name - tool name from the admitted request.
 * @param argumentsJson - the admitted tool arguments.
 * @param resultContent - the committed tool result content.
 * @returns the change, or undefined when the call is not a successful workspace edit.
 */
export function workspaceFileChange(name, argumentsJson, resultContent) {
  if (name !== 'create_workspace_file' && name !== 'edit_workspace_file') return undefined
  let step
  try {
    step = readWorkspaceStep({ name, argumentsJson }, { content: resultContent })
  } catch {
    return undefined
  }
  const hunk = stepDiff(step)
  let bytes = 0,
    truncated = false
  const lines = []
  for (const [index, raw] of hunk.lines.entries()) {
    if (index >= displayLines || bytes > displayBytes) {
      truncated = true
      break
    }
    const text = raw.text.length > displayLine ? raw.text.slice(0, displayLine) + '…' : raw.text
    if (text !== raw.text) truncated = true
    bytes += text.length
    lines.push({ kind: raw.kind, text })
    if (bytes > displayBytes) truncated = true
  }
  return {
    path: step.path,
    status: step.kind === 'create' ? 'A' : 'M',
    added: hunk.insertions,
    deleted: hunk.deletions,
    hunks: [
      {
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        lines,
      },
    ],
    ...(truncated && { truncated: true }),
  }
}

/**
 * Review one turn of a workspace chat. Returns the same summary and detail
 * shapes the proposal review returns for the turn card and the review panel.
 * @param log - read handle positioned on the session's text journal.
 * @param request - validated turn review request.
 * @param live - whether the turn is still running.
 * @param signal - cancellation signal.
 * @returns the summary, the file detail, or null when the turn changed no files.
 */
export async function workspaceTurnChanges(log, request, live, signal) {
  const { birth, start, inputId, path, version: requested } = request
  const header = log.header()
  if (header.workspaceEdits !== true || header.proposal !== undefined) throw invalid()
  if (log.records()[0].digest !== birth) throw invalid()
  const history = openTextEventHistory(log)
  const turn = history.entryAt(start)?.record.fact
  if (turn?.type !== 'turn/start' || turn.inputId !== inputId) throw invalid()
  const steps = []
  let ended = false
  for (let i = start + 1; i <= history.headRevision; i++) {
    if ((i & 255) === 0) {
      await scheduler.yield()
      signal.throwIfAborted()
    }
    const f = history.entryAt(i).record.fact
    if (f.inputId !== inputId || f.start !== start) continue
    if (terminal.has(f.type)) {
      if (live) throw invalid()
      ended = true
      break
    }
    if (f.type !== 'tool/result' || f.errorCode) continue
    const origin = history.entryAt(f.request)?.record.fact
    if (origin?.type !== 'tool/request' || origin.inputId !== inputId || origin.start !== start)
      throw unconfirmed()
    const call = origin.calls.find((c) => c.id === f.callId)
    if (!call) throw unconfirmed()
    if (!workspaceWrites.has(call.name)) continue
    steps.push(readWorkspaceStep(call, f))
  }
  if (!live && !ended) throw invalid()
  const files = new Map()
  for (const step of steps) {
    let file = files.get(step.path)
    if (!file) {
      file = {
        path: step.path,
        status: step.kind === 'create' ? 'A' : 'M',
        insertions: 0,
        deletions: 0,
        hunks: [],
      }
      files.set(step.path, file)
    }
    const hunk = stepHunk(step)
    file.insertions += hunk.insertions
    file.deletions += hunk.deletions
    file.hunks.push(...hunk.lines)
  }
  const version = createHash('sha256')
    .update(
      JSON.stringify([
        start,
        inputId,
        steps.map((step) => [
          step.kind,
          step.path,
          step.kind === 'create' ? step.content : [step.oldText, step.newText],
        ]),
      ]),
    )
    .digest('hex')
  if (path !== undefined) {
    if (files.size === 0) throw unconfirmed()
    const file = files.get(path)
    if (!file || version !== requested) throw changed()
    return { version, path, diff: file.hunks.join('\n') + '\n' }
  }
  if (files.size === 0) return null
  const rows = [...files.values()].map(({ path: filePath, status, insertions, deletions }) => ({
    path: filePath,
    status,
    insertions,
    deletions,
  }))
  let insertions = 0,
    deletions = 0
  for (const row of rows) {
    insertions += row.insertions
    deletions += row.deletions
  }
  return {
    source: 'workspace',
    version,
    files: rows,
    statistics: { files: rows.length, insertions, deletions, binary: 0 },
    canRewind: false,
  }
}
