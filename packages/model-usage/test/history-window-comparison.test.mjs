import { expect, it, vi } from 'vitest'
import { modelInput } from '@ih-neo/contracts'
import { createHistoryWindowTracker, meteredModel } from '@ih-neo/model-usage'

const ids = { sessionId: 'synthetic-session', inputId: 'fixture-input', start: 2 }
const scope = { sessionBirth: 'fixture-birth', routeKey: 'fixture-route' }
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8')
const user = (content) => ({ role: 'user', content })
const assistant = (content) => ({ role: 'assistant', content })
const window = {
  completedTurns: 1,
  includedTurns: 1,
  dialogueOnlyTurns: 0,
  fullBytes: 100,
  selectedBytes: 100,
  budgetBytes: 1000,
  firstTurnEnd: 1,
  throughRevision: 1,
  reason: 'history-budget',
}
const request = (step, prior = [user('fixture history')], fields = {}) => ({
  ...ids,
  step,
  signal: new AbortController().signal,
  messages: [...prior, user('active request message')],
  historyMessageCount: prior.length,
  historyWindow: window,
  ...fields,
})
const receipt = (r, fields = {}) => ({
  version: 1,
  sessionId: r.sessionId,
  inputId: r.inputId,
  start: r.start,
  step: r.step,
  ...(r.contextRetry === 1 && { contextRetry: 1 }),
  purpose: 'turn',
  outcome: 'end',
  attempts: [{}],
  ...fields,
})
const confirm = (tracker, r, context = scope) => tracker.begin(r, context).confirm(receipt(r))

it('counts the exact serialized history prefix positionally and in UTF-8', () => {
  const tracker = createHistoryWindowTracker()
  const repeated = user('同 😀 "quote"\n')
  const original = [repeated, repeated, assistant('previous window')]
  const next = [repeated, repeated, assistant('new window'), repeated]
  const first = request(2, original)
  const ticket = tracker.begin(first, scope)
  expect(ticket.comparison).toMatchObject({
    kind: 'unknown',
    reason: 'no-baseline',
    current: { messages: 3, jsonBytes: jsonBytes(original) },
  })
  ticket.confirm(receipt(first, { outcome: 'tools' }))
  const comparison = tracker.begin(
    request(3, next, {
      messages: [...next, user('a very different current prompt'), user('outside the history boundary')],
    }),
    scope,
  ).comparison
  const commonBytes = jsonBytes(original.slice(0, 2)) - 1
  expect(comparison).toMatchObject({
    kind: 'compared',
    relation: 'different',
    commonMessages: 2,
    commonBytes,
    previous: {
      messages: 3,
      jsonBytes: jsonBytes(original),
      suffixMessages: 1,
      suffixBytes: jsonBytes(original) - commonBytes,
    },
    current: {
      messages: 4,
      jsonBytes: jsonBytes(next),
      suffixMessages: 2,
      suffixBytes: jsonBytes(next) - commonBytes,
    },
    evidence: { previousDispatch: 'confirmed', previousOutput: 'tools' },
    localFullInputEligibility: 'blocked',
  })
  expect(JSON.stringify(comparison)).not.toMatch(/quote|window"|fixture-|digest|prompt/i)
})

it('distinguishes exact equality, append, truncation and empty histories', () => {
  const prior = [user('one')]
  const expanded = [...prior, assistant('two')]
  const tracker = createHistoryWindowTracker()
  const empty = request(2, [])
  confirm(tracker, empty)
  const first = request(3, prior)
  const one = tracker.begin(first, scope)
  expect(one.comparison).toMatchObject({ kind: 'unknown', reason: 'empty-baseline' })
  one.confirm(receipt(first))
  const appended = request(4, expanded)
  const two = tracker.begin(appended, scope)
  expect(two.comparison).toMatchObject({
    relation: 'append',
    commonMessages: 1,
    commonBytes: jsonBytes(prior) - 1,
    previous: { suffixMessages: 0, suffixBytes: 1 },
    localFullInputEligibility: 'unknown',
  })
  two.confirm(receipt(appended))
  const unchanged = request(5, expanded)
  const three = tracker.begin(unchanged, scope)
  expect(three.comparison).toMatchObject({
    relation: 'identical',
    commonBytes: jsonBytes(expanded),
    current: { suffixBytes: 0 },
  })
  three.confirm(receipt(unchanged))
  const shortened = tracker.begin(request(6, []), scope)
  expect(shortened.comparison).toMatchObject({
    relation: 'shorter',
    commonMessages: 0,
    commonBytes: 1,
    current: { messages: 0, jsonBytes: 2, suffixMessages: 0, suffixBytes: 1 },
  })
})

it('keeps diagnostics factual across route, privacy, summary, fit, epoch, tools and instruction changes', () => {
  const summary = {
    key: 'same-key',
    turns: 1,
    through: { sourceSessionId: 'source-a', inputId: 'shared', end: 99 },
  }
  const original = request(2, undefined, { historyWindow: { ...window, summary } })
  const tracker = createHistoryWindowTracker()
  confirm(tracker, original, { ...scope, historySource: 'source-a', privacyKey: 'local-a' })
  const next = request(3, undefined, {
    instructions: 'revised guide',
    tools: [{ name: 'fixture', description: 'fixture tool', inputSchema: { type: 'object' } }],
    activeContextEpoch: 1,
    historyWindow: {
      ...window,
      budgetBytes: 950,
      reason: 'request-bytes',
      summary: { ...summary, through: { ...summary.through, sourceSessionId: 'source-b' } },
    },
  })
  expect(
    tracker.begin(next, {
      ...scope,
      routeKey: 'another-route',
      historySource: 'source-b',
      privacyKey: 'local-b',
    }).comparison,
  ).toMatchObject({
    kind: 'compared',
    relation: 'identical',
    localFullInputEligibility: 'blocked',
    evidence: {
      source: 'changed',
      route: 'changed',
      summary: 'changed',
      fit: 'changed',
      epoch: 'changed',
      instructions: 'changed',
      tools: 'changed',
      privacy: 'changed',
    },
  })
  confirm(tracker, request(4), { sessionBirth: scope.sessionBirth })
  expect(tracker.begin(request(5), { sessionBirth: scope.sessionBirth }).comparison).toMatchObject({
    kind: 'compared',
    localFullInputEligibility: 'unknown',
    evidence: { route: 'unknown', privacy: 'unknown' },
  })
})

const summaryCut = {
  key: 'synthetic-summary-key',
  turns: 2,
  through: {
    sourceSessionId: 'synthetic-source',
    inputId: 'same-cut',
    end: 7,
  },
}
const summarized = (step, message, selection) =>
  request(step, [message, user('later request history')], {
    historyWindow: { ...window, summary: { ...summaryCut, ...selection } },
  })
const compareSummary = (before, after) => {
  const tracker = createHistoryWindowTracker()
  confirm(tracker, before)
  return tracker.begin(after, scope).comparison
}

it('uses the verified summary record across reselections and detects a new same-key record', () => {
  const recordSha256 = 'a'.repeat(64)
  const text = assistant('摘要 😀')
  const before = summarized(2, text, { recordSha256, selectionVersion: 1 })
  const reselection = summarized(3, text, { recordSha256, selectionVersion: 4 })
  const same = compareSummary(before, reselection)
  expect(same).toMatchObject({ kind: 'compared', relation: 'identical', evidence: { summary: 'same' } })
  const replacement = summarized(3, assistant('另一摘要'), {
    recordSha256: 'b'.repeat(64),
    selectionVersion: 1,
  })
  expect(compareSummary(before, replacement)).toMatchObject({
    kind: 'compared',
    evidence: { summary: 'changed' },
    localFullInputEligibility: 'blocked',
  })
  expect(JSON.stringify(same)).not.toMatch(new RegExp(recordSha256 + '|synthetic-summary-key|摘要'))
})

it('requires a bound text witness to classify legacy same-key records as the same', () => {
  const original = assistant('fixture summary A 😀')
  const different = assistant('fixture summary B 😀')
  const messageBytes = jsonBytes(original)
  const old = summarized(2, original, { selectionVersion: 1 })
  const unbound = summarized(3, original, { selectionVersion: 1 })
  expect(compareSummary(old, unbound)).toMatchObject({
    relation: 'identical',
    evidence: { summary: 'unknown' },
  })

  const witnessed = summarized(2, original, { messageBytes, selectionVersion: 2 })
  const reselected = summarized(3, original, { messageBytes, selectionVersion: 3 })
  expect(compareSummary(witnessed, reselected)).toMatchObject({ evidence: { summary: 'same' } })
  const differentlyOrdered = { content: original.content, role: 'assistant' }
  expect(compareSummary(witnessed, summarized(3, differentlyOrdered, { messageBytes }))).toMatchObject({
    relation: 'different',
    evidence: { summary: 'same' },
  })
  const differentSameSize = summarized(3, different, { messageBytes })
  expect(jsonBytes(different)).toBe(messageBytes)
  expect(compareSummary(witnessed, differentSameSize)).toMatchObject({ evidence: { summary: 'changed' } })
  const wrongSize = summarized(3, original, { messageBytes: messageBytes + 1 })
  expect(compareSummary(witnessed, wrongSize)).toMatchObject({ evidence: { summary: 'unknown' } })
  const upgraded = summarized(3, original, { messageBytes, recordSha256: 'c'.repeat(64) })
  expect(compareSummary(witnessed, upgraded)).toMatchObject({ evidence: { summary: 'same' } })
})

it('includes actual attachment references, tool call fields, and projected message sources without exposing them', () => {
  const image = {
    sha256: '1'.repeat(64),
    mediaType: 'image/png',
    bytes: 50,
    width: 10,
    height: 10,
    name: '圖.png',
  }
  const ref = { ...user('fixture'), images: [image], imageInputId: 'shared', imageDelivery: 'reference' }
  const tool = { role: 'tool', callId: 'shared', content: 'line 😀', isError: true, errorCode: 'FIXTURE' }
  const call = { ...assistant(''), toolCalls: [{ id: 'shared', name: 'fixture', argumentsJson: '{}' }] }
  const before = [{ ...user('same'), source: 'workspace' }, ref, call, tool]
  const tracker = createHistoryWindowTracker()
  confirm(tracker, request(2, before))
  const replacement = [{ ...user('same'), source: 'turn-checkpoint' }, ref, call, tool]
  const current = tracker.begin(request(3, replacement), scope)
  expect(current.comparison).toMatchObject({
    commonMessages: 0,
    commonBytes: 1,
    previous: { jsonBytes: jsonBytes(before) },
    current: { jsonBytes: jsonBytes(replacement) },
    localFullInputEligibility: 'blocked',
  })
  current.confirm(receipt(request(3)))
  const modifiedImage = [...replacement]
  modifiedImage[1] = {
    ...ref,
    imageInputId: 'source-b:shared',
    images: [{ ...image, sha256: '2'.repeat(64) }],
  }
  expect(tracker.begin(request(4, modifiedImage), scope).comparison).toMatchObject({
    commonMessages: 1,
    current: { jsonBytes: jsonBytes(modifiedImage) },
    localFullInputEligibility: 'blocked',
  })
  expect(JSON.stringify(current.comparison)).not.toMatch(/fixture|shared|圖|111111/i)
})

it('invalidates cross-birth, unobserved history, overlapping, mismatched, and abandoned predecessors', () => {
  const tracker = createHistoryWindowTracker()
  const original = request(2)
  confirm(tracker, original)
  const otherBirth = tracker.begin(request(3), { ...scope, sessionBirth: 'other-birth' })
  expect(otherBirth.comparison).toMatchObject({
    kind: 'unknown',
    reason: 'source-changed',
    evidence: { source: 'changed', previousOutput: 'unknown' },
  })
  expect(
    tracker.begin(
      request(4, undefined, {
        historyWindow: undefined,
        historyMessageCount: undefined,
      }),
      scope,
    ),
  ).toBeUndefined()
  const pending = tracker.begin(request(5), scope)
  expect(pending.comparison).toMatchObject({ kind: 'unknown' })
  const overlapping = tracker.begin(request(6), scope)
  expect(overlapping.comparison).toMatchObject({
    reason: 'previous-unconfirmed',
    evidence: { previousDispatch: 'pending' },
  })
  pending.confirm(receipt(request(5)))
  overlapping.confirm(receipt(request(5)))
  const mismatched = tracker.begin(request(7), scope)
  expect(mismatched.comparison).toMatchObject({
    reason: 'previous-unconfirmed',
    evidence: { previousDispatch: 'unconfirmed' },
  })
  mismatched.abandon()
  expect(tracker.begin(request(8), scope).comparison).toMatchObject({ reason: 'previous-unconfirmed' })
  tracker.clear()
  expect(tracker.begin(request(9), scope).comparison).toMatchObject({ reason: 'no-baseline' })
})

it('matches only the declared dialogue slice and treats a changed workspace preamble independently', () => {
  const tracker = createHistoryWindowTracker()
  const first = user('歷史一 😀')
  const second = assistant('歷史二')
  const r = (step, guide, dialogue, fields = {}) =>
    request(step, dialogue, {
      messages: [{ ...user(guide), source: 'workspace' }, ...dialogue, user('current request')],
      instructions: 'unchanged instruction',
      historyMessageOffset: 1,
      historyMessageCount: dialogue.length + 1,
      ...fields,
    })
  const unwindowed = r(2, 'old workspace guidance', [first], { historyWindow: undefined })
  confirm(tracker, unwindowed)
  const selected = r(3, 'changed workspace guidance', [first, second])
  expect(tracker.begin(selected, scope).comparison).toMatchObject({
    kind: 'compared',
    relation: 'append',
    commonMessages: 1,
    commonBytes: jsonBytes([first]) - 1,
    previous: { messages: 1, jsonBytes: jsonBytes([first]) },
    current: { messages: 2, jsonBytes: jsonBytes([first, second]) },
    evidence: { instructions: 'same', preamble: 'changed', fit: 'unknown' },
    localFullInputEligibility: 'blocked',
  })

  for (const [offset, end] of [
    [-1, 2],
    [2, 1],
    [0, 4],
    [0.5, 2],
    [null, 2],
  ]) {
    const invalid = r(4, 'guide', [first], { historyMessageOffset: offset, historyMessageCount: end })
    expect(createHistoryWindowTracker().begin(invalid, scope).comparison).toMatchObject({
      kind: 'unknown',
      reason: 'history-unavailable',
    })
  }
})

it('compares long tool histories exactly across chunks, including a rewrite beyond 8,192 messages', () => {
  const original = Array.from({ length: 8500 }, (_, index) => {
    const id = 'tool-' + index
    return [
      { ...assistant(''), toolCalls: [{ id, name: 'fixture', argumentsJson: '{}' }] },
      { role: 'tool', callId: id, content: '結果 😀 ' + index },
    ]
  }).flat()
  const tracker = createHistoryWindowTracker()
  confirm(tracker, request(2, original))
  const appended = [...original, user('new historical input')]
  const appendRequest = request(3, appended)
  const append = tracker.begin(appendRequest, scope)
  expect(append.comparison).toMatchObject({
    kind: 'compared',
    relation: 'append',
    commonMessages: 17000,
    commonBytes: jsonBytes(original) - 1,
    previous: { messages: 17000, jsonBytes: jsonBytes(original), suffixMessages: 0, suffixBytes: 1 },
    current: { messages: 17001, jsonBytes: jsonBytes(appended), suffixMessages: 1 },
  })
  append.confirm(receipt(appendRequest))
  const changedAt = 16385
  const rewritten = [...appended]
  rewritten[changedAt] = { ...rewritten[changedAt], content: '修訂結果' }
  const commonBytes = jsonBytes(appended.slice(0, changedAt)) - 1
  expect(tracker.begin(request(4, rewritten), scope).comparison).toMatchObject({
    kind: 'compared',
    relation: 'different',
    commonMessages: changedAt,
    commonBytes,
    previous: { jsonBytes: jsonBytes(appended), suffixBytes: jsonBytes(appended) - commonBytes },
    current: { jsonBytes: jsonBytes(rewritten), suffixBytes: jsonBytes(rewritten) - commonBytes },
  })
})

it('stops sparse inputs at the first hole and leaves a failed capture out of the baseline', async () => {
  const tracker = createHistoryWindowTracker()
  confirm(tracker, request(2))
  const messages = []
  messages.length = 0xffffffff
  const first = vi.fn(() => user('first message'))
  const later = vi.fn(() => user('after a hole'))
  Object.defineProperty(messages, 0, { get: first })
  Object.defineProperty(messages, 2, { get: later })
  const sparse = request(3, [], { messages, historyMessageCount: messages.length })
  const ticket = tracker.begin(sparse, scope)
  expect(ticket.comparison).toMatchObject({ kind: 'unknown', reason: 'history-unavailable' })
  expect(ticket.comparison).not.toHaveProperty('current')
  expect(first).toHaveBeenCalledOnce()
  expect(later).not.toHaveBeenCalled()
  ticket.confirm(receipt(sparse))
  expect(tracker.begin(request(4), scope).comparison).toMatchObject({
    kind: 'unknown',
    reason: 'history-unavailable',
  })

  const afterHole = vi.fn(() => user('unpadded tail'))
  const short = [user('history'), ,]
  Object.defineProperty(short, 2, { get: afterHole })
  const incomplete = request(5, [], { messages: short, historyMessageCount: 1 })
  const generate = vi.fn(async () => ({ type: 'end' }))
  let comparison
  const model = meteredModel(
    { generate },
    {
      beginSelectedInput(request) {
        const ticket = tracker.begin(request, scope)
        comparison = ticket.comparison
        return { comparison: undefined, confirm: ticket.confirm, abandon: ticket.abandon }
      },
      record: () => {},
      recordError: vi.fn(),
    },
  )
  await expect(model.generate(incomplete, () => {})).resolves.toEqual({ type: 'end' })
  expect(comparison).toMatchObject({ kind: 'unknown', reason: 'history-unavailable' })
  expect(generate).toHaveBeenCalledOnce()
  expect(afterHole).not.toHaveBeenCalled()
})

it('leaves a partial stream or multi-attempt predecessor unknown and recognizes a completed explicit context retry', () => {
  const tracker = createHistoryWindowTracker()
  const initial = request(2)
  tracker
    .begin(initial, scope)
    .confirm(receipt(initial, { outcome: 'failed', attempts: [{ outputTokens: 7 }] }))
  const retry = request(2, undefined, { contextRetry: 1 })
  const ticket = tracker.begin(retry, scope)
  expect(ticket.comparison).toMatchObject({
    reason: 'previous-unconfirmed',
    evidence: { previousOutput: 'unknown' },
  })
  ticket.confirm(receipt(retry))
  for (const purpose of ['review', 'aside', 'summary'])
    expect(tracker.begin(request(99, undefined, { purpose }), scope)).toBeUndefined()
  const later = request(3)
  const next = tracker.begin(later, scope)
  expect(next.comparison).toMatchObject({ kind: 'compared', evidence: { previousOutput: 'end' } })
  next.confirm(receipt(later, { attempts: [{}, {}] }))
  expect(tracker.begin(request(4), scope).comparison).toMatchObject({ reason: 'previous-unconfirmed' })
})

it('captures only the issued candidate through the existing prepared-dispatch observer', async () => {
  const tracker = createHistoryWindowTracker()
  const recorded = []
  const comparisons = []
  const wire = []
  const beginPreparedInput = vi.fn((request) => {
    const { comparison, confirm, abandon } = tracker.begin(request, scope)
    comparisons.push(comparison)
    return { comparison: undefined, confirm, abandon }
  })
  const model = meteredModel(
    {
      async prepare(r) {
        return {
          measurement: { coverage: 'unknown' },
          async generate() {
            wire.push(JSON.stringify(modelInput(r)))
            return { type: 'end' }
          },
        }
      },
      async generate() {
        throw Error('Expected a prepared dispatch')
      },
    },
    { beginPreparedInput, record: (r) => recorded.push(r), recordError: vi.fn() },
  )
  const first = request(2, [user('same history')], { historyWindow: undefined })
  const discarded = request(3, [user('discarded history')])
  const chosen = request(3, [user('same history'), assistant('continued')])
  await (await model.prepare(first)).generate(() => {})
  await model.prepare(discarded)
  const selected = await model.prepare(chosen)
  expect(beginPreparedInput).toHaveBeenCalledTimes(1)
  await selected.generate(() => {})
  expect(beginPreparedInput).toHaveBeenCalledTimes(2)
  expect(comparisons[1]).toMatchObject({ kind: 'compared', relation: 'append', commonMessages: 1 })
  expect(wire).toEqual([first, chosen].map((r) => JSON.stringify(modelInput(r))))
  expect(recorded).toHaveLength(2)
  expect(recorded.every((r) => !('historyComparison' in r) && !('inputComparison' in r))).toBe(true)
})
