import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { readyTasks, replayTeam, transitionTeam } from '@ih-neo/agent-team'

const task = (id, fields = {}) => ({
  id, role: 'writer', brief: `Prepare ${id}`, files: [`${id}.md`], dependsOn: [], ...fields,
})

function operation({ scope, id }, fingerprint, attempt) {
  const identity = ['agent-team/v1', 'run', scope, fingerprint, id, attempt]
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

function host(tasks, diagnosisAfter = 2) {
  const events = []
  let state = replayTeam('run')
  const send = command => transitionTeam(state, command)
  function commit(command) {
    const result = send(command)
    expect(result.kind).toBe('applied')
    expect(result.event).toEqual({ version: 1, teamId: 'run', revision: events.length + 1, command })
    if (command.type !== 'claim') expect(result.claim).toBeNull()
    events.push(result.event)
    state = result.state
    return result.event
  }
  commit({
    type: 'start', scope: 'docs', fingerprint: 'A', tasks,
    roles: { writer: 'propose', editor: 'propose', peer: 'review' },
    policy: { concurrency: 2, diagnosisAfter },
  })
  const find = id => state.tasks.find(item => item.id === id)
  const claim = (id, workerId = `worker-${id}`) => commit({ type: 'claim', operationId: find(id).operationId, workerId })
  const finish = (id, status) => commit({
    type: 'receipt', operationId: find(id).operationId, status, evidence: `job-${id}`,
    ...((status === 'partial' || status === 'completed') && { proposedFiles: find(id).files }),
  })
  const retarget = (ids, fingerprint = 'B') => ({
    type: 'retarget', role: 'writer', operationIds: ids.map(id => find(id).operationId), fingerprint,
  })
  function reopen() {
    const next = replayTeam('run', JSON.parse(JSON.stringify(events)))
    expect(next).toEqual(state)
    state = next
  }
  return { events, send, commit, find, claim, finish, retarget, reopen, get state() { return state } }
}

describe('retarget', () => {
  it('rebinds only the selected pending tasks in one immutable event without releasing dependencies', () => {
    const h = host([
      task('first'), task('next', { scope: 'guide', fingerprint: 'other', dependsOn: ['first'] }),
      task('spare'), task('review', { role: 'peer', dependsOn: ['next'], files: ['next.md'] }),
    ])
    const before = h.state
    const command = h.retarget(['next', 'first'])
    const event = h.commit(command)
    command.operationIds.reverse()
    expect(event.command.operationIds).toEqual([before.tasks[1].operationId, before.tasks[0].operationId])
    expect(Object.isFrozen(event.command.operationIds)).toBe(true)
    expect(h.state.revision).toBe(before.revision + 1)
    expect(h.state.policy).toBe(before.policy)
    for (const [index, original] of before.tasks.entries()) {
      if (index >= 2) expect(h.state.tasks[index]).toBe(original)
      else expect(h.state.tasks[index]).toEqual({
        ...original, fingerprint: 'B', operationId: operation(original, 'B', 1),
      })
    }
    expect(readyTasks(h.state).map(item => item.id)).toEqual(['first', 'spare'])
    h.reopen()
    expect(replayTeam('run', [...h.events, structuredClone(event)])).toEqual(h.state)
    expect(h.send(command).kind).toBe('rejected')
  })

  it('never revives a pending operation, even after replay or unrelated changes', () => {
    const h = host([task('one'), task('two', { scope: 'docs', fingerprint: 'other' })])
    const original = h.find('one').operationId
    const first = h.retarget(['one'])
    const initial = h.state
    h.commit(first)
    const second = h.find('one').operationId
    h.commit(h.retarget(['two'], 'C'))
    h.reopen()
    expect(h.send(h.retarget(['one'])).kind).toBe('rejected')
    const restore = h.retarget(['two', 'one'], 'A')
    expect(h.send(restore).kind).toBe('rejected')
    expect(() => replayTeam('run', [...h.events, {
      version: 1, teamId: 'run', revision: h.state.revision + 1, command: restore,
    }])).toThrow(TypeError)
    expect(transitionTeam(initial, first).state.tasks[0]).toEqual(h.find('one'))
    h.commit(h.retarget(['two'], 'A'))
    h.commit(h.retarget(['one'], `A-${second}`))
    expect(h.find('one').attempt).toBe(1)
    expect(h.send({ type: 'claim', operationId: original, workerId: 'late' }).kind).toBe('rejected')
    h.claim('one')
    for (const operationId of [original, second]) {
      expect(h.send({ type: 'receipt', operationId, status: 'completed', proposedFiles: ['one.md'], evidence: 'old' }))
        .toEqual({ kind: 'ignored', reason: 'stale-receipt' })
    }
    h.finish('one', 'completed')
    h.reopen()
  })

  it('rejects malformed batches, other roles, absent IDs and additional fields without reading getters', () => {
    const h = host([task('one'), task('editor', { role: 'editor' })])
    const base = h.retarget(['one'])
    const [id] = base.operationIds
    const unsafe = Object.defineProperty([], '0', { enumerable: true, get() { throw new Error('must not run') } })
    for (const change of [
      { operationIds: [] }, { operationIds: id }, { operationIds: new Array(1) }, { operationIds: unsafe },
      { operationIds: [id, id] }, { operationIds: [id, 'missing'] }, { operationIds: [id, null] },
      { operationIds: [id, h.find('editor').operationId] }, { role: 'Writer' }, { role: ' ' },
      { fingerprint: 'B ' }, { fingerprint: '' }, { diagnosis: '  ' }, { diagnosis: undefined },
      { operationId: id }, { scope: 'changed' }, { files: [] }, { workerId: 'other' },
    ]) expect(h.send({ ...base, ...change }).kind).toBe('rejected')
    const event = h.commit(base)
    expect(() => replayTeam('run', [h.events[0], { ...event, command: { ...base, extra: true } }])).toThrow(TypeError)
  })

  it.each(['claimed', 'unknown', 'completed', 'rejected', 'cancelled'])(
    'rejects the whole batch when a selected task is %s',
    status => {
      const h = host([task('pending'), task('other')])
      h.claim('other')
      if (status !== 'claimed') h.finish('other', status)
      const before = structuredClone(h.state)
      expect(h.send(h.retarget(['pending', 'other']))).toEqual({ kind: 'rejected', reason: 'invalid-phase' })
      expect(h.state).toEqual(before)
      h.commit(h.retarget(['pending']))
      expect(h.find('other')).toEqual(before.tasks[1])
    },
  )

  it('retries confirmed stops, failures and partial work without losing previous workers', () => {
    const settled = ['stopped', 'failed', 'partial']
    const h = host([
      task('waiting'), ...settled.map(id => task(id)),
      task('check', { role: 'peer', dependsOn: ['failed'], files: ['failed.md'] }),
    ])
    for (const id of settled) {
      h.claim(id)
      if (id === 'stopped') h.finish(id, 'unknown')
      h.finish(id, id)
    }
    const before = h.state
    h.commit(h.retarget(['waiting', ...settled]))
    h.reopen()
    expect(h.find('waiting').attempt).toBe(1)
    for (const original of before.tasks.slice(1, 4)) {
      expect(h.find(original.id)).toEqual({
        ...original, fingerprint: 'B', operationId: operation(original, 'B', 2),
        attempt: 2, status: 'pending', receipt: null,
      })
    }
    expect(readyTasks(h.state).map(item => item.id)).toEqual(['waiting', 'stopped'])
    h.claim('waiting')
    h.finish('waiting', 'completed')
    h.claim('failed', 'replacement')
    expect(h.send({ type: 'receipt', status: 'failed', operationId: before.tasks[2].operationId }).kind).toBe('ignored')
    h.finish('failed', 'completed')
    h.reopen()
    expect(h.find('failed').workers).toEqual(['worker-failed', 'replacement'])
    const review = { type: 'claim', operationId: h.find('check').operationId, workerId: 'worker-failed' }
    expect(h.send(review).reason).toBe('not-ready')
    h.claim('stopped')
    h.finish('stopped', 'completed')
    expect(h.send(review).reason).toBe('not-independent')
  })

  it('requires fresh diagnosis for the whole batch and applies it only to new attempts', () => {
    const h = host([task('waiting'), task('broken')])
    for (const id of ['waiting', 'broken']) {
      h.claim(id)
      h.finish(id, 'partial')
    }
    expect(h.state.phase).toBe('blocked')
    h.commit(h.retarget(['waiting', 'broken']))
    h.claim('broken', 'second')
    h.finish('broken', 'failed')
    h.reopen()
    expect(h.find('broken')).toMatchObject({ failures: 2, needsDiagnosis: true })
    const command = h.retarget(['waiting', 'broken'], 'C')
    expect(h.send(command)).toEqual({ kind: 'rejected', reason: 'diagnosis-required' })
    expect(h.send({ ...command, diagnosis: ' ' }).kind).toBe('rejected')
    h.commit({ ...command, diagnosis: 'report-1' })
    h.reopen()
    expect(h.find('waiting')).toMatchObject({ attempt: 2, failures: 1, diagnosis: null })
    expect(h.find('broken')).toMatchObject({
      attempt: 3, workers: ['worker-broken', 'second'], failures: 0, needsDiagnosis: false, diagnosis: 'report-1',
    })
  })

  it('preserves a diagnosis on retarget without letting it authorize a later failure or changing legacy retry', () => {
    const h = host([task('work')], 1)
    h.claim('work')
    h.finish('work', 'failed')
    h.commit({ type: 'retry', operationId: h.find('work').operationId, diagnosis: 'earlier' })
    h.claim('work')
    h.finish('work', 'stopped')
    const legacy = h.send({ type: 'retry', operationId: h.find('work').operationId })
    expect(replayTeam('run', [...h.events, legacy.event]).tasks[0].diagnosis).toBeNull()
    expect(h.send(h.retarget(['work'], 'A')).kind).toBe('rejected')
    h.commit(h.retarget(['work']))
    h.commit(h.retarget(['work'], 'C'))
    h.reopen()
    expect(h.find('work')).toMatchObject({ attempt: 3, diagnosis: 'earlier' })
    h.claim('work')
    h.finish('work', 'failed')
    expect(h.send(h.retarget(['work'], 'D')).reason).toBe('diagnosis-required')
    h.commit({ type: 'cancel' })
    expect(h.send({ ...h.retarget(['work'], 'D'), diagnosis: 'new' }).reason).toBe('invalid-phase')
  })
})
