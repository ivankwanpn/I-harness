import { expect, it } from 'vitest'
import { timelineRows } from '../src/view.mjs'

const inputId = 'review'
const turn = { inputId, start: 2 }
const opening = [
  { revision: 1, fact: { type: 'input/admitted', inputId, text: 'Review the changes' } },
  { revision: 2, fact: { type: 'turn/start', inputId } },
]

function request(...ids) {
  return {
    revision: 3,
    fact: {
      type: 'tool/request',
      ...turn,
      text: '',
      calls: ids.map((id) => ({ id, name: 'operation', argumentsPreview: '{}' })),
    },
  }
}

function result(revision, callId, outputPreview, extra = {}) {
  return {
    revision,
    fact: { type: 'tool/result', ...turn, request: 3, callId, outputPreview, ...extra },
  }
}

it.each([['delegate','代審未核准'],['host','操作未獲授權'],[undefined,'已拒絕']])(
  'retains the decision source %s when the corresponding tool result arrives', (approvalOrigin, label) => {
    const rows = timelineRows([
      ...opening,request('demo'),
      {revision:4,approvalOrigin,fact:{type:'tool/approval', ...turn,request:3,callId:'demo',decision:'deny'}},
      result(5,'demo','The operation was not approved.',{errorCode:'TOOL_APPROVAL_DENIED'}),
    ])
    expect(rows.find(r=>r.id==='tool:3:demo').title).toBe(label+' · operation')
  })

it('collapses only a matching first-attempt failure into its own timeline row', () => {
  const history = [
    {revision:1, fact:{...opening[0].fact,origin:{kind:'goal',goalId:'test',revision:1,round:1}}},
    opening[1],
    {revision:3,fact:{type:'turn/failed',...turn,code:'QUOTA'}},
  ]
  const retry = {phase:'failed',...turn,httpStatus:402,retriesUsed:0}
  const outcome = overrides => timelineRows(history, [], false, undefined, undefined, [], {...retry,...overrides})
    .find(r=>r.label==='turn/failed')
  expect(outcome({})).toMatchObject({automaticGoal:true,firstAttemptFailed:true,httpStatus:402})
  for (const change of [{inputId:'other'}, {start:9}, {phase:'waiting'}, {retriesUsed:1}])
    expect(outcome(change)).not.toHaveProperty('firstAttemptFailed')
})

it('keeps full and truncated previews as text, linking each to its own result revision', () => {
  const fullRef = 'ro1.' + 'a'.repeat(64)
  const truncatedRef = 'ro1.' + 'b'.repeat(64)
  const full = 'line one\n第二行'
  const preview = 'more output…'
  const rows = timelineRows([
    request('read', 'inspect', 'check'),
    { ...result(4, 'read', full, { truncated: false }), outputRef: fullRef },
    { ...result(5, 'inspect', preview, { truncated: true }), outputRef: truncatedRef },
    result(6, 'check', 'ok'),
  ])
  expect(rows).toMatchObject([
    { id: 'tool:3:read', output: full },
    { id: 'tool:3:inspect', output: preview },
    { id: 'tool:3:check', output: 'ok' },
  ])
  expect(rows[0].outputLink).toEqual({ ref: fullRef, inputId, revision: 4 })
  expect(rows[1].outputLink).toEqual({ ref: truncatedRef, inputId, revision: 5 })
  expect(rows[2].outputLink).toBeUndefined()
})

function batch() {
  return [
    request('before', 'write', 'next', 'last'),
    result(4, 'before', 'ok'),
    result(5, 'write', '{"status":"outcome-unknown","reason":"execution"}', {
      errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
    }),
  ]
}

it('treats a dispatched operation with an unknown outcome separately from an ordinary failure', () => {
  const rows = timelineRows(batch())
  expect(rows[1]).toMatchObject({ id: 'tool:3:write', resultReceived: true, waitState: 'unknown' })
  expect(rows[1].isError).toBeFalsy()
  expect(rows[1].notDispatched).toBeFalsy()
})

it('marks only later calls in the stopped batch as not dispatched once the unknown result arrives', () => {
  const records = batch()
  const pending = timelineRows(records.slice(0, -1))
  expect(pending).toHaveLength(4)
  for (const row of pending) expect(row.notDispatched).toBeFalsy()

  const rows = timelineRows(records)
  expect(rows[0].notDispatched).toBeFalsy()
  expect(rows[1].notDispatched).toBeFalsy()
  expect(rows.slice(2)).toMatchObject([
    { id: 'tool:3:next', notDispatched: true },
    { id: 'tool:3:last', notDispatched: true },
  ])
})

it('does not carry a dispatch decision into another batch reusing a call ID after interruption', () => {
  const rows = timelineRows([
    ...opening,
    ...batch(),
    { revision: 6, fact: { type: 'turn/interrupted', ...turn } },
    { revision: 7, fact: { type: 'input/admitted', inputId: 'retry', text: 'Continue' } },
    { revision: 8, fact: { type: 'turn/start', inputId: 'retry' } },
    { revision: 9, fact: { ...request('next').fact, inputId: 'retry', start: 8 } },
  ])
  expect(rows.find((row) => row.id === 'tool:3:next')).toMatchObject({ notDispatched: true })
  const next = rows.find((row) => row.id === 'tool:9:next')
  expect(next).toMatchObject({ kind: 'tool' })
  expect(next.notDispatched).toBeFalsy()
})

it.each([
  ['REQUEST_BYTES_EXCEEDED', true],
  ['MODEL_BINDING_CHANGED', true],
  ['MODEL_BINDING_UNVERIFIABLE', true],
  ['MODEL_FAILED', false],
])('anchors %s to the failed step with blockedBeforeModel=%s', (code, blockedBeforeModel) => {
  const rows = timelineRows([...opening, { revision: 3, fact: { type: 'turn/failed', ...turn, code } }])
  expect(rows.find((row) => row.id === 'outcome:3')).toMatchObject({
    inputId,
    seqs: [3],
    code,
    blockedBeforeModel,
  })
})

it('identifies a locally blocked model step even after an earlier step returned a tool call', () => {
  const code = 'REQUEST_BYTES_EXCEEDED'
  const rows = timelineRows([
    ...opening,
    request('read'),
    result(4, 'read', 'ok'),
    { revision: 5, fact: { type: 'turn/failed', ...turn, code } },
  ])
  expect(rows.find((row) => row.id === 'outcome:5')).toMatchObject({
    inputId,
    seqs: [5],
    code,
    blockedBeforeModel: true,
  })
})

const scope = { sessionId: 'demo', inputId, startId: '2.3', callId: 'ask' }
function question() {
  return {
    revision: 3,
    fact: {
      type: 'tool/request',
      ...turn,
      text: '',
      calls: [
        {
          id: 'ask',
          name: 'ask_user_questions',
          questions: [{ id: 'target', title: 'Which folder?', options: [] }],
        },
      ],
    },
  }
}
const questionRow = { id: 'question:3:ask', kind: 'message', role: 'assistant' }

it('leaves only the exact pending question to the question card, preserving the assistant lead-in', () => {
  expect(timelineRows([question()])).toMatchObject([questionRow])
  const record = question()
  record.fact.text = 'Choose a destination.'
  const rows = timelineRows([record], [], false, scope)
  expect(rows).toMatchObject([{ kind: 'message', role: 'assistant', text: record.fact.text }])
})

it.each([
  ['missing session', { sessionId: undefined }],
  ['other input', { inputId: 'later' }],
  ['other turn start', { startId: '1.3' }],
  ['other request', { startId: '2.5' }],
  ['other call', { callId: 'another' }],
])('keeps the question on the timeline for a nonmatching scope (%s)', (_, change) => {
  expect(timelineRows([question()], [], false, { ...scope, ...change })).toMatchObject([questionRow])
})

it('retains the question in historical projections even when the live scope matches', () => {
  expect(timelineRows([question()], [], true, scope)).toMatchObject([questionRow])
})

function dismissed() {
  const questionReply = { requestId: 'b'.repeat(64), status: 'dismissed' }
  return result(4, 'ask', JSON.stringify(questionReply), { questionReply })
}

it('keeps a skipped question without inventing an answer, even before the pending scope clears', () => {
  const records = [question(), dismissed()]
  expect(timelineRows(records)).toMatchObject([questionRow])
  expect(timelineRows(records, [], false, scope)).toMatchObject([questionRow])
})

it('retains a previous question when a new turn reuses the same call ID', () => {
  const later = question()
  later.revision = 8
  later.fact.inputId = 'later'
  later.fact.start = 7
  const records = [
    ...opening,
    question(),
    dismissed(),
    { revision: 5, fact: { type: 'turn/end', ...turn, answer: '' } },
    { revision: 6, fact: { type: 'input/admitted', inputId: 'later', text: 'Try again' } },
    { revision: 7, fact: { type: 'turn/start', inputId: 'later' } },
    later,
  ]
  const rows = timelineRows(records, [], false, { ...scope, inputId: 'later', startId: '7.8' })
  expect(rows.filter((row) => row.role === 'assistant')).toMatchObject([questionRow])
})
