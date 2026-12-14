import { describe, expect, it } from 'vitest'
import { isSessionPlanReadOnly, replaySessionPlan, transitionSessionPlan } from '../src/index.ts'

const sessionId = 'export-review'
const initial = () => replaySessionPlan(sessionId)
const json = (value) => JSON.parse(JSON.stringify(value))

const firstPlan = {
  goal: 'Add CSV export to the activity view',
  steps: ['Trace the active filters', 'Add the CSV serializer', 'Check the export with a filtered view'],
  notes: 'Keep the on-screen column order.',
}
const revisedPlan = {
  goal: firstPlan.goal,
  steps: [
    'Trace the active filters',
    'Specify escaping for commas and line breaks',
    'Add the CSV serializer and verify its output',
    'Check the export with a filtered view',
  ],
  notes: 'Keep the on-screen column order.\nPreserve Unicode names.',
}

function command(state, operationId, change) {
  return {
    sessionId: state.sessionId,
    operationId,
    expectedVersion: state.version,
    actor: 'operator',
    ...change,
  }
}

function apply(state, operationId, change) {
  const result = transitionSessionPlan(state, command(state, operationId, change))
  expect(result.kind).toBe('applied')
  return result
}

function reject(state, operationId, change, reason) {
  expect(transitionSessionPlan(state, command(state, operationId, change))).toEqual({
    kind: 'rejected',
    reason,
  })
}

describe('session plan lifecycle', () => {
  it('starts in read-only planning and approves the exact committed proposal', () => {
    const empty = initial()
    expect(empty).toEqual({ sessionId, version: 0, phase: 'idle', plan: null })
    expect(isSessionPlanReadOnly(empty)).toBe(false)

    const started = apply(empty, 'explore', { type: 'begin', actor: 'model' })
    expect(started.state).toMatchObject({ version: 1, phase: 'planning', plan: null })
    expect(isSessionPlanReadOnly(started.state)).toBe(true)

    const submitted = apply(started.state, 'draft-csv', {
      type: 'propose',
      actor: 'model',
      content: firstPlan,
    })
    const review = replaySessionPlan(sessionId, json([started.event, submitted.event]))
    expect(review).toEqual(submitted.state)
    expect(review.plan).toEqual({ revision: 'draft-csv', proposedBy: 'model', content: firstPlan })
    expect(isSessionPlanReadOnly(review)).toBe(true)
    reject(
      review,
      'model-decides',
      { type: 'approve', actor: 'model', revision: review.plan.revision },
      'operator-required',
    )

    const approved = apply(review, 'review-csv', { type: 'approve', revision: review.plan.revision })
    expect(approved.state).toMatchObject({ version: 3, phase: 'approved', plan: review.plan })
    expect(isSessionPlanReadOnly(approved.state)).toBe(false)

    const finished = apply(approved.state, 'finish-csv', { type: 'end' }).state
    expect(finished).toMatchObject({ version: 4, phase: 'ended', plan: review.plan })
    expect(isSessionPlanReadOnly(finished)).toBe(false)
    expect(apply(finished, 'explore-followup', { type: 'begin' }).state).toMatchObject({
      version: 5,
      phase: 'planning',
      plan: null,
    })
  })

  it('invalidates approval when an operator edits and rejects both forms of stale decision', () => {
    const { state: first } = apply(initial(), 'draft-csv', {
      type: 'propose',
      actor: 'model',
      content: firstPlan,
    })
    const approve = command(first, 'accept-first', { type: 'approve', revision: first.plan.revision })
    const approved = transitionSessionPlan(first, approve).state
    const { state: edited } = apply(approved, 'edit-csv', { type: 'propose', content: revisedPlan })

    expect(edited.plan).toEqual({ revision: 'edit-csv', proposedBy: 'operator', content: revisedPlan })
    expect(edited.phase).toBe('review')
    expect(isSessionPlanReadOnly(edited)).toBe(true)
    expect(transitionSessionPlan(edited, approve)).toEqual({ kind: 'duplicate', version: 2 })
    reject(
      edited,
      'late-accept',
      { type: 'approve', expectedVersion: first.version, revision: first.plan.revision },
      'stale-version',
    )
    reject(edited, 'late-reject', { type: 'reject', revision: first.plan.revision }, 'stale-revision')
    reject(edited, 'refreshed-version', { type: 'approve', revision: first.plan.revision }, 'stale-revision')

    const { state: approvedEdit } = apply(edited, 'accept-edit', {
      type: 'approve',
      revision: edited.plan.revision,
    })
    const { state: resubmitted } = apply(approvedEdit, 'resubmit', { type: 'propose', content: revisedPlan })
    expect(resubmitted).toMatchObject({ version: 5, phase: 'review', plan: { revision: 'resubmit' } })
  })

  it('keeps a rejected plan read-only, supports feedback and allows an explicit exit', () => {
    const { state: review } = apply(initial(), 'draft-csv', { type: 'propose', content: firstPlan })
    reject(
      review,
      'model-reject',
      { type: 'reject', actor: 'model', revision: review.plan.revision },
      'operator-required',
    )
    reject(review, 'early-end', { type: 'end' }, 'invalid-phase')
    const { state: rejected } = apply(review, 'request-escaping', {
      type: 'reject',
      revision: review.plan.revision,
      feedback: 'Cover line breaks and comma escaping.',
    })
    expect(rejected).toMatchObject({
      phase: 'rejected',
      plan: review.plan,
      feedback: 'Cover line breaks and comma escaping.',
    })
    expect(isSessionPlanReadOnly(rejected)).toBe(true)
    reject(rejected, 'change-mind', { type: 'approve', revision: review.plan.revision }, 'invalid-phase')

    const { state: second } = apply(rejected, 'revise-csv', {
      type: 'propose',
      actor: 'model',
      content: revisedPlan,
    })
    expect(second.phase).toBe('review')
    expect(second).not.toHaveProperty('feedback')
    const { state: rejectedAgain } = apply(second, 'reject-revision', {
      type: 'reject',
      revision: second.plan.revision,
    })
    expect(rejectedAgain).not.toHaveProperty('feedback')
    reject(rejectedAgain, 'model-abandon', { type: 'abandon', actor: 'model' }, 'operator-required')
    const { state: abandoned } = apply(rejectedAgain, 'drop-csv', { type: 'abandon' })
    expect(abandoned).toMatchObject({ phase: 'abandoned', plan: second.plan })
    expect(isSessionPlanReadOnly(abandoned)).toBe(false)
    reject(abandoned, 'late-review', { type: 'approve', revision: second.plan.revision }, 'invalid-phase')
    expect(
      apply(abandoned, 'new-plan', { type: 'propose', content: { steps: ['Review the schema'] } }).state
        .phase,
    ).toBe('review')
  })

  it('can abandon exploration before there is a plan, and only the operator can end an approved plan', () => {
    const { state: planning } = apply(initial(), 'explore', { type: 'begin' })
    expect(apply(planning, 'cancel-exploration', { type: 'abandon' }).state).toMatchObject({
      phase: 'abandoned',
      plan: null,
    })
    const { state: review } = apply(planning, 'draft-csv', { type: 'propose', content: firstPlan })
    const { state: approved } = apply(review, 'accept-csv', {
      type: 'approve',
      revision: review.plan.revision,
    })
    reject(approved, 'model-end', { type: 'end', actor: 'model' }, 'operator-required')
    expect(apply(approved, 'cancel-approved', { type: 'abandon' }).state.phase).toBe('abandoned')
  })
})

describe('operation identity and replay', () => {
  it('binds an accepted ID to the actor, version, operation kind and full ordered content', () => {
    const empty = initial()
    const original = command(empty, '__proto__', { type: 'propose', content: firstPlan })
    const accepted = transitionSessionPlan(empty, original)
    const equivalent = {
      content: { notes: firstPlan.notes, goal: firstPlan.goal, steps: [...firstPlan.steps] },
      type: original.type,
      operationId: original.operationId,
      actor: original.actor,
      expectedVersion: original.expectedVersion,
      sessionId: original.sessionId,
    }
    const recovered = replaySessionPlan(sessionId, [json(accepted.event)])
    for (const state of [accepted.state, recovered]) {
      expect(transitionSessionPlan(state, equivalent)).toEqual({ kind: 'duplicate', version: 1 })
      for (const changed of [
        { ...equivalent, content: revisedPlan },
        { ...equivalent, content: { ...equivalent.content, steps: [...firstPlan.steps].reverse() } },
        { ...equivalent, content: { ...equivalent.content, goal: firstPlan.goal + ' ' } },
        { ...equivalent, actor: 'model' },
        { ...equivalent, expectedVersion: 1 },
        command(empty, '__proto__', { type: 'begin' }),
      ]) {
        expect(transitionSessionPlan(state, changed)).toEqual({
          kind: 'rejected',
          reason: 'operation-conflict',
        })
      }
    }
  })

  it('rejects cross-session decisions and competing proposals with the same optimistic version', () => {
    const empty = initial()
    const { state: shown } = apply(empty, 'draft-a', { type: 'propose', content: firstPlan })
    const { state: winner } = apply(empty, 'draft-b', { type: 'propose', content: revisedPlan })
    const other = replaySessionPlan('other-session')
    const { state: otherReview } = apply(other, 'draft-a', { type: 'propose', content: firstPlan })
    const decision = command(shown, 'decide', { type: 'approve', revision: shown.plan.revision })
    expect(transitionSessionPlan(winner, decision)).toEqual({ kind: 'rejected', reason: 'stale-revision' })
    expect(transitionSessionPlan(otherReview, decision)).toEqual({
      kind: 'rejected',
      reason: 'session-mismatch',
    })
  })

  it('replays a complete journal and tolerates exact repeated records only', () => {
    const first = apply(initial(), 'draft-csv', { type: 'propose', content: firstPlan })
    const declined = apply(first.state, 'request-escaping', {
      type: 'reject',
      revision: first.state.plan.revision,
      feedback: 'Handle line breaks.',
    })
    const revision = apply(declined.state, 'draft-csv-2', { type: 'propose', content: revisedPlan })
    const approval = apply(revision.state, 'approve', {
      type: 'approve',
      revision: revision.state.plan.revision,
    })
    const end = apply(approval.state, 'end', { type: 'end' })
    const journal = json([
      first.event,
      declined.event,
      first.event,
      revision.event,
      approval.event,
      end.event,
      approval.event,
    ])
    const restored = replaySessionPlan(sessionId, journal)
    expect(restored).toEqual(end.state)
    expect(transitionSessionPlan(restored, approval.event.command)).toEqual({ kind: 'duplicate', version: 4 })
    expect(
      transitionSessionPlan(restored, { ...declined.event.command, feedback: 'Different feedback.' }),
    ).toEqual({ kind: 'rejected', reason: 'operation-conflict' })
  })

  it('rejects inconsistent or malformed persisted records', () => {
    const first = apply(initial(), 'draft-csv', { type: 'propose', content: firstPlan })
    const edit = apply(first.state, 'draft-csv-2', { type: 'propose', content: revisedPlan })
    const approval = apply(edit.state, 'accept', { type: 'approve', revision: edit.state.plan.revision })
    const corruptions = [
      [[edit.event], /record 1: stale-version/],
      [[{ ...first.event, version: 2 }], /record 1: expected version 1/],
      [[{ ...first.event, schemaVersion: 2 }], /record 1: invalid event envelope/],
      [[{ ...first.event, command: null }], /record 1: invalid command/],
      [[first.event, { ...first.event, version: 2 }], /record 2: expected version 1/],
      [
        [first.event, { ...first.event, command: { ...first.event.command, content: revisedPlan } }],
        /record 2: operation-conflict/,
      ],
      [
        [
          first.event,
          edit.event,
          { ...approval.event, command: { ...approval.event.command, revision: 'draft-csv' } },
        ],
        /record 3: stale-revision/,
      ],
      [
        [
          first.event,
          edit.event,
          { ...approval.event, command: { ...approval.event.command, actor: 'model' } },
        ],
        /record 3: operator-required/,
      ],
    ]
    for (const [records, error] of corruptions) {
      expect(() => replaySessionPlan(sessionId, json(records))).toThrow(error)
    }
    expect(() => replaySessionPlan('other-session', [first.event])).toThrow('session-mismatch')
  })

  it('preserves the submitted text and rejects malformed content without reserving the operation ID', () => {
    const empty = initial()
    for (const content of [
      { steps: [] },
      { steps: ['  '] },
      { steps: Array(1) },
      { steps: ['Check'], goal: null },
      { steps: ['Check'], notes: undefined },
      { steps: ['Check'], extra: 'unreviewed' },
    ]) {
      reject(empty, 'draft', { type: 'propose', content }, 'invalid-command')
    }

    const content = { steps: ['First step  ', 'Check Unicode 雪'], notes: ' First line\nSecond line ' }
    const result = apply(empty, 'draft', { type: 'propose', content })
    content.steps.reverse()
    content.notes = 'Changed after submission'
    expect(result.state.plan.content).toEqual({
      steps: ['First step  ', 'Check Unicode 雪'],
      notes: ' First line\nSecond line ',
    })
    expect(Object.isFrozen(result.state.plan.content.steps)).toBe(true)
    expect(Object.isFrozen(result.event.command)).toBe(true)
    expect(replaySessionPlan(sessionId, [json(result.event)])).toEqual(result.state)
  })
})
