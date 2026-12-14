import { describe, expect, it } from 'vitest'
import { readyTasks, replayTeam, transitionTeam } from '@ih-neo/agent-team'

const task = (id, role = 'notes', files = [], dependsOn = []) =>
  ({ id, role, files, dependsOn, brief: `Prepare ${id}` })

function plan(tasks, policy = { concurrency: 1 }) {
  return {
    type: 'start', scope: 'project', fingerprint: 'spec-7',
    roles: { notes: 'read', patch: 'propose', audit: 'review' }, policy, tasks,
  }
}

function host(start) {
  const events = []
  let state = replayTeam('run')
  const send = command => transitionTeam(state, command)
  const commit = command => {
    const result = send(command)
    expect(result.kind).toBe('applied')
    expect(result.event.revision).toBe(events.length + 1)
    events.push(result.event)
    state = result.state
    if (command.type !== 'claim') expect(result.claim).toBeNull()
    return result.claim
  }
  const find = id => state.tasks.find(task => task.id === id)
  const claim = (id, workerId = 'writer') =>
    commit({ type: 'claim', workerId, operationId: find(id).operationId })
  const finish = (id, status, fields = {}) => commit({
    type: 'receipt', operationId: find(id).operationId, status, evidence: 'job-' + id, ...fields,
  })
  function reopen() {
    const next = replayTeam('run', JSON.parse(JSON.stringify(events)))
    expect(next).toEqual(state)
    state = next
    return state
  }
  commit(start)
  return {
    events, find, send, commit, claim, finish, reopen,
    ready: () => readyTasks(state).map(item => item.id),
    get state() { return state },
  }
}

describe('host-owned plans and claims', () => {
  it('stays idle with blank settings and accepts a single host-defined read role', () => {
    const empty = replayTeam('run')
    expect(readyTasks(empty)).toEqual([])
    for (const command of [{}, { type: 'start' }, plan([]), plan([task('a')], {}), { ...plan([task('a')]), roles: {} }]) {
      expect(transitionTeam(empty, command).kind).toBe('rejected')
    }
    const job = task('scan', '索引員', ['docs/a.md'])
    const h = host({
      type: 'start', roles: { 索引員: 'read' }, policy: { concurrency: 4 },
      tasks: [{ ...job, scope: 'docs', fingerprint: 'route-A' }],
    })
    const work = readyTasks(h.state)[0]
    expect(work).toMatchObject({ permission: 'read', files: job.files, scope: 'docs', fingerprint: 'route-A' })
    expect(work.operationId).toMatch(/^[a-f0-9]{64}$/)
    expect(h.claim('scan')).toMatchObject({ operationId: work.operationId, status: 'claimed' })
    h.finish('scan', 'completed')
    expect(h.reopen().phase).toBe('completed')
  })

  it('selects compatible batches and checks the same limits again at claim time', () => {
    const h = host(plan([
      task('a', 'patch', ['src/a.ts']), task('b', 'patch', ['Src/A.ts']),
      task('c', 'patch', ['src/c.ts']), task('d', 'notes', ['src/a.ts']),
      task('e', 'notes', [], ['b', 'c']),
    ], { concurrency: 2 }))
    const tryClaim = id => h.send({ type: 'claim', operationId: h.find(id).operationId, workerId: 'other' })
    expect(h.ready()).toEqual(['a', 'c'])
    expect(tryClaim('b').reason).toBe('not-ready')
    h.claim('c')
    h.claim('a')
    expect(h.ready()).toEqual([])
    expect(tryClaim('d').reason).toBe('not-ready')
    h.finish('c', 'completed', { proposedFiles: ['src/c.ts'] })
    expect(h.ready()).toEqual(['d'])
    expect(tryClaim('e').reason).toBe('not-ready')
    h.finish('a', 'completed', { proposedFiles: ['src/a.ts'] })
    expect(h.ready()).toEqual(['b', 'd'])
    h.claim('b')
    h.finish('b', 'completed', { proposedFiles: ['Src/A.ts'] })
    expect(h.ready()).toEqual(['d', 'e'])
  })

  it('reopens a committed claim without a dispatch and reconciles an unknown Job exactly once', () => {
    const h = host(plan([task('one'), task('two')]))
    const { operationId } = h.claim('one')
    expect(h.reopen().tasks[0].operationId).toBe(operationId)
    expect(h.ready()).toEqual([])
    expect(h.send({ type: 'claim', operationId, workerId: 'racer' }).kind).toBe('rejected')
    h.finish('one', 'unknown')
    expect(h.reopen().phase).toBe('blocked')
    expect(h.ready()).toEqual([])
    expect(h.send({ type: 'retry', operationId }).kind).toBe('rejected')
    const done = { type: 'receipt', status: 'completed', operationId, evidence: 'job-1' }
    expect(h.send({ ...done, status: 'unknown' }).kind).toBe('ignored')
    h.commit(done)
    expect(h.ready()).toEqual(['two'])
    expect(h.send(done).kind).toBe('ignored')
    expect(h.send({ ...done, status: 'failed' }).kind).toBe('ignored')
    expect(h.send({ ...done, operationId: h.find('two').operationId }).kind).toBe('ignored')
    expect(h.reopen().tasks[0].receipt).toEqual(done)
  })

  it('holds an unknown proposal path across reopen even when capacity remains', () => {
    const h = host(plan([
      task('first', 'patch', ['café.ts']), task('second', 'patch', ['cafe\u0301.ts']), task('free'),
    ], { concurrency: 3 }))
    h.claim('first')
    h.finish('first', 'unknown')
    h.reopen()
    expect(h.ready()).toEqual(['free'])
    const operationId = h.find('second').operationId
    expect(h.send({ type: 'claim', operationId, workerId: 'other' }).reason).toBe('not-ready')
    h.finish('first', 'stopped')
    expect(h.ready()).toEqual(['second', 'free'])
  })

  it.each(['completed', 'partial'])('rejects an empty %s proposal before review and on replay', status => {
    const h = host(plan([
      task('edit', 'patch', ['a', 'b']), task('inspect', 'audit', ['a', 'b'], ['edit']),
    ], { concurrency: 1, requireReview: true }))
    const { operationId } = h.claim('edit')
    const command = { type: 'receipt', operationId, status, evidence: 'diff-1', proposedFiles: [] }
    expect(h.send(command)).toEqual({ kind: 'rejected', reason: 'invalid-result' })
    expect(() => replayTeam('run', [...h.events, { version: 1, teamId: 'run', revision: 3, command }])).toThrow(TypeError)
    expect(h.ready()).toEqual([])
    h.commit({ ...command, proposedFiles: ['a'] })
    expect(h.reopen().tasks[0].status).toBe(status)
    expect(h.ready()).toEqual(status === 'completed' ? ['inspect'] : [])
  })

  it('requires evidence of a review rejection and preserves the findings on reopen', () => {
    const h = host(plan([task('inspect', 'audit', ['a'])]))
    const { operationId } = h.claim('inspect', 'peer')
    const command = { type: 'receipt', operationId, status: 'rejected' }
    expect(h.send(command)).toEqual({ kind: 'rejected', reason: 'invalid-result' })
    expect(h.send({ ...command, evidence: ' \t' }).kind).toBe('rejected')
    expect(() => replayTeam('run', [...h.events, { version: 1, teamId: 'run', revision: 3, command }])).toThrow(TypeError)
    h.commit({ ...command, evidence: 'findings-7' })
    expect(h.reopen().tasks[0].receipt).toEqual({ ...command, evidence: 'findings-7' })
  })

  it('requires a separate reviewer and explicit approval of the selected proposal', () => {
    const h = host(plan([
      task('edit', 'patch', ['src/main.ts']),
      { ...task('inspect', 'audit', ['src/main.ts'], ['edit']), scope: 'check', fingerprint: 'route-B' },
    ], { concurrency: 3, requireReview: true }))
    const edit = h.claim('edit')
    expect(edit.fingerprint).toBe('spec-7')
    const result = { type: 'receipt', operationId: edit.operationId, status: 'completed', evidence: 'diff-1' }
    expect(h.send(result).reason).toBe('invalid-result')
    expect(h.send({ ...result, proposedFiles: ['src/other.ts'] }).reason).toBe('invalid-result')
    h.commit({ ...result, proposedFiles: ['src/main.ts'] })
    expect(h.reopen().phase).toBe('active')
    const { operationId } = h.find('inspect')
    expect(h.send({ type: 'claim', operationId, workerId: 'writer' }).reason).toBe('not-independent')
    expect(h.claim('inspect', 'peer')).toMatchObject({ permission: 'review', fingerprint: 'route-B' })
    expect(h.send({ ...result, operationId }).reason).toBe('invalid-result')
    expect(h.send({ ...result, operationId, approved: true, proposedFiles: ['src/main.ts'] }).reason).toBe('invalid-result')
    h.finish('inspect', 'completed', { approved: true })
    expect(h.reopen().phase).toBe('completed')
  })

  it('prevents prior contributors and reviewers from checking their own work', () => {
    const h = host(plan([
      task('write', 'patch', ['a']), task('check', 'audit', ['a'], ['write']),
      task('verify', 'audit', ['a'], ['check']),
    ], { concurrency: 1, requireReview: true }))
    const { operationId } = h.claim('write', 'original')
    h.finish('write', 'failed')
    h.commit({ type: 'retry', operationId })
    h.claim('write', 'replacement')
    h.finish('write', 'completed', { proposedFiles: ['a'] })
    h.reopen()
    const inspect = workerId => h.send({ type: 'claim', workerId, operationId: readyTasks(h.state)[0].operationId })
    expect(inspect('original').reason).toBe('not-independent')
    h.claim('check', 'first-reviewer')
    h.finish('check', 'completed', { approved: true })
    expect(inspect('first-reviewer').reason).toBe('not-independent')
    h.claim('verify', 'second-reviewer')
    h.finish('verify', 'completed', { approved: true })
    expect(h.reopen().phase).toBe('completed')
  })

  it('enforces permissions by mapping, including review refusal and read-only roles named like writers', () => {
    const h = host({
      ...plan([task('notes', 'implementer', ['a']), task('check', 'gate', ['a'], ['notes'])]),
      roles: { implementer: 'read', gate: 'review' },
    })
    const { operationId } = h.claim('notes')
    expect(h.send({
      type: 'receipt', operationId, status: 'completed', evidence: 'x', proposedFiles: ['a'],
    }).reason).toBe('invalid-result')
    h.finish('notes', 'completed')
    h.claim('check', 'peer')
    h.finish('check', 'rejected', { evidence: 'findings' })
    expect(h.reopen().phase).toBe('blocked')
    expect(h.find('check').receipt).toMatchObject({ status: 'rejected', evidence: 'findings' })
    expect(h.ready()).toEqual([])
  })
})

describe('recovery from host receipts', () => {
  it('requires current diagnosis evidence at the configured threshold across workers and reopen', () => {
    const h = host(plan([task('fix'), task('later', 'notes', [], ['fix'])], { concurrency: 1, diagnosisAfter: 2 }))
    const first = h.claim('fix', 'a')
    h.finish('fix', 'failed')
    expect(h.ready()).toEqual([])
    const retry = { type: 'retry', operationId: first.operationId }
    h.commit(retry)
    const second = h.claim('fix', 'b')
    expect(second.operationId).not.toBe(first.operationId)
    expect(h.send({ type: 'receipt', operationId: first.operationId, status: 'completed', evidence: 'old' }).kind)
      .toBe('ignored')
    h.finish('fix', 'failed')
    expect(h.reopen().tasks[0]).toMatchObject({ failures: 2, needsDiagnosis: true, status: 'failed' })
    expect(h.send(retry).kind).toBe('rejected')
    const current = { type: 'retry', operationId: second.operationId }
    expect(h.send(current).reason).toBe('diagnosis-required')
    expect(h.send({ ...current, diagnosis: ' ' }).kind).toBe('rejected')
    h.commit({ ...current, diagnosis: 'evidence-47' })
    expect(h.reopen().tasks[0]).toMatchObject({ attempt: 3, diagnosis: 'evidence-47', failures: 0, needsDiagnosis: false })
    h.claim('fix')
    h.finish('fix', 'completed')
    expect(h.ready()).toEqual(['later'])
  })

  it('honors other thresholds and leaves diagnosis disabled when omitted', () => {
    const h = host(plan([task('x')], { concurrency: 1, diagnosisAfter: 1 }))
    h.claim('x')
    h.finish('x', 'partial')
    expect(h.find('x').needsDiagnosis).toBe(true)
    const basic = host(plan([task('x')]))
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { operationId } = basic.claim('x')
      basic.finish('x', 'failed')
      expect(basic.find('x').needsDiagnosis).toBe(false)
      basic.commit({ type: 'retry', operationId })
    }
  })

  it.each(['failed', 'partial', 'stopped', 'cancelled', 'rejected', 'unknown'])(
    'preserves %s without automatically releasing dependents or retrying',
    status => {
      const h = host(plan([task('a'), task('b', 'notes', [], ['a'])]))
      h.claim('a')
      h.finish('a', status)
      expect(h.reopen().tasks[0]).toMatchObject({ status, receipt: { status, evidence: 'job-a' } })
      expect(h.state.phase).toBe('blocked')
      expect(h.ready()).toEqual([])
    },
  )

  it('cancels pending and running work while preserving settled tasks and ignoring late delivery', () => {
    const h = host(plan([task('a'), task('b'), task('c')]))
    h.claim('a')
    h.finish('a', 'completed')
    const { operationId } = h.claim('b')
    h.commit({ type: 'cancel' })
    expect(h.reopen().phase).toBe('cancelled')
    expect(h.state.tasks.map(t => t.status)).toEqual(['completed', 'cancelled', 'cancelled'])
    expect(h.ready()).toEqual([])
    expect(h.send({ type: 'receipt', operationId, status: 'completed', evidence: 'late' }).kind).toBe('ignored')
    expect(h.send({ type: 'cancel' }).kind).toBe('ignored')
    expect(h.send({ type: 'retry', operationId }).kind).toBe('rejected')
  })
})

describe('plan and journal integrity', () => {
  it('rejects invalid role keys even if no task uses them', () => {
    const base = plan([task('readme')])
    for (const name of ['__proto__', 'a\u0085b', 'a\u2028b', 'a\u2029b', ' a', 'b ']) {
      const roles = JSON.parse(JSON.stringify({ ...base.roles, [name]: 'read' }))
      expect(transitionTeam(replayTeam('run'), { ...base, roles }).reason).toBe('invalid-plan')
      expect(transitionTeam(replayTeam('run'), { ...base, roles, tasks: [task('doc', name)] }).reason).toBe('invalid-plan')
    }
  })

  it('rejects unresolved authority, invalid limits, missing review coverage and broken graphs', () => {
    const base = plan([task('a')])
    const patch = task('edit', 'patch', ['x'])
    for (const input of [
      { ...base, scope: '' }, { ...base, roles: { notes: 'write' } },
      plan([{ ...task('a'), fingerprint: 'half' }]), plan([{ ...task('a'), model: 'unexpected' }]),
      plan([task('a', 'toString')]), plan([task('a', 'patch')]),
      plan([task('a'), task('a')]), plan([task('a', 'notes', [], ['missing'])]),
      plan([task('a'), task('b', 'notes', [], ['a', 'a'])]),
      plan([task('a', 'notes', [], ['b']), task('b', 'notes', [], ['a'])]),
      plan([task('a')], { concurrency: 0 }), plan([task('a')], { concurrency: 1.5 }),
      plan([task('a')], { concurrency: 1, diagnosisAfter: 0 }),
      plan([patch], { concurrency: 1, requireReview: true }),
      plan([patch, task('verify', 'audit', ['y'], ['edit'])], { concurrency: 1, requireReview: true }),
    ]) expect(transitionTeam(replayTeam('run'), input).reason).toBe('invalid-plan')
  })

  it('rejects ambiguous paths, accessors and sparse input before use', () => {
    const dangerous = task('a')
    Object.defineProperty(dangerous, 'files', { get() { throw new Error('must not run') } })
    for (const tasks of [
      [dangerous], new Array(1), [task('a', 'notes', ['a', 'A'])],
      ...['../a', 'a/./b', '/a', 'C:/a', 'a\\b', 'a//b', '.git/index', 'src/*', 'a.', 'aux.txt']
        .map(file => [task('a', 'notes', [file])]),
    ]) expect(transitionTeam(replayTeam('run'), plan(tasks)).kind).toBe('rejected')
  })

  it('replays immutable events, tolerates exact overlaps and rejects gaps, conflicts or foreign history', () => {
    const start = plan([task('a', 'notes', ['a'])])
    const h = host(start)
    start.tasks[0].files.push('b')
    start.roles.notes = 'propose'
    expect(h.claim('a')).toMatchObject({ files: ['a'], permission: 'read' })
    const [first, second] = h.events
    expect(() => first.command.tasks[0].files.push('c')).toThrow()
    expect(replayTeam('run', [first, structuredClone(first), second, second])).toEqual(h.state)
    expect(() => replayTeam('other', h.events)).toThrow(TypeError)
    expect(() => replayTeam('run', [second])).toThrow(TypeError)
    expect(() => replayTeam('run', [first, { ...first, command: start }])).toThrow(TypeError)
    expect(() => replayTeam('run', [first, { ...second, command: { ...second.command, operationId: 'foreign' } }]))
      .toThrow(TypeError)
  })

  it('does not cap the number of tasks or recurse through a long dependency chain', () => {
    const tasks = Array.from({ length: 10000 }, (_, i) => task(String(i), 'notes', [], i ? [String(i - 1)] : []))
    const h = host(plan(tasks.reverse()))
    expect(h.state.tasks).toHaveLength(tasks.length)
    expect(h.ready()).toEqual(['0'])
  })
})
