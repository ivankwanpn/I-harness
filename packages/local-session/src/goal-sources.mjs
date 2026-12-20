import { readSelectedTextRecords } from '@ih-neo/commit-log-journal'
import { decodeRecordedSource, recordedExcerpt } from '@ih-neo/history-context'
import { goalDigest } from './goal-run-store.mjs'
import { localFailure } from './resource.mjs'
import { programReceipts } from './ptc-receipts.mjs'
const catalogs = new WeakMap()
const fail = (c, m) => {
  throw localFailure(c, m)
}
const natural = (n) => Number.isSafeInteger(n) && n >= 0
const sourceTool = (n) => ['read_file', 'search_text', 'find_references', 'read_references'].includes(n)
// A page or a replay can describe a previous job but cannot renew its evidence. Include
// earlier rounds so a saved goal cannot promote such a page after restarting the host.
const indirectTools = new Set([
  'read_job',
  'read_command_output',
  'read_tool_result',
  'read_saved_output',
  'write_project_input',
])
const shape = (o, keys) =>
  !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k))
export const goalToolKey = (number, request, call) => 'round:' + number + '/tool:' + request + '/' + call
const baseDigest = (c, f) => goalDigest([c.name, c.argumentsJson, f.errorCode ?? null, f.content])
const invalid = () =>
  fail(
    'INVALID_GOAL_CITATION',
    'Use a recorded source ID and an exact quote, search hit, or recorded byte range.',
  )
const absent = () =>
  fail(
    'GOAL_SOURCE_UNAVAILABLE',
    'This source is not a successful file read or search belonging to the selected goal.',
  )
const notObserved = () =>
  fail(
    'GOAL_QUOTE_NOT_OBSERVED',
    'The selected text or range does not appear in the original recorded slice.',
  )
const lead = (text, n) => {
  const a = Array.from(text)
  return a.length <= n ? text : a.slice(0, n).join('') + '…'
}
const rangeId = (base, offset, bytes) => 'bytes:' + offset + '+' + bytes + '@' + base
const hitId = (base, index) => 'hit:' + index + '@' + base
function ref(id) {
  if (typeof id !== 'string') return
  if (id.startsWith('round:')) return { base: id }
  const m = /^(?:bytes:(0|[1-9]\d*)\+([1-9]\d*)|hit:(0|[1-9]\d*))@(round:[\s\S]+)$/u.exec(id)
  if (!m) return
  if (m[3] !== undefined) {
    const index = Number(m[3])
    return natural(index) ? { base: m[4], selector: { index } } : undefined
  }
  const offset = Number(m[1]),
    bytes = Number(m[2])
  return natural(offset) && natural(bytes) && bytes <= 8192
    ? { base: m[4], selector: { index: 0, offset, bytes } }
    : undefined
}
/** Resolve only native tool results from admitted rounds of this goal, even when call IDs recur. */
export function goalSources(log, data) {
  const raw = log.records(),
    head = raw.length - 1 + '.' + raw.at(-1)?.digest,
    birth = '0.' + raw[0]?.digest,
    gid = data.state.goalId,
    registered = data.roundsByGoal.get(gid) ?? new Set()
  const prior = catalogs.get(data),
    same = prior?.goal === gid && prior.birth === birth && prior.registered === registered.size
  if (same && prior.head === head) return prior.index
  // A previously opened reader can finish later with an earlier immutable view.
  const extend = same && prior.length <= raw.length
  const shared = extend
    ? prior
    : { rows: new Map(), calls: new Map(), groups: new Map(), indirect: new Set() }
  const { rows, calls, groups, indirect } = shared
  const packet = readSelectedTextRecords(log, { inputIds: registered, ...(extend && { after: prior.head }) })
  for (const { record, anchor } of packet.records) {
    const { revision, fact } = record
    if (!groups.has(fact.inputId)) groups.set(fact.inputId, [])
    groups.get(fact.inputId).push(record)
    const round = data.rounds.get(fact.inputId)
    if (round?.goalId !== gid) continue
    if (fact.type === 'tool/request') {
      for (const c of fact.calls)
        if (indirectTools.has(c.name)) indirect.add(goalToolKey(round.number, revision, c.id))
      const chosen = fact.calls.filter((c) => sourceTool(c.name) || c.name === 'run_code')
      if (chosen.length)
        calls.set(revision, {
          start: fact.start,
          inputId: fact.inputId,
          items: new Map(chosen.map((c) => [c.id, c])),
        })
      continue
    }
    if (fact.type !== 'tool/result') continue
    const batch = calls.get(fact.request),
      call = batch?.items.get(fact.callId)
    if (!call || batch.start !== fact.start || batch.inputId !== fact.inputId) continue
    if (call.name === 'run_code') {
      const effects = programReceipts(call, fact) ?? []
      const group = groups.get(fact.inputId)
      group[group.length - 1] = { ...record, effects }
      for (const item of effects) {
        const id = goalToolKey(round.number, fact.request, item.call.id)
        if (indirectTools.has(item.call.name)) indirect.add(id)
        if (item.result.errorCode || !sourceTool(item.call.name)) continue
        rows.set(id, {
          id, round: round.number, anchor: anchor + '.p' + item.index,
          call: item.call, fact: item.result,
        })
      }
      continue
    }
    if (fact.errorCode) continue
    const id = goalToolKey(round.number, fact.request, fact.callId)
    rows.set(id, { id, round: round.number, anchor, call, fact })
  }
  const proposal = !!log.header().proposal
  function read(id) {
    const r = rows.get(id)
    if (!r) return
    if (!Object.hasOwn(r, 'decoded'))
      r.decoded = decodeRecordedSource({
        tool: r.call.name,
        argumentsJson: r.call.argumentsJson,
        content: r.fact.content,
        proposal,
      })
    if (!r.decoded) return
    r.digest ??= baseDigest(r.call, r.fact)
    return r
  }
  function evidence(id) {
    const spec = ref(id)
    if (!spec) return
    const r = read(spec.base)
    if (!r) return
    const src = r.decoded,
      i = spec.selector?.index ?? 0,
      item = src.items[i]
    if (!spec.selector) {
      if (src.kind === 'read') {
        const h = recordedExcerpt(src, { index: 0 }, 1200)
        if (!h || !item) return
        return {
          id,
          digest: r.digest,
          label: '讀取 ' + item.path,
          summary:
            '讀取 ' +
            item.path +
            '（從 byte ' +
            item.offset +
            '，已記錄 ' +
            item.bytes +
            ' bytes）\n' +
            h.text +
            (h.complete ? '' : '…'),
          usable: true,
          source: { anchor: r.anchor, focus: { index: 0 } },
          coverage: { kind: 'read', offset: item.offset, bytes: item.bytes, previewOnly: !h.complete },
        }
      }
      if (src.kind === 'references' && !src.items.length) return
      const samples = src.items
        .slice(0, 6)
        .map(
          (i) => '[' + i.index + '] ' + i.path + ':' + i.line + ':' + i.column + ' ' + lead(i.preview, 136),
        )
      return {
        id,
        digest: r.digest,
        label: (src.kind === 'references' ? '符號引用 · ' : '搜尋 · ') + (src.items[0]?.path ?? '工作區'),
        summary:
          (src.kind === 'references' ? '符號引用，本頁有 ' : '搜尋收據，當時有 ') +
          src.items.length +
          ' 筆命中。' +
          (src.kind === 'references' && src.coverage
            ? '這次分析選用 ' +
              src.coverage.config +
              '，涵蓋 ' +
              src.coverage.programs +
              ' 個專案、' +
              src.coverage.files +
              ' 個來源檔。'
            : '') +
          (samples.length ? '\n' + samples.join('\n') : '') +
          (src.items.length > samples.length
            ? '\n另有 ' + (src.items.length - samples.length) + ' 筆可依索引引用。'
            : ''),
        usable: true,
        source: { anchor: r.anchor },
        coverage: {
          kind: src.kind,
          ...(src.kind === 'references' && src.coverage && { analysis: src.coverage }),
          hits: src.items.length,
          partial: !!(src.note?.omitted || src.note?.continued),
        },
      }
    }
    if (
      !item ||
      (src.kind !== 'read' && spec.selector.offset !== undefined) ||
      (src.kind === 'read' && spec.selector.offset === undefined)
    )
      return
    const h = recordedExcerpt(src, spec.selector, 8192)
    if (!h || (src.kind === 'read' && (!h.complete || h.bytes !== spec.selector.bytes))) return
    const search = src.kind !== 'read',
      label = search
        ? item.path + ':' + item.line + ':' + item.column
        : item.path + ' · byte ' + h.offset + '–' + (h.offset + h.bytes)
    return {
      id,
      digest: goalDigest([r.digest, spec.selector, h.text]),
      label,
      summary: label + '\n' + h.text,
      usable: true,
      source: { anchor: r.anchor, focus: spec.selector },
      coverage: search
        ? {
            kind: src.kind === 'references' ? 'symbol-reference' : 'search-hit',
            ...(src.kind === 'references' && src.coverage && { analysis: src.coverage }),
            index: i,
            line: item.line,
            column: item.column,
            previewOnly: true,
          }
        : { kind: 'exact-bytes', offset: h.offset, bytes: h.bytes },
    }
  }
  function select(c) {
    if (!shape(c, ['id', 'index', 'quote', 'offset', 'bytes']) || typeof c.id !== 'string') invalid()
    const r = read(c.id)
    if (!r) absent()
    const s = r.decoded
    if (s.kind !== 'read') {
      if (!natural(c.index) || Object.keys(c).length !== 2) invalid()
      return evidence(hitId(c.id, c.index)) ?? notObserved()
    }
    if (c.index !== undefined && c.index !== 0) invalid()
    const i = s.items[0]
    if (c.quote !== undefined) {
      if (
        typeof c.quote !== 'string' ||
        !c.quote.length ||
        !c.quote.isWellFormed() ||
        Buffer.byteLength(c.quote) > 8192 ||
        c.bytes !== undefined
      )
        invalid()
      const text = s.content,
        n = Buffer.byteLength(c.quote)
      let off = c.offset
      if (off === undefined) {
        const at = text.indexOf(c.quote)
        if (at < 0) notObserved()
        if (text.indexOf(c.quote, at + 1) >= 0)
          fail(
            'GOAL_QUOTE_AMBIGUOUS',
            'This text occurs more than once in the recorded slice. Provide its exact absolute byte offset or quote more surrounding text.',
          )
        off = i.offset + Buffer.byteLength(text.slice(0, at))
      }
      if (!natural(off)) invalid()
      const sel = { index: 0, offset: off, bytes: n },
        piece = recordedExcerpt(s, sel, 8192)
      if (!piece || piece.text !== c.quote) notObserved()
      return evidence(rangeId(c.id, off, n)) ?? notObserved()
    }
    if (c.offset !== undefined || c.bytes !== undefined) {
      if (!natural(c.offset) || !natural(c.bytes) || !c.bytes || c.bytes > 8192) invalid()
      return evidence(rangeId(c.id, c.offset, c.bytes)) ?? notObserved()
    }
    return evidence(c.id) ?? absent()
  }
  function page({ before, limit = 12 } = {}) {
    const nested = typeof before === 'string' && /^[1-9]\d{0,15}\.[a-f0-9]{64}\.p[1-9]\d{0,5}$/.test(before)
    if (!natural(limit) || !limit || limit > 24 ||
        (!nested && before !== undefined && (!natural(before) || before < 1)))
      invalid()
    const list = [...rows.values()].reverse(),
      items = []
    let next = null
    const start = nested ? list.findIndex((r) => r.anchor === before) + 1 : 0
    if (nested && !start) invalid()
    for (const r of list.slice(start)) {
      const at = Number(r.anchor.split('.')[0])
      if (!nested && before !== undefined && at >= before) continue
      const e = evidence(r.id)
      if (!e) continue
      if (items.length === limit) {
        const last = items.at(-1).source.anchor
        next = last.includes('.p') ? last : Number(last.split('.')[0])
        break
      }
      items.push({ ...e, round: r.round })
    }
    return { items, next }
  }
  const index = {
    evidence,
    select,
    page,
    isIndirect: (id) => indirect.has(id),
    entriesFor: (input) => groups.get(input) ?? [],
  }
  if (!same || prior.length <= raw.length)
    catalogs.set(data, {
      ...shared,
      birth: packet.birth,
      head: packet.head,
      goal: gid,
      registered: registered.size,
      length: raw.length,
      index,
    })
  return index
}
