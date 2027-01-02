import { createHash } from 'node:crypto'
import { scheduler } from 'node:timers/promises'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { isUnconfirmedToolCode } from '@ih-neo/core'
import { localFailure } from './resource.mjs'
import { programFailure, programReceipts } from './ptc-receipts.mjs'
import { recoveryFileKey } from './tool-recovery.mjs'
import { teamTurnChanges } from './team-turn-changes.mjs'

// Turn changes for workspace chats. Workspace edits change files in place and
// leave no Git proposal, so the review is derived from the committed tool
// receipts of the turn: the exact replaced text of `edit_workspace_file` and
// the content of `create_workspace_file`. Nothing is read from the disk here.
const invalid = () => localFailure('INVALID_TURN_REVIEW_REQUEST', '請重新選取這個回合。')
const unconfirmed = () => localFailure('TURN_REVIEW_UNCONFIRMED', '無法核對這個回合的檔案變更。')
const changed = () => localFailure('REVIEW_CHANGED', '請重新整理此回合的檢閱清單。')
const terminal = new Set(['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'])
const workspaceWrites = new Set(['create_workspace_file', 'edit_workspace_file'])

// The shortest edit script is searched only for small, balanced middle regions.
// The Hirschberg search below keeps linear memory; these two limits also bound
// its cell work, so no edit within the 2 MiB argument limit can allocate a full
// Myers trace or block the host. Larger regions fall back deterministically to
// one removed block followed by one added block.
export const workspaceDiffLimits = Object.freeze({ maxLines: 4_000, maxPairs: 1_000_000 })

const EOL_NONE = 0
const EOL_LF = 1
const EOL_CRLF = 2
const EOL_CR = 3
const eolMarkers = ['', '␊', '␍␊', '␍']

// Display bounds shared by the inline change and the turn review detail. They
// cap rendered rows, rendered bytes, and individual line lengths; omitted rows
// are reported through `truncated` and a visible marker in the detail diff.
const displayLines = 2000
const displayBytes = 200_000
const displayLine = 2000
const previewContext = 3
const truncationMarker = '… (truncated)'
const hunkSign = { add: '+', delete: '-', context: ' ' }

/**
 * Lines of a text block with their original terminators, stored as offsets so
 * large unchanged files never allocate one object per line. A single trailing
 * line break does not add an empty line.
 */
function parseLines(text) {
  if (text === '')
    return {
      text,
      count: 0,
      starts: new Int32Array(0),
      ends: new Int32Array(0),
      eols: new Uint8Array(0),
    }
  let feeds = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) feeds++
  const count = feeds + (text.charCodeAt(text.length - 1) === 10 ? 0 : 1)
  const starts = new Int32Array(count)
  const ends = new Int32Array(count)
  const eols = new Uint8Array(count)
  let line = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 10) continue
    const carriage = i > start && text.charCodeAt(i - 1) === 13
    starts[line] = start
    ends[line] = carriage ? i - 1 : i
    eols[line] = carriage ? EOL_CRLF : EOL_LF
    line++
    start = i + 1
  }
  if (start < text.length) {
    const carriage = text.charCodeAt(text.length - 1) === 13
    starts[line] = start
    ends[line] = carriage ? text.length - 1 : text.length
    eols[line] = carriage ? EOL_CR : EOL_NONE
  }
  return { text, count, starts, ends, eols }
}

function sameAt(left, leftIndex, right, rightIndex) {
  if (left.eols[leftIndex] !== right.eols[rightIndex]) return false
  const leftStart = left.starts[leftIndex]
  const rightStart = right.starts[rightIndex]
  const length = left.ends[leftIndex] - leftStart
  if (length !== right.ends[rightIndex] - rightStart) return false
  for (let i = 0; i < length; i++) {
    if (left.text.charCodeAt(leftStart + i) !== right.text.charCodeAt(rightStart + i)) return false
  }
  return true
}

function lineAt(source, index) {
  return { text: source.text.slice(source.starts[index], source.ends[index]), eol: source.eols[index] }
}

function materializeLines(source, from, count) {
  const lines = new Array(count)
  for (let i = 0; i < count; i++) lines[i] = lineAt(source, from + i)
  return lines
}

const sameLine = (left, right) => left.text === right.text && left.eol === right.eol

// Leave ordinary lines untouched. A marker only appears on a delete/add line
// whose terminator differs from the line paired with it in the same change.
function markLineEndings(edits) {
  let start = 0
  while (start < edits.length) {
    if (edits[start].kind === 'same') {
      start++
      continue
    }
    const removed = []
    const added = []
    let end = start
    while (end < edits.length && edits[end].kind !== 'same') {
      if (edits[end].kind === 'removed') removed.push(edits[end])
      else added.push(edits[end])
      end++
    }
    const paired = Math.min(removed.length, added.length)
    for (let i = 0; i < paired; i++) {
      if (removed[i].line.eol === added[i].line.eol) continue
      removed[i].marker = eolMarkers[removed[i].line.eol]
      added[i].marker = eolMarkers[added[i].line.eol]
    }
    start = end
  }
}

function lcsForward(before, beforeStart, beforeEnd, after, afterStart, afterEnd) {
  const width = afterEnd - afterStart
  let previous = new Int32Array(width + 1)
  let current = new Int32Array(width + 1)
  for (let i = beforeStart; i < beforeEnd; i++) {
    const line = before[i]
    for (let j = 1; j <= width; j++) {
      if (sameLine(line, after[afterStart + j - 1])) current[j] = previous[j - 1] + 1
      else {
        const up = previous[j]
        const left = current[j - 1]
        current[j] = up >= left ? up : left
      }
    }
    const swap = previous
    previous = current
    current = swap
  }
  return previous
}

function lcsBackward(before, beforeStart, beforeEnd, after, afterStart, afterEnd) {
  const width = afterEnd - afterStart
  let below = new Int32Array(width + 1)
  let current = new Int32Array(width + 1)
  for (let i = beforeEnd - 1; i >= beforeStart; i--) {
    const line = before[i]
    current[width] = 0
    for (let j = width - 1; j >= 0; j--) {
      if (sameLine(line, after[afterStart + j])) current[j] = below[j + 1] + 1
      else {
        const down = below[j]
        const right = current[j + 1]
        current[j] = down >= right ? down : right
      }
    }
    const swap = below
    below = current
    current = swap
  }
  return below
}

function splitEdit(before, beforeStart, beforeEnd, after, afterStart, afterEnd) {
  const middle = beforeStart + ((beforeEnd - beforeStart) >> 1)
  const left = lcsForward(before, beforeStart, middle, after, afterStart, afterEnd)
  const right = lcsBackward(before, middle, beforeEnd, after, afterStart, afterEnd)
  const width = afterEnd - afterStart
  let split = 0
  let best = left[0] + right[0]
  for (let k = 1; k <= width; k++) {
    const length = left[k] + right[k]
    if (length > best) {
      best = length
      split = k
    }
  }
  return [middle, afterStart + split]
}

/** Hirschberg shortest edit script for two line arrays, using O(m) working memory. */
function shortestEdits(before, beforeStart, beforeEnd, after, afterStart, afterEnd, edits) {
  const n = beforeEnd - beforeStart,
    m = afterEnd - afterStart
  if (n === 0) {
    for (let j = afterStart; j < afterEnd; j++) edits.push({ kind: 'added', line: after[j] })
    return
  }
  if (m === 0) {
    for (let i = beforeStart; i < beforeEnd; i++) edits.push({ kind: 'removed', line: before[i] })
    return
  }
  if (n === 1) {
    const line = before[beforeStart]
    let match = -1
    for (let j = afterStart; j < afterEnd; j++) {
      if (sameLine(line, after[j])) {
        match = j
        break
      }
    }
    if (match === -1) {
      edits.push({ kind: 'removed', line })
      for (let j = afterStart; j < afterEnd; j++) edits.push({ kind: 'added', line: after[j] })
      return
    }
    for (let j = afterStart; j < match; j++) edits.push({ kind: 'added', line: after[j] })
    edits.push({ kind: 'same', line })
    for (let j = match + 1; j < afterEnd; j++) edits.push({ kind: 'added', line: after[j] })
    return
  }
  const [middle, split] = splitEdit(before, beforeStart, beforeEnd, after, afterStart, afterEnd)
  shortestEdits(before, beforeStart, middle, after, afterStart, split, edits)
  shortestEdits(before, middle, beforeEnd, after, split, afterEnd, edits)
}

/**
 * Analyze one recorded write: full counts, unchanged prefix/suffix lengths, and
 * either the small exact middle script or a descriptor for the deterministic
 * fallback block. No full-file edit or display row list is materialized here.
 */
function analyzeStep(step) {
  if (step.kind === 'create') {
    const before = parseLines('')
    const after = parseLines(step.content)
    return {
      kind: 'create',
      before,
      after,
      start: 0,
      newStart: 1,
      oldCount: 0,
      newCount: after.count,
      head: 0,
      tail: 0,
      endBefore: 0,
      mode: 'create',
      edits: null,
      middleBefore: 0,
      middleAfter: after.count,
      middleRows: after.count,
      insertions: after.count,
      deletions: 0,
      totalRows: after.count,
    }
  }
  const before = parseLines(step.oldText)
  const after = parseLines(step.newText)
  let head = 0
  while (head < before.count && head < after.count && sameAt(before, head, after, head)) head++
  let endBefore = before.count
  let endAfter = after.count
  while (
    endBefore > head &&
    endAfter > head &&
    sameAt(before, endBefore - 1, after, endAfter - 1)
  ) {
    endBefore--
    endAfter--
  }
  const tail = before.count - endBefore
  const middleBefore = endBefore - head
  const middleAfter = endAfter - head
  const start = step.line ?? 1
  const base = {
    kind: 'edit',
    before,
    after,
    start,
    newStart: start,
    oldCount: before.count,
    newCount: after.count,
    head,
    tail,
    endBefore,
    middleBefore,
    middleAfter,
  }
  if (
    middleBefore + middleAfter > workspaceDiffLimits.maxLines ||
    middleBefore * middleAfter > workspaceDiffLimits.maxPairs
  ) {
    return {
      ...base,
      mode: 'fallback',
      edits: null,
      middleRows: middleBefore + middleAfter,
      insertions: middleAfter,
      deletions: middleBefore,
      totalRows: head + middleBefore + middleAfter + tail,
    }
  }
  const oldMiddle = materializeLines(before, head, middleBefore)
  const newMiddle = materializeLines(after, head, middleAfter)
  const edits = []
  shortestEdits(oldMiddle, 0, middleBefore, newMiddle, 0, middleAfter, edits)
  markLineEndings(edits)
  let insertions = 0
  let deletions = 0
  for (const edit of edits) {
    if (edit.kind === 'added') insertions++
    else if (edit.kind === 'removed') deletions++
  }
  return {
    ...base,
    mode: 'exact',
    edits,
    middleRows: edits.length,
    insertions,
    deletions,
    totalRows: head + edits.length + tail,
  }
}

function rowAtSource(source, index, kind, marker, limit) {
  const start = source.starts[index]
  const end = source.ends[index]
  let text
  let clipped = false
  if (end - start > limit) {
    text = source.text.slice(start, start + limit) + '…'
    clipped = true
  } else text = source.text.slice(start, end)
  return { kind, text, marker, clipped }
}

function rowAtEdit(info, offset, limit) {
  const edit = info.edits[offset]
  const kind = edit.kind === 'added' ? 'add' : edit.kind === 'removed' ? 'delete' : 'context'
  const clipped = edit.line.text.length > limit
  return {
    kind,
    text: clipped ? edit.line.text.slice(0, limit) + '…' : edit.line.text,
    marker: kind === 'context' ? '' : (edit.marker ?? ''),
    clipped,
  }
}

function rowAtFallback(info, offset, limit) {
  if (offset < info.middleBefore) {
    const index = info.head + offset
    let marker = ''
    if (offset < info.middleAfter) {
      const other = info.head + offset
      if (info.before.eols[index] !== info.after.eols[other])
        marker = eolMarkers[info.before.eols[index]]
    }
    return rowAtSource(info.before, index, 'delete', marker, limit)
  }
  const added = offset - info.middleBefore
  const index = info.head + added
  let marker = ''
  if (added < info.middleBefore) {
    const other = info.head + added
    if (info.before.eols[other] !== info.after.eols[index])
      marker = eolMarkers[info.after.eols[index]]
  }
  return rowAtSource(info.after, index, 'add', marker, limit)
}

function middleRowAt(info, offset, limit) {
  if (info.mode === 'create') return rowAtSource(info.after, offset, 'add', '', limit)
  if (info.mode === 'exact') return rowAtEdit(info, offset, limit)
  return rowAtFallback(info, offset, limit)
}

/**
 * Visit only the selected edit rows. Full mode yields prefix, middle, suffix in
 * order; preview mode keeps a few context lines around the changed region and
 * skips the rest of a huge unchanged prefix/suffix. Emission stops as soon as
 * the consumer returns false.
 */
function forEachStepRow(info, preview, limit, emit) {
  if (!preview) {
    for (let i = 0; i < info.head; i++) {
      if (emit(rowAtSource(info.before, i, 'context', '', limit)) === false) return
    }
    for (let i = 0; i < info.middleRows; i++) {
      if (emit(middleRowAt(info, i, limit)) === false) return
    }
    for (let i = 0; i < info.tail; i++) {
      if (emit(rowAtSource(info.before, info.endBefore + i, 'context', '', limit)) === false) return
    }
    return
  }
  const beforeContext = Math.min(info.head, previewContext)
  const afterContext = Math.min(info.tail, previewContext)
  const prefixStart = info.head - beforeContext
  for (let i = 0; i < beforeContext; i++) {
    if (emit(rowAtSource(info.before, prefixStart + i, 'context', '', limit)) === false) return
  }
  for (let i = 0; i < info.middleRows; i++) {
    if (emit(middleRowAt(info, i, limit)) === false) return
  }
  for (let i = 0; i < afterContext; i++) {
    if (emit(rowAtSource(info.before, info.endBefore + i, 'context', '', limit)) === false) return
  }
}

// A fresh read may authorize the next edit without proving what happened
// before that read. Keep such gaps out of the diff but never undo just the
// confirmed suffix of that file's changes. Refusals don't create gaps.
function collectWrite(steps, unknownFiles, call, result) {
  if (result.outcomeUnknown || isUnconfirmedToolCode(result.errorCode)) {
    let path
    try { path = JSON.parse(call.argumentsJson)?.path } catch { throw unconfirmed() }
    const key = recoveryFileKey(call.name, { path })
    if (!key) throw unconfirmed()
    unknownFiles.add(key)
  } else if (!result.errorCode) {
    steps.push(readWorkspaceStep(call, result))
  }
}

// Only broker receipts are evidence. A program's return value, inspected
// data and text that merely mentions a tool must never authorize a restore.
// A later exception or refusal does not undo earlier successful writes.
function programWrites(call, result, unknownFiles = new Set()) {
  const edits = programReceipts(call, result)
  if (!edits) {
    // Invalid or unconfirmed edit evidence blocks an undo, even if this
    // turn also has a different, fully recorded edit of the same file.
    let value
    try { value = JSON.parse(result.content) } catch { return [] }
    if (value?.type === 'ptc/run' && Array.isArray(value.calls) &&
        value.calls.some((item) => workspaceWrites.has(item?.tool) &&
          (!item.outcome?.kind || item.outcome.kind === 'success' || programFailure(item, result).outcomeUnknown)))
      throw unconfirmed()
    return []
  }
  const steps = []
  for (const edit of edits) {
    if (!workspaceWrites.has(edit.call.name)) continue
    if (!edit.result.errorCode && edit.effect !== 'write') throw unconfirmed()
    collectWrite(steps, unknownFiles, edit.call, edit.result)
  }
  return steps
}

export function hasWorkspaceProgramEdits(call, result) {
  try { return programWrites(call, result).length > 0 } catch { return false }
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
    return { kind: 'create', path: args.path, content: args.content, version: receipt.version }
  }
  if (typeof args.oldText !== 'string' || !args.oldText || typeof args.newText !== 'string')
    throw unconfirmed()
  return {
    kind: 'edit',
    path: args.path,
    oldText: args.oldText,
    newText: args.newText,
    priorVersion: args.version,
    version: receipt.version,
    restore: receipt.restore,
    // Receipts written by this build record the 1-based line of the match in
    // the file as read. Older receipts fall back to a block-relative hunk.
    ...(Number.isSafeInteger(receipt.line) && receipt.line >= 1 ? { line: receipt.line } : {}),
  }
}

/**
 * File diff for one workspace edit, shaped for the tool row's inline preview.
 * `read_file` and result receipts remain the only evidence; nothing is read from disk.
 * Rows carry plain `text`; EOL decorations are returned separately as `marker`
 * on add/delete rows so copied patches never contain display glyphs.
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
  const info = analyzeStep(step)
  const preview = info.totalRows > displayLines
  let oldStart = info.start
  let newStart = info.newStart
  let oldLines = info.oldCount
  let newLines = info.newCount
  if (preview) {
    const beforeContext = Math.min(info.head, previewContext)
    oldStart = info.start + (info.head - beforeContext)
    newStart = info.newStart + (info.head - beforeContext)
    oldLines = 0
    newLines = 0
  }
  let bytes = 0
  let truncated = preview
  const lines = []
  forEachStepRow(info, preview, displayLine, (row) => {
    if (lines.length >= displayLines || bytes > displayBytes) {
      truncated = true
      return false
    }
    if (row.clipped) truncated = true
    const line = { kind: row.kind, text: row.text }
    if (row.kind !== 'context' && row.marker) line.marker = row.marker
    lines.push(line)
    bytes += row.text.length + row.marker.length
    if (preview) {
      if (row.kind === 'context') {
        oldLines++
        newLines++
      } else if (row.kind === 'delete') oldLines++
      else newLines++
    }
    if (bytes > displayBytes) truncated = true
    return true
  })
  return {
    path: step.path,
    status: step.kind === 'create' ? 'A' : 'M',
    added: info.insertions,
    deleted: info.deletions,
    hunks: [
      {
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines,
      },
    ],
    ...(truncated && { truncated: true }),
  }
}

/**
 * Bounded unified preview for one reviewed file. Small edits keep the full
 * per-step hunk; large edits render a preview window around the changed region
 * with accurate hunk coordinates and a visible truncation marker. The returned
 * diff is display text: EOL glyphs are decorations, not file content.
 */
function renderFileDetail(steps, path) {
  const lines = []
  let rows = 0
  let bytes = 0
  let truncated = false
  let stopped = false
  const contentLimit = displayBytes - truncationMarker.length - 8
  for (const step of steps) {
    if (step.path !== path) continue
    if (stopped || rows >= displayLines) {
      truncated = true
      stopped = true
      continue
    }
    // Creating or removing an empty file has no text rows to omit.
    const info = analyzeStep(step)
    if (info.totalRows === 0) continue
    const remainingRows = displayLines - rows
    const preview = info.totalRows > remainingRows
    const beforeContext = preview ? Math.min(info.head, previewContext) : 0
    if (preview) {
      if (contentLimit - bytes < 96 + beforeContext * (displayLine + 40)) {
        truncated = true
        stopped = true
        continue
      }
    } else if (contentLimit - bytes < 256) {
      truncated = true
      stopped = true
      continue
    }
    let oldStart = info.start
    let newStart = info.newStart
    let oldLines = info.oldCount
    let newLines = info.newCount
    if (preview) {
      oldStart = info.start + (info.head - beforeContext)
      newStart = info.newStart + (info.head - beforeContext)
      oldLines = 0
      newLines = 0
    }
    const hunkRows = []
    let hunkBytes = 0
    let emitted = 0
    let stepStopped = false
    forEachStepRow(info, preview, displayLine, (row) => {
      if (emitted >= remainingRows) {
        truncated = true
        stepStopped = true
        return false
      }
      const text = hunkSign[row.kind] + row.text + (row.kind === 'context' ? '' : row.marker)
      const cost = text.length + 1
      if (bytes + 80 + hunkBytes + cost > contentLimit) {
        truncated = true
        stepStopped = true
        return false
      }
      if (row.clipped) truncated = true
      hunkRows.push(text)
      hunkBytes += cost
      emitted++
      if (preview) {
        if (row.kind === 'context') {
          oldLines++
          newLines++
        } else if (row.kind === 'delete') oldLines++
        else newLines++
      }
      return true
    })
    if (preview) truncated = true
    if (emitted === 0) {
      truncated = true
      stopped = true
      continue
    }
    const header = `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`
    lines.push(header)
    for (const row of hunkRows) lines.push(row)
    rows += emitted
    bytes += header.length + 1 + hunkBytes
    if (stepStopped) stopped = true
  }
  if (truncated && bytes + truncationMarker.length + 1 <= displayBytes) lines.push(truncationMarker)
  return { diff: lines.length ? lines.join('\n') + '\n' : '', truncated }
}

export async function workspaceTurnEdits(log, { birth, start, inputId }, live, signal) {
  const header = log.header()
  if (header.workspaceEdits !== true || header.proposal !== undefined) throw invalid()
  if (log.records()[0].digest !== birth) throw invalid()
  const history = openTextEventHistory(log)
  const turn = history.entryAt(start)?.record.fact
  if (turn?.type !== 'turn/start' || turn.inputId !== inputId) throw invalid()
  const steps = []
  const unknownFiles = new Set()
  let ended = false
  let mayHaveAssignments = false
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
    if (f.type !== 'tool/result') continue
    const origin = history.entryAt(f.request)?.record.fact
    if (origin?.type !== 'tool/request' || origin.inputId !== inputId || origin.start !== start)
      throw unconfirmed()
    const call = origin.calls.find((c) => c.id === f.callId)
    if (!call) throw unconfirmed()
    // Skip a second pass over ordinary turns. Programs can contain assignments too.
    if (call.name === 'run_code' || call.name === 'subagent' || call.name === 'send_message')
      mayHaveAssignments = true
    if (call.name === 'run_code') {
      for (const step of programWrites(call, f, unknownFiles)) steps.push(step)
    } else if (workspaceWrites.has(call.name)) {
      collectWrite(steps, unknownFiles, call, f)
    }
  }
  if (!live && !ended) throw invalid()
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
  const hasUnconfirmedWrites = unknownFiles.size > 0
  if (hasUnconfirmedWrites) {
    for (const step of steps) {
      if (unknownFiles.has(recoveryFileKey('edit_workspace_file', step))) step.unconfirmedWrite = true
    }
  }
  return { steps, version, history, hasUnconfirmedWrites, mayHaveAssignments }
}

const recordedVersion = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export function canRestoreStep(step) {
  if (step.unconfirmedWrite || !recordedVersion(step.version)) return false
  return step.kind === 'create' ||
    (recordedVersion(step.priorVersion) && recordedVersion(step.restore?.original) &&
      Number.isSafeInteger(step.restore?.offset) && step.restore.offset >= 0)
}

// Materialize only the inverse of the recorded spans. Never include unrelated
// file contents in a preview sent to the renderer or in a model message.
export function inversePreview(steps, filename) {
  const inverse = steps.toReversed().map((step) => ({
    path: filename,
    kind: 'edit',
    oldText: step.kind === 'create' ? step.content : step.newText,
    newText: step.kind === 'create' ? '' : step.oldText,
    line: step.line ?? 1,
  }))
  return renderFileDetail(inverse, filename)
}

/**
 * Review one turn of a workspace chat. Returns the same summary and detail
 * shapes the proposal review returns for the turn card and the review panel.
 * Detail `diff` is bounded display text; it carries EOL markers for visibility
 * and a truncation marker when unchanged context or rows were omitted.
 * @param log - read handle positioned on the session's text journal.
 * @param request - validated turn review request.
 * @param live - whether the turn is still running.
 * @param signal - cancellation signal.
 * @returns the summary, the file detail, or null when the turn changed no files.
 */
export async function workspaceTurnChanges(log, request, live, signal, restores, teamSource) {
  const { path, version: requested } = request
  const { steps, version, history, hasUnconfirmedWrites, mayHaveAssignments } =
    await workspaceTurnEdits(log, request, live, signal)
  if (path !== undefined) {
    if (steps.length === 0) throw unconfirmed()
    if (!steps.some((step) => step.path === path) || version !== requested) throw changed()
    const detail = renderFileDetail(steps, path)
    return {
      version,
      path,
      diff: detail.diff,
      ...(detail.truncated && { truncated: true }),
    }
  }
  // Counts never contribute steps, detail versions or restore targets.
  const teamEdits = !live && teamSource && mayHaveAssignments && !hasUnconfirmedWrites
    ? await teamTurnChanges(teamSource, history, { ...request, sessionId: log.sessionId }, signal)
    : undefined
  if (steps.length === 0 && !teamEdits) return null
  const files = new Map()
  for (const step of steps) {
    let file = files.get(step.path)
    if (!file) {
      file = {
        path: step.path,
        ...(step.unconfirmedWrite && { unconfirmedWrite: true }),
        status: step.kind === 'create' ? 'A' : 'M',
        insertions: 0,
        deletions: 0,
      }
      files.set(step.path, file)
    }
    const info = analyzeStep(step)
    file.insertions += info.insertions
    file.deletions += info.deletions
  }
  const rows = [...files.values()]
  const restored = rows.length && !live && restores ? await restores.completed({ ...request, version }) : new Set()
  const blocked = new Set(steps.filter((step) => !canRestoreStep(step)).map((step) => step.path))
  let insertions = 0,
    deletions = 0
  for (const row of rows) {
    if (!live && restores && !blocked.has(row.path))
      row.restore = restored.has(row.path) ? 'restored' : 'preview'
    insertions += row.insertions
    deletions += row.deletions
  }
  return {
    source: 'workspace',
    version,
    ...(hasUnconfirmedWrites && { hasUnconfirmedWrites }),
    ...(teamEdits && { teamEdits }),
    files: rows,
    statistics: { files: rows.length, insertions, deletions, binary: 0 },
    canRewind: false,
  }
}
