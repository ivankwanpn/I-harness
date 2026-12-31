import { createHash } from 'node:crypto'
import { programReceipts } from './ptc-receipts.mjs'
import { decoded } from './tool-guidance.mjs'

const snapshot = new Set(['team_task_list', 'team_task_get', 'list_agents', 'get_goal', 'read_git_changes'])
const history = new Set(['search_history', 'read_history', 'read_tool_result', 'read_turn_evidence'])
const unavailable = new Set(['HISTORY_REF_UNAVAILABLE', 'TURN_EVIDENCE_UNAVAILABLE', 'TOOL_RESULT_UNAVAILABLE'])
const digest = vector => createHash('sha256').update(JSON.stringify(vector)).digest('hex')
const valid = s => typeof s === 'string' && s.length > 0
const count = n => Number.isSafeInteger(n) && n >= 0
const windowSize = 96

// Both readers cover the bytes actually returned, not the requested size,
// total file size or the continuation. Keep the tool name only for display.
function filePage(name, args, page, batch = page) {
  if (!valid(page?.path) || !valid(page.version) || !count(page.offset) ||
      page.errorCode || page.duplicateOf !== undefined || page.partial) return
  const bytes = page.content === undefined ? page.bytesRead
    : typeof page.content === 'string' && Buffer.byteLength(page.content)
  if (!count(bytes) || !bytes) return
  const end = page.offset + bytes
  if (!count(end) || (page.totalBytes !== undefined && (!count(page.totalBytes) || end > page.totalBytes)) ||
      (page.nextOffset != null && page.nextOffset !== end)) return
  const source = page.source ?? batch.source ?? args.source
  const sourceId = page.sourceId ?? batch.sourceId ?? args.sourceId
  if ([args, batch, page].some(r => (r.source != null && (!valid(r.source) || r.source !== source)) ||
      (r.sourceId != null && (!valid(r.sourceId) || r.sourceId !== sourceId)))) return
  return { name, key: digest(['read_file', source, sourceId, page.path]),
    version: digest([page.version, page.revision ?? batch.revision]), start: page.offset, end }
}

function filePages(args, value) {
  const { files } = value
  if (!Array.isArray(files) || !files.length || files.length > 6 || value.errorCode) return
  const items = [], originals = new Map()
  if (value.partial || (args.paths !== undefined && (!Array.isArray(args.paths) ||
      args.paths.length !== files.length || args.paths.some((path, i) => path !== files[i]?.path)))) items.push(undefined)
  for (const [index, file] of files.entries()) {
    // Only a bare reference to the original successful row can be skipped.
    if (originals.has(file?.path)) {
      if (file.duplicateOf !== originals.get(file.path) || Object.keys(file).length !== 2) items.push(undefined)
      continue
    }
    const page = filePage('read_files', args, file, value)
    if (page) originals.set(file.path, index)
    items.push(page)
  }
  return items
}

// The owner resets on steering. Store no file bodies, snippets, commands or
// goal text. Only previously committed batches contribute coverage.
function evidence({ name, argumentsJson, content, errorCode }) {
  const args = decoded(argumentsJson)
  if (!args || typeof args !== 'object' || Array.isArray(args)) return
  if (errorCode) {
    if (history.has(name) && unavailable.has(errorCode))
      return { name, key: digest([name, args.source, args.turnEnd, args.revision, args.request, args.callId, args.previous, errorCode]), errorCode }
    return
  }
  const value = decoded(content)
  if (!value || typeof value !== 'object') return
  if (name === 'read_saved_output' && value.kind === 'read' && (args.kind === undefined || args.kind === 'read')) {
    const r = value.record
    if (!valid(r?.sourceSessionId) || !valid(r.ref) || !count(r.revision) ||
        !valid(value.fieldSha256) || !count(value.offset) || !valid(value.text) || !count(value.offset + value.text.length)) return
    return { name, key: digest([name, r.sourceSessionId, r.sourceBirth, r.revision, r.ref, value.fieldSha256]),
      start: value.offset, end: value.offset + value.text.length,
      target: count(r.request) && r.sourceSessionId === value.sessionId && r.sourceBirth === value.birth ? r.request : undefined }
  }
  if (name === 'read_file') return filePage(name, args, value)
  if (name === 'read_files') return filePages(args, value)
  if (snapshot.has(name)) return { name, key: digest([name, args]), version: digest(content) }
}

function observations(results) {
  const items = []
  // Check effects on the host receipt, including each nested call. An unknown
  // successful read leaves a hole; it is neither a reset nor proof of coverage.
  function add(sample) {
    if (sample?.effect !== 'read' || sample.outcomeUnknown || sample.notStarted ||
        ['ask_user_questions', 'read_job', 'wait_agent'].includes(sample.name)) return false
    const item = evidence(sample)
    if (sample.errorCode && !item) return false
    if (Array.isArray(item)) items.push(...item)
    else items.push(item)
    return items.length <= windowSize
  }
  for (const sample of results) {
    if (sample?.name !== 'run_code') {
      if (!add(sample)) return
      continue
    }
    if (sample.effect !== 'read' || sample.outcomeUnknown) return
    const run = decoded(sample.content)
    if (run?.registry !== true || run.partial !== false || run.recording || run.outcomeUnknown ||
        (sample.errorCode ? sample.errorCode !== 'PTC_RUN_FAILED' || run.status !== 'failed' : run.status !== 'completed')) return
    const steps = programReceipts(sample, sample)
    if (!steps?.length || steps.length + items.length > windowSize) return
    for (const { call, effect, result } of steps) {
      if (sample.errorCode && !result.errorCode) return
      if (!add({ ...call, ...result, effect })) return
    }
  }
  // Only the existing, narrowly identified history misses can repeat as failures.
  if (!items.length || (items.some(i => i?.errorCode) && !items.every(i => i?.errorCode))) return
  return { complete: items.every(Boolean), items: items.filter(Boolean) }
}

function known(item, previous) {
  if (item.key !== previous.key || item.version !== previous.version) return false
  if (item.start === undefined) return true
  const overlap = Math.min(item.end, previous.end) - Math.max(item.start, previous.start)
  // At least 90% of this read was already returned in a single prior page.
  // Never merge disjoint pages or count overlap with another call in this batch.
  return overlap * 10 >= (item.end - item.start) * 9
}

// A previously committed saved result is immutable, even if the live workspace
// changes. On a barrier discard all streaks, file versions and snapshot data.
// Keep only range fingerprints for the separate, once-per-turn rescan hint.
function archiveOnly(state) {
  if (!state) return {}
  const pages = state.pages.filter(p => p.name === 'read_saved_output' && !p.errorCode)
    .map(({ key, name, start, end, request }) => ({ key, name, start, end, request, archived: true }))
  if (!pages.length && !state.rescan) return {}
  return { next: { pages, streak: 0, rescan: state.rescan } }
}

function broadRescan(items, pages) {
  const selected = items.filter(i => i.name === 'read_saved_output' && !i.errorCode)
  if (selected.length < 8) return
  const prior = new Map()
  for (const item of selected) {
    const match = pages.find(p => known(item, p))
    if (match) prior.set(item.key, match.request)
  }
  // A single file split into many pages and a few incidental revisits are
  // not a large rescan. Never infer that other work made no progress.
  if (prior.size >= 8 && prior.size * 2 >= new Set(selected.map(i => i.key)).size)
    return { count: prior.size, firstRequest: Math.min(...prior.values()) }
}

export function evidencePreview(state, { request, results }) {
  const batch = observations(results)
  if (!batch) return archiveOnly(state)
  const { items, complete } = batch
  if (!items.length) return { next: state }
  const failed = !!items[0].errorCode
  const versions = new Map(), conflicts = new Set()
  for (const item of items) {
    if (!item.version) continue
    if (versions.has(item.key) && versions.get(item.key) !== item.version) conflicts.add(item.key)
    versions.set(item.key, item.version)
  }
  const prior = (state?.pages ?? []).filter(p => !!p.errorCode === failed && !conflicts.has(p.key))
  const current = items.map(item => {
    const previous = prior.findLast(p => !p.archived && known(item, p))
    return { ...item, request, visits: (previous?.visits ?? 0) + 1, firstRequest: previous?.firstRequest ?? request }
  })
  const repeated = complete && current.every(i => i.visits > 1)
  const streak = repeated ? state.streak + 1 : 1
  const firstRequest = repeated ? state.firstRequest : request
  // A new version replaces older coverage, not other pages of the same version.
  const pages = prior.filter(p => !items.some(i => i.key === p.key && (i.start === undefined || i.version !== p.version)))
  const next = { pages: pages.concat(current.filter(i => !conflicts.has(i.key))).slice(-windowSize),
    streak, firstRequest, rescan: state?.rescan }
  const notice = { kind: 'repeat-tool', level: 'remind', readOnly: true, evidence: true, request, batchSize: items.length }
  if (streak < 3) {
    const wide = !next.rescan && broadRescan(items, prior)
    if (wide) {
      next.rescan = true
      return { next, notice: { ...notice, ...wide, tools: ['read_saved_output'],
        message: 'Several distinct saved outputs overlap earlier pages. Other reads may be new. Reuse the covered ranges.' } }
    }
    // New reads in this batch or between revisits prevent a full streak.
    // Speak only about the individual range or snapshot at its eighth visit.
    const hot = current.find(i => i.visits === 8 && !i.errorCode)
    if (!hot) return { next }
    return { next, notice: { ...notice, firstRequest: hot.firstRequest, count: hot.visits, tools: [hot.name],
      message: `${hot.name}: One page or snapshot repeatedly overlaps previous evidence. Other reads may be new. Reuse only the overlapping part.` } }
  }
  if (![3, 5, 8].includes(streak)) return { next }
  const nested = items.some(i => i.target && prior.some(p => p.request === i.target && p.name === 'read_saved_output'))
  const tools = [...new Set(items.map(i => i.name))].slice(0, 4)
  const detail = failed ? 'Repeated unavailable history. Check the reference scope.'
    : nested ? 'These pages revisit a previous lookup. Prefer its original source.'
      : 'Already covered pages or unchanged snapshots. Reuse the previous evidence.'
  return { next, notice: { ...notice, firstRequest, count: streak, tools,
    message: `${tools.join(', ')}: ${detail} Change strategy or report what is known if no new evidence is needed.` } }
}
