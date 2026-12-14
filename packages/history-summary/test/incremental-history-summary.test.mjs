import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, test, vi } from 'vitest'
import { prepareHistorySummary, prepareIncrementalHistorySummary } from '@ih-neo/history-summary'

const draft = (text) => ({ complete: true, text })
const reopen = (value) => JSON.parse(JSON.stringify(value))

function exchange(index, sourceSessionId) {
  const admitted = index * 10 + 1
  return {
    ...(sourceSessionId && { sourceSessionId }),
    inputId: `input-${index}`,
    admitted,
    start: admitted + 1,
    end: admitted + 6,
    revisions: [admitted, admitted + 6],
    messages: [
      { role: 'user', content: `Observation ${index}` },
      { role: 'assistant', content: 'Filed.' },
    ],
  }
}

function toolExchange(index, sourceSessionId) {
  const turn = exchange(index, sourceSessionId)
  turn.revisions.splice(1, 0, turn.start + 1, turn.start + 2, turn.start + 3)
  turn.messages.splice(
    1,
    0,
    {
      role: 'assistant',
      content: 'Measuring.',
      toolCalls: [{ id: 'read', name: 'readPlot', argumentsJson: '{"plot":2}' }],
    },
    { role: 'tool', callId: 'read', content: 'Sensor unavailable.', isError: true, errorCode: 'OFFLINE' },
    { role: 'user', content: 'Keep the failure in the report.' },
  )
  return turn
}

function binding(completed, through = completed.at(-1), sessionId = 'survey', sessionBirth = 'survey-log') {
  return { sessionId, sessionBirth, completed, through }
}

async function savePrevious(prefix, text = '先前摘要 🌱', recipeId = 'survey/initial-v1') {
  const { summary } = await prepareHistorySummary({ ...prefix, recipeId }).generate({
    summarize: () => draft(text),
  })
  return { ...prefix, through: summary.source.through, record: reopen(summary) }
}

async function fixture() {
  const completed = [exchange(0), exchange(1), toolExchange(2), exchange(3), exchange(4)]
  const previous = await savePrevious(binding(completed.slice(0, 2)))
  return { ...binding(completed, completed[3]), previous, recipeId: 'survey/update-v1', maxSummaryBytes: 128 }
}

function resolved(turn, sessionId = 'survey') {
  return { sourceSessionId: sessionId, ...turn }
}

test('sends only the marked historical summary and complete, ordered new exchanges at the captured cut', async () => {
  const options = await fixture()
  const plan = prepareIncrementalHistorySummary(options)
  const expectedTurns = options.completed.slice(2, 4).map((turn) => resolved(reopen(turn)))
  const previousText = options.previous.record.text
  options.completed[2].messages[2].content = 'Edited after preparation.'
  options.previous.record.text = 'Edited after preparation.'

  const summarize = vi.fn((request) => {
    expect(Object.isFrozen(request)).toBe(true)
    expect(request.recipeId).toBe(plan.recipeId)
    expect(request.maxSummaryBytes).toBe(128)
    expect(Buffer.byteLength(request.transcriptJson, 'utf8')).toBe(plan.transcriptBytes)
    expect(JSON.parse(request.transcriptJson)).toEqual({
      kind: 'historical-transcript-delta',
      version: 1,
      previous: { kind: 'historical-model-summary', text: previousText },
      turns: expectedTurns,
    })
    return draft('Updated observations.')
  })
  expect(summarize).not.toHaveBeenCalled()
  const result = await plan.generate({ summarize })
  expect(summarize).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({
    status: 'generated',
    summary: {
      key: plan.key,
      recipeId: plan.recipeId,
      source: {
        turnCount: 4,
        messageCount: 11,
        through: { sourceSessionId: 'survey', inputId: 'input-3', end: 37 },
      },
    },
  })
})

test('extends an inherited cut across sources even when input IDs and end revisions coincide', async () => {
  const ancestor = exchange(0, 'ancestor')
  const inheritedCut = exchange(0, 'upstream')
  const previous = await savePrevious(binding([ancestor, inheritedCut], inheritedCut, 'parent', 'parent-log'))
  const sibling = toolExchange(0, 'sibling')
  const own = exchange(0)
  const target = binding([ancestor, inheritedCut, sibling, own], own, 'fork', 'fork-log')
  const options = { ...target, previous, recipeId: 'survey/update-v1' }
  const plan = prepareIncrementalHistorySummary(options)
  const { summary } = await plan.generate({
    summarize({ transcriptJson }) {
      expect(JSON.parse(transcriptJson).turns).toEqual([sibling, resolved(own, 'fork')])
      return draft('Cross-source observations.')
    },
  })
  expect(summary.source.first).toEqual({ sourceSessionId: 'ancestor', inputId: 'input-0', end: 7 })
  expect(summary.source.through).toEqual({ sourceSessionId: 'fork', inputId: 'input-0', end: 7 })
  expect(prepareHistorySummary({ ...target, recipeId: summary.recipeId }).restore(reopen(summary))).toEqual(
    summary,
  )
  const inheritedTarget = prepareIncrementalHistorySummary({ ...options, through: sibling })
  expect(inheritedTarget.source.through).toEqual({ sourceSessionId: 'sibling', inputId: 'input-0', end: 7 })
  await inheritedTarget.generate({
    summarize({ transcriptJson }) {
      expect(JSON.parse(transcriptJson).turns).toEqual([sibling])
      return draft('Updated through the inherited cut.')
    },
  })

  const changed = { ...inheritedCut, sourceSessionId: 'another-upstream' }
  expect(() =>
    prepareIncrementalHistorySummary({ ...options, completed: [ancestor, changed, sibling, own] }),
  ).toThrow(/preserve the previous completed prefix/)
  expect(() => prepareIncrementalHistorySummary({ ...options, through: inheritedCut })).toThrow(/advance/)
})

test('checks the original binding and rejects edited history, missing cuts and incomplete new exchanges', async () => {
  const options = await fixture()
  const { previous, completed } = options
  const editedOld = reopen(previous.completed)
  editedOld[0].messages[1].content += ' Edited.'
  const editedTarget = reopen(completed)
  editedTarget[0].messages[1].content += ' Edited.'
  const unfinished = reopen(completed)
  unfinished[2].messages.splice(2, 1)
  unfinished[2].revisions.splice(2, 1)
  for (const changed of [
    { ...previous, completed: editedOld },
    { ...previous, sessionBirth: 'wrong-log' },
    { ...previous, sessionBirth: undefined },
    { ...previous, sessionId: 'wrong-session' },
    { ...previous, through: previous.completed[0] },
    { ...previous, through: { ...previous.through, end: 18 } },
    { ...previous, record: { ...previous.record, text: 'Edited summary.' } },
    { ...previous, record: { ...previous.record, recordSha256: '0'.repeat(64) } },
    { ...previous, record: { ...previous.record, source: { ...previous.record.source, turnCount: 1 } } },
  ]) {
    expect(() => prepareIncrementalHistorySummary({ ...options, previous: changed })).toThrow()
  }
  expect(() => prepareIncrementalHistorySummary({ ...options, completed: editedTarget })).toThrow(/preserve/)
  expect(() => prepareIncrementalHistorySummary({ ...options, completed: unfinished })).toThrow(
    /missing a result/,
  )
  expect(() => prepareIncrementalHistorySummary({ ...options, through: completed[0] })).toThrow(/advance/)
  expect(() => prepareIncrementalHistorySummary({ ...options, sessionBirth: 'new-log' })).toThrow(/Rebind/)
  expect(() => prepareIncrementalHistorySummary({ ...options, previous: undefined })).toThrow(/first summary/)
})

test('serializes a shared prefix once and preserves the full binding and exact delta bytes', async () => {
  const completed = [toolExchange(0), exchange(1), toolExchange(2), exchange(3)]
  const marker = 'old-result-only'
  completed[0].messages[2].content = marker
  completed[2].messages[2].content = '雨 🌧️ "quoted"\n]}'
  const previous = await savePrevious(binding(completed, completed[1]))
  const options = { ...binding(completed), previous, recipeId: 'survey/update-v1' }
  const full = prepareHistorySummary(options)
  const expected = JSON.stringify({
    kind: 'historical-transcript-delta',
    version: 1,
    previous: { kind: previous.record.kind, text: previous.record.text },
    turns: JSON.parse(full.inspectInput()).turns.slice(2),
  })
  function measure(input) {
    const stringify = vi.spyOn(JSON, 'stringify')
    try {
      const plan = prepareIncrementalHistorySummary(input)
      const copies = stringify.mock.results.filter(({ value }) => value.includes(marker)).length
      return { plan, copies }
    } finally {
      stringify.mockRestore()
    }
  }
  const { plan, copies } = measure(options)
  expect(copies).toBe(1)
  expect(plan.source).toEqual(full.source)
  expect(plan.key).toBe(prepareHistorySummary({ ...options, recipeId: plan.recipeId }).key)
  expect(plan.inspectInput()).toBe(expected)
  expect(plan.transcriptBytes).toBe(Buffer.byteLength(expected))

  const independent = reopen(options)
  const old = independent.completed[0]
  old.sourceSessionId = options.sessionId
  old.messages[2] = Object.fromEntries(Object.entries(old.messages[2]).reverse())
  old.messages[2].optional = undefined
  const other = measure(independent)
  expect(other.copies).toBe(2)
  expect(other.plan.key).toBe(plan.key)
  expect(other.plan.inspectInput()).toBe(expected)
  old.messages[2].errorCode = 'CHANGED'
  expect(() => prepareIncrementalHistorySummary(independent)).toThrow(/preserve/)
})

test('rejects prefix edits made while reading the previous record from a shared projection', async () => {
  const options = await fixture()
  const previous = {
    ...options.previous,
    completed: options.completed,
    get record() {
      options.completed[0].messages[0].content = 'Edited while loading the parent.'
      return options.previous.record
    },
  }
  expect(() => prepareIncrementalHistorySummary({ ...options, previous })).toThrow(TypeError)
})

test.each(['shared', 'independent'])(
  'pins the previous cut before reading a record with %s history',
  async (mode) => {
    const completed = [exchange(0), exchange(1), exchange(2)]
    const prior = mode === 'shared' ? completed : reopen(completed.slice(0, 2))
    const first = await savePrevious(binding(prior, prior[0]))
    const second = await savePrevious(binding(prior, prior[1]))
    const prepare = (previous) =>
      prepareIncrementalHistorySummary({ ...binding(completed), previous, recipeId: 'survey/update-v1' })
    const unchanged = prepare({
      ...second,
      get record() {
        return second.record
      },
    })
    expect(JSON.parse(unchanged.inspectInput()).turns).toEqual([resolved(completed[2])])

    for (const replace of [true, false]) {
      const previous = {
        ...second,
        through: { ...second.through },
        get record() {
          if (replace) this.through = first.through
          else Object.assign(this.through, first.through)
          return first.record
        },
      }
      expect(() => prepare(previous)).toThrow(/original binding/)
    }
  },
)

test('rejects a matching replacement record for history edited by the record getter', async () => {
  const completed = [exchange(0), exchange(1), exchange(2)]
  const edited = reopen(completed)
  edited[0].messages[0].content = 'Replacement observation.'
  const replacement = await savePrevious(binding(edited, edited[1]))
  const previous = {
    ...binding(completed, completed[1]),
    get record() {
      completed[0] = edited[0]
      return replacement.record
    },
  }
  expect(() =>
    prepareIncrementalHistorySummary({ ...binding(completed), previous, recipeId: 'survey/update-v1' }),
  ).toThrow(TypeError)
})

test('rechecks a shared prefix when reading nested record data can run a proxy trap', async () => {
  const options = await fixture()
  const { previous, completed } = options
  previous.completed = completed
  previous.record.source = new Proxy(previous.record.source, {
    ownKeys(source) {
      completed[0].messages[0].content = 'Edited while reading provenance.'
      return Reflect.ownKeys(source)
    },
  })
  expect(() => prepareIncrementalHistorySummary(options)).toThrow(/history changed/)
})

test('revalidates reused history and tool pairs on both sides of the cut, stopping at the target', async () => {
  const completed = [toolExchange(0, 'upstream'), exchange(0), toolExchange(1, 'upstream'), toolExchange(1)]
  const previous = await savePrevious(binding(completed, completed[1]))
  const options = { ...binding(completed, completed[2]), previous, recipeId: 'survey/update-v1' }
  const prepare = (changes) => prepareIncrementalHistorySummary({ ...options, ...changes })
  expect(() => prepare({ through: exchange(9) })).toThrow(RangeError)
  completed[3].messages[2].callId = 'unmatched'
  const plan = prepare()
  expect(plan.source).toEqual(prepareHistorySummary(options).source)
  expect(JSON.parse(plan.inspectInput()).turns).toEqual([completed[2]])
  expect(() => prepare({ through: completed[3] })).toThrow(/Unmatched tool result/)
  expect(() => prepare({ through: completed[0] })).toThrow(/advance/)
  expect(() => prepare({ through: previous.through })).toThrow(/advance/)
  expect(() => prepare({ sessionId: 'fork' })).toThrow(/preserve/)

  const result = completed[0].messages[2]
  result.errorCode = 'CHANGED'
  expect(() => prepare()).toThrow(/original binding/)
  result.errorCode = 'OFFLINE'
  result.callId = 'unmatched'
  expect(() => prepare()).toThrow(/Unmatched tool result/)
  result.callId = 'read'
  completed[2].admitted = 6
  completed[2].revisions[0] = 6
  completed[2].start = 7
  expect(() => prepare()).toThrow(/overlap/)
})

test('keys bind the effective recipe, both parent identities, target prefix, and budget', async () => {
  const options = await fixture()
  const plan = prepareIncrementalHistorySummary(options)
  const { previous, completed, through, maxSummaryBytes } = options
  const differentParentText = await savePrevious(previous, 'Alternative summary.')
  const differentParentRecipe = await savePrevious(previous, previous.record.text, 'survey/initial-v2')
  expect(differentParentText.record.key).toBe(previous.record.key)
  expect(differentParentText.record.recordSha256).not.toBe(previous.record.recordSha256)
  expect(differentParentRecipe.record.key).not.toBe(previous.record.key)
  const variants = [
    { previous: differentParentText },
    { previous: differentParentRecipe },
    { recipeId: 'survey/update-v2' },
    { through: completed[2] },
    { maxSummaryBytes: maxSummaryBytes + 1 },
  ]
  for (const change of variants)
    expect(prepareIncrementalHistorySummary({ ...options, ...change }).key).not.toBe(plan.key)
  const newContent = reopen(completed)
  newContent[2].messages[2].errorCode = 'TIMEOUT'
  expect(prepareIncrementalHistorySummary({ ...options, completed: newContent }).key).not.toBe(plan.key)
  expect(prepareHistorySummary({ ...options, through }).key).not.toBe(plan.key)
  expect(prepareIncrementalHistorySummary(reopen(options)).key).toBe(plan.key)
})

test('restores, rebinds and continues an incremental checkpoint in a cold Node process', async () => {
  const { previous, recipeId, ...target } = await fixture()
  const plan = prepareIncrementalHistorySummary({ ...target, previous, recipeId })
  const { summary } = await plan.generate({ summarize: () => draft('Updated observations.') })
  const child = `
    import assert from 'node:assert/strict'
    import { readFileSync } from 'node:fs'
    import { prepareHistorySummary, prepareIncrementalHistorySummary, rebindHistoricalSummary } from '@ih-neo/history-summary'
    const { saved, target, recipeId } = JSON.parse(readFileSync(0, 'utf8'))
    const options = { ...target, recipeId: saved.recipeId, maxSummaryBytes: saved.maxSummaryBytes }
    const restored = prepareHistorySummary(options)
    assert.equal(restored.key, saved.key)
    assert.deepEqual(restored.restore(saved), saved)
    assert.equal(prepareHistorySummary({ ...options, sessionBirth: 'new-log' }).restore(saved), undefined)
    const summarize = () => { throw new Error('Unexpected generation') }
    assert.deepEqual(await restored.generate({ summarize, cache: { read: () => saved } }), {
      status: 'cached', summary: saved
    })
    await assert.rejects(restored.generate({ summarize }), /missing incremental record/)
    const newBirth = 'relocated-log'
    const receipt = rebindHistoricalSummary({
      record: saved, sessionId: target.sessionId, oldBirth: target.sessionBirth, newBirth,
      originalTurns: target.completed, relocatedTurns: structuredClone(target.completed)
    })
    assert.notEqual(receipt.summary.key, saved.key)
    assert.equal(receipt.summary.recipeId, saved.recipeId)
    assert.equal(receipt.summary.text, saved.text)
    assert.deepEqual(receipt.summary.source.through, saved.source.through)
    const relocated = { ...options, sessionBirth: newBirth }
    assert.deepEqual(prepareHistorySummary(relocated).restore(receipt.summary), receipt.summary)
    const next = prepareIncrementalHistorySummary({
      ...relocated, through: relocated.completed.at(-1), recipeId,
      previous: { ...relocated, record: receipt.summary }
    })
    const result = await next.generate({ summarize(request) {
      const transcript = JSON.parse(request.transcriptJson)
      assert.equal(transcript.previous.text, saved.text)
      assert.deepEqual(transcript.turns.map(turn => turn.inputId), ['input-4'])
      return { complete: true, text: 'Continued after reopen.' }
    } })
    assert.equal(result.status, 'generated')
  `
  execFileSync(process.execPath, ['--input-type=module', '--eval', child], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    input: JSON.stringify({ saved: summary, target, recipeId }),
  })
})

test('measures actual UTF-8 transcript bytes for a delta over a long history', async () => {
  const old = Array.from({ length: 256 }, (_, i) => {
    const turn = exchange(i)
    turn.messages[0].content = 'Old raw input marker 🔎\n' + '舊'.repeat(8192)
    return turn
  })
  const previous = await savePrevious(binding(old))
  const completed = [...old, toolExchange(256), exchange(257)]
  const options = { ...binding(completed), previous, recipeId: 'survey/update-v1' }
  const plan = prepareIncrementalHistorySummary(options)
  const full = vi.fn(() => draft('Full comparison.'))
  const delta = vi.fn(() => draft('Incremental comparison.'))
  await prepareHistorySummary(options).generate({ summarize: full })
  await plan.generate({ summarize: delta })
  const fullJson = full.mock.calls[0][0].transcriptJson
  const deltaJson = delta.mock.calls[0][0].transcriptJson
  const fullBytes = Buffer.byteLength(fullJson, 'utf8')
  const deltaBytes = Buffer.byteLength(deltaJson, 'utf8')
  expect(fullBytes).toBeGreaterThan(6_000_000)
  expect(deltaBytes).toBe(plan.transcriptBytes)
  expect(deltaBytes).toBeLessThan(1_000)
  expect(deltaJson).not.toContain('Old raw input marker')
  expect(JSON.parse(deltaJson).turns).toEqual(completed.slice(256).map((turn) => resolved(turn)))
  console.info(`UTF-8 transcriptJson bytes for 258 turns: full ${fullBytes}, incremental ${deltaBytes}`)
})

test('shares cache, cancellation, conditional publication, and single-attempt unknown handling', async () => {
  const plan = prepareIncrementalHistorySummary(await fixture())
  const summarize = vi.fn(() => draft('Updated observations.'))
  const { summary } = await plan.generate({ summarize })
  summarize.mockClear()
  const read = vi.fn(() => reopen(summary))
  const publishIfCurrent = vi.fn()
  const cache = { read, publishIfCurrent }
  expect(await plan.generate({ summarize, cache })).toEqual({ status: 'cached', summary })
  expect(read).toHaveBeenCalledWith(plan.key, expect.any(AbortSignal))
  expect(summarize).not.toHaveBeenCalled()
  expect(publishIfCurrent).not.toHaveBeenCalled()

  const controller = new AbortController()
  const reason = new Error('Cancelled before publication.')
  read.mockReturnValue(undefined)
  summarize.mockImplementationOnce(({ signal }) => {
    expect(signal).toBe(controller.signal)
    controller.abort(reason)
    return draft('Cancelled work.')
  })
  await expect(plan.generate({ summarize, cache, signal: controller.signal })).rejects.toBe(reason)
  expect(publishIfCurrent).not.toHaveBeenCalled()

  const lostAck = new Error('Publication acknowledgement lost.')
  publishIfCurrent.mockReturnValueOnce(false).mockRejectedValueOnce(lostAck)
  expect(await plan.generate({ summarize, cache })).toEqual({ status: 'conflict', key: plan.key })
  read.mockClear()
  summarize.mockClear()
  expect(await plan.generate({ summarize, cache })).toEqual({
    status: 'publication-unknown',
    key: plan.key,
    cause: lostAck,
  })
  expect(read).toHaveBeenCalledTimes(1)
  expect(summarize).toHaveBeenCalledTimes(1)
  expect(publishIfCurrent).toHaveBeenCalledTimes(2)
})
