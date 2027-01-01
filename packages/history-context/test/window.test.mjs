import { expect, it } from 'vitest'
import { boundedHistory, historyByteBudget, openToolResultPages } from '@ih-neo/history-context'

const current = (text = '查詢下一步') => ({
  sessionId: 'one',
  inputId: 'now',
  start: 100000,
  text,
  signal: new AbortController().signal,
})
function turn(i, user = 'request ' + i, answer = 'answer ' + i, exchange = []) {
  const start = i * 12 + 2,
    messages = [{ role: 'user', content: user }, ...exchange, { role: 'assistant', content: answer }]
  return Object.freeze({
    inputId: 'i' + i,
    admitted: start - 1,
    start,
    end: start + messages.length - 1,
    messages: Object.freeze(messages.map((m) => Object.freeze(m))),
    revisions: Object.freeze(messages.map((_, j) => (j === 0 ? start - 1 : start + j))),
  })
}
const size = (m) => Buffer.byteLength(JSON.stringify(m))
it('keeps original revision coordinates distinct when an inherited and a local turn share the same number', async () => {
  const root = Object.freeze({ ...turn(1, 'parent question', 'parent answer'), sourceSessionId: 'ancestor' })
  const local = turn(1, 'local question', 'local answer')
  const owner = current(),
    plan = await boundedHistory(2)([root, local], owner)
  expect((await run(plan, 'read_history', { previous: true }, owner)).records.map((r) => r.text)).toEqual([
    'local question',
    'local answer',
  ])
  expect((await run(plan, 'read_history', { source: 'ancestor', revision: root.end }, owner)).text).toBe(
    'parent answer',
  )
  expect((await run(plan, 'read_history', { source: 'unknown', revision: root.end }, owner)).errorCode).toBe(
    'HISTORY_REF_UNAVAILABLE',
  )
})
it('recreates the same compacted prefix across a cold open and appends the new complete exchange', async () => {
  const turns = Array.from({ length: 42 }, (_, i) =>
    turn(i, 'user ' + String(i).padStart(2, '0'), 'A'.repeat(120)),
  )
  const budget = 2400
  const before = await boundedHistory(budget, { stablePrefix: true })(
    turns.slice(0, 40),
    current('a new question'),
  )
  const after = await boundedHistory(budget, { stablePrefix: true })(
    turns.slice(0, 41),
    current('different topic'),
  )
  expect(before.window.checkpoint).toBeGreaterThan(0)
  expect(after.window.checkpoint).toBe(before.window.checkpoint)
  expect(after.messages).toEqual([...before.messages, ...turns[40].messages])
  expect(after.window).toMatchObject({
    completedTurns: 41,
    includedTurns: before.window.includedTurns + 1,
    throughRevision: turns[40].end,
    selectedBytes: size(after.messages),
    previousTurn: { end: turns[40].end, retained: 'full' },
  })
  expect(size(after.messages)).toBeLessThanOrEqual(budget)
})
it('reserves the immediately preceding dialogue even when it exceeds the soft recent share', async () => {
  const old = turn(0, '上一件已完成的工作' + '舊'.repeat(52), '已收到輸出、確認通過。')
  const other = turn(1, '測試介面', '只顯示上面兩行。')
  const last = turn(2, '請看這張圖' + '甲'.repeat(120), '要比較貼上和送出的位元組。' + '乙'.repeat(107))
  const image = { sha256: 'a'.repeat(64), bytes: 14000, width: 680, height: 270, mediaType: 'image/png' }
  const user = { ...last.messages[0], images: [image], imageInputId: last.inputId }
  const latest = { ...last, messages: [user, last.messages[1]] }
  const expected = [{ ...user, imageDelivery: 'reference' }, last.messages[1]]
  const budget = 1200
  expect(size(expected)).toBeGreaterThan(budget * 0.62)
  expect(size(expected)).toBeLessThanOrEqual(budget)
  const plan = await boundedHistory(budget)([old, other, latest], current('接續你剛才的結論'))
  expect(plan.messages.slice(-2)).toEqual(expected)
  expect(plan.window.previousTurn).toEqual({
    admitted: latest.admitted,
    lastUser: latest.admitted,
    end: latest.end,
    retained: 'dialogue',
  })
  expect(size(plan.messages)).toBe(plan.window.selectedBytes)
  expect(plan.window.selectedBytes).toBeLessThanOrEqual(budget)
})

it('retains applied user steering in compacted dialogue and points to the real archived predecessor when the pair cannot fit', async () => {
  const first = turn(0, 'Old request', 'Old reply')
  const latest = turn(1, 'Read the file', 'The corrected conclusion.', [
    { role: 'assistant', content: '', toolCalls: [{ id: 'read', name: 'read_file', argumentsJson: '{}' }] },
    { role: 'tool', callId: 'read', content: '證'.repeat(4000) },
    { role: 'user', content: 'Include the byte count.' },
    { role: 'user', content: 'Actually use the clipboard as the source.' },
  ])
  const turns = [first, latest],
    owner = current()
  const fit = await boundedHistory(700)(turns, owner)
  expect(fit.messages.filter((m) => latest.messages.includes(m))).toEqual(
    latest.messages.filter((m, i) => m.role === 'user' || i === latest.messages.length - 1),
  )
  expect(fit.window.previousTurn.lastUser).toBe(latest.revisions.at(-2))
  const tiny = await boundedHistory(2)(turns, owner)
  expect(tiny.messages).toEqual([])
  expect(tiny.window.previousTurn).toEqual({
    admitted: latest.admitted,
    lastUser: latest.revisions.at(-2),
    end: latest.end,
    retained: 'archived',
  })
  const read = await run(
    tiny,
    'read_history',
    { revisions: [tiny.window.previousTurn.lastUser, tiny.window.previousTurn.end] },
    owner,
  )
  expect(read.records.map((r) => r.text)).toEqual([
    'Actually use the clipboard as the source.',
    'The corrected conclusion.',
  ])
  const previous = await run(tiny, 'read_history', { previous: true }, owner)
  expect(previous.records.map((r) => [r.revision, r.text])).toEqual([
    [latest.admitted, 'Read the file'],
    [latest.revisions.at(-2), 'Actually use the clipboard as the source.'],
    [latest.end, 'The corrected conclusion.'],
  ])
  expect(await run(tiny, 'read_history', { previous: true, revision: first.admitted }, owner)).toMatchObject({
    errorCode: 'INVALID_HISTORY_ARGUMENTS',
  })
})

it('applies the same continuity rule with the product default and identifies an explicit override of the same size', async () => {
  const bytes = 96 * 1024
  const old = turn(0, 'Old', 'old result '.repeat(2550))
  const latest = turn(1, '最新工作' + '註'.repeat(12000), '最新結果' + '答'.repeat(13000), [
    { role: 'assistant', content: '', toolCalls: [{ id: 'read', name: 'read_file', argumentsJson: '{}' }] },
    { role: 'tool', callId: 'read', content: 'file content '.repeat(8500) },
  ])
  const expected = [latest.messages[0], latest.messages.at(-1)]
  expect(size(expected)).toBeGreaterThan(bytes * 0.62)
  expect(size(expected)).toBeLessThanOrEqual(bytes)
  const normal = await boundedHistory()([old, latest], current('接續上個結果'))
  const explicit = await boundedHistory(bytes)([old, latest], current('接續上個結果'))
  expect(normal.messages).toEqual(expected)
  expect(explicit.messages).toEqual(expected)
  expect(normal.window).toMatchObject({
    configuredBytes: bytes,
    budgetSource: 'default',
    previousTurn: { retained: 'dialogue', end: latest.end },
  })
  expect(explicit.window.budgetSource).toBe('explicit')
  const constrained = await boundedHistory()([old, latest], {
    ...current(),
    maxHistoryBytes: 2,
    fitReason: 'request-bytes',
  })
  expect(constrained.window).toMatchObject({
    budgetSource: 'default',
    budgetBytes: 2,
    configuredBytes: bytes,
    reason: 'request-bytes',
    previousTurn: { retained: 'archived' },
  })
})
it('budgets prior image data and retains the exact text and image receipt when only dialogue fits', async () => {
  const base = turn(0, 'what is here?', 'answer')
  const ref = { sha256: 'b'.repeat(64), bytes: 900000, width: 700, height: 400, mediaType: 'image/png' }
  const m = { ...base.messages[0], images: [ref], imageInputId: base.inputId }
  const previous = { ...base, messages: [m, base.messages[1]] }
  const plan = await boundedHistory(1024)([previous], current())
  expect(plan.messages[0]).toEqual({ ...m, imageDelivery: 'reference' })
  expect(plan.window.selectedBytes).toBe(size(plan.messages))
  expect(plan.window.fullBytes).toBe(size(previous.messages) + 4 * Math.ceil(ref.bytes / 3))
  expect(m).not.toHaveProperty('imageDelivery')
})
const run = async (plan, name, args, owner) => {
  const r = await plan.tools
    .find((t) => t.definition.name === name)
    .execute(args, { ...owner, request: owner.start + 1, callId: 'lookup' })
  return r.errorCode ? r : JSON.parse(r.content)
}

it('shortens only the recall descriptions when fitting a hard request byte limit', async () => {
  const select = boundedHistory(2)
  const turns = [turn(0)]
  const owner = current()
  const definitions = async (fitReason) => {
    const plan = await select(turns, { ...owner, fitReason })
    return plan.tools.map((t) => t.definition)
  }
  const normal = await definitions()
  const compact = await definitions('request-bytes')
  expect(await definitions('estimated-input')).toEqual(normal)
  expect(await boundedHistory()(turns, { ...owner, fitReason: 'request-bytes' })).toBeUndefined()
  const contract = (tools) =>
    JSON.stringify(tools, (key, value) => (key === 'description' ? undefined : value))
  expect(contract(compact)).toBe(contract(normal))
  expect(size(normal) - size(compact)).toBeGreaterThanOrEqual(250)
  const [search, read] = compact
  expect(search.description).toMatch(/literal query.*before=nextBefore/)
  for (const hint of ['original', 'revision', 'revisions', 'previous=true', 'nextIndex', 'nextOffset']) {
    expect(read.description).toContain(hint)
  }
})

it('recalls the full receipt and previous exchange with original roles under a byte limit', async () => {
  const receipt = '[A.+]' + '原文'.repeat(200)
  const original = turn(0, 'Read', 'Done', [
    { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'read_file', argumentsJson: '{}' }] },
    { role: 'tool', callId: 'c', content: receipt },
  ])
  const latest = turn(1, 'Review', 'Verified', [{ role: 'user', content: 'Check again' }])
  const owner = { ...current(), fitReason: 'request-bytes' }
  const plan = await boundedHistory(2)([{ ...original, sourceSessionId: 'parent' }, latest], owner)
  for (const { definition } of plan.tools) {
    expect(definition.inputSchema.properties.source.type).toBe('string')
  }
  const hit = await run(plan, 'search_history', { source: 'parent', query: '[A.+]' }, owner)
  expect(hit.matches).toMatchObject([{ role: 'tool', tool: 'read_file', complete: false }])
  const ref = { source: hit.source, revision: hit.matches[0].revision }
  expect(await run(plan, 'read_history', ref, owner)).toMatchObject({
    source: 'parent',
    role: 'tool',
    tool: 'read_file',
    text: receipt,
    nextOffset: null,
  })
  const previous = await run(plan, 'read_history', { previous: true }, owner)
  expect(previous.records.map((r) => [r.role, r.text])).toEqual(
    latest.messages.map((m) => [m.role, m.content]),
  )
})

it('preserves small histories and measures escaped, multibyte JSON at the exact boundary', async () => {
  const turns = [turn(0, '文字😀"\\\n', 'a\u0000\ud800')],
    cost = size(turns[0].messages)
  expect(await boundedHistory(cost)(turns, current())).toBeUndefined()
  const p = await boundedHistory(cost - 1)(turns, current())
  expect(p.window).toMatchObject({ fullBytes: cost, selectedBytes: size(p.messages), budgetBytes: cost - 1 })
  expect(p.window.selectedBytes).toBeLessThanOrEqual(cost - 1)
  expect(() => historyByteBudget(1)).toThrow()
})
it('keeps the original task, recent dialogue and earlier matches without splitting a live tool exchange', async () => {
  const turns = Array.from({ length: 120 }, (_, i) => turn(i, 'request ' + i, 'answer '.repeat(45)))
  turns[0] = turn(0, 'Keep traces local', 'Agreed.')
  turns[38] = turn(38, '海棠校驗規格 ORBIT-9', '原來的資料格式')
  turns[119] = turn(119, 'latest question', 'latest answer', [
    {
      role: 'assistant',
      content: 'reading',
      toolCalls: [{ id: 'c', name: 'read_file', argumentsJson: '{"path":"large"}' }],
    },
    { role: 'tool', callId: 'c', content: '中😀'.repeat(2000) },
  ])
  const p = await boundedHistory(2400)(turns, current('請延續 ORBIT-9 海棠校驗規格'))
  expect(p.messages).toContain(turns[0].messages[0])
  expect(p.messages).toContain(turns[38].messages[0])
  expect(p.messages.at(-1)).toBe(turns[119].messages.at(-1))
  expect(p.messages).not.toContain(turns[119].messages[1])
  expect(p.messages).not.toContain(turns[119].messages[2])
  expect(p.window.dialogueOnlyTurns).toBeGreaterThan(0)
  expect(size(p.messages)).toBe(p.window.selectedBytes)
  expect(p.window.selectedBytes).toBeLessThanOrEqual(2400)
  expect(turns[119].messages[2].content).toHaveLength(6000)
})
it('looks up original tool evidence by name and revision, and pages literal text without splitting Unicode pairs', async () => {
  const marker = '原件😀[A.+]尾\ud800'
  const batch = (name, content) => [
    { role: 'assistant', content: '', toolCalls: [{ id: 'same', name, argumentsJson: '{"x":"y"}' }] },
    { role: 'tool', callId: 'same', content, errorCode: 'EXAMPLE' },
  ]
  const turns = [
    turn(0, '開工', 'done', batch('verify_tests', marker)),
    turn(1, 'reported', 'done', batch('read_history', marker)),
    turn(2, 'live readback', 'reported', batch('read_tool_result', marker)),
    turn(3, 'last', 'ok'),
  ]
  const owner = current(),
    p = await boundedHistory(2)(turns, owner)
  const search = await run(p, 'search_history', { query: '[a.+]', tool: 'verify_tests' }, owner)
  expect(search.matches).toHaveLength(1)
  const ref = turns[0].revisions[2]
  expect(search.matches[0]).toMatchObject({
    revision: ref,
    tool: 'verify_tests',
    requestRevision: turns[0].revisions[1],
    errorCode: 'EXAMPLE',
  })
  const plain = await run(p, 'search_history', { query: '[A.+]' }, owner)
  expect(plain.matches.map((m) => m.revision)).toEqual([ref])
  const all = await run(p, 'search_history', { query: '[A.+]', turnEnd: turns[1].end }, owner)
  expect(all.matches[0].tool).toBe('read_history')
  const reread = await run(p, 'search_history', { query: '[A.+]', tool: 'read_tool_result' }, owner)
  expect(reread.matches[0].revision).toBe(turns[2].revisions[2])
  let offset = 0,
    text = ''
  do {
    const next = await run(p, 'read_history', { revision: ref, offset, limit: 3 }, owner)
    text += next.text
    offset = next.nextOffset
  } while (offset !== null)
  expect(text).toBe(marker)
  expect((await run(p, 'read_history', { revision: ref, offset: 3 }, owner)).errorCode).toBe(
    'INVALID_HISTORY_ARGUMENTS',
  )
  const calls = await run(p, 'read_history', { revision: turns[0].revisions[1], field: 'calls' }, owner)
  expect(JSON.parse(calls.text)).toEqual(turns[0].messages[1].toolCalls)
  for (const foreign of [
    { ...owner, sessionId: 'other' },
    { ...owner, start: 1 },
    { ...owner, inputId: 'other' },
    current(),
  ]) {
    expect((await run(p, 'read_history', { revision: ref }, foreign)).errorCode).toBe(
      'HISTORY_REF_UNAVAILABLE',
    )
  }
  expect((await run(p, 'read_history', { revision: 99999 }, owner)).errorCode).toBe('HISTORY_REF_UNAVAILABLE')
  expect((await run(p, 'search_history', { query: 'x', sessionId: 'other' }, owner)).errorCode).toBe(
    'INVALID_HISTORY_ARGUMENTS',
  )
})
it('has a stable exclusive cursor even when a queued admission preceded the preceding turn end', async () => {
  const turns = [turn(10), turn(11), turn(12)].map((t, i) => ({ ...t, revisions: [3 - i, t.end] }))
  const owner = current(),
    p = await boundedHistory(2)(turns, owner)
  const found = []
  let before
  do {
    const page = await run(p, 'search_history', { limit: 2, ...(before && { before }) }, owner)
    found.push(...page.matches.map((x) => x.revision))
    before = page.nextBefore
  } while (before !== null)
  expect(found).toEqual(turns.flatMap((t) => t.revisions).sort((a, b) => b - a))
})

it('pages large positive search limits from the model without losing or repeating a user revision', async () => {
  const turns = Array.from({ length: 25 }, (_, i) => turn(i, 'surrogate rule ' + i))
  const owner = current()
  const plan = await boundedHistory(2)(turns, owner)
  const filter = { role: 'user', query: 'surrogate' }
  const first = await run(plan, 'search_history', { ...filter, limit: 30 }, owner)
  expect(first.matches).toHaveLength(12)
  const second = await run(plan, 'search_history', { ...filter, before: first.nextBefore, limit: 50 }, owner)
  expect(second.matches).toHaveLength(12)
  const last = await run(plan, 'search_history', { ...filter, before: second.nextBefore, limit: 20 }, owner)
  expect(last.matches).toHaveLength(1)
  expect(last.nextBefore).toBeNull()
  expect([...first.matches, ...second.matches, ...last.matches].map((m) => m.revision)).toEqual(
    turns.map((t) => t.admitted).reverse(),
  )
  for (const limit of [0, -1, 2.5, '30', Number.MAX_SAFE_INTEGER + 1]) {
    expect((await run(plan, 'search_history', { limit }, owner)).errorCode).toBe('INVALID_HISTORY_ARGUMENTS')
  }
})

it('pages an oversized read on a Unicode boundary and reconstructs the verbatim original', async () => {
  const content = 'a'.repeat(4095) + '😀' + '尾'
  const source = turn(0, content)
  const owner = current()
  const plan = await boundedHistory(2)([source], owner)
  const args = { revision: source.admitted, limit: 9000 }
  const first = await run(plan, 'read_history', args, owner)
  expect(first.nextOffset).toBe(4095)
  const second = await run(plan, 'read_history', { ...args, offset: first.nextOffset }, owner)
  expect(second.nextOffset).toBeNull()
  expect(first.text + second.text).toBe(content)
  expect((await run(plan, 'read_history', { ...args, limit: 1 }, owner)).errorCode).toBe(
    'INVALID_HISTORY_ARGUMENTS',
  )
})

it('labels complete search fields and distinguishes an original excerpt from a complete quotation', async () => {
  const owner = current()
  const short = '決定：來源原文。'
  const long = 'a'.repeat(250) + short + 'b'.repeat(260)
  const plan = await boundedHistory(2)([turn(0, short), turn(1, long)], owner)
  const result = await run(plan, 'search_history', { query: short, role: 'user' }, owner)
  expect(result.matches[0]).toMatchObject({ complete: false, totalUnits: long.length })
  expect(result.matches[0].offset).toBeGreaterThan(0)
  expect(result.matches[1]).toMatchObject({
    offset: 0,
    complete: true,
    totalUnits: short.length,
    snippet: short,
  })
})

it('reads independent revisions in request order within one shared page and preserves per-record provenance', async () => {
  const owner = current()
  const tools = [
    { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'verify_tests', argumentsJson: '{}' }] },
    { role: 'tool', callId: 'c', content: 'original failure', errorCode: 'TEST_FAILED' },
  ]
  const turns = [turn(0, 'u0', 'done', tools), ...Array.from({ length: 15 }, (_, i) => turn(i + 1))]
  const plan = await boundedHistory(2)(turns, owner)
  const refs = [turns[0].revisions[2], 99999, ...turns.map((t) => t.admitted), turns[0].admitted]
  const all = []
  let pending = refs
  do {
    const page = await run(plan, 'read_history', { revisions: pending }, owner)
    expect(page.records.length).toBeLessThanOrEqual(12)
    all.push(...page.records)
    pending = page.nextIndex === null ? [] : pending.slice(page.nextIndex)
  } while (pending.length)
  expect(all.map((r) => r.revision)).toEqual(refs)
  expect(all[0]).toMatchObject({
    role: 'tool',
    tool: 'verify_tests',
    errorCode: 'TEST_FAILED',
    text: 'original failure',
  })
  expect(all[1]).toMatchObject({ readError: 'HISTORY_REF_UNAVAILABLE' })
  expect(all[2].text).toBe('u0')
  expect(all.at(-1)).toEqual(all[2])
  for (const args of [{ revisions: [] }, { revision: 1, revisions: [1] }, { revisions: ['1'] }]) {
    expect((await run(plan, 'read_history', args, owner)).errorCode).toBe('INVALID_HISTORY_ARGUMENTS')
  }
  expect((await run(plan, 'read_history', { revisions: [1] }, current())).errorCode).toBe(
    'HISTORY_REF_UNAVAILABLE',
  )
})

it('keeps batched text within the shared 4096 UTF-16 units and can resume each original record', async () => {
  const owner = current()
  const text = '中😀'.repeat(2000)
  const source = [turn(0, text), turn(1, text), turn(2, text)]
  const plan = await boundedHistory(2)(source, owner)
  const page = await run(
    plan,
    'read_history',
    { revisions: source.map((t) => t.admitted), limit: 9000 },
    owner,
  )
  expect(page.records.reduce((n, p) => n + p.text.length, 0)).toBeLessThanOrEqual(4096)
  for (const p of page.records) {
    expect(p.text.length).toBeGreaterThan(0)
    const rest = await run(plan, 'read_history', { revision: p.revision, offset: p.nextOffset }, owner)
    expect(p.text + rest.text).toBe(text.slice(0, p.text.length + rest.text.length))
    expect(p.text.isWellFormed()).toBe(true)
    expect(rest.text.isWellFormed()).toBe(true)
  }
})

it('reads an exact large committed result only in its original live claim, including refusal evidence', async () => {
  let active = true
  const owner = { ...current(), isActive: () => active }
  const pager = openToolResultPages(owner)
  const full = 'a'.repeat(38000) + '記號😀\ud800尾'
  expect(pager.present(6, 'producer', { content: 'small' })).toBeUndefined()
  expect(pager.present(6, 'read_file', { content: 'a'.repeat(32768) })).toBeUndefined()
  const ref = JSON.parse(pager.present(7, 'producer', { content: full, errorCode: 'PARTIAL_RESULT' }))
  expect(ref).toMatchObject({ excerpt: true, revision: 7, tool: 'producer', totalUnits: full.length })
  expect(ref.text).toBe(full.slice(0, ref.nextOffset))
  const query = { revision: 7, find: '記號', limit: 9999 }
  const page = async (args, ctx = owner) => pager.reader.execute(args, { ...ctx, request: 9, callId: 'read' })
  const result = JSON.parse((await page(query)).content)
  const entire = JSON.parse((await page({ revision: 7, whole: true })).content)
  expect(entire).toMatchObject({
    text: full,
    offset: 0,
    nextOffset: null,
    contentJsonSha256: ref.contentJsonSha256,
  })
  for (const extra of [{ offset: 0 }, { find: '記號' }, { limit: 50 }]) {
    expect((await page({ revision: 7, whole: true, ...extra })).errorCode).toBe(
      'INVALID_TOOL_RESULT_ARGUMENTS',
    )
  }
  expect(result).toMatchObject({
    offset: 38000,
    text: '記號😀\ud800尾',
    contentJsonSha256: ref.contentJsonSha256,
    errorCode: 'PARTIAL_RESULT',
  })
  expect(JSON.parse((await page({ ...query, find: 'missing' })).content).found).toBe(false)
  expect((await page({ revision: 7, offset: 38003 })).errorCode).toBe('INVALID_TOOL_RESULT_ARGUMENTS')
  expect(pager.present(9, 'read_tool_result', { content: full })).toBeUndefined()
  for (const ctx of [
    { ...owner, sessionId: 'other' },
    { ...owner, inputId: 'other' },
    { ...owner, start: 88 },
    current(),
  ]) {
    expect((await page(query, ctx)).errorCode).toBe('TOOL_RESULT_UNAVAILABLE')
  }
  active = false
  expect((await page(query)).errorCode).toBe('TOOL_RESULT_UNAVAILABLE')
})
