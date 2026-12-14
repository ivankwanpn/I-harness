import { describe, expect, it } from 'vitest'
import {
  assessGoalRound,
  describeGoalReportTool,
  goalRoundInputId,
  readGoalRoundReport,
} from '../src/continuation.ts'

const emptyContext = { evidence: [], jobs: [] }
const observation = {
  id: 'test-output',
  digest: 'output-digest',
  summary: 'The requested test passed.',
  usable: true,
}
const continuation = {
  status: 'continue',
  reason: 'The fixture is ready.',
  nextAction: 'Run the fixture test.',
}
const wait = { status: 'wait', reason: 'The job is pending.', jobIds: ['job-1'] }
const complete = { status: 'complete', reason: 'The requested result is ready.' }

describe('goal round report', () => {
  it('normalizes object and JSON arguments without changing case or reference order', () => {
    const raw = {
      status: 'continue',
      reason: ' Ready. ',
      nextAction: ' Run the check. ',
      evidence: [' Test ', 'other', 'Test'],
      jobIds: [' job-1 ', 'job-1'],
    }
    const expected = {
      status: 'continue',
      reason: 'Ready.',
      nextAction: 'Run the check.',
      evidence: ['Test', 'other'],
      jobIds: ['job-1'],
    }
    expect(readGoalRoundReport(raw)).toEqual(expected)
    expect(readGoalRoundReport(JSON.stringify(raw))).toEqual(expected)
  })

  it.each([
    undefined,
    null,
    'broken JSON',
    ['continue'],
    { status: 'done', reason: 'Ready.' },
    { status: 'continue', reason: ' ' },
    { ...continuation, nextAction: ' ' },
    { ...continuation, evidence: ['valid', 42] },
    { ...continuation, jobIds: 'job-1' },
    { ...continuation, jobIds: ['  '] },
    { ...continuation, requestPermission: true },
  ])('rejects malformed input %#', (raw) => {
    expect(readGoalRoundReport(raw)).toBeUndefined()
    expect(assessGoalRound(raw, emptyContext).status).toBe('blocked')
  })

  it('describes the JSON function tool and its report fields', () => {
    const tool = describeGoalReportTool()
    expect(tool.type).toBe('function')
    expect(tool.name).toBe('report_goal_round')
    expect(tool.parameters.required).toEqual(['status', 'reason'])
    expect(tool.parameters.additionalProperties).toBe(false)
    expect(tool.parameters.properties.status.enum).toEqual(['continue', 'wait', 'blocked', 'complete'])
    expect(tool.parameters.properties.evidence.items.type).toBe('string')
    expect(tool.parameters.properties.jobIds.items.type).toBe('string')
  })
})

describe('goal round assessment', () => {
  it('continues a concrete proposal and preserves an explicit block', () => {
    expect(assessGoalRound(continuation, emptyContext)).toMatchObject({
      ...continuation,
      repeat: 1,
    })
    expect(
      assessGoalRound({ status: 'blocked', reason: 'The fixture is missing.' }, emptyContext),
    ).toMatchObject({ status: 'blocked', reason: 'The fixture is missing.' })
  })

  it.each([undefined, 'Keep going.', '...'])('blocks an incomplete next action (%s)', (action) => {
    const report = { status: 'continue', reason: 'The fixture is ready.' }
    if (action !== undefined) report.nextAction = action
    const result = assessGoalRound(report, emptyContext)
    expect(result.status).toBe('blocked')
    expect(result).not.toHaveProperty('nextAction')
  })

  it.each(
    [
      [],
      [{ ...observation, usable: false }],
      [{ ...observation, digest: '' }],
      [observation, observation],
    ].map((evidence) => ({ evidence })),
  )('rejects unverifiable references %#', ({ evidence }) => {
    const result = assessGoalRound(
      { ...continuation, evidence: [observation.id] },
      { ...emptyContext, evidence },
    )
    expect(result.status).toBe('blocked')
    expect(result).not.toHaveProperty('nextAction')
  })

  it('requires a completion reference and resolves specific host evidence', () => {
    const context = { ...emptyContext, evidence: [observation] }
    expect(assessGoalRound(complete, context).status).toBe('blocked')
    expect(assessGoalRound({ ...complete, evidence: [observation.id] }, context)).toMatchObject({
      status: 'verify-completion',
      evidence: [observation],
      repeat: 1,
    })
  })

  it('recognizes the reserved answer only when the host supplies usable answer evidence', () => {
    const report = { ...complete, evidence: ['answer'] }
    expect(assessGoalRound(report, emptyContext).status).toBe('blocked')
    const answer = { ...observation, id: 'answer', summary: 'The final answer is available.' }
    expect(assessGoalRound(report, { ...emptyContext, evidence: [answer] })).toMatchObject({
      status: 'verify-completion',
      evidence: [answer],
    })
    expect(
      assessGoalRound(report, { ...emptyContext, evidence: [{ ...answer, usable: false }] }).status,
    ).toBe('blocked')
  })

  it("waits only on the running jobs when the host already has another job's receipt", () => {
    const jobs = [
      { id: 'job-1', status: 'running', owned: true },
      { id: 'job-2', status: 'completed', owned: true },
    ]
    expect(assessGoalRound({ ...wait, jobIds: ['job-1', 'job-2'] }, { ...emptyContext, jobs })).toMatchObject(
      { status: 'wait', jobIds: ['job-1'] },
    )
  })

  it.each(['completed', 'succeeded'])('consumes a %s receipt with a concrete follow-up', (status) => {
    const jobs = [{ id: 'job-1', status, owned: true }]
    const context = { ...emptyContext, jobs }
    const nextAction = "Read job-1's result and compare it to the fixture."
    expect(assessGoalRound(wait, context).status).toBe('blocked')
    expect(assessGoalRound({ ...wait, nextAction }, context)).toMatchObject({
      status: 'continue',
      nextAction,
      jobIds: ['job-1'],
    })
  })

  it.each([
    { label: 'missing', jobs: [] },
    { label: 'unowned', jobs: [{ id: 'job-1', status: 'running', owned: false }] },
    { label: 'failed', jobs: [{ id: 'job-1', status: 'failed', owned: true }] },
    { label: 'stopped', jobs: [{ id: 'job-1', status: 'stopped', owned: true }] },
    { label: 'unknown', jobs: [{ id: 'job-1', status: 'finished', owned: true }] },
  ])('blocks a $label job reference across actionable statuses', ({ jobs }) => {
    const context = { jobs, evidence: [observation] }
    expect(assessGoalRound(wait, context).status).toBe('blocked')
    expect(assessGoalRound({ ...continuation, jobIds: ['job-1'] }, context).status).toBe('blocked')
    expect(
      assessGoalRound({ ...complete, evidence: [observation.id], jobIds: ['job-1'] }, context).status,
    ).toBe('blocked')
  })

  it('blocks a wait without a job and a completion that references a running job', () => {
    const context = {
      jobs: [{ id: 'job-1', status: 'running', owned: true }],
      evidence: [observation],
    }
    expect(assessGoalRound({ ...wait, jobIds: [] }, context).status).toBe('blocked')
    expect(
      assessGoalRound({ ...complete, evidence: [observation.id], jobIds: ['job-1'] }, context).status,
    ).toBe('blocked')
  })

  it('blocks the third identical proposal despite new IDs or cosmetic wording in observations', () => {
    const round = (index, previous) => {
      const ready = { ...observation, id: 'evidence-' + index, summary: 'Round ' + index }
      const extra = { ...observation, id: 'extra-' + index, digest: 'extra-digest' }
      const duplicate = { ...ready, id: 'duplicate-' + index }
      const job = { id: 'job-' + index, status: 'succeeded', owned: true }
      return assessGoalRound(
        {
          ...continuation,
          nextAction: index === 2 ? 'Run   the fixture test.' : continuation.nextAction,
          reason: 'Updated reason at time ' + index,
          evidence: index === 2 ? [extra.id, duplicate.id, ready.id] : [ready.id, extra.id],
          jobIds: [job.id],
        },
        { evidence: [ready, extra, duplicate], jobs: [job], previous },
      )
    }
    const first = round(1)
    const second = round(2, first)
    const third = round(3, second)
    expect(first).toMatchObject({ status: 'continue', repeat: 1 })
    expect(second).toMatchObject({ status: 'continue', fingerprint: first.fingerprint, repeat: 2 })
    expect(third).toMatchObject({ status: 'blocked', fingerprint: first.fingerprint, repeat: 3 })
    expect(third).not.toHaveProperty('nextAction')
  })

  it('resets repetition for new digests and permits continuing progress over many rounds', () => {
    let previous
    for (let round = 1; round <= 12; round++) {
      const evidence = [{ ...observation, digest: 'digest-' + round }]
      previous = assessGoalRound(
        { ...continuation, evidence: [observation.id] },
        {
          ...emptyContext,
          evidence,
          previous,
        },
      )
      expect(previous).toMatchObject({ status: 'continue', repeat: 1 })
    }
    const changed = assessGoalRound(
      { ...continuation, nextAction: 'Inspect the trace.', evidence: [observation.id] },
      {
        ...emptyContext,
        evidence: [{ ...observation, digest: 'digest-12' }],
        previous,
      },
    )
    expect(changed.fingerprint).not.toBe(previous.fingerprint)
    expect(changed.repeat).toBe(1)
  })

  it("treats a running job's successful receipt as a phase change", () => {
    const nextAction = 'Read the job output.'
    const report = { ...wait, nextAction }
    const job = { id: 'job-1', status: 'running', owned: true }
    const pending = assessGoalRound(report, { ...emptyContext, jobs: [job] })
    const ready = assessGoalRound(report, {
      ...emptyContext,
      jobs: [{ ...job, status: 'succeeded' }],
      previous: pending,
    })
    expect(pending.status).toBe('wait')
    expect(ready).toMatchObject({ status: 'continue', repeat: 1, nextAction })
    expect(ready.fingerprint).not.toBe(pending.fingerprint)
  })
})

describe('goal round input ID', () => {
  it('is deterministic and partitions by birth, run, goal, and round', () => {
    const location = { birth: 'birth:1', runId: 'run:1', goalId: 'goal', round: 1 }
    expect(goalRoundInputId(location)).toBe(goalRoundInputId({ ...location }))
    const ids = [
      location,
      { ...location, birth: 'birth' },
      { ...location, runId: 'run' },
      { ...location, goalId: 'goal:1' },
      { ...location, round: 2 },
      { ...location, birth: 'birth:1:run', runId: '1' },
      { ...location, birth: 1 },
      { ...location, birth: '1' },
    ].map(goalRoundInputId)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.every((id) => /^goal-round:[A-Za-z0-9_-]+$/u.test(id))).toBe(true)
  })

  it('rejects locations with invalid numbers', () => {
    const location = { birth: 1, runId: 'run', goalId: 'goal', round: 1 }
    expect(() => goalRoundInputId({ ...location, birth: Infinity })).toThrow(RangeError)
    expect(() => goalRoundInputId({ ...location, round: -1 })).toThrow(RangeError)
    expect(() => goalRoundInputId({ ...location, round: 1.5 })).toThrow(RangeError)
  })
})
