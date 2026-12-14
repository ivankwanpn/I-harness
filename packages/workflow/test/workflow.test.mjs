import { describe, expect, it } from 'vitest'
import { replayWorkflow, transitionWorkflow } from '@ih-neo/workflow'

const scope = { sessionId: 'cli', birth: 'session-generation', runId: 'check-docs' }
const definition = {
  name: 'Review the guide',
  steps: [
    { name: 'Read', text: '  列出指南中過時的選項。\n保留原文。\n' },
    { name: 'Review', text: 'Suggest a correction for each item above.' },
  ],
}

function decide(state, command) {
  return transitionWorkflow(state, { expected: state.ref, ...command })
}

function apply(state, command) {
  const result = decide(state, command)
  expect(result.kind).toBe('applied')
  return result
}

function start(target = scope, plan = definition) {
  return apply(replayWorkflow(target), { type: 'start', definition: plan })
}

function receipt({ inputId, text }, status = 'completed') {
  return { type: 'receipt', inputId, text, status }
}

function reopen(...events) {
  return replayWorkflow(scope, JSON.parse(JSON.stringify(events)))
}

describe('one explicit session input at a time', () => {
  it('recovers a lost completion notification and waits for the next user decision', () => {
    const first = start()
    expect(first.input).toMatchObject({ ...definition.steps[0], stepIndex: 0, attempt: 1 })
    const stored = new Map([[first.input.inputId, receipt(first.input)]])
    const waiting = reopen(first.event)
    expect(waiting.latest).toEqual({ ...first.input, status: 'pending' })
    expect(decide(waiting, { type: 'continue' }).kind).toBe('rejected')
    expect(decide(waiting, { type: 'retry' }).kind).toBe('rejected')
    for (const status of ['queued', 'started']) {
      expect(decide(waiting, receipt(first.input, status))).toEqual({ kind: 'ignored', reason: 'not-terminal' })
    }

    const recorded = apply(waiting, stored.get(waiting.latest.inputId))
    expect(recorded.input).toBeNull()
    const ready = reopen(first.event, recorded.event)
    expect(ready).toMatchObject({ phase: 'ready', completed: 1 })
    expect(transitionWorkflow(ready, recorded.event.command).kind).toBe('ignored')
    expect(decide(ready, receipt(first.input)).kind).toBe('ignored')
    const second = apply(ready, { type: 'continue' })
    expect(second.input).toMatchObject({ ...definition.steps[1], stepIndex: 1, attempt: 1 })
    expect(stored.has(second.input.inputId)).toBe(false)
    expect(decide(second.state, receipt(first.input)).kind).toBe('ignored')
    expect(transitionWorkflow(second.state, second.event.command)).toEqual({ kind: 'rejected', reason: 'stale-ref' })

    const done = apply(second.state, receipt(second.input))
    expect(done.input).toBeNull()
    const restored = reopen(first.event, recorded.event, second.event, done.event, first.event, done.event)
    expect(restored).toEqual(done.state)
    expect(restored).toMatchObject({ phase: 'completed', completed: 2, ref: { revision: 4 } })
    for (const type of ['continue', 'retry', 'cancel']) expect(decide(restored, { type }).kind).toBe('rejected')
    expect(decide(restored, { type: 'start', definition }).kind).toBe('rejected')
  })

  it('reuses the same reservation after a crash before admission and separates subsequent runs', () => {
    const first = start()
    const restored = reopen(first.event)
    // A stored version-1 reservation must remain addressable after an upgrade.
    expect(restored.latest.inputId).toBe('workflow:07df497a0d9650c48a99c5891f82aba185525a1e536b51ccfe6508cb2fa41541')
    expect(restored.latest.inputId).toBe(start().input.inputId)
    expect(restored.latest.text).toBe(first.input.text)
    expect(transitionWorkflow(restored, first.event.command).kind).toBe('rejected')
    for (const key of ['runId', 'birth', 'sessionId']) {
      const other = { ...scope, [key]: 'other' }
      const next = start(other)
      expect(next.input.inputId).not.toBe(first.input.inputId)
      expect(() => replayWorkflow(other, [first.event])).toThrow()
      expect(decide(restored, { ...receipt(first.input), expected: next.state.ref }).kind).toBe('rejected')
      expect(decide(restored, receipt(next.input)).kind).toBe('ignored')
    }
    expect(decide(restored, { ...receipt(first.input), text: first.input.text.trim() })).toEqual({
      kind: 'rejected', reason: 'text-mismatch',
    })
    expect(decide(restored, { ...receipt(first.input), status: 'success' }).kind).toBe('rejected')
  })

  it('rejects an old continue request even when a later step is ready', () => {
    const first = start(scope, { ...definition, steps: [...definition.steps, definition.steps[0]] })
    const ready = apply(first.state, receipt(first.input))
    const second = apply(ready.state, { type: 'continue' })
    const again = apply(second.state, receipt(second.input))
    const restored = reopen(first.event, ready.event, second.event, again.event)
    expect(transitionWorkflow(restored, second.event.command)).toEqual({ kind: 'rejected', reason: 'stale-ref' })
    const third = apply(restored, { type: 'continue' })
    expect(third.input).toMatchObject({ stepIndex: 2, text: first.input.text })
    expect(decide(third.state, receipt(first.input)).kind).toBe('ignored')
  })

  it.each(['interrupted', 'failed', 'cancelled', 'stopped', 'rejected'])(
    'blocks on a %s input and retries only that step with a fresh ID',
    status => {
      const first = start()
      const recorded = apply(first.state, receipt(first.input))
      const next = apply(recorded.state, { type: 'continue' })
      const failure = apply(next.state, receipt(next.input, status))
      expect(failure.input).toBeNull()
      const blocked = reopen(first.event, recorded.event, next.event, failure.event)
      expect(blocked).toMatchObject({ phase: 'blocked', completed: 1, latest: { status } })
      expect(decide(blocked, { type: 'continue' }).kind).toBe('rejected')
      expect(decide(blocked, receipt(next.input)).kind).toBe('ignored')

      const retry = apply(blocked, { type: 'retry' })
      expect(retry.input).toMatchObject({ ...definition.steps[1], stepIndex: 1, attempt: 2 })
      expect(retry.input.inputId).not.toBe(next.input.inputId)
      expect(retry.input).toEqual(apply(failure.state, { type: 'retry' }).input)
      expect(decide(retry.state, receipt(next.input)).kind).toBe('ignored')
      expect(apply(retry.state, receipt(retry.input)).state.phase).toBe('completed')
    },
  )

  it('keeps workflow cancellation terminal even if the session later reports success', () => {
    const first = start()
    for (const status of [null, 'completed', 'failed']) {
      const events = [first.event]
      if (status) events.push(apply(first.state, receipt(first.input, status)).event)
      const cancelled = apply(reopen(...events), { type: 'cancel' })
      expect(cancelled.input).toBeNull()
      const closed = reopen(...events, cancelled.event)
      expect(closed.phase).toBe('cancelled')
      expect(decide(closed, receipt(first.input)).kind).toBe('ignored')
      for (const type of ['retry', 'continue', 'cancel']) expect(decide(closed, { type }).kind).toBe('rejected')
    }
  })

  it('uses position even for identical steps in a long finite sequence', () => {
    const steps = Array(1_025).fill({ name: 'Check', text: 'Check the next entry.' })
    let turn = start(scope, { name: 'Review entries', steps })
    const ids = new Set()
    const events = []
    for (let i = 0; i < steps.length; i++) {
      ids.add(turn.input.inputId)
      const settled = apply(turn.state, receipt(turn.input))
      events.push(turn.event, settled.event)
      if (i + 1 < steps.length) turn = apply(settled.state, { type: 'continue' })
    }
    expect(ids.size).toBe(steps.length)
    expect(reopen(...events)).toMatchObject({ phase: 'completed', completed: steps.length })
  })
})

describe('data and journal boundaries', () => {
  it('takes a frozen copy and accepts only explicit plain data without reading accessors', () => {
    const mutable = structuredClone(definition)
    const first = start(scope, mutable)
    mutable.steps[0].text = 'changed'
    mutable.steps.pop()
    expect(first.state.definition).toEqual(definition)
    expect(() => { first.event.command.definition.steps[0].name = 'changed' }).toThrow()
    expect(() => { first.state.latest.status = 'completed' }).toThrow()
    expect(() => transitionWorkflow(structuredClone(first.state), receipt(first.input))).toThrow()

    const trap = () => { throw new Error('must never execute') }
    const idle = replayWorkflow(scope)
    const step = definition.steps[0]
    for (const steps of [
      [], Array(2), [null], [{ name: ' ', text: 'check' }], [{ name: 'Read', text: '\n' }],
      [{ ...step, run: trap }], [{ name: 'Read', text: trap }], [new Proxy(step, { get: trap })],
      [Object.defineProperty({ ...step }, 'text', { get: trap })],
      Object.defineProperty([step], '0', { get: trap }),
    ]) {
      expect(decide(idle, { type: 'start', definition: { ...definition, steps } })).toEqual({
        kind: 'rejected', reason: 'invalid-command',
      })
    }
    expect(decide(idle, { type: 'start', definition: { ...definition, script: 'run()' } }).kind).toBe('rejected')
    expect(decide(idle, { type: 'continue' }).kind).toBe('rejected')
    expect(() => replayWorkflow({ ...scope, birth: '' })).toThrow()
  })

  it('refuses gaps, conflicts, impossible transitions and forged receipts on replay', () => {
    const first = start()
    const last = apply(first.state, receipt(first.input)).event
    for (const broken of [
      [last], [first.event, { ...last, revision: 3 }], [{ ...first.event, version: 2 }],
      [first.event, start(scope, { ...definition, name: 'Different' }).event],
      [first.event, { ...last, command: { type: 'continue', expected: first.state.ref } }],
      [first.event, { ...last, command: { ...last.command, inputId: 'elsewhere' } }],
      [first.event, { ...last, command: { ...last.command, status: 'started' } }],
      [first.event, last, { ...last, command: { ...last.command, status: 'failed' } }],
    ]) expect(() => reopen(...broken)).toThrow(/record/)
  })
})
