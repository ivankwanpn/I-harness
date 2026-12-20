import { decodeRecordedSource, recordedExcerpt } from '@ih-neo/history-context'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { localFailure, programReceipts } from '@ih-neo/local-session'

const positive = (n) => Number.isSafeInteger(n) && n > 0
const natural = (n) => Number.isSafeInteger(n) && n >= 0
const keyFormat = /^([1-9]\d{0,15})\.([a-f0-9]{64})(?:\.p([1-9]\d{0,5}))?$/
const terminal = new Set(['turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted'])
const lastBatch = new WeakMap()
const otherRoot = new Set(['read_source_file', 'search_source_text'])
const invalid = () => localFailure('INVALID_SOURCE_QUERY', '來源操作需要原會話的紀錄位置。')
const malformed = () => localFailure('SOURCE_RECEIPT_FORMAT', '這筆工具紀錄缺少可核對的檔案版本或位置。')
const stale = () => localFailure('STALE_SOURCE_RECEIPT', '此來源與目前會話的已提交紀錄不符。')

const compound = new WeakMap()
const inside = new WeakMap()
const isSource = (name) => otherRoot.has(name) ||
  ['read_file', 'search_text', 'find_references', 'read_references'].includes(name)
function programEntry(outer, part) {
  inside.set(part.result, part.call)
  return { anchor: outer.anchor + '.p' + part.index, record: { revision: outer.record.revision, fact: part.result } }
}
function sourceTool(f, lookup) {
  if (f.type !== 'tool/result') return
  if (inside.has(f)) return inside.get(f)
  let batch = lastBatch.get(lookup)
  if (batch?.revision !== f.request) {
    const req = lookup(f.request)?.record.fact
    if (req?.type !== 'tool/request') return
    batch = {
      revision: f.request,
      start: req.start,
      inputId: req.inputId,
      calls: new Map(
        req.calls
          .filter((c) => isSource(c.name) || c.name === 'run_code')
          .map((c) => [c.id, c]),
      ),
    }
    lastBatch.set(lookup, batch)
  }
  if (batch.start === f.start && batch.inputId === f.inputId) {
    const call = batch.calls.get(f.callId)
    if (call?.name === 'run_code') {
      if (!compound.has(f)) {
        const parts = programReceipts(call, f)?.filter(p => isSource(p.call.name) && !p.result.errorCode)
        compound.set(f, parts?.length ? { name: 'run_code', parts } : undefined)
      }
      return compound.get(f)
    }
    if (f.errorCode) return
    if (call?.name.endsWith('_references')) {
      try {
        const v = JSON.parse(f.content)
        if (v.kind !== 'symbol-references' || v.status !== 'completed') return
      } catch {
        return
      }
    }
    return call
  }
}
export function sourceLink(record, lookup, knownTurn) {
  if (!lookup) return
  const f = record.fact
  const tool = sourceTool(f, lookup)
  let kind = tool?.name.endsWith('_references')
    ? 'references'
    : tool?.name === 'search_text' || tool?.name === 'search_source_text'
      ? 'search'
      : tool
        ? 'read'
        : undefined
  if (!kind && terminal.has(f.type) && positive(f.start)) {
    if (knownTurn === true) kind = 'turn'
    else if (knownTurn === undefined)
      for (let i = record.revision - 1; i > f.start; i--) {
        const candidate = lookup(i)?.record.fact
        if (
          candidate?.start === f.start &&
          candidate.inputId === f.inputId &&
          sourceTool(candidate, lookup)
        ) {
          kind = 'turn'
          break
        }
      }
  }
  if (kind) {
    const anchor = lookup(record.revision)?.anchor
    if (anchor && otherRoot.has(tool?.name)) {
      try {
        const { sourceId, sourceName } = JSON.parse(f.content)
        if (
          typeof sourceId !== 'string' ||
          sourceId !== JSON.parse(tool.argumentsJson).sourceId ||
          typeof sourceName !== 'string'
        )
          return
        return { kind, anchor, sourceId, sourceName }
      } catch {
        return
      }
    }
    if (anchor) return { kind, anchor, ...(kind === 'references' && { tool: tool.name }) }
  }
}
export function sourceRevision(anchor) {
  const m = typeof anchor === 'string' && keyFormat.exec(anchor)
  if (!m || !positive(Number(m[1]))) throw invalid()
  return Number(m[1])
}
function entryFor(lookup, anchor) {
  const entry = lookup(sourceRevision(anchor))
  const parent = anchor.split('.p')[0]
  if (!entry || entry.anchor !== parent) throw stale()
  if (parent === anchor) return entry
  const index = Number(keyFormat.exec(anchor)[3])
  const part = sourceTool(entry.record.fact, lookup)?.parts?.find(p => p.index === index)
  if (!part) throw stale()
  return programEntry(entry, part)
}
function original(entry, call, binding, project) {
  // Reconstruct from the original committed call, never from UI file paths.
  const extra = otherRoot.has(call.name)
  const input = extra
    ? project?.decode(call, entry.record.fact.content)
    : {
        tool: call.name,
        argumentsJson: call.argumentsJson,
        content: entry.record.fact.content,
        proposal: !!binding,
      }
  if (!input) throw malformed()
  const data = decodeRecordedSource(input)
  if (!data) throw malformed()
  const origin = extra ? { sourceId: input.sourceId, sourceName: input.sourceName, currentPath: null } : {}
  return {
    ...data,
    items: data.items.map((i) => ({ ...i, ...origin, receipt: entry.anchor })),
    ...(data.note && {
      note: {
        ...data.note,
        ...(extra && { sourceName: input.sourceName }),
        receipt: entry.anchor,
        ...(data.coverage && { project: data.coverage.config }),
      },
    }),
  }
}
function focusItem(source, focus) {
  if (
    !focus ||
    typeof focus !== 'object' ||
    Array.isArray(focus) ||
    Object.keys(focus).some((k) => !['index', 'offset', 'bytes'].includes(k)) ||
    !natural(focus.index)
  )
    throw invalid()
  const item = source.items[focus.index]
  if (!item) throw invalid()
  if (focus.offset !== undefined || focus.bytes !== undefined) {
    if (source.kind !== 'read' || !natural(focus.offset) || !positive(focus.bytes) || focus.bytes > 8192)
      throw invalid()
    const slice = recordedExcerpt(source, focus, 8192)
    if (!slice || !slice.complete) throw invalid()
    return { item, content: slice.text, offset: slice.offset, bytes: slice.bytes }
  }
  return {
    item,
    content: source.kind === 'read' ? source.content : item.preview,
    offset: source.kind === 'read' ? item.offset : (item.previewOffset ?? null),
    bytes: source.kind === 'read' ? item.bytes : Buffer.byteLength(item.preview),
  }
}
function queryKeys(q, allowed) {
  if (!q || Object.keys(q).some((k) => !allowed.includes(k))) throw invalid()
}
function range(lookup, q) {
  const root = entryFor(lookup, q.anchor),
    f = root.record.fact
  const single = Boolean(sourceTool(f, lookup))
  if (!single && (!terminal.has(f.type) || !positive(f.start))) throw invalid()
  const last = single ? root.record.revision : root.record.revision - 1
  let first = single ? last : f.start + 1
  if (q.from !== undefined) {
    const from = entryFor(lookup, q.from),
      earlier = from.record.fact
    if (
      !single ||
      !sourceTool(earlier, lookup) ||
      earlier.inputId !== f.inputId ||
      earlier.start !== f.start ||
      from.record.revision > last
    )
      throw invalid()
    first = from.record.revision
  }
  return { root, f, first, last }
}
export async function listRecordedSources(lookup, binding, q, signal, project) {
  queryKeys(q, ['anchor', 'from', 'cursor', 'focus'])
  if (q.focus !== undefined) {
    if (q.from !== undefined || q.cursor !== undefined) throw invalid()
    const entry = entryFor(lookup, q.anchor),
      call = sourceTool(entry.record.fact, lookup)
    if (!call || call.parts) throw invalid()
    signal.throwIfAborted()
    const src = original(entry, call, binding, project)
    return { items: [focusItem(src, q.focus).item], notes: [], next: null }
  }
  const { root, f, first, last } = range(lookup, q),
    prefix = q.anchor + (q.from ? '~' + q.from : '') + ':'
  let rev = first,
    part = 0,
    index = 0
  if (q.cursor !== undefined) {
    if (typeof q.cursor !== 'string' || !q.cursor.startsWith(prefix)) throw invalid()
    const m = /^([1-9]\d{0,15})(?:\.p([1-9]\d{0,5}))?:(\d{1,3})$/.exec(q.cursor.slice(prefix.length))
    if (!m) throw invalid()
    rev = Number(m[1])
    part = Number(m[2] ?? 0)
    index = Number(m[3])
    if (!positive(rev) || rev < first || rev > last || index >= 100) throw invalid()
  }
  const items = [],
    notes = []
  for (let inspected = 0; rev <= last && inspected < 512; rev++, index = 0, inspected++) {
    if ((inspected & 31) === 0) {
      await yieldToHost()
      signal.throwIfAborted()
    }
    const e = rev === root.record.revision ? root : lookup(rev)
    if (!e) throw stale()
    const candidate = e.record.fact
    const call =
      candidate.start === f.start && candidate.inputId === f.inputId && sourceTool(candidate, lookup)
    if (!call) {
      if (index || part) throw invalid()
      continue
    }
    const pages = call.parts ?? [null]
    const position = part ? pages.findIndex(p => p?.index === part) : 0
    if (position < 0) throw invalid()
    part = 0
    for (let at = position; at < pages.length; at++, index = 0) {
      const piece = pages[at]
      const entry = piece ? programEntry(e, piece) : e
      const next = () => prefix + rev + (piece ? '.p' + piece.index : '') + ':' + index
      if (items.length + notes.length >= 24) return { items, notes, next: next() }
      let receipt
      try {
        receipt = original(entry, piece?.call ?? call, binding, project)
      } catch (error) {
        if (error.code !== 'SOURCE_RECEIPT_FORMAT') throw error
        notes.push({ receipt: entry.anchor, unavailable: true })
        continue
      }
      if (index && index >= receipt.items.length) throw invalid()
      if (receipt.note) notes.push(receipt.note)
      for (; index < receipt.items.length; index++) {
        if (items.length === 24) return { items, notes, next: next() }
        items.push(receipt.items[index])
      }
    }
    if (items.length + notes.length >= 24) {
      rev++
      index = 0
      break
    }
  }
  return { items, notes, next: rev <= last ? prefix + rev + ':' + index : null }
}
export async function openRecordedSource(lookup, binding, q, signal, read, project) {
  queryKeys(q, ['anchor', 'from', 'receipt', 'index', 'offset', 'focus'])
  const { root, f, first, last } = range(lookup, q)
  const entry = q.receipt === undefined ? root : entryFor(lookup, q.receipt),
    result = entry.record.fact,
    call = sourceTool(result, lookup)
  if (
    entry.record.revision < first ||
    entry.record.revision > last ||
    result.start !== f.start ||
    result.inputId !== f.inputId
  )
    throw invalid()
  if (inside.has(f) && entry.anchor !== root.anchor) throw invalid()
  if (!call || call.parts || !natural(q.index) || (q.offset !== undefined && !natural(q.offset))) throw invalid()
  const originalPage = original(entry, call, binding, project),
    item = originalPage.items[q.index]
  if (!item) throw invalid()
  const provenance =
    originalPage.kind === 'references' && originalPage.coverage ? { analysis: originalPage.coverage } : {}
  if (q.focus !== undefined) {
    if (
      q.from !== undefined ||
      q.offset !== undefined ||
      entry.anchor !== q.anchor ||
      q.focus?.index !== q.index
    )
      throw invalid()
    signal.throwIfAborted()
    const page = focusItem(originalPage, q.focus)
    return {
      ...item,
      ...provenance,
      state: 'excerpt',
      content: page.content,
      offset: page.offset,
      bytes: page.bytes,
    }
  }
  const search = originalPage.kind !== 'read'
  const start = search && item.offset - item.lineOffset < 4096 ? item.lineOffset : item.offset
  const offset = q.offset ?? start
  const args = {
    path: item.path,
    version: item.version,
    offset,
    ...(item.revision && { revision: item.revision }),
  }
  if (!search && q.offset === undefined) args.maxBytes = Math.min(65536, Math.max(4, item.bytes))
  signal.throwIfAborted()
  try {
    const file = item.sourceId
      ? await project.read(item.sourceId, args, signal)
      : await read(binding, args, signal)
    if (
      file.version !== item.version ||
      file.path !== item.path ||
      file.revision !== item.revision ||
      file.offset !== offset ||
      file.source !== item.source
    )
      throw localFailure('SOURCE_VERSION_MISMATCH', '讀回的來源與工具紀錄不同。')
    if (search && (item.offset > file.totalBytes || item.matchBytes > file.totalBytes - item.offset))
      throw localFailure('SOURCE_VERSION_MISMATCH', '命中位置超過此版本的檔案範圍。')
    if (!search && q.offset === undefined) {
      if (!file.content.startsWith(originalPage.content) || file.totalBytes !== item.totalBytes)
        throw localFailure('SOURCE_VERSION_MISMATCH', '讀回的內容與工具紀錄不同。')
      return {
        ...item,
        state: 'file',
        content: originalPage.content,
        offset,
        nextOffset: originalPage.nextOffset,
      }
    }
    return { ...item, ...file, ...provenance, state: 'file' }
  } catch (cause) {
    signal.throwIfAborted()
    return {
      ...item,
      state: 'recorded',
      ...provenance,
      code: typeof cause.code === 'string' ? cause.code : 'SOURCE_READ_FAILED',
      content: search ? item.preview : originalPage.content,
      offset: search ? item.previewOffset : item.offset,
    }
  }
}
