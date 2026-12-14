import { expect, it } from 'vitest'
import { modelInput } from '@ih-neo/contracts'
import {
  compareInputBaselines,
  createHistoryWindowTracker,
  prepareInputBaseline,
  restoreHistoryWindowCount,
} from '@ih-neo/model-usage'

const sessionId = 'synthetic-session'
const route = {
  model: 'fixture-model',
  protocol: 'fixture-protocol',
  profile: null,
  fingerprint: 'local-fixture',
}
const key = new Uint8Array(32).fill(33)
const birth = 'fixture-birth'
const user = (content) => ({ role: 'user', content })
const guide = { ...user('workspace guidance'), source: 'workspace' }
const request = (step, history, fields = {}) => ({
  sessionId,
  step,
  start: 2,
  inputId: 'native-fixture-input',
  historyMessageOffset: 1,
  historyMessageCount: history.length + 1,
  messages: [guide, ...history, user('current exchange')],
  signal: new AbortController().signal,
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
const observation = (previous, current, currentRoute = route) => ({
  ...compareInputBaselines(
    prepareInputBaseline(route, previous).materialize(key, 'fixture-scope'),
    prepareInputBaseline(currentRoute, current).materialize(key, 'fixture-scope'),
    'turn',
  ).comparison,
  checkpoint: { state: 'restored' },
})
const evidence = (previous, current, fields = {}) => ({
  verified: true,
  previousBirth: birth,
  currentBirth: birth,
  previousReceipt: receipt(previous),
  currentReceipt: receipt(current, { inputComparison: observation(previous, current) }),
  previousRange: {
    sectionVersion: 2,
    offset: previous.historyMessageOffset ?? 0,
    count: previous.historyMessageCount - (previous.historyMessageOffset ?? 0),
  },
  ...fields,
})

it('returns only canonical shared history count and its current JSON-array bytes', () => {
  const previous = request(2, [user('prefix 😀'), user('before')])
  const currentMessage = { content: 'prefix 😀', role: 'user', images: [] }
  const current = request(3, [currentMessage, user('after')])
  const comparison = restoreHistoryWindowCount(current, evidence(previous, current))
  const currentCommonJsonBytes = Buffer.byteLength(JSON.stringify([currentMessage]))
  expect(currentCommonJsonBytes).not.toBe(Buffer.byteLength(JSON.stringify([previous.messages[1]])))
  expect(comparison).toStrictEqual({
    kind: 'restored-count',
    scope: 'protected-checkpoint',
    commonMessages: 1,
    currentCommonJsonBytes,
  })
})

it('clamps the protected prefix at the older history boundary and at the current boundary', () => {
  const history = [user('one'), user('two')]
  const long = request(2, history)
  const short = request(3, [history[0]], { messages: long.messages })
  const currentShort = restoreHistoryWindowCount(short, evidence(long, short))
  const previousShort = { ...short, step: 2 }
  const currentLong = { ...long, step: 3 }
  expect(restoreHistoryWindowCount(currentLong, evidence(previousShort, currentLong))).toEqual(currentShort)
  expect(currentShort).toMatchObject({
    commonMessages: 1,
    currentCommonJsonBytes: Buffer.byteLength(JSON.stringify([history[0]])),
  })
})

it('distinguishes a verified prefix stopping at the preamble from missing or changed preamble evidence', () => {
  const previous = request(2, [user('old')])
  const current = request(3, [user('new')])
  expect(restoreHistoryWindowCount(current, evidence(previous, current))).toMatchObject({
    commonMessages: 0,
    currentCommonJsonBytes: 2,
  })
  const changed = {
    ...current,
    messages: [{ ...guide, content: 'different workspace guidance' }, ...current.messages.slice(1)],
  }
  expect(restoreHistoryWindowCount(changed, evidence(previous, changed))).toBeUndefined()
  const noOffset = { ...current, historyMessageOffset: undefined }
  expect(restoreHistoryWindowCount(noOffset, evidence(previous, noOffset))).toBeUndefined()
  const noBoundary = { ...current, historyMessageCount: undefined }
  expect(restoreHistoryWindowCount(noBoundary, evidence(previous, noBoundary))).toBeUndefined()
})

it('rejects a legacy or unbound range and preserves priority of the exact live result', () => {
  const previous = request(2, [user('same')])
  const current = request(3, [user('same')])
  const proof = evidence(previous, current)
  for (const changed of [
    { previousRange: { offset: 1, count: 1 } },
    { previousRange: { sectionVersion: 1, offset: 1, count: 1 } },
    { previousRange: { sectionVersion: 2, offset: 1, count: 0 } },
    { previousRange: { sectionVersion: 2, offset: 1, count: 4 } },
    { previousRange: { sectionVersion: 2, offset: 0, count: 1 } },
    { previousRange: { sectionVersion: 2, offset: 1, count: -1 } },
    { verified: false },
    { verified: undefined },
    {
      currentReceipt: {
        ...proof.currentReceipt,
        inputComparison: { ...proof.currentReceipt.inputComparison, checkpoint: { state: 'continued' } },
      },
    },
    {
      currentReceipt: {
        ...proof.currentReceipt,
        inputComparison: { version: 1, messages: 3, commonMessages: 2, tools: 0 },
      },
    },
  ])
    expect(restoreHistoryWindowCount(current, { ...proof, ...changed })).toBeUndefined()

  const tracker = createHistoryWindowTracker()
  tracker.begin(previous, { sessionBirth: birth }).confirm(receipt(previous))
  const live = tracker.begin(current, { sessionBirth: birth }).comparison
  expect(live.kind).toBe('compared')
  expect(restoreHistoryWindowCount(current, { ...proof, live })).toBeUndefined()
})

it('requires the exact bound session birth, receipts, retry positions and unchanged input envelope', () => {
  const previous = request(2, [user('same')], { contextRetry: 1 })
  const current = request(3, [user('same')])
  const proof = evidence(previous, current)
  expect(restoreHistoryWindowCount(current, proof)?.commonMessages).toBe(1)
  for (const changed of [
    { previousBirth: 'different-birth' },
    { currentBirth: undefined },
    { previousReceipt: { ...proof.previousReceipt, sessionId: 'another-session' } },
    { previousReceipt: { ...proof.previousReceipt, contextRetry: undefined } },
    { previousReceipt: { ...proof.previousReceipt, outcome: 'failed' } },
    { previousReceipt: { ...proof.previousReceipt, attempts: [{}, {}] } },
    { currentReceipt: { ...proof.currentReceipt, contextRetry: 1 } },
    { currentReceipt: { ...proof.currentReceipt, step: 4 } },
    { currentReceipt: { ...proof.currentReceipt, sessionId: 'another-session' } },
  ])
    expect(restoreHistoryWindowCount(current, { ...proof, ...changed })).toBeUndefined()

  const differentRoute = observation(previous, current, { ...route, fingerprint: 'other' })
  expect(
    restoreHistoryWindowCount(current, {
      ...proof,
      currentReceipt: receipt(current, { inputComparison: differentRoute }),
    }),
  ).toBeUndefined()
  for (const fields of [
    { instructions: 'changed' },
    { tools: [{ name: 'fixture', description: 'new', inputSchema: { type: 'object' } }] },
  ]) {
    const changed = { ...current, ...fields }
    expect(restoreHistoryWindowCount(changed, evidence(previous, changed))).toBeUndefined()
  }
})

it.each([
  ['failed', { outcome: 'failed' }],
  ['stopped', { outcome: 'stopped' }],
  ['multi-attempt', { attempts: [{}, {}] }],
  ['no attempts', { attempts: [] }],
])('rejects a %s current receipt despite otherwise verified restored evidence', (_, fields) => {
  const previous = request(2, [user('same')])
  const current = request(3, [user('same')])
  const proof = evidence(previous, current)
  expect(
    restoreHistoryWindowCount(current, {
      ...proof,
      currentReceipt: { ...proof.currentReceipt, ...fields },
    }),
  ).toBeUndefined()
})

it('requires a non-aborted current dispatch and preserves unknown for an unconfirmed checkpoint', () => {
  const previous = request(2, [user('same')])
  const controller = new AbortController()
  const current = request(3, [user('same')], { signal: controller.signal })
  const proof = evidence(previous, current)
  const tools = { ...proof.currentReceipt, outcome: 'tools' }
  expect(restoreHistoryWindowCount(current, { ...proof, currentReceipt: tools })?.commonMessages).toBe(1)
  expect(
    restoreHistoryWindowCount(current, {
      ...proof,
      currentReceipt: {
        ...tools,
        inputComparison: {
          version: 1,
          messages: current.messages.length,
          tools: 0,
          checkpoint: { state: 'unconfirmed' },
        },
      },
    }),
  ).toBeUndefined()

  controller.abort()
  expect(restoreHistoryWindowCount(current, { ...proof, currentReceipt: tools })).toBeUndefined()
})

it('leaves ordinary uninstrumented and non-turn requests alone', () => {
  const previous = request(2, [user('same')])
  const current = {
    ...request(3, [user('same')]),
    historyMessageCount: undefined,
    historyMessageOffset: undefined,
  }
  const wireBefore = JSON.stringify(modelInput(current))
  expect(restoreHistoryWindowCount(current, evidence(previous, current))).toBeUndefined()
  expect(JSON.stringify(modelInput(current))).toBe(wireBefore)
  const review = { ...current, purpose: 'review', historyMessageCount: 2 }
  expect(restoreHistoryWindowCount(review, evidence(previous, current))).toBeUndefined()
})
