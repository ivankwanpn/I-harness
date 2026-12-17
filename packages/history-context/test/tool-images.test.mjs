import { expect, it } from 'vitest'
import { renderToolContent } from '@ih-neo/contracts'
import {
  boundedHistory,
  createCompletedOutputViews,
  openActiveTurnWindow,
  openToolResultPages,
  recordedOutputRef,
} from '@ih-neo/history-context'
import { createHash } from 'node:crypto'

const image = (overrides = {}) => ({
  sha256: 'c'.repeat(64),
  mediaType: 'image/png',
  bytes: 9000,
  width: 12,
  height: 9,
  name: 'window.png',
  ...overrides,
})
const base64Bytes = (ref) => 4 * Math.ceil(ref.bytes / 3)
const jsonSize = (messages) => Buffer.byteLength(JSON.stringify(messages))
const fullCost = (messages) =>
  jsonSize(messages) +
  messages.reduce(
    (n, m) =>
      n +
      (m.role === 'assistant' || m.imageDelivery === 'reference'
        ? 0
        : (m.images ?? []).reduce((a, i) => a + base64Bytes(i), 0)),
    0,
  )
const long = 'screen text '.repeat(800)

it('keeps tool-result images through active-turn projections and prices their pixels when batches are dropped', () => {
  const controller = new AbortController()
  const identity = { sessionId: 'session', inputId: 'input', start: 5, signal: controller.signal }
  const window = openActiveTurnWindow({ ...identity, isActive: () => true })
  const ref = image(),
    operatorImage = image({ sha256: 'e'.repeat(64), bytes: 1500, name: 'operator.png' })
  const resultMessage = { role: 'tool', callId: 'shot', content: long, images: [ref] }
  const entries = [
    { revision: 2, message: { role: 'user', content: 'operator request', images: [operatorImage], imageInputId: 'input' } },
    {
      revision: 10,
      message: { role: 'assistant', content: '', toolCalls: [{ id: 'shot', name: 'observe', argumentsJson: '{}' }] },
    },
    {
      revision: 11,
      message: resultMessage,
      originalResult: { request: 10, callId: 'shot', content: long, images: [ref] },
    },
    {
      revision: 12,
      message: { role: 'assistant', content: '', toolCalls: [{ id: 'next', name: 'inspect', argumentsJson: '{}' }] },
    },
    { revision: 13, message: { role: 'tool', callId: 'next', content: 'done' } },
  ]
  const prepared = window.prepare({ step: 14, entries })
  expect(prepared).toMatchObject({ step: 14, batchCount: 2, maxCoveredBatches: 2 })
  const expectedBytes = fullCost(entries.map(({ message }) => message))
  const outputs = prepared.project(1, 'outputs')
  const shortened = outputs.messages[2]
  expect(shortened).toMatchObject({ role: 'tool', callId: 'shot', images: [ref] })
  expect(JSON.parse(shortened.content)).toMatchObject({
    projection: 'active-turn-output',
    resultRevision: 11,
    callId: 'shot',
  })
  expect(shortened.content.length).toBeLessThan(long.length)
  expect(outputs.originalBytes).toBe(expectedBytes)
  expect(outputs.projectedBytes).toBe(fullCost(outputs.messages))
  for (const candidate of [prepared.project(1, 'exchanges'), prepared.project(2, 'detached')]) {
    expect(candidate).toBeDefined()
    expect(candidate.messages.some((m) => m.role === 'tool' && m.callId === 'shot')).toBe(false)
    // Dropping the batch saves the text bytes as well as the full base64 image payload.
    expect(candidate.savedBytes).toBeGreaterThan(base64Bytes(ref))
    expect(candidate.originalBytes).toBe(expectedBytes)
    expect(candidate.projectedBytes).toBe(candidate.originalBytes - candidate.savedBytes)
  }
  const untouched = prepared.project(1, 'outputs')
  expect(untouched.messages[2]).toMatchObject({ images: [ref] })
  expect(untouched.messages[4]).toEqual(entries[4].message)
})

it('rejects active-turn tool images that are malformed, mismatched or attached to errors', () => {
  const open = () =>
    openActiveTurnWindow({
      sessionId: 'session',
      inputId: 'input',
      start: 5,
      signal: new AbortController().signal,
      isActive: () => true,
    })
  const ref = image()
  const entries = (resultMessage, originalResult) => [
    { revision: 2, message: { role: 'user', content: 'operator request' } },
    {
      revision: 10,
      message: { role: 'assistant', content: '', toolCalls: [{ id: 'shot', name: 'observe', argumentsJson: '{}' }] },
    },
    { revision: 11, message: resultMessage, originalResult },
  ]
  const long = 'text '.repeat(500)
  for (const [message, original] of [
    [
      { role: 'tool', callId: 'shot', content: long, images: [{ ...ref, sha256: 'BAD' }] },
      { request: 10, callId: 'shot', content: long, images: [{ ...ref, sha256: 'BAD' }] },
    ],
    [
      { role: 'tool', callId: 'shot', content: long, images: [ref] },
      { request: 10, callId: 'shot', content: long, images: [image({ sha256: 'f'.repeat(64) })] },
    ],
    [
      { role: 'tool', callId: 'shot', content: long, isError: true, errorCode: 'NOT_FOUND', images: [ref] },
      undefined,
    ],
    [
      { role: 'tool', callId: 'shot', content: long, images: [ref] },
      { request: 10, callId: 'shot', content: long, images: [{ ...ref, name: '../x.png' }] },
    ],
  ])
    expect(open().prepare({ step: 11, entries: entries(message, original) })).toBeUndefined()
})

it('restores tool-result images from original evidence when a projected message omitted them', () => {
  const ref = image()
  const content = 'text '.repeat(500)
  const window = openActiveTurnWindow({
    sessionId: 'session',
    inputId: 'input',
    start: 5,
    signal: new AbortController().signal,
    isActive: () => true,
  })
  const prepared = window.prepare({
    step: 11,
    entries: [
      { revision: 2, message: { role: 'user', content: 'operator request' } },
      {
        revision: 10,
        message: { role: 'assistant', content: '', toolCalls: [{ id: 'shot', name: 'observe', argumentsJson: '{}' }] },
      },
      {
        revision: 11,
        message: { role: 'tool', callId: 'shot', content },
        originalResult: { request: 10, callId: 'shot', content, images: [ref] },
      },
    ],
  })
  const outputs = prepared.project(1, 'outputs')
  expect(outputs.messages[2]).toMatchObject({ role: 'tool', callId: 'shot', images: [ref] })
  expect(JSON.parse(outputs.messages[2].content)).toMatchObject({ projection: 'active-turn-output' })
})

it('prices committed tool-role images in completed history and honors reference-only delivery', async () => {
  const ref = image({ bytes: 900000 }),
    smallRef = image({ sha256: 'f'.repeat(64), bytes: 900, name: 'small.png' })
  const toolMessage = (extra = {}) => ({
    role: 'tool',
    callId: 'shot',
    content: 'small result',
    images: [ref],
    ...extra,
  })
  const turn = (i, tool) => {
    const admitted = i * 10 + 1,
      start = admitted + 1
    return Object.freeze({
      inputId: 'turn-' + i,
      admitted,
      start,
      end: start + 3,
      revisions: [admitted, start + 1, start + 2, start + 3],
      messages: Object.freeze([
        Object.freeze({ role: 'user', content: 'Inspect ' + i }),
        Object.freeze({
          role: 'assistant',
          content: '',
          toolCalls: Object.freeze([{ id: 'shot', name: 'observe', argumentsJson: '{}' }]),
        }),
        Object.freeze(tool),
        Object.freeze({ role: 'assistant', content: 'Conclusion ' + i }),
      ]),
    })
  }
  const owner = () => ({
    sessionId: 'session',
    inputId: 'next',
    start: 100,
    text: 'Continue',
    signal: new AbortController().signal,
  })
  const old = turn(0, toolMessage()),
    latest = turn(1, { role: 'tool', callId: 'shot', content: 'plain result' })
  const plan = await boundedHistory(4096)([old, latest], owner())
  expect(plan.messages.some((m) => m.role === 'tool' && m.images?.[0]?.sha256 === ref.sha256)).toBe(false)
  expect(plan.window.fullBytes).toBe(fullCost(old.messages) + fullCost(latest.messages) - 1)
  expect(plan.window.fullBytes).toBeGreaterThan(base64Bytes(ref))

  const reference = turn(0, toolMessage({ imageDelivery: 'reference' }))
  // Reference-only delivery carries no pixels, so the same history fits the budget.
  expect(await boundedHistory(4096)([reference, latest], owner())).toBeUndefined()
  const refPlan = await boundedHistory(250)([reference, latest], owner())
  expect(refPlan.window.fullBytes).toBe(
    jsonSize(reference.messages) + fullCost(latest.messages) - 1,
  )
  expect(refPlan.window.fullBytes).toBeLessThan(base64Bytes(ref))

  // Completed output views keep the image reference on the excerpt view and price it in fullBytes.
  const raw = 'start output\n' + 'x'.repeat(64 * 1024) + '\nend'
  const resultRevision = old.revisions[2]
  const requestAnchor = old.revisions[1] + '.' + createHash('sha256').update('r').digest('hex')
  const resultAnchor = resultRevision + '.' + createHash('sha256').update('o').digest('hex')
  const source = {
    ref: recordedOutputRef(createHash('sha256').update('session').digest('hex'), resultAnchor),
    tool: 'observe',
    content: raw,
    provenance: 'native',
    sourceSessionId: 'session',
    sourceBirth: createHash('sha256').update('session').digest('hex'),
    requestAnchor,
    resultAnchor,
  }
  const outputTurn = {
    inputId: 'output',
    admitted: 1,
    start: 2,
    end: 5,
    revisions: [1, 3, 4, 5],
    messages: [
      { role: 'user', content: 'Inspect the output' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'shot', name: 'observe', argumentsJson: '{}' }] },
      { role: 'tool', callId: 'shot', content: renderToolContent(raw), images: [smallRef] },
      { role: 'assistant', content: 'Looked at it' },
    ],
  }
  const lookup = (candidate, index) => (candidate === outputTurn && index === 2 ? source : undefined)
  const views = createCompletedOutputViews(lookup)
  const selected = await views.select(boundedHistory(96 * 1024), [outputTurn], owner(), 96 * 1024)
  const projected = selected.messages.find((m) => m.role === 'tool')
  expect(projected.images).toEqual([smallRef])
  expect(JSON.parse(projected.content)).toMatchObject({ projection: 'completed-tool-output', outputRef: source.ref })
  expect(selected.window.fullBytes).toBe(fullCost(outputTurn.messages))
  expect(selected.window.selectedBytes).toBe(fullCost(selected.messages))
})

it('tool result pages keep images on the committed result for later projection', () => {
  const ref = image()
  const content = 'x'.repeat(40 * 1024)
  const pages = openToolResultPages({
    sessionId: 'session',
    inputId: 'input',
    start: 1,
    signal: new AbortController().signal,
    isActive: () => true,
  })
  const displayed = pages.present(4, 'observe', { content, images: [ref] })
  expect(JSON.parse(displayed)).toMatchObject({ excerpt: true, revision: 4, tool: 'observe' })
  const result = { role: 'tool', callId: 'shot', content: displayed, images: [ref] }
  expect(result.images).toEqual([ref])
})
