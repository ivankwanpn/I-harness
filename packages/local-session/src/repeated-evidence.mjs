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

// The owner resets on steering. Store no file bodies, snippets, commands or
// goal text. Only previously committed batches contribute coverage.
function evidence({ name, effect, argumentsJson, content, errorCode, outcomeUnknown }) {
  if (effect !== 'read' || outcomeUnknown) return
  const args = decoded(argumentsJson)
  if (!args) return
  if (errorCode) {
    if (history.has(name) && unavailable.has(errorCode))
      return { name, key: digest([name, args.source, args.turnEnd, args.revision, args.request, args.callId, args.previous, errorCode]), errorCode }
    return
  }
  const value = decoded(content)
  if (!value || typeof value !== 'object') return
  if (name === 'read_saved_output' && value.kind === 'read') {
    const r = value.record
    if (!valid(r?.sourceSessionId) || !valid(r.ref) || !count(r.revision) ||
        !valid(value.fieldSha256) || !count(value.offset) || !valid(value.text)) return
    return { name, key: digest([name, r.sourceSessionId, r.sourceBirth, r.revision, r.ref, value.fieldSha256]),
      start: value.offset, end: value.offset + value.text.length,
      target: r.sourceSessionId === value.sessionId && r.sourceBirth === value.birth ? r.request : undefined }
  }
  if (name === 'read_file' && valid(value.path) && valid(value.version) && count(value.offset)) {
    const bytes = typeof value.content === 'string' ? Buffer.byteLength(value.content) : value.bytesRead
    if (!count(bytes) || !bytes) return
    return { name, key: digest([name, args.sourceId, value.sourceId, value.path, value.version]),
      start: value.offset, end: value.offset + bytes }
  }
  if (snapshot.has(name)) return { name, key: digest([name, args]), version: digest(content) }
}

function observations(results) {
  const items = []
  for (const sample of results) {
    if (!sample || sample.effect !== 'read' || sample.outcomeUnknown) return
    if (sample.name !== 'run_code') {
      items.push(evidence(sample))
      continue
    }
    const run = decoded(sample.content)
    if (run?.registry !== true || run.partial !== false || run.recording || run.outcomeUnknown ||
        (run.status !== 'completed' && !(run.status === 'failed' && sample.errorCode === 'PTC_RUN_FAILED'))) return
    const steps = programReceipts(sample, sample)
    if (!steps?.length || steps.length + items.length > windowSize) return
    for (const { call, effect, result } of steps) items.push(evidence({ ...call, ...result, effect }))
  }
  return items.length && items.length <= windowSize && items.every(Boolean) ? items : undefined
}

function known(item, previous) {
  if (item.key !== previous.key) return false
  if (item.start === undefined) return item.version === previous.version
  const overlap = Math.min(item.end, previous.end) - Math.max(item.start, previous.start)
  // At least 90% of this read was already returned in a single prior page.
  // Never merge disjoint pages or count overlap with another call in this batch.
  return overlap * 10 >= (item.end - item.start) * 9
}

export function evidencePreview(state, { request, results }) {
  const items = observations(results)
  if (!items) return {}
  const prior = state?.pages ?? []
  const repeated = items.every(item => prior.some(p => known(item, p)))
  const streak = repeated ? state.streak + 1 : 1
  const firstRequest = repeated ? state.firstRequest : request
  const pages = prior.filter(p => !items.some(i => i.version && i.key === p.key))
  pages.push(...items.map(i => ({ ...i, request })))
  const next = { pages: pages.slice(-windowSize), streak, firstRequest }
  if (![3, 5, 8].includes(streak)) return { next }
  const nested = items.some(i => i.target && prior.some(p => p.request === i.target && p.name === 'read_saved_output'))
  const tools = [...new Set(items.map(i => i.name))].slice(0, 4)
  const detail = items.some(i => i.errorCode) ? 'Repeated unavailable history. Check the reference scope.'
    : nested ? 'These pages revisit a previous lookup. Prefer its original source.'
      : 'Already covered pages or unchanged snapshots. Reuse the previous evidence.'
  return { next, notice: { kind: 'repeat-tool', level: 'remind', readOnly: true, evidence: true,
    request, firstRequest, count: streak, tools, batchSize: items.length,
    message: `${tools.join(', ')}: ${detail} Change strategy or report what is known if no new evidence is needed.` } }
}
