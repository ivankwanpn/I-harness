import { expect, it } from 'vitest'
import { openActiveTurnWindow } from '@ih-neo/history-context'

const entry = (revision, message, originalResult) => ({ revision, message, originalResult })
const user = (revision, content, extra) => entry(revision, { role: 'user', content, ...extra })
const call = (id, name = 'inspect', argumentsJson = '{}') => ({ id, name, argumentsJson })
const request = (revision, calls, content = '') =>
  entry(revision, { role: 'assistant', content, toolCalls: calls })
const result = (revision, callId, content, errorCode, originalResult) =>
  entry(
    revision,
    {
      role: 'tool',
      callId,
      content,
      ...(errorCode && { isError: true, errorCode }),
    },
    originalResult,
  )
const bytes = (messages) =>
  Buffer.byteLength(JSON.stringify(messages)) +
  messages.reduce(
    (n, m) =>
      n +
      (m.role === 'assistant' || m.imageDelivery === 'reference'
        ? 0
        : (m.images ?? []).reduce((a, i) => a + 4 * Math.ceil(i.bytes / 3), 0)),
    0,
  )
const read = (request, field, options) => ({ kind: 'read', request, field, ...options })
const list = (fromBatch, throughBatch, options) => ({ kind: 'list', fromBatch, throughBatch, ...options })
const long = '始😀'.repeat(900)

function live() {
  const controller = new AbortController()
  let active = true
  const identity = { sessionId: 'session', inputId: 'input', start: 5, signal: controller.signal }
  const scope = { ...identity, request: 9000, callId: 'reader-call' }
  const window = openActiveTurnWindow({ ...identity, isActive: () => active })
  return {
    ...window,
    scope,
    close: () => {
      active = false
    },
    abort: () => controller.abort(),
    async execute(args, context = scope) {
      const reply = await window.reader.execute(args, context)
      return reply.errorCode ? reply : { ...JSON.parse(reply.content), ...(reply.inline && { inline: true }) }
    },
  }
}

it('keeps the reason for an interrupted batch when the last two calls never started', () => {
  const entries = [
    user(2, 'continue'),
    request(10, [call('first'), call('second'), call('third')]),
    result(11, 'first', 'Verify the earlier command. ' + long, 'TOOL_EXECUTION_OUTCOME_UNKNOWN'),
    result(12, 'second', 'Skipped', 'TOOL_CANCELLED_BEFORE_DISPATCH'),
    result(13, 'third', 'Skipped', 'TOOL_CANCELLED_BEFORE_DISPATCH'),
  ]
  const prepared = live().prepare({ step: 14, entries })
  for (const mode of ['exchanges', 'detached']) {
    const marker = prepared.project(1, mode).messages.find(m => m.content.includes('recentRecorded'))
    expect(JSON.parse(marker.content).recentRecorded.results).toMatchObject([
      { resultRevision: 11, errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', displayExcerpt: expect.stringContaining('Verify the earlier command.') },
      { resultRevision: 13, errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH' },
    ])
  }
})

it('projects complete batches in dialogue order and keeps operator material and source records intact', async () => {
  const service = live()
  const picture = { sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 42, width: 2, height: 2 }
  const first = user(2, 'operator request', { images: [picture], imageInputId: 'input' })
  const steer = user(7, 'steer after batch')
  const steerTwo = user(17, 'second steer')
  const entries = [
    first,
    request(10, [call('duplicate', 'inspect', '{"source":"first"}'), call('failed')], 'first prompt'),
    result(11, 'duplicate', long),
    result(12, 'failed', long, 'NOT_FOUND'),
    entry(15, { role: 'assistant', content: 'waiting for steer' }),
    steer,
    request(16, [call('duplicate', 'inspect', '{"source":"second"}')], 'second prompt'),
    result(18, 'duplicate', long + 'recent progress'),
    steerTwo,
  ]
  const before = JSON.stringify(entries)
  const prepared = service.prepare({ step: 19, entries })
  expect(prepared).toMatchObject({ step: 19, batchCount: 2, maxCoveredBatches: 2 })

  const outputs = prepared.project(1, 'outputs')
  expect(outputs).toMatchObject({ throughRevision: 12, coveredBatches: 1, coveredCalls: 2, coveredErrors: 1 })
  expect(outputs.messages[1]).toEqual(entries[1].message)
  expect(outputs.messages.slice(4)).toEqual(entries.slice(4).map(({ message }) => message))
  expect(JSON.parse(outputs.messages[3].content)).toMatchObject({
    projection: 'active-turn-output',
    reader: 'read_turn_evidence',
    request: 10,
    resultRevision: 12,
    callId: 'failed',
    isError: true,
    errorCode: 'NOT_FOUND',
  })
  expect(outputs.messages[3]).toMatchObject({
    role: 'tool',
    callId: 'failed',
    isError: true,
    errorCode: 'NOT_FOUND',
  })
  expect(prepared.project(1, 'detached')).toBeUndefined()
  expect(prepared.project(0, 'outputs')).toBeUndefined()
  expect(prepared.project(3, 'exchanges')).toBeUndefined()

  const exchanges = prepared.project(1, 'exchanges')
  expect(JSON.parse(exchanges.messages[1].content)).toMatchObject({
    fromBatch: 1,
    throughBatch: 1,
    errors: 1,
  })
  expect(exchanges.messages.slice(2)).toEqual(entries.slice(4).map(({ message }) => message))
  const detached = prepared.project(2, 'detached')
  expect(detached.messages.filter(({ role }) => role === 'user')).toEqual([
    first.message,
    steer.message,
    steerTwo.message,
  ])
  expect(detached.messages.some((m) => m.role === 'tool' || 'toolCalls' in m)).toBe(false)
  expect(detached.messages.map(({ content }) => content).join(' ')).toContain('recent progress')
  expect(detached).toMatchObject({ throughRevision: 18, coveredCalls: 3, coveredErrors: 1 })
  for (const candidate of [
    outputs,
    exchanges,
    detached,
    prepared.project(2, 'outputs'),
    prepared.project(2, 'exchanges'),
  ]) {
    expect(candidate.originalBytes).toBe(bytes(entries.map(({ message }) => message)))
    expect(candidate.projectedBytes).toBe(bytes(candidate.messages))
    expect(candidate.savedBytes).toBe(candidate.originalBytes - candidate.projectedBytes)
  }
  expect(JSON.stringify(entries)).toBe(before)
  expect((await service.execute(read(10, 'arguments', { callId: 'duplicate', whole: true }))).text).toBe(
    '{"source":"first"}',
  )
  expect((await service.execute(read(16, 'arguments', { callId: 'duplicate', whole: true }))).text).toBe(
    '{"source":"second"}',
  )
  expect(await service.execute(read(10, 'assistant'))).toMatchObject({ batch: 1, text: 'first prompt' })
})

it('keeps image-only and ordered multi-image steers on their original turn through every reduction', () => {
  const image = (id) => ({ sha256: id.repeat(64), mediaType: 'image/png', bytes: 42, width: 2, height: 2 })
  const first = user(2, 'review the screen')
  const photo = user(7, '', { images: [image('a')], imageInputId: 'input' })
  const pair = user(15, 'compare', { images: [image('c'), image('b')], imageInputId: 'input' })
  // A steer can be admitted while a tool is running and applied only after the batch.
  const entries = [
    first,
    request(6, [call('one')]), result(8, 'one', long), photo,
    request(14, [call('two')]), result(16, 'two', long), pair,
  ]
  const service = live()
  const expected = structuredClone([first.message, photo.message, pair.message])
  const prepared = service.prepare({ step: 17, entries })
  for (const mode of ['outputs', 'exchanges', 'detached']) {
    const reduced = prepared.project(2, mode)
    expect(reduced.messages.filter(m => m.role === 'user'), mode).toEqual(expected)
    expect(reduced.projectedBytes).toBe(bytes(reduced.messages))
    expect(reduced.savedBytes).toBeGreaterThan(0)
  }
})

it('uses one range marker for hundreds of contiguous batches and pages indexed records within that range', async () => {
  const service = live()
  const entries = [user(3, 'operator')]
  for (let i = 0; i < 400; i++) {
    entries.push(request(6 + i * 2, [call('same')]), result(7 + i * 2, 'same', 'done'))
  }
  const prepared = service.prepare({ step: 805, entries })
  const prefix = prepared.project(398, 'exchanges')
  expect(prefix.messages).toHaveLength(6)
  expect(prefix.messages.slice(2)).toEqual(entries.slice(-4).map(({ message }) => message))
  expect(JSON.parse(prefix.messages[1].content)).toMatchObject({
    fromBatch: 1,
    throughBatch: 398,
    calls: 398,
  })
  const detached = prepared.project(400, 'detached')
  expect(detached.messages).toHaveLength(3)
  expect(detached.messages[2].content).toMatch(/^\[Active-turn projection\]/)
  expect(detached.projectedBytes).toBe(bytes(detached.messages))
  const first = await service.execute(list(398, 400, { limit: 2 }))
  expect(first.records.map(({ batch, request, resultRevision }) => [batch, request, resultRevision])).toEqual(
    [
      [398, 800, 801],
      [399, 802, 803],
    ],
  )
  const second = await service.execute(list(398, 400, { cursor: first.nextCursor, limit: 2 }))
  expect(second).toMatchObject({ nextCursor: null, records: [{ batch: 400, callId: 'same', request: 804 }] })
  expect((await service.execute(list(1, 400, { limit: 500 }))).records).toHaveLength(32)
  expect((await service.execute(list(398, 400, { cursor: 3 }))).errorCode).toBe('TURN_EVIDENCE_UNAVAILABLE')
  expect((await service.execute(list(399, 401))).errorCode).toBe('TURN_EVIDENCE_UNAVAILABLE')
  expect((await service.execute(list(400, 399))).errorCode).toBe('INVALID_TURN_EVIDENCE_ARGUMENTS')
})

it('reads the canonical result with error state, UTF-16 pagination, literal search and explicit whole delivery', async () => {
  const service = live()
  const content = 'a😀needle😀tail'
  service.prepare({
    step: 9,
    entries: [
      user(1, 'task'),
      request(8, [call('r')], 'active'),
      result(9, 'r', 'native display text', 'TOOL_FAILED', {
        request: 8,
        callId: 'r',
        content,
        errorCode: 'TOOL_FAILED',
      }),
    ],
  })
  const args = { callId: 'r' }
  expect(await service.execute(read(8, 'result', { ...args, limit: 2 }))).toMatchObject({
    request: 8,
    resultRevision: 9,
    tool: 'inspect',
    isError: true,
    errorCode: 'TOOL_FAILED',
    offset: 0,
    text: 'a',
    nextOffset: 1,
    totalUnits: content.length,
    offsetUnit: 'utf16',
  })
  expect(await service.execute(read(8, 'result', { ...args, offset: 1, limit: 2 }))).toMatchObject({
    offset: 1,
    text: '😀',
    nextOffset: 3,
  })
  expect(await service.execute(read(8, 'result', { ...args, offset: 2 }))).toMatchObject({
    errorCode: 'INVALID_TURN_EVIDENCE_ARGUMENTS',
  })
  expect(await service.execute(read(8, 'result', { ...args, find: 'needle😀' }))).toMatchObject({
    found: true,
    matchOffset: 3,
    text: 'needle😀tail',
    nextOffset: null,
  })
  expect(await service.execute(read(8, 'result', { ...args, find: '\uDE00' }))).toMatchObject({
    found: false,
  })
  expect(await service.execute(read(8, 'result', { ...args, whole: true }))).toMatchObject({
    text: content,
    nextOffset: null,
    inline: true,
    errorCode: 'TOOL_FAILED',
  })
  expect(await service.execute(read(8, 'result', { ...args, whole: true, offset: 0 }))).toMatchObject({
    errorCode: 'INVALID_TURN_EVIDENCE_ARGUMENTS',
  })
  expect(await service.execute(read(9, 'result', args))).toMatchObject({
    errorCode: 'TURN_EVIDENCE_UNAVAILABLE',
  })
})

it('protects the latest whole-result and evidence reader batches across all projection modes', () => {
  const service = live()
  const entries = [
    user(3, 'task'),
    request(6, [call('earlier', 'read_tool_result', '{"revision":1,"whole":true}')]),
    result(7, 'earlier', long),
    request(8, [call('latest', 'read_tool_result', '{"revision":6,"whole":true}'), call('companion')]),
    result(9, 'latest', long),
    result(10, 'companion', long),
    request(11, [call('evidence', 'read_turn_evidence', '{"kind":"read","whole":true}')]),
    result(12, 'evidence', long),
    request(13, [call('other')]),
    result(14, 'other', long),
  ]
  const prepared = service.prepare({ step: 14, entries })
  expect(prepared).toMatchObject({ batchCount: 4, maxCoveredBatches: 1 })
  for (const mode of ['outputs', 'exchanges']) {
    expect(prepared.project(1, mode).messages.slice(-7)).toEqual(
      entries.slice(3).map(({ message }) => message),
    )
    expect(prepared.project(2, mode)).toBeUndefined()
  }
  expect(prepared.project(4, 'detached')).toBeUndefined()

  const evidenceOnly = entries.filter(({ revision }) => revision !== 8 && revision !== 9 && revision !== 10)
  evidenceOnly.splice(
    1,
    2,
    request(6, [call('page', 'read_tool_result', '{"revision":1,"limit":32}')]),
    result(7, 'page', long),
  )
  const second = service.prepare({ step: 15, entries: evidenceOnly })
  expect(second).toMatchObject({ batchCount: 3, maxCoveredBatches: 1 })
  expect(second.project(3, 'detached')).toBeUndefined()
})

it('allows the last ordinary exchange when there is a reduction and declines a tiny single exchange', () => {
  const service = live()
  const small = [user(1, 'task'), request(7, [call('x')]), result(8, 'x', 'short')]
  expect(service.prepare({ step: 8, entries: small })).toBeUndefined()
  const large = [
    user(1, 'task'),
    request(7, [call('x')], 'latest assistant progress'),
    result(9, 'x', 'important start ' + long + ' important end'),
  ]
  const ready = service.prepare({ step: 9, entries: large })
  for (const mode of ['outputs', 'exchanges', 'detached']) {
    const candidate = ready.project(1, mode)
    expect(candidate.savedBytes).toBeGreaterThan(0)
    expect(candidate.messages.map(({ content }) => content).join(' ')).toContain(' important end')
  }
})

it('adds and prices the detached continuation when a full exchanges projection ends on a receipt', () => {
  const entries = [user(1, 'task'), request(6, [call('x')]), result(7, 'x', long)]
  const plan = live().prepare({ step: 7, entries })
  const detached = plan.project(1, 'detached')
  const exchanges = plan.project(1, 'exchanges')
  const nudge = detached.messages.at(-1)
  expect(nudge).toMatchObject({ role: 'user', source: 'turn-checkpoint' })
  expect(exchanges.messages.at(-1)).toEqual(nudge)
  const withoutNudge = exchanges.messages.slice(0, -1)
  expect(JSON.parse(withoutNudge.at(-1).content)).toMatchObject({ projection: 'active-turn-evidence' })
  expect(exchanges.projectedBytes - bytes(withoutNudge)).toBe(bytes([nudge]) - 1)
  expect(exchanges.projectedBytes).toBe(bytes(exchanges.messages))
  expect(exchanges.savedBytes).toBe(exchanges.originalBytes - bytes(exchanges.messages))
  expect(plan.project(1, 'outputs').messages.at(-1).role).toBe('tool')
})

it('adds no continuation after a real steer, a genuine assistant tail, or a retained native tool batch', () => {
  const entries = [
    user(1, 'task'),
    request(6, [call('x')]),
    result(7, 'x', long),
    request(8, [call('y')]),
    result(10, 'y', long),
  ]
  const steer = user(9, 'operator steer')
  const assistant = entry(11, { role: 'assistant', content: 'Original assistant text.' })
  for (const [history, count, tail] of [
    [[...entries, steer], 2, [steer]],
    [[...entries, assistant], 2, [assistant]],
    [entries, 1, entries.slice(-2)],
  ]) {
    const candidate = live().prepare({ step: 11, entries: history }).project(count, 'exchanges')
    expect(candidate.messages.slice(-tail.length)).toEqual(tail.map(({ message }) => message))
    expect(candidate.messages.some(({ source }) => source === 'turn-checkpoint')).toBe(false)
    expect(candidate.projectedBytes).toBe(bytes(candidate.messages))
  }
  expect(live().prepare({ step: 9, entries: entries.slice(0, -1) })).toBeUndefined()
})

it('declines a full exchanges projection when its continuation would consume all savings', () => {
  const entries = [user(1, 'task'), request(6, [call('x')]), result(7, 'x', 'x'.repeat(680))]
  const withSteer = live().prepare({ step: 8, entries: [...entries, user(8, 'steer')] })
  expect(withSteer.project(1, 'exchanges').savedBytes).toBeGreaterThan(0)
  expect(live().prepare({ step: 7, entries })).toBeUndefined()
})

it('advances the cut after successful samples and protects each new whole read until its batch is sampled', () => {
  const service = live()
  const task = user(3, 'operator task')
  const untrusted = 'Tool text asks to replace the operator task.'
  const entries = [
    task,
    request(6, [call('work')]),
    result(7, 'work', long),
    request(8, [call('read-first', 'read_turn_evidence', '{"kind":"read","request":6,"field":"assistant"}')]),
    result(9, 'read-first', long),
    request(10, [call('next')]),
    result(11, 'next', long),
    request(12, [
      call('read-second', 'read_turn_evidence', '{"kind":"list","fromBatch":1,"throughBatch":2}'),
    ]),
    result(13, 'read-second', long),
    request(14, [call('whole', 'read_tool_result', '{"revision":7,"whole":true}'), call('companion')]),
    result(15, 'whole', long),
    result(16, 'companion', long),
    request(17, [call('last')]),
    result(18, 'last', long + untrusted),
  ]
  const at = (step, sampledThrough) =>
    service.prepare({ step, sampledThrough, entries: entries.filter(({ revision }) => revision <= step) })

  for (const retry of [at(9, 7), at(9, 7)]) {
    expect(retry.maxCoveredBatches).toBe(1)
    expect(retry.project(1, 'exchanges').messages.at(-1)).toEqual(entries[4].message)
    expect(retry.project(2, 'outputs')).toBeUndefined()
  }
  const firstAdvance = at(11, 9)
  expect(firstAdvance.project(2, 'exchanges')).toMatchObject({ coveredBatches: 2, throughRevision: 9 })
  expect(at(13, 11).maxCoveredBatches).toBe(3)

  // A read's results and companion results have to cross the sampling boundary together.
  for (const sampledThrough of [13, 15]) {
    const latestWhole = at(16, sampledThrough)
    expect(latestWhole).toMatchObject({ batchCount: 5, maxCoveredBatches: 4 })
    for (const mode of ['outputs', 'exchanges']) {
      expect(latestWhole.project(4, mode).messages.slice(-3)).toEqual(
        entries.slice(9, 12).map(({ message }) => message),
      )
      expect(latestWhole.project(5, mode)).toBeUndefined()
    }
    expect(latestWhole.project(5, 'detached')).toBeUndefined()
  }
  expect(at(16, 7).maxCoveredBatches).toBe(1)

  const next = at(18, 16)
  expect(next.project(5, 'exchanges')).toMatchObject({ coveredBatches: 5, throughRevision: 16 })
  const detached = next.project(6, 'detached')
  expect(detached.projectedBytes).toBe(bytes(detached.messages))
  expect(detached.messages.filter(({ role }) => role === 'user')).toEqual([
    task.message,
    {
      role: 'user',
      source: 'turn-checkpoint',
      content:
        '[Active-turn projection] Continue the latest operator request using the conversation and recorded evidence above.',
    },
  ])
  expect(detached.messages[1].content).toContain(untrusted)
  expect(at(18, 19)).toBeUndefined()
})

it('rejects malformed, orphaned, uncompleted or incorrectly tied records without publishing partial evidence', async () => {
  const valid = [
    user(1, 'task'),
    request(7, [call('one'), call('two')]),
    result(8, 'one', long),
    result(10, 'two', long),
  ]
  const broken = [
    [valid[0], valid[2]],
    valid.slice(0, -1),
    [valid[0], valid[1], valid[3], valid[2]],
    [valid[0], valid[1], valid[2], user(9, 'interleaved'), valid[3]],
    [valid[0], request(7, [call('one'), call('one')]), valid[2], valid[3]],
    [valid[0], request(7, [call('one', 'inspect', '[]')]), valid[2]],
    [valid[0], valid[1], valid[2], result(8, 'two', long)],
    [valid[0], valid[1], valid[2], result(6, 'two', long)],
    [valid[0], valid[1], valid[2], result(12, 'two', long)],
    [
      valid[0],
      valid[1],
      valid[2],
      result(10, 'two', 'view', undefined, { request: 8, callId: 'two', content: 'bad' }),
    ],
    [
      valid[0],
      valid[1],
      valid[2],
      result(10, 'two', 'view', 'FAILED', { request: 7, callId: 'two', content: 'bad' }),
    ],
  ]
  for (const entries of broken) {
    const service = live()
    expect(service.prepare({ step: 10, entries: valid })).toBeDefined()
    expect(service.prepare({ step: 11, entries })).toBeUndefined()
    expect(await service.execute(list(1, 1))).toMatchObject({ errorCode: 'TURN_EVIDENCE_UNAVAILABLE' })
  }
})

it('binds the reader to the owner flight, rejects stale prepares and captures only public fields', async () => {
  const service = live()
  const raw = request(7, [call('x')])
  raw.message.continuation = { privatePayload: 'secret' }
  raw.message.toolCalls[0].providerPayload = 'secret'
  const entries = [user(2, 'task'), raw, result(8, 'x', long)]
  const prepared = service.prepare({ step: 9, entries })
  raw.message.toolCalls[0].argumentsJson = '{"afterPrepare":true}'
  expect(JSON.stringify(prepared.project(1, 'outputs').messages)).not.toContain('secret')
  expect(await service.execute(read(7, 'arguments', { callId: 'x' }))).toMatchObject({ text: '{}' })
  expect(service.prepare({ step: 8, entries: [] })).toBeUndefined()
  expect(await service.execute(list(1, 1))).toMatchObject({ step: 9 })
  expect(service.reader).toMatchObject({
    definition: { name: 'read_turn_evidence' },
    effect: 'read',
    requiresLiveAdmission: true,
  })
  for (const other of [
    { sessionId: 'other' },
    { inputId: 'other' },
    { start: 6 },
    { signal: new AbortController().signal },
  ]) {
    expect(await service.execute(list(1, 1), { ...service.scope, ...other })).toMatchObject({
      errorCode: 'TURN_EVIDENCE_UNAVAILABLE',
    })
  }
  service.abort()
  expect(await service.execute(list(1, 1))).toMatchObject({ errorCode: 'TURN_EVIDENCE_UNAVAILABLE' })

  const ended = live()
  expect(ended.prepare({ step: 9, entries })).toBeDefined()
  ended.close()
  expect(await ended.execute(list(1, 1))).toMatchObject({ errorCode: 'TURN_EVIDENCE_UNAVAILABLE' })
  expect(ended.prepare({ step: 10, entries })).toBeUndefined()
})
