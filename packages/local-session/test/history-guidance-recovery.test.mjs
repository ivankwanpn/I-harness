import { EventEmitter } from 'node:events'
import { expect, it, onTestFinished } from 'vitest'
import { modelInput } from '@ih-neo/contracts'
import { openTextSession } from '@ih-neo/core'
import { boundedHistory, DEFAULT_HISTORY_BYTES, openActiveTurnWindow } from '@ih-neo/history-context'
import { defaultInstructionBytes } from '@ih-neo/project-instructions'
import { projectGuidance } from '../src/project-instructions.mjs'

const maxRequestBytes = 116_000
const rootRule = 'Preserve public exports.'
const localRule = 'Keep parser functions pure.'
const fileText = 'export const value = 7'
const largeRule = 'Use named exports. '.repeat(840)
const bodyBytes = (request) => Buffer.byteLength(JSON.stringify(modelInput(request)))

function memoryJournal() {
  const records = []
  const events = new EventEmitter()
  return {
    sessionId: 'guide-recovery',
    supportsToolFacts: true,
    supportsResultContext: true,
    read: async () => records.slice(),
    subscribe(listener) {
      events.on('commit', listener)
      return () => events.off('commit', listener)
    },
    async append(after, fact) {
      if (after !== records.length) throw Error('Unexpected journal revision')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      records.push(record)
      events.emit('commit', record)
      return record
    },
  }
}

function guidanceFixture(rule = localRule, text = fileText, budget = maxRequestBytes) {
  const files = new Map([
    ['AGENTS.md', rootRule],
    ['src/AGENTS.md', rule],
  ])
  const notices = []
  const guides = projectGuidance({
    kind: 'proposal',
    limit: defaultInstructionBytes,
    maxRequestBytes: budget,
    onNotice: (notice) => notices.push(notice),
    openSource: async () => ({
      kind: 'proposal',
      revision: 'tree',
      async read(path) {
        const content = files.get(path)
        if (content === undefined) return
        return { path, content, offset: 0, version: 'file', totalBytes: Buffer.byteLength(content) }
      },
    }),
  })
  const reads = []
  const readFile = guides.afterTool({
    effect: 'read',
    definition: {
      name: 'read_file',
      description: 'Read a fixture file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
    async execute({ path }) {
      reads.push(path)
      return { content: JSON.stringify({ path, revision: 'tree', content: text }) }
    },
  })
  return { guides, readFile, reads, notices, files }
}

async function followUp({ previousRead, rejectFirst = false, rule, text } = {}) {
  const { guides, readFile, reads, notices } = guidanceFixture(rule, text)
  const rejection = Error('Context rejected before output')
  const prepared = []
  const issued = []
  const model = guides.wrap({
    activeContextReset: 'stateless',
    isContextRejection: (error) => error === rejection,
    generate() {
      throw Error('Expected a measured request')
    },
    async prepare(request) {
      const current = request.inputId === 'current'
      const bytes = bodyBytes(request)
      if (current) prepared.push(request)
      return {
        measurement: {
          bodyBytes: bytes,
          coverage: 'complete',
          estimatedInputTokens: Math.ceil(bytes / 4),
          inputCeilingTokens: 128_000,
        },
        async generate(emit) {
          if (current) {
            issued.push(request)
            if (rejectFirst && issued.length === 1) throw rejection
          }
          if (request.step === request.start && (current || request.inputId === previousRead)) {
            const path = current ? 'src/current.js' : 'src/earlier.js'
            const id = current ? 'fresh' : 'prior'
            const call = { id, name: 'read_file', argumentsJson: JSON.stringify({ path }) }
            return { type: 'tools', calls: [call] }
          }
          emit(current ? 'finished' : 'a'.repeat(8_600))
          return { type: 'end' }
        },
      }
    },
  })
  const session = await openTextSession(memoryJournal(), model, {
    selectHistory: boundedHistory(undefined, { stablePrefix: true }),
    fitHistoryToModel: true,
    maxRequestBytes,
    maxToolCalls: 1,
    tools: [readFile],
  })
  onTestFinished(() => session.close())

  // Twelve replies exceed the default history budget but fit the expanded first request.
  for (let i = 1; i <= 12; i++) {
    const id = 'turn-' + i
    await session.submit(id, 'Review module ' + i)
    expect((await session.settled(id)).status).toBe('completed')
  }
  await session.submit('current', 'Inspect the next file')
  const outcome = await session.settled('current')
  const results = session.eventsAfter(outcome.start).filter(({ fact }) => fact.type === 'tool/result')
  return { outcome, prepared, issued, reads, results, notices }
}

function expectExpanded(request) {
  expect(request.historyWindow).toMatchObject({
    budgetSource: 'default',
    configuredBytes: DEFAULT_HISTORY_BYTES,
    includedTurns: 12,
  })
  expect(request.historyWindow.budgetBytes).toBeGreaterThan(DEFAULT_HISTORY_BYTES)
  expect(request.historyWindow.selectedBytes).toBeGreaterThan(DEFAULT_HISTORY_BYTES)
  expect(request.messages[0].content).toContain(rootRule)
  expect(bodyBytes(request)).toBeLessThanOrEqual(maxRequestBytes)
}

function guidedReads(request) {
  return request.messages.flatMap((message) => {
    if (message.role !== 'tool') return []
    const context = JSON.parse(message.content).modelContext
    if (!context || (!context.kind && context.goalEvidence)) return []
    expect(context.kind).toBe('project-instructions')
    return context.files.map(({ path, text }) => ({ callId: message.callId, path, text }))
  })
}

it.each([
  { previousRead: 'turn-4', retained: false, action: 'restores evicted' },
  { previousRead: 'turn-12', retained: true, action: 'does not duplicate retained' },
])('$action directory guidance on a narrower retry', async ({ previousRead, retained }) => {
  const { outcome, issued, reads } = await followUp({ previousRead, rejectFirst: true })
  expect(outcome).toMatchObject({ status: 'completed', answer: 'finished' })
  expect(issued).toHaveLength(3)
  const [wide, retry, afterRead] = issued
  expectExpanded(wide)
  expect(retry.contextRetry).toBe(1)
  expect(retry.historyWindow.selectedBytes).toBeLessThan(wide.historyWindow.selectedBytes)
  expect(retry.messages[0]).toEqual(wide.messages[0])
  expect(retry.messages.at(-1)).toEqual(wide.messages.at(-1))
  const prior = { callId: 'prior', path: 'src/AGENTS.md', text: localRule }
  expect(guidedReads(wide)).toEqual([prior])
  expect(retry.messages.some((m) => m.callId === 'prior')).toBe(retained)
  expect(guidedReads(retry)).toEqual(retained ? [prior] : [])
  expect(reads).toEqual(['src/earlier.js', 'src/current.js'])
  expect(afterRead.messages).toHaveLength(retry.messages.length + 2)
  expect(afterRead.messages.slice(0, retry.messages.length)).toEqual(retry.messages)
  expect(afterRead.messages.at(-1)).toMatchObject({ role: 'tool', callId: 'fresh' })
  expect(guidedReads(afterRead)).toEqual([{ ...prior, callId: retained ? 'prior' : 'fresh' }])
})

it('keeps new directory guidance when the expanded continuation fits', async () => {
  const { outcome, issued } = await followUp()
  expect(outcome).toMatchObject({ status: 'completed', answer: 'finished' })
  expect(issued).toHaveLength(2)
  expectExpanded(issued[0])
  expect(bodyBytes(issued[1])).toBeLessThanOrEqual(maxRequestBytes)
  expect(guidedReads(issued[1])).toEqual([{ callId: 'fresh', path: 'src/AGENTS.md', text: localRule }])
})

it('drops only the added guidance when an expanded continuation exceeds the byte cap', async () => {
  const { outcome, prepared, issued, reads, results, notices } = await followUp({ rule: largeRule })
  expectExpanded(issued[0])
  expect(reads).toEqual(['src/current.js'])
  expect(results).toHaveLength(1)
  const { fact } = results[0]
  expect(JSON.parse(fact.content)).toEqual({ path: 'src/current.js', revision: 'tree', content: fileText })
  expect(JSON.parse(fact.modelContext)).toMatchObject({
    kind: 'project-instructions',
    files: [{ path: 'src/AGENTS.md', text: largeRule }],
  })
  const decorated = prepared.find((request) => request.toolBudgetExhausted)
  expect(decorated).toBeDefined()
  expect(guidedReads(decorated)).toEqual([{ callId: 'fresh', path: 'src/AGENTS.md', text: largeRule }])
  expect(bodyBytes(decorated)).toBeGreaterThan(maxRequestBytes)
  const original = [
    ...decorated.messages.slice(0, -1),
    { ...decorated.messages.at(-1), content: fact.content },
  ]
  expect(bodyBytes({ ...decorated, messages: original })).toBeLessThanOrEqual(maxRequestBytes)
  expect(outcome).toMatchObject({ status: 'completed', answer: 'finished' })
  expect(issued).toHaveLength(2)
  const [first, lean] = issued
  expect(lean.toolBudgetExhausted).toBe(true)
  expect(lean.messages).toEqual(original)
  expect(lean.messages.slice(0, first.messages.length)).toEqual(first.messages)
  expect(lean.messages.slice(first.messages.length)).toMatchObject([
    { role: 'assistant', toolCalls: [{ id: 'fresh', name: 'read_file' }] },
    { role: 'tool', callId: 'fresh', content: fact.content },
  ])
  expect(bodyBytes(lean)).toBeLessThanOrEqual(maxRequestBytes)
  expect(notices.filter((n) => n.action === 'tool')).toMatchObject([{ mode: 'request-budget' }])
})

it('blocks the continuation when even the original result exceeds the cap', async () => {
  const { outcome, issued, reads } = await followUp({ text: 'x'.repeat(16_000) })
  expect(outcome).toMatchObject({ status: 'failed', code: 'REQUEST_BYTES_EXCEEDED' })
  expect(issued).toHaveLength(1)
  expectExpanded(issued[0])
  expect(reads).toEqual(['src/current.js'])
})

const read = (id, path = 'src/' + id + '.js') => ({
  id,
  name: 'read_file',
  argumentsJson: JSON.stringify({ path }),
})

async function activeFollowUp({ replies, rule, remove = false, budget = maxRequestBytes, native = true }) {
  const { guides, readFile, reads, notices, files } = guidanceFixture(rule, 'x'.repeat(4_000), budget)
  const goalRead = {
    ...readFile,
    async execute(args, ctx) {
      const result = await readFile.execute(args, ctx)
      const context = JSON.parse(result.modelContext ?? '{}')
      return { ...result, modelContext: JSON.stringify({ ...context, goalEvidence: { id: ctx.callId } }) }
    },
  }
  const rejection = Error('Context rejected before output')
  const issued = []
  const model = guides.wrap({
    activeContextReset: 'stateless',
    isContextRejection: (error) => error === rejection,
    generate() {
      throw Error('Expected a measured request')
    },
    async prepare(request) {
      return {
        measurement: { bodyBytes: bodyBytes(request), coverage: 'complete' },
        async generate(emit) {
          if (request.inputId === 'current') {
            issued.push(request)
            const reply = replies[issued.length - 1]
            if (reply === 'reject') throw rejection
            if (reply) return { type: 'tools', calls: reply, ...(native && { continuation: {} }) }
          } else if (request.step === request.start) return { type: 'tools', calls: [read('prior')] }
          emit('finished')
          return { type: 'end' }
        },
      }
    },
  })
  const session = await openTextSession(memoryJournal(), model, {
    openActiveTurnWindow,
    maxRequestBytes: budget,
    tools: [goalRead],
  })
  onTestFinished(() => session.close())
  if (remove) {
    await session.submit('earlier', 'Review the first file')
    expect((await session.settled('earlier')).status).toBe('completed')
    files.delete('src/AGENTS.md')
  }
  await session.submit('current', 'Review the files')
  const outcome = await session.settled('current')
  expect(outcome).toMatchObject({ status: 'completed', answer: 'finished' })
  expect(issued).toHaveLength(replies.length + 1)
  const results = session.eventsAfter(outcome.start).filter(({ fact }) => fact.type === 'tool/result')
  return { issued, reads, results, notices: notices.filter((n) => n.inputId === 'current') }
}

it('restores directory rules lost with the first of three reads on a detached retry', async () => {
  const { issued, reads, notices } = await activeFollowUp({
    replies: [[read('a'), read('b'), read('c')], 'reject', [read('d')], [read('e')]],
  })
  expect(reads).toEqual(['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js', 'src/e.js'])
  const [first, refused, retry, next, last] = issued
  const guide = { path: 'src/AGENTS.md', text: localRule }
  expect(guidedReads(refused)).toEqual([{ callId: 'a', ...guide }])
  expect(retry.contextRetry).toBe(1)
  expect(retry.activeContext).toMatchObject({ mode: 'detached', reason: 'provider-rejected' })
  expect(retry.continuation).toBeUndefined()
  expect(retry.messages[0]).toBe(first.messages[0])
  expect(retry.messages[0].content).toContain(rootRule)
  const marker = JSON.parse(retry.messages.find((m) => m.role === 'assistant').content)
  expect(marker.recentRecorded.results.map((r) => JSON.parse(r.argumentsExcerpt).path)).toEqual([
    'src/b.js',
    'src/c.js',
  ])
  expect(JSON.stringify(retry.messages)).not.toContain(localRule)
  expect(next.messages.slice(0, retry.messages.length)).toEqual(retry.messages)
  expect(guidedReads(next)).toEqual([{ callId: 'd', ...guide }])
  expect(JSON.parse(next.messages.at(-1).content).modelContext.goalEvidence).toEqual({ id: 'd' })
  expect(guidedReads(last)).toEqual(guidedReads(next))
  expect(notices.filter((n) => n.action === 'turn')).toHaveLength(1)
})

it.each([
  { rule: localRule, restored: false, label: 'complete' },
  { rule: largeRule, restored: true, label: 'truncated' },
])('counts only visible rules in a detached excerpt ($label)', async ({ rule, restored }) => {
  const { issued } = await activeFollowUp({
    replies: [[read('a', 'a.js'), read('b'), read('c')], 'reject', [read('d')]],
    rule,
  })
  const [, refused, retry, next] = issued
  const guide = { path: 'src/AGENTS.md', text: rule }
  expect(guidedReads(refused)).toEqual([{ callId: 'b', ...guide }])
  const marker = JSON.parse(retry.messages.find((m) => m.role === 'assistant').content)
  const excerpt = marker.recentRecorded.results[0].displayExcerpt
  expect(excerpt).toContain('src/AGENTS.md')
  expect(excerpt.includes(rule)).toBe(!restored)
  expect(guidedReads(next)).toEqual(restored ? [{ callId: 'd', ...guide }] : [])
})

it('resends an evicted removal when the selected history still contains the old rule', async () => {
  const { issued } = await activeFollowUp({
    remove: true,
    replies: [[read('a'), read('b'), read('c')], 'reject', [read('d')]],
  })
  const [, refused, retry, next] = issued
  const removed = [{ scope: 'src', path: 'src/AGENTS.md', status: 'removed' }]
  expect(JSON.parse(refused.messages.find((m) => m.callId === 'a').content).modelContext.files).toEqual(
    removed,
  )
  expect(guidedReads(retry)).toEqual([{ callId: 'prior', path: 'src/AGENTS.md', text: localRule }])
  expect(JSON.stringify(retry.messages)).not.toContain('removed')
  expect(JSON.parse(next.messages.at(-1).content).modelContext.files).toEqual(removed)
})

it('keeps a detached batch from applying pending changes to a prior turn with the same call ID', async () => {
  const { issued } = await activeFollowUp({
    remove: true,
    budget: 13_000,
    replies: [[read('prior'), read('b'), read('c')], [read('d')]],
  })
  const [first, reduced, next] = issued
  expect(reduced.activeContext).toMatchObject({ reason: 'request-bytes', mode: 'detached' })
  expect(reduced.messages.slice(0, reduced.historyMessageCount)).toEqual(
    first.messages.slice(0, first.historyMessageCount),
  )
  expect(JSON.parse(next.messages.at(-1).content).modelContext.files).toEqual([
    { scope: 'src', path: 'src/AGENTS.md', status: 'removed' },
  ])
})

it('does not mark budgeted-out guidance as seen just because the original receipt included it', async () => {
  const { issued, results } = await activeFollowUp({
    replies: [[read('a', 'a.js')], [read('b')], [read('d')]],
    rule: largeRule,
    native: false,
    budget: 8_000,
  })
  const reduced = issued[2]
  expect(reduced.activeContext).toMatchObject({ mode: 'outputs', coveredBatches: 1 })
  expect(JSON.parse(reduced.messages.at(-1).content).modelContext).toEqual({ goalEvidence: { id: 'b' } })
  const files = [{ scope: 'src', path: 'src/AGENTS.md', text: largeRule }]
  for (const id of ['b', 'd']) {
    const { fact } = results.find(({ fact }) => fact.callId === id)
    expect(JSON.parse(fact.modelContext)).toEqual({ kind: 'project-instructions', files, goalEvidence: { id } })
  }
})

it.each([
  { rule: localRule, restored: false, label: 'complete' },
  { rule: 'Keep headers short. '.repeat(26), restored: true, label: 'truncated' },
])('uses the issued output projection on a local budget reduction ($label)', async ({ rule, restored }) => {
  const { issued } = await activeFollowUp({
    replies: [[read('a')], [read('b'), read('c')], [read('d')]],
    rule,
    native: false,
    budget: 11_000,
  })
  const [, full, reduced, next] = issued
  expect(guidedReads(full)).toEqual([{ callId: 'a', path: 'src/AGENTS.md', text: rule }])
  expect(reduced.activeContext).toMatchObject({ reason: 'request-bytes', mode: 'outputs' })
  expect(reduced.contextRetry).toBeUndefined()
  const output = JSON.parse(reduced.messages.find((m) => m.callId === 'a').content)
  expect(output.projection).toBe('active-turn-output')
  expect(output.displayExcerpt.includes(rule)).toBe(!restored)
  const result = JSON.parse(next.messages.at(-1).content)
  expect(result.modelContext.goalEvidence).toEqual({ id: 'd' })
  expect(result.modelContext.files).toEqual(
    restored ? [{ scope: 'src', path: 'src/AGENTS.md', text: rule }] : undefined,
  )
})
