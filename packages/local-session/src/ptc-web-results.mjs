import { createHash } from 'node:crypto'
import { trackTextRecords } from '@ih-neo/commit-log-journal'
import { programReceipts } from './ptc-receipts.mjs'

// Only a validated web_fetch reply can use this path. Keep the provider's
// truncation separate from paging between the host and the QuickJS guest.
const trust = 'untrusted-web-content'
const prefix = 'ptc-web.'
const reference = /^ptc-web\.([1-9]\d{0,15})\.[a-zA-Z0-9_-]{43}$/
const fields = new Set(['url', 'content', 'truncated', 'trust', 'sha256', 'title'])
const maxPageUnits = 16 * 1024
const maxExtraBytes = 4 * 1024 * 1024

function isPage(value) {
  return value?.trust === trust && typeof value.content === 'string' && value.content.isWellFormed() &&
    typeof value.url === 'string' && typeof value.truncated === 'boolean' &&
    Object.keys(value).every(key => fields.has(key) && (key === 'truncated' ||
      (typeof value[key] === 'string' && value[key].isWellFormed())))
}

// A locator is not authority. The reader verifies the selected journal,
// original program, exact nested call and success receipt before serving it.
function locator(request, id) {
  return prefix + request + '.' + createHash('sha256').update(id).digest('base64url')
}

function splits(text, pos) {
  return pos > 0 && pos < text.length && text.charCodeAt(pos) >= 0xdc00 && text.charCodeAt(pos) <= 0xdfff
}

function pageUnits(limits, extraBytes = 0) {
  if (!limits) return maxPageUnits
  const capacity = Math.min(limits.maxFrameBytes - 192, limits.maxOutputBytes)
  // A UTF-16 code unit may require six bytes in JSON. Include all the page
  // metadata as well as the call-result envelope in the wire budget.
  return Math.min(maxPageUnits, limits.maxStructuredStringLength, Math.floor((capacity - extraBytes - 384) / 6))
}

function pageOf(value, ref, offset, limit) {
  const text = value.content
  let end = Math.min(text.length, offset + limit)
  if (splits(text, end)) end--
  return {
    ref, offset, offsetUnit: 'utf16', totalUnits: text.length,
    nextOffset: end < text.length ? end : null,
    text: text.slice(offset, end), trust, sourceTruncated: value.truncated,
  }
}

export function webResultRef(request, runId, step) {
  if (!Number.isSafeInteger(request) || request < 1 || !runId ||
      step?.tool !== 'web_fetch' || step.effect !== 'read' || step.status !== 'settled' ||
      !step.started || step.ignoredSettlement || step.outcome?.kind !== 'success' ||
      !isPage(step.outcome.value)) return
  return locator(request, 'ptc:' + runId + ':' + step.callId)
}

function committed(log, request, ref, before) {
  const at = trackTextRecords(log)
  const initial = at(request)?.record.fact
  if (initial?.type !== 'tool/request' || !initial.calls.some(c => c.name === 'run_code')) return
  // Revisions between the two records may include steering and approvals.
  for (let revision = request + 1; revision < before; revision++) {
    const result = at(revision)?.record.fact
    if (!result || result.type === 'tool/request' || result.type === 'turn/start') return
    if (result.type !== 'tool/result' || result.request !== request) continue
    if (result.inputId !== initial.inputId || result.start !== initial.start) return
    const call = initial.calls.find(c => c.id === result.callId && c.name === 'run_code')
    if (!call) continue
    for (const item of programReceipts(call, result) ?? []) {
      if (item.call.name !== 'web_fetch' || item.effect !== 'read' || item.result.errorCode ||
          locator(request, item.call.id) !== ref) continue
      try {
        const page = JSON.parse(item.result.content)
        if (isPage(page)) return page
      } catch { /* Unrecognised receipts cannot grant a read. */ }
    }
  }
}

const invalid = () => ({
  errorCode: 'INVALID_RECORDED_OUTPUT_QUERY',
  content: 'Use kind=read with the web ref, a UTF-16 offset at a character boundary and a limit of at least 2.',
})
const unavailable = () => ({
  errorCode: 'RECORDED_OUTPUT_UNAVAILABLE',
  content: 'The saved web result is unavailable in this conversation.',
})

// The transient map exists only until the outer call settles. No separate
// content files or background workers. After commit, read the native journal.
export function programWebResults(log, programLimits, validCaller) {
  const pending = new Map()
  let last
  return {
    clear() {
      pending.clear()
      last = undefined
    },
    run(ctx, limits) {
      const pages = new Map()
      let bytes = 0
      return {
        present(request, value) {
          if (!isPage(value)) return value
          const size = Buffer.byteLength(JSON.stringify(value))
          const { maxOutputBytes, maxStructuredStringLength, maxFrameBytes } = limits
          const bound = Math.min(maxOutputBytes, maxFrameBytes - 192)
          if (value.content.length <= maxStructuredStringLength && size <= bound) return value
          // The original provider payload stays on the host. Never feed it
          // back as an unbounded value or weaken the shared protocol limits.
          if (size > maxExtraBytes - bytes) return value
          const ref = locator(ctx.request, 'ptc:' + request.runId + ':' + request.callId)
          const { content, ...meta } = value
          const header = {
            ...meta, truncated: true, sourceTruncated: value.truncated, reader: 'read_saved_output',
            ref, offset: 0, offsetUnit: 'utf16', totalUnits: content.length,
          }
          const units = pageUnits(limits, Buffer.byteLength(JSON.stringify(header)))
          if (units < 2 || content.length <= units || ref.length > maxStructuredStringLength) return value
          const first = pageOf(value, ref, 0, units)
          const entry = { value, ctx, ref, nextOffset: first.nextOffset }
          pending.set(ref, entry)
          pages.set(request.callId, entry)
          bytes += size
          return { ...header, content: first.text, nextOffset: first.nextOffset }
        },
        // Store the verified source like every in-limit web result. The
        // separately recorded program value stays exactly what it inspected.
        original(call) {
          if (call.tool !== 'web_fetch' || call.outcome?.kind !== 'success') return
          const entry = pages.get(call.callId)
          if (entry && call.outcome.value?.ref === entry.ref) return entry
        },
        close() {
          for (const row of pages.values()) pending.delete(row.ref)
          pages.clear()
        },
      }
    },
    read(args, ctx) {
      if (typeof args?.ref !== 'string' || !args.ref.startsWith(prefix)) return
      const { ref, offset = 0, limit = maxPageUnits } = args
      const request = Number(reference.exec(ref)?.[1])
      if (!Number.isSafeInteger(request) || !Number.isSafeInteger(ctx.request) || request > ctx.request)
        return unavailable()
      if (args.kind !== 'read' || Object.keys(args).some(k => !['kind', 'ref', 'offset', 'limit'].includes(k)) ||
          !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 2)
        return invalid()
      let value
      if (request === ctx.request) {
        const row = pending.get(ref)
        if (row && ctx.nestedCall && ctx.outerCallId === row.ctx.callId && ctx.turnSignal &&
            ctx.turnSignal === row.ctx.turnSignal && ctx.inputId === row.ctx.inputId &&
            ctx.start === row.ctx.start && !row.ctx.signal.aborted) value = row.value
      } else if (!validCaller(ctx)) {
        // Committed and cached pages follow the same reader checks as ro1 refs.
        return unavailable()
      } else if (last?.ref === ref) {
        value = last.value
      } else {
        value = committed(log, request, ref, ctx.request)
        if (value) last = { ref, value }
      }
      if (!value) return unavailable()
      if (offset > value.content.length || splits(value.content, offset)) return invalid()
      const units = ctx.nestedCall ? pageUnits(programLimits) : maxPageUnits
      if (units < 2) return unavailable()
      const page = pageOf(value, ref, offset, Math.min(limit, units))
      return { content: JSON.stringify({ kind: 'read', tool: 'web_fetch', ...page }), inline: true }
    },
  }
}
