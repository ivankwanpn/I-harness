import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextSession, replayTextHistory } from '@ih-neo/core'

const sessionId = 'recovery-fixture'
const inputId = 'operator-edit'
const prompt = 'Approve and record one edit, then verify the receipt.'
const writeCall = { id: 'write-once', name: 'record_edit', argumentsJson: '{"line":"approved revision"}' }
const checkpointCall = { id: 'verified-page', name: 'verify_page', argumentsJson: '{}' }
const originalReceipt =
  'Recorded one edit.\n' + 'Audit detail for the settled edit.\n'.repeat(360) + 'Receipt end.'
const refusalCode = 'MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT'
const failure = (code) => Object.assign(new Error(code), { code })
const bytes = (value) => Buffer.byteLength(JSON.stringify(value))

function memoryJournal() {
  const records = [],
    listeners = new Set()
  return {
    records,
    port: {
      sessionId,
      supportsToolFacts: true,
      async read() {
        return records.slice()
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      async append(after, fact) {
        if (after !== records.length) throw new Error('Journal revision mismatch')
        const record = { revision: after + 1, fact: structuredClone(fact) }
        records.push(record)
        for (const listener of listeners) listener(record)
        return record
      },
    },
  }
}

function testTool(name, effect, execute) {
  return { effect, definition: { name, description: name, inputSchema: { type: 'object' } }, execute }
}

function evidenceWindow(owner) {
  return {
    reader: testTool('read_turn_evidence', 'read', async () => {
      throw new Error('Unexpected evidence read')
    }),
    prepare({ step, sampledThrough, entries }) {
      expect(owner.isActive()).toBe(true)
      const batches = entries.flatMap(({ revision, message }, index) => {
        if (message.role !== 'assistant' || !message.toolCalls?.length) return []
        const end = index + message.toolCalls.length + 1
        const result = entries[end - 1]
        expect(result.originalResult?.request).toBe(revision)
        const unreadWholePage =
          message.toolCalls.some(
            (call) => call.name === 'read_tool_result' && JSON.parse(call.argumentsJson).whole === true,
          ) && result.revision > (sampledThrough ?? 0)
        return [{ index, end, request: revision, through: result.revision, unreadWholePage }]
      })
      const unread = batches.findIndex((batch) => batch.unreadWholePage)
      const maxCoveredBatches = unread === -1 ? batches.length : unread
      return {
        step,
        batchCount: batches.length,
        maxCoveredBatches,
        project(count, mode) {
          expect(count).toBeGreaterThan(0)
          expect(count).toBeLessThanOrEqual(maxCoveredBatches)
          if (mode === 'detached') expect(count).toBe(batches.length)
          const selected = batches.slice(0, count)
          const messages = entries.flatMap(({ message, revision, originalResult }, index) => {
            const batch = selected.find(({ index: from, end }) => index >= from && index < end)
            if (!batch) return [message]
            if (mode === 'outputs') {
              return originalResult
                ? [
                    {
                      ...message,
                      content: `Audit receipt at journal result ${revision} for call ${originalResult.callId}.`,
                    },
                  ]
                : [message]
            }
            return index === batch.index
              ? [
                  {
                    role: 'assistant',
                    content: `Settled tool evidence: request ${batch.request}, result ${batch.through}.`,
                  },
                ]
              : []
          })
          const originalBytes = bytes(entries.map(({ message }) => message))
          const projectedBytes = bytes(messages)
          return {
            messages,
            mode,
            step,
            throughRevision: selected.at(-1).through,
            coveredBatches: count,
            coveredCalls: selected.reduce((n, batch) => n + batch.end - batch.index - 1, 0),
            coveredErrors: 0,
            originalBytes,
            projectedBytes,
            savedBytes: originalBytes - projectedBytes,
          }
        },
      }
    },
  }
}

async function fixture({ dispatch, beforePrepare, price, pages = false, continuation } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-core-active-recovery-'))
  let session
  onTestFinished(async () => {
    try {
      await session?.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  const file = path.join(directory, 'draft.txt')
  await writeFile(file, 'draft\n')
  const journal = memoryJournal(),
    prepared = [],
    sent = [],
    notices = []
  const trusted = failure(refusalCode),
    secondTrusted = failure(refusalCode)
  const verified = new WeakSet([trusted, secondTrusted])
  const approval = vi.fn(async () => 'allow')
  const write = vi.fn(async ({ line }, context) => {
    const { request, start, callId, signal } = context
    expect(context).toMatchObject({ sessionId, inputId, callId: writeCall.id })
    expect(journal.records[request - 1]?.fact).toMatchObject({
      type: 'tool/request',
      inputId,
      start,
      calls: [writeCall],
    })
    expect(journal.records.at(-1)?.fact).toEqual({
      type: 'tool/approval',
      inputId,
      start,
      request,
      callId,
      decision: 'allow',
    })
    signal.throwIfAborted()
    await appendFile(file, line + '\n')
    return { content: originalReceipt }
  })
  const openWindow = vi.fn((owner) => {
    const service = evidenceWindow(owner)
    return { ...service, prepare: vi.fn(service.prepare) }
  })
  const pageReader = vi.fn(async ({ revision, whole }) => {
    expect(whole).toBe(true)
    const record = journal.records[revision - 1]
    expect(record?.fact).toMatchObject({ type: 'tool/result', callId: writeCall.id })
    return { content: record.fact.content, inline: true }
  })
  const model = {
    activeContextReset: 'stateless',
    isContextRejection: (cause) => verified.has(cause),
    generate: vi.fn(() => {
      throw new Error('Expected the prepared path')
    }),
    async prepare(request) {
      const bodyBytes = bytes({ messages: request.messages, tools: request.tools })
      const measurement = price?.(request, bodyBytes) ?? {
        coverage: 'complete',
        bodyBytes,
        estimatedInputTokens: Math.ceil(bodyBytes / 4),
      }
      const attempt = { request, measurement, bodyBytes }
      prepared.push(attempt)
      await beforePrepare?.(request)
      return {
        measurement,
        async generate(emit) {
          if (sent.includes(attempt)) throw new Error('Prepared handle dispatched twice')
          sent.push(attempt)
          const context = { request, sent, emit, trusted, secondTrusted, journal }
          if (sent.length === 1) return { type: 'tools', calls: [writeCall], continuation }
          if (dispatch) return dispatch(context)
          emit('One edit recorded.')
          return { type: 'end' }
        },
      }
    },
  }
  session = await openTextSession(journal.port, model, {
    requestApproval: approval,
    tools: [
      testTool(writeCall.name, 'write', write),
      ...(pages
        ? [
            testTool(checkpointCall.name, 'read', async () => ({
              content: 'Whole receipt checked.',
              inline: true,
            })),
          ]
        : []),
    ],
    openActiveTurnWindow: openWindow,
    ...(pages && {
      openToolResultPages: () => ({
        reader: testTool('read_tool_result', 'read', pageReader),
        present(revision, tool, result) {
          expect(tool).toBe(writeCall.name)
          expect(result.content).toBe(originalReceipt)
          return `Read the whole result at journal revision ${revision}.\n` + result.content.slice(0, 2400)
        },
      }),
    }),
  })
  session.subscribe((notice) => notices.push(notice))
  const submit = () => session.submit(inputId, prompt, { approval: 'ask-changes' })

  async function assertSingleWrite() {
    expect(write).toHaveBeenCalledTimes(1)
    expect(approval).toHaveBeenCalledTimes(1)
    expect(await readFile(file, 'utf8')).toBe('draft\napproved revision\n')
    const requests = journal.records.filter(
      ({ fact }) => fact.type === 'tool/request' && fact.calls.some((call) => call.name === writeCall.name),
    )
    const results = journal.records.filter(
      ({ fact }) => fact.type === 'tool/result' && fact.callId === writeCall.id,
    )
    expect(requests).toHaveLength(1)
    expect(results).toHaveLength(1)
    expect(results[0].fact).toMatchObject({
      request: requests[0].revision,
      content: originalReceipt,
      inputId,
      callId: writeCall.id,
    })
  }
  return {
    session,
    submit,
    journal,
    model,
    prepared,
    sent,
    notices,
    openWindow,
    pageReader,
    assertSingleWrite,
  }
}

it('keeps the ordinary prepared request and its settled write receipt unchanged', async () => {
  const f = await fixture()
  await f.submit()
  expect(await f.session.settled(inputId)).toMatchObject({
    status: 'completed',
    answer: 'One edit recorded.',
  })
  expect(f.sent).toEqual(f.prepared)
  expect(f.sent).toHaveLength(2)
  expect(f.openWindow).not.toHaveBeenCalled()
  expect(f.model.generate).not.toHaveBeenCalled()
  const user = { role: 'user', content: prompt }
  expect(f.sent[0].request.messages).toEqual([user])
  expect(f.sent[1].request.messages).toEqual([
    user,
    { role: 'assistant', content: '', toolCalls: [writeCall] },
    { role: 'tool', callId: writeCall.id, content: originalReceipt },
  ])
  for (const { request } of f.sent) {
    expect(request.tools.map(({ name }) => name)).toEqual([writeCall.name])
    expect(request).not.toHaveProperty('activeContext')
    expect(request).not.toHaveProperty('contextRetry')
  }
  await f.assertSingleWrite()
  expect(f.session.snapshot()).toEqual(replayTextHistory(f.journal.records))
})

it.each(['stateless', 'detached'])(
  'issues one smaller recovery after a trusted refusal (%s)',
  async (mode) => {
    const continuation = mode === 'detached' ? Object.freeze({ fixture: 'native handle' }) : undefined
    const f = await fixture({
      continuation,
      dispatch({ request, sent, emit, trusted }) {
        if (sent.length === 2) {
          request.onActivity('receiving')
          throw trusted
        }
        emit('Verified from the retained receipt.')
        return { type: 'end' }
      },
    })
    await f.submit()
    expect(await f.session.settled(inputId)).toMatchObject({
      status: 'completed',
      answer: 'Verified from the retained receipt.',
    })
    expect(f.sent).toHaveLength(3)
    const [, failed, retry] = f.sent
    expect(failed.request.continuation).toBe(continuation)
    expect(retry.request).toMatchObject({
      sessionId: failed.request.sessionId,
      inputId,
      start: failed.request.start,
      step: failed.request.step,
      contextRetry: 1,
      activeContext: {
        reason: 'provider-rejected',
        epoch: 1,
        contextRetry: 1,
        coveredBatches: 1,
        coveredCalls: 1,
      },
    })
    expect(retry.request.signal).toBe(failed.request.signal)
    expect(retry.request.messages[0]).toEqual({ role: 'user', content: prompt })
    expect(retry.request.continuation).toBeUndefined()
    expect(retry.bodyBytes).toBeLessThan(failed.bodyBytes)
    expect(retry.measurement.estimatedInputTokens).toBeLessThan(failed.measurement.estimatedInputTokens)
    expect(retry.request.tools.map(({ name }) => name)).toContain('read_turn_evidence')
    if (mode === 'detached') {
      expect(retry.request.activeContextEpoch).toBe(1)
      expect(retry.request.activeContext.mode).toBe('detached')
      expect(retry.request.messages.every((message) => message.role !== 'tool' && !message.toolCalls)).toBe(
        true,
      )
    } else {
      expect(retry.request.activeContextEpoch).toBeUndefined()
    }
    const receipt = f.journal.records.find(({ fact }) => fact.type === 'tool/result')
    expect(retry.request.activeContext.throughRevision).toBe(receipt.revision)
    const [sample] = f.openWindow.mock.results[0].value.prepare.mock.calls[0]
    expect(sample.entries.at(-1)).toMatchObject({
      revision: receipt.revision,
      originalResult: { request: receipt.fact.request, callId: writeCall.id, content: originalReceipt },
    })
    expect(
      f.notices.filter((notice) => notice.type === 'model/size' && notice.contextRetry === 1),
    ).toHaveLength(1)
    await f.assertSingleWrite()
    expect(f.session.snapshot()).toEqual(replayTextHistory(f.journal.records))
  },
)

it.each([
  ['unrelated provider code', 'INVALID_ARGUMENT'],
  ['spoofed rejection code', refusalCode],
  ['timeout', 'TIMEOUT'],
  ['visible text', refusalCode, ({ emit }) => emit('partial text')],
  ['reasoning activity', refusalCode, ({ request }) => request.onActivity('reasoning')],
  ['partial tool arguments', refusalCode, ({ request }) => request.onActivity('tool-arguments')],
])('does not resize after %s', async (_label, code, expose) => {
  const f = await fixture({
    dispatch(context) {
      if (expose) {
        expose(context)
        throw context.trusted
      }
      throw failure(code)
    },
  })
  await f.submit()
  expect(await f.session.settled(inputId)).toMatchObject({ status: 'failed', code })
  expect(f.sent).toHaveLength(2)
  expect(f.prepared).toHaveLength(2)
  expect(f.openWindow).not.toHaveBeenCalled()
  expect(f.notices.some((notice) => notice.contextRetry === 1)).toBe(false)
  await f.assertSingleWrite()
})

it('surfaces a second trusted refusal without re-dispatching again', async () => {
  const f = await fixture({
    dispatch({ sent, trusted, secondTrusted }) {
      throw sent.length === 2 ? trusted : secondTrusted
    },
  })
  await f.submit()
  expect(await f.session.settled(inputId)).toMatchObject({ status: 'failed', code: refusalCode })
  expect(f.sent).toHaveLength(3)
  expect(f.sent[2].bodyBytes).toBeLessThan(f.sent[1].bodyBytes)
  expect(f.sent.filter(({ request }) => request.contextRetry === 1)).toHaveLength(1)
  await f.assertSingleWrite()
})

it('does not issue a retry whose measured input is unchanged', async () => {
  const f = await fixture({
    dispatch({ trusted }) {
      throw trusted
    },
    price() {
      return { coverage: 'complete', bodyBytes: 20_000, estimatedInputTokens: 5_000 }
    },
  })
  await f.submit()
  expect(await f.session.settled(inputId)).toMatchObject({ status: 'failed', code: refusalCode })
  expect(f.prepared.some(({ request }) => request.contextRetry === 1)).toBe(true)
  expect(f.sent).toHaveLength(2)
  await f.assertSingleWrite()
})

it('stops while preparing the recovery without dispatching its handle', async () => {
  const preparing = Promise.withResolvers(),
    resume = Promise.withResolvers()
  const f = await fixture({
    dispatch({ trusted }) {
      throw trusted
    },
    async beforePrepare(request) {
      if (request.contextRetry !== 1) return
      preparing.resolve(request)
      await resume.promise
    },
  })
  try {
    await f.submit()
    const request = await Promise.race([
      preparing.promise,
      f.session.settled(inputId).then((state) => {
        throw new Error(`The turn settled as ${state.status} before preparing recovery`)
      }),
    ])
    const aborted = Promise.withResolvers()
    request.signal.addEventListener('abort', () => aborted.resolve(), { once: true })
    const stopping = f.session.cancel(inputId)
    await aborted.promise
    expect(request.signal.aborted).toBe(true)
    expect(f.sent).toHaveLength(2)
    resume.resolve()
    expect(await stopping).toMatchObject({ status: 'stopped' })
    expect(f.sent).toHaveLength(2)
    expect(f.notices.some((notice) => notice.contextRetry === 1)).toBe(false)
    await f.assertSingleWrite()
  } finally {
    resume.resolve()
  }
})

it('preserves an unread whole page in recovery and allows its eviction after a successful delivery', async () => {
  const f = await fixture({
    pages: true,
    dispatch({ request, sent, emit, trusted, secondTrusted, journal }) {
      if (sent.length === 2) {
        const receipt = journal.records.find(({ fact }) => fact.type === 'tool/result')
        expect(request.messages.at(-1).content).not.toBe(originalReceipt)
        return {
          type: 'tools',
          calls: [
            {
              id: 'whole-page',
              name: 'read_tool_result',
              argumentsJson: JSON.stringify({ revision: receipt.revision, whole: true }),
            },
          ],
        }
      }
      if (sent.length === 3) throw trusted
      if (sent.length === 4) return { type: 'tools', calls: [checkpointCall] }
      if (sent.length === 5) throw secondTrusted
      emit('Whole page verified.')
      return { type: 'end' }
    },
  })
  await f.submit()
  expect(await f.session.settled(inputId)).toMatchObject({
    status: 'completed',
    answer: 'Whole page verified.',
  })
  expect(f.sent).toHaveLength(6)
  const [, , beforeDelivery, delivery, afterDelivery, next] = f.sent
  const wholePage = { role: 'tool', callId: 'whole-page', content: originalReceipt }
  expect(f.sent.filter(({ request }) => request.contextRetry === 1)).toEqual([delivery, next])
  expect(beforeDelivery.request.messages).toContainEqual(wholePage)
  expect(delivery.request.messages).toContainEqual(wholePage)
  expect(delivery.request.activeContext.coveredBatches).toBe(1)
  expect(delivery.bodyBytes).toBeLessThan(beforeDelivery.bodyBytes)
  expect(afterDelivery.request.messages).toContainEqual(wholePage)
  expect(next.request.messages).not.toContainEqual(wholePage)
  expect(next.request.activeContext.coveredBatches).toBe(3)
  expect(next.bodyBytes).toBeLessThan(afterDelivery.bodyBytes)
  expect(f.openWindow).toHaveBeenCalledTimes(1)
  const samples = f.openWindow.mock.results[0].value.prepare.mock.calls.map(([input]) => input)
  expect(samples).toHaveLength(2)
  const wholeReceipt = f.journal.records.find(
    ({ fact }) => fact.type === 'tool/result' && fact.callId === 'whole-page',
  )
  expect(samples[0].sampledThrough).toBeLessThan(wholeReceipt.revision)
  expect(samples[1].sampledThrough).toBe(delivery.request.step)
  expect(samples[1].sampledThrough).toBeGreaterThanOrEqual(wholeReceipt.revision)
  expect(f.pageReader).toHaveBeenCalledTimes(1)
  await f.assertSingleWrite()
})
