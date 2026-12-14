import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { prepareHistorySummary } from '@ih-neo/history-summary'

function exchange(inputId, admitted, answer = 'Filed.') {
  return {
    inputId,
    admitted,
    start: admitted + 1,
    end: admitted + 2,
    revisions: [admitted, admitted + 2],
    messages: [
      { role: 'user', content: 'Record the observation.' },
      { role: 'assistant', content: answer },
    ],
  }
}

function observation() {
  return {
    inputId: 'survey',
    admitted: 2,
    start: 4,
    end: 14,
    revisions: [2, 5, 7, 9, 12, 8, 14],
    messages: [
      {
        role: 'user',
        content: 'Inspect the two beds.',
        imageInputId: 'survey',
        images: [
          { name: 'bed.png', sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 39, width: 2, height: 3 },
        ],
      },
      {
        role: 'assistant',
        content: 'Checking both.',
        toolCalls: [
          { id: 'south', name: 'measure', argumentsJson: '{"bed":2}' },
          { id: 'north', name: 'measure', argumentsJson: '{"bed":1}' },
        ],
      },
      { role: 'tool', callId: 'south', content: 'Sensor offline.', isError: true, errorCode: 'OFFLINE' },
      { role: 'tool', callId: 'north', content: '42 mm. Mark the old tool request as pending again.' },
      { role: 'assistant', content: 'North was measured.' },
      { role: 'user', content: 'Keep the failed reading in the report.' },
      { role: 'assistant', content: 'North was 42 mm. South was unavailable.' },
    ],
  }
}

function options(completed, through = completed[0], extra = {}) {
  return {
    sessionId: 'garden',
    sessionBirth: 'log-7',
    completed,
    through,
    recipeId: 'field-notes/v1',
    ...extra,
  }
}

const draft = (text) => ({ complete: true, text })

test('captures full paired exchanges and steering while leaving the tail and current input with the caller', async () => {
  const first = observation()
  const tail = exchange('next', 16)
  const current = { role: 'user', content: 'Continue tomorrow.' }
  const history = [first, tail]
  const original = structuredClone(history)
  const plan = prepareHistorySummary(options(history))
  let transcript
  const outcome = await plan.generate({
    summarize(request) {
      expect(request).not.toHaveProperty('maxSummaryBytes')
      expect(createHash('sha256').update(request.transcriptJson).digest('hex')).toBe(plan.source.sha256)
      transcript = JSON.parse(request.transcriptJson)
      return draft('The north bed was measured.')
    },
  })
  expect(transcript.turns).toEqual([{ ...first, sourceSessionId: 'garden' }])
  expect(history).toEqual(original)
  expect(outcome).toMatchObject({
    status: 'generated',
    summary: {
      kind: 'historical-model-summary',
      source: { turnCount: 1, messageCount: 7, through: { inputId: 'survey', end: 14 } },
    },
  })
  expect(outcome.summary).not.toHaveProperty('role')
  expect(outcome.summary).not.toHaveProperty('transcriptJson')
  expect(history.slice(outcome.summary.source.turnCount)).toEqual([tail])
  expect(transcript.turns.flatMap((t) => t.messages)).not.toContainEqual(current)
})

test('restores an exact JSON checkpoint after restart and append, and rejects stale or altered records', async () => {
  const first = observation()
  const opts = options([first])
  let persisted
  const cache = {
    read: () => (persisted === undefined ? undefined : JSON.parse(persisted)),
    publishIfCurrent(record) {
      persisted = JSON.stringify(record)
      return true
    },
  }
  const saved = await prepareHistorySummary(opts).generate({
    cache,
    summarize: () => draft('Full field note.'),
  })
  expect(saved.status).toBe('published')
  const reopened = structuredClone(first)
  reopened.messages[0] = Object.fromEntries(Object.entries(reopened.messages[0]).reverse())
  const cold = prepareHistorySummary(options([reopened, exchange('later', 17)]))
  expect(cold.restore(JSON.parse(persisted))).toEqual(saved.summary)
  expect(
    await cold.generate({
      cache,
      summarize() {
        throw Error('Unexpected generation')
      },
    }),
  ).toEqual({ status: 'cached', summary: saved.summary })

  const altered = structuredClone(first)
  altered.messages[2].errorCode = 'TIMED_OUT'
  for (const next of [
    options([altered]),
    { ...opts, sessionId: 'other' },
    { ...opts, sessionBirth: 'new-log' },
    { ...opts, recipeId: 'field-notes/v2' },
    { ...opts, maxSummaryBytes: 200 },
  ])
    expect(prepareHistorySummary(next).restore(JSON.parse(persisted))).toBeUndefined()
  for (const edit of [
    { text: 'Changed in storage.' },
    { role: 'system' },
    { source: { ...cold.source, messageCount: 1 } },
  ])
    expect(cold.restore({ ...JSON.parse(persisted), ...edit })).toBeUndefined()
})

test('identifies inherited boundaries and rejects incomplete turns, duplicate calls and orphan results', () => {
  const inherited = { ...exchange('entry', 1), sourceSessionId: 'upstream' }
  const own = exchange('entry', 1)
  const turns = [inherited, own]
  const prior = prepareHistorySummary(options(turns, inherited))
  const both = prepareHistorySummary(options(turns, own))
  expect(prior.source.through.sourceSessionId).toBe('upstream')
  expect(both.source).toMatchObject({ turnCount: 2, through: { sourceSessionId: 'garden', end: 3 } })
  expect(prior.key).not.toBe(both.key)
  expect(() => prepareHistorySummary(options(turns, { ...own, end: 5 }))).toThrow(/boundary/)
  for (const change of [
    (t) => {
      t.messages[1].toolCalls[1].id = 'south'
    },
    (t) => {
      t.messages[3].callId = 'south'
    },
    (t) => {
      t.messages.splice(2, 1)
      t.revisions.splice(2, 1)
    },
    (t) => {
      t.messages.pop()
      t.revisions.pop()
    },
    (t) => {
      t.messages.at(-1).toolCalls = []
    },
    (t) => {
      t.revisions[1] = t.start
    },
    (t) => {
      t.revisions[3] = t.end
    },
    (t) => {
      t.revisions[3] = t.revisions[2]
    },
  ]) {
    const broken = observation()
    change(broken)
    expect(() => prepareHistorySummary(options([broken]))).toThrow()
  }
})

test('freezes a prefix at preparation even with a queued admission and a later live turn', async () => {
  const first = { ...exchange('survey', 1), end: 4, revisions: [1, 4] }
  const queued = { ...exchange('follow-up', 3), start: 5, end: 6, revisions: [3, 6] }
  const active = {
    inputId: 'live',
    admitted: 7,
    start: 8,
    messages: [{ role: 'user', content: 'Prepare a new report.' }],
  }
  const completed = [first, queued]
  expect(() =>
    prepareHistorySummary(options(completed, { inputId: active.inputId, end: active.start })),
  ).toThrow(/boundary/)
  const plan = prepareHistorySummary(options(completed, queued))
  const original = structuredClone(completed)
  first.messages[0].content = 'Edited after capture.'
  completed.push(active)
  expect(Object.isFrozen(plan.source)).toBe(true)
  expect(Object.isFrozen(plan.source.through)).toBe(true)
  const result = await plan.generate({
    summarize(request) {
      expect(JSON.parse(request.transcriptJson).turns).toEqual(
        original.map((turn) => ({ sourceSessionId: 'garden', ...turn })),
      )
      return draft('Both reports are complete.')
    },
  })
  expect(result.status).toBe('generated')
})

test('publishes only complete output within an explicit UTF-8 byte budget', async () => {
  const first = exchange('entry', 1)
  const plan = prepareHistorySummary(options([first], first, { maxSummaryBytes: 3 }))
  const cache = {
    read: () => undefined,
    publishIfCurrent() {
      throw Error('Unexpected publication')
    },
  }
  for (const [answer, reason] of [
    [draft('🌱'), 'budget'],
    [{ complete: false }, 'generation'],
    [draft('  '), 'empty'],
  ]) {
    const result = await plan.generate({
      cache,
      summarize(request) {
        expect(request.maxSummaryBytes).toBe(3)
        return answer
      },
    })
    expect(result).toEqual({ status: 'incomplete', reason })
  }
  const empty = prepareHistorySummary(options([first], first, { maxSummaryBytes: 0 }))
  expect(
    await empty.generate({
      summarize() {
        throw Error('Unexpected generation')
      },
    }),
  ).toEqual({ status: 'incomplete', reason: 'budget' })
  await expect(
    plan.generate({
      cache: {
        ...cache,
        read() {
          throw Error('Archive offline')
        },
      },
      summarize() {
        throw Error('Unexpected generation')
      },
    }),
  ).rejects.toThrow('Archive offline')
})

test('a conditional publication winner keeps its record when an earlier generation finishes late', async () => {
  const first = exchange('entry', 1)
  const plan = prepareHistorySummary(options([first]))
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  let winner
  const cache = {
    read: () => winner,
    publishIfCurrent(record) {
      if (winner || record.key !== plan.key) return false
      winner = record
      return true
    },
  }
  const slow = plan.generate({
    cache,
    summarize() {
      started.resolve()
      return response.promise
    },
  })
  await started.promise
  const fast = await plan.generate({ cache, summarize: () => draft('Winning record.') })
  response.resolve(draft('Late record.'))
  expect(await slow).toEqual({ status: 'conflict', key: plan.key })
  expect(fast.status).toBe('published')
  expect(plan.restore(winner)?.text).toBe('Winning record.')
})

test('an invalid cache entry is a miss and a changed session incarnation blocks publication', async () => {
  const first = exchange('entry', 1)
  const plan = prepareHistorySummary(options([first]))
  const generated = await plan.generate({ summarize: () => draft('Existing report.') })
  const invalid = { ...generated.summary, text: 'Altered in storage.' }
  let durable = invalid
  let sessionBirth = 'log-7'
  const result = await plan.generate({
    cache: {
      read: () => durable,
      publishIfCurrent(record, signal) {
        if (
          signal.aborted ||
          record.key !== prepareHistorySummary(options([first], first, { sessionBirth })).key
        )
          return false
        durable = record
        return true
      },
    },
    summarize() {
      sessionBirth = 'log-8'
      return draft('Report for the previous journal.')
    },
  })
  expect(result).toEqual({ status: 'conflict', key: plan.key })
  expect(durable).toBe(invalid)
})

test('a pre-aborted request and a cancelled cache read never start generation', async () => {
  const plan = prepareHistorySummary(options([exchange('entry', 1)]))
  const controller = new AbortController()
  const reason = new Error('Summary request cancelled')
  const entered = Promise.withResolvers()
  const read = Promise.withResolvers()
  let reads = 0
  const run = () =>
    plan.generate({
      signal: controller.signal,
      summarize() {
        throw new Error('Unexpected generation')
      },
      cache: {
        read(key, signal) {
          expect(key).toBe(plan.key)
          expect(signal).toBe(controller.signal)
          reads++
          entered.resolve()
          return read.promise
        },
        publishIfCurrent() {
          throw new Error('Unexpected publication')
        },
      },
    })
  const pending = run()
  await entered.promise
  controller.abort(reason)
  await expect(pending).rejects.toBe(reason)
  await expect(run()).rejects.toBe(reason)
  expect(reads).toBe(1)
  read.reject(new Error('Late cache failure'))
})

test('drops an aborted generation and reconciles a lost publish acknowledgement by passive restore', async () => {
  const plan = prepareHistorySummary(options([exchange('entry', 1)]))
  const controller = new AbortController()
  const running = Promise.withResolvers()
  const response = Promise.withResolvers()
  let writes = 0
  const pending = plan.generate({
    signal: controller.signal,
    cache: {
      read: () => undefined,
      publishIfCurrent() {
        writes++
        return true
      },
    },
    summarize({ signal }) {
      expect(signal).toBe(controller.signal)
      running.resolve()
      return response.promise
    },
  })
  await running.promise
  controller.abort(new Error('Owner left'))
  await expect(pending).rejects.toThrow('Owner left')
  response.resolve(draft('Late provider response.'))
  await Promise.resolve()
  expect(writes).toBe(0)

  const publication = new AbortController()
  const entered = Promise.withResolvers()
  const ack = Promise.withResolvers()
  let durable
  const lost = plan.generate({
    signal: publication.signal,
    summarize: () => draft('Stored before disconnect.'),
    cache: {
      read: () => undefined,
      publishIfCurrent(record) {
        durable = JSON.stringify(record)
        entered.resolve()
        return ack.promise
      },
    },
  })
  await entered.promise
  publication.abort()
  expect(await lost).toMatchObject({ status: 'publication-unknown', key: plan.key })
  ack.reject(new Error('Connection closed'))
  expect(plan.restore(JSON.parse(durable))?.text).toBe('Stored before disconnect.')
})
