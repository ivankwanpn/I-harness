import { expect, it } from 'vitest'
import { prepareHistorySummary, rebindHistoricalSummary } from '@ih-neo/history-summary'
import { operatorJobId } from '../src/jobs.mjs'
import { receiptBindingEdits, relocatedModelJobHeader } from '../src/relocation/receipt-bindings.mjs'

const oldBirth = 'a'.repeat(64)
const newBirth = 'b'.repeat(64)
const sessionId = 'root'
const originalOperation = 'original'
const oldJob = operatorJobId(sessionId, oldBirth, originalOperation)
const newJob = 'd'.repeat(64)
const meta = (patch) => ({ kind: 'meta', patch })
const bindings = { oldBirth, newBirth, jobIds: new Map([[oldJob, newJob]]) }
const plan = (kind, ops, extra) => receiptBindingEdits({ ...bindings, ...extra, kind: 'ih-neo/' + kind, ops })

function apply(ops, edits) {
  const copy = JSON.parse(JSON.stringify(ops))
  for (const { opIndex, path, expected, value } of edits) {
    const field = path.at(-1)
    const parent = path.slice(0, -1).reduce((node, key) => node[key], copy[opIndex].patch)
    expect(parent[field]).toBe(expected)
    parent[field] = value
  }
  return copy
}

async function summaryFixture() {
  const through = { sourceSessionId: sessionId, inputId: 'original-input', end: 3 }
  const completed = [
    {
      ...through,
      admitted: 1,
      start: 2,
      revisions: [1, 3],
      messages: [
        { role: 'user', content: 'original text' },
        { role: 'assistant', content: 'reply' },
      ],
    },
  ]
  const prepared = prepareHistorySummary({
    sessionId,
    sessionBirth: oldBirth,
    completed,
    through,
    recipeId: 'recipe',
  })
  const { summary: before } = await prepared.generate({
    summarize: () => ({ complete: true, text: 'Summary text cites ' + oldJob }),
  })
  const { summary: after } = rebindHistoricalSummary({
    record: before,
    sessionId,
    oldBirth,
    newBirth,
    originalTurns: completed,
    relocatedTurns: completed,
  })
  return { before, after, summaries: new Map([[before.key, { before, after }]]) }
}

it('rebinds published, selected and cached summary copies at their declared paths', async () => {
  const { before, after, summaries } = await summaryFixture()
  const common = { summaries }
  const opaque = { summaryKey: before.key, jobId: oldJob, birth: oldBirth }
  const fixtures = [
    [
      'history-summary',
      [
        meta({ phase: 'reserved', owner: oldJob }),
        meta({ phase: 'published', owner: oldJob, record: before, opaque }),
      ],
      [
        meta({ phase: 'reserved', owner: newJob }),
        meta({ phase: 'published', owner: newJob, record: after, opaque }),
      ],
    ],
    [
      'summary-selection',
      [meta({ value: null }), meta({ value: before, opaque })],
      [meta({ value: null }), meta({ value: after, opaque })],
    ],
    [
      'background-job',
      [
        meta({
          neoJob: {
            type: 'settled',
            status: 'completed',
            result: { status: 'cached', summary: before, originalJob: oldJob, opaque },
          },
        }),
      ],
      [
        meta({
          neoJob: {
            type: 'settled',
            status: 'completed',
            result: { status: 'cached', summary: after, originalJob: newJob, opaque },
          },
        }),
      ],
    ],
  ]
  for (const [kind, source, target] of fixtures) {
    const snapshot = structuredClone(source)
    const edits = plan(kind, source, common)
    expect(apply(source, edits)).toEqual(target)
    expect(source).toEqual(snapshot)
    expect(
      edits.every(({ expected, value }) => typeof expected === 'string' && typeof value === 'string'),
    ).toBe(true)
  }
})

it('requires the whole original HistoricalSummary on all three ledgers', async () => {
  const { before, after, summaries } = await summaryFixture()
  const changed = { ...before, text: before.text + ' changed' }
  const placements = [
    ['history-summary', { phase: 'published', owner: oldJob, record: changed }],
    ['summary-selection', { value: { ...before, extra: true } }],
    ['background-job', { neoJob: { type: 'settled', status: 'completed', result: { summary: changed } } }],
  ]
  for (const [kind, patch] of placements)
    expect(() => plan(kind, [meta(patch)], { summaries })).toThrow('differs from the verified original')
  const changedMapping = new Map([[before.key, { before, after: { ...after, text: changed.text } }]])
  expect(() => plan('summary-selection', [meta({ value: before })], { summaries: changedMapping })).toThrow(
    'preserves the original payload',
  )
  expect(() => plan('summary-selection', [meta({ value: before })])).toThrow('verified historical summary')
})

it('keeps original request evidence in a terminal job with a distinct historical operation ID', async () => {
  const { before, after, summaries } = await summaryFixture()
  const origin = {
    trigger: 'operator',
    kind: 'summary',
    sessionId,
    birth: oldBirth,
    operationId: originalOperation,
    requestDigest: 'c'.repeat(64),
    sourceKind: 'history',
    through: before.source.through,
    revision: before.source.sha256,
    summaryKey: before.key,
    binding: { model: 'original-model', profile: null },
    protocol: 'protocol',
  }
  const header = { kind: 'ih-neo/background-job', version: 2, id: oldJob, origin }
  const relocate = (status) => relocatedModelJobHeader({ header, status, oldBirth, newBirth, summaries })
  const target = relocate('completed')
  expect(target.id).toBe(operatorJobId(sessionId, newBirth, target.origin.operationId))
  expect(target.id).not.toBe(operatorJobId(sessionId, newBirth, originalOperation))
  expect(target.origin.operationId).toMatch(/^relocated-history-[0-9a-f]{64}$/)
  expect(target.origin).toEqual({
    ...origin,
    birth: newBirth,
    operationId: target.origin.operationId,
    summaryKey: after.key,
  })
  expect(relocate('completed')).toEqual(target)
  expect(() => relocate('running')).toThrow('verified completed model job')
  expect(header).toEqual({ kind: 'ih-neo/background-job', version: 2, id: oldJob, origin })
})

const receipt = {
  version: 1,
  sessionId,
  inputId: oldJob,
  start: 1,
  step: 1,
  purpose: 'review',
  outcome: 'end',
  model: 'reviewer',
  protocol: 'protocol',
  profile: null,
  billingKind: 'subscription',
  attempts: [
    { inputTokens: 50, cacheReadTokens: 13, outputTokens: 4, inputTokenSemantics: 'includes-cache' },
  ],
}

it('edits only the background usage coordinate and preserves model reports and unrelated facts', () => {
  const usage = { type: 'model-usage', receipt: { ...receipt, amount: 2, createdAt: 'original-time' } }
  const report = { evidence: ['job:' + oldJob], reason: oldBirth, jobIds: [oldJob] }
  const settled = { type: 'settled', status: 'completed', result: { report } }
  const neoTextFact = { type: 'tool/result', inputId: oldJob, content: oldBirth }
  const source = [meta({ neoTextFact }), meta({ neoJob: usage }), meta({ neoJob: settled })]
  const edits = plan('background-job', source)
  expect(edits).toEqual([
    { opIndex: 1, path: ['neoJob', 'receipt', 'inputId'], expected: oldJob, value: newJob },
  ])
  expect(apply(source, edits)).toEqual([
    meta({ neoTextFact }),
    meta({ neoJob: { ...usage, receipt: { ...usage.receipt, inputId: newJob } } }),
    meta({ neoJob: settled }),
  ])
  expect(plan('text-session', source)).toEqual([])
  expect(() => plan('background-job', source, { jobIds: new Map() })).toThrow('target ID')
  expect(() => plan('background-job', [meta({ neoJob: { ...settled, status: 'running' } })])).toThrow(
    'completed model job',
  )
})

it('rejects goal-run input at both entry points and directs the caller to the original archive', () => {
  const rejection = expect.objectContaining({
    code: 'RELOCATION_GOAL_BINDING_UNSUPPORTED',
    message: 'Archive the original goal-run file unchanged.',
  })
  const completed = [meta({ goalRun: { type: 'phase', phase: 'complete' } })]
  expect(() => plan('goal-run', completed)).toThrow(rejection)
  expect(() => receiptBindingEdits({ kind: 'ih-neo/goal-run', ops: [] })).toThrow(rejection)
  expect(() => relocatedModelJobHeader({ header: { kind: 'ih-neo/goal-run' } })).toThrow(rejection)
})
