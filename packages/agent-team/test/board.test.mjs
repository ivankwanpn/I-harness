import { describe, expect, it } from 'vitest'
import {
  TEAM_BOARD_DEFAULT_MAX_TASKS,
  TEAM_BOARD_DETAILS_MAX_LENGTH,
  TEAM_BOARD_TITLE_MAX_LENGTH,
  createTeamBoard,
  getTeamBoardTask,
  listTeamBoardTasks,
  replayTeamBoard,
  transitionTeamBoard,
} from '@ih-neo/agent-team'

const lead = Object.freeze({ id: 'agent-lead', name: 'lead', lead: true })
const alice = Object.freeze({ id: 'agent-alice', name: 'alice' })
const bob = Object.freeze({ id: 'agent-bob', name: 'bob' })
const nameless = Object.freeze({ id: 'agent-nameless' })

function host(options) {
  const replayOptions = options ?? {}
  let state = createTeamBoard(options)
  const events = []
  const send = command => transitionTeamBoard(state, command)
  function commit(command) {
    const before = state
    const result = send(command)
    expect(result.kind).toBe('applied')
    expect(result.event).toMatchObject({ version: 1, revision: before.revision + 1 })
    expect(result.state).not.toBe(before)
    expect(result.state.revision).toBe(before.revision + 1)
    events.push(result.event)
    state = result.state
    return result
  }
  const find = id => state.tasks.find(task => task.id === id)
  const get = id => getTeamBoardTask(state, id)
  const list = () => listTeamBoardTasks(state)
  const base = (type, actor, id, extra = {}) => {
    const current = id === undefined ? undefined : find(id)
    return {
      type,
      actor,
      expectedRevision: state.revision,
      ...(id === undefined ? {} : { taskId: id, expectedTaskRevision: current.revision }),
      ...extra,
    }
  }
  const create = (actor, fields = {}) =>
    commit(base('create', actor, undefined, { title: `Task ${state.nextTaskNumber}`, ...fields }))
  const act = (type, actor, id, extra = {}) => commit(base(type, actor, id, extra))
  const reject = (type, actor, id, extra = {}) => send(base(type, actor, id, extra))
  function reopen() {
    const restored = replayTeamBoard(JSON.parse(JSON.stringify(events)), replayOptions)
    expect(restored).toEqual(state)
    state = restored
    return state
  }
  return {
    events, find, get, list, create, act, reject, send, commit, reopen,
    get state() { return state },
  }
}

function rejected(result, code) {
  expect(result.kind).toBe('rejected')
  expect(result.code).toBe(code)
  expect(typeof result.reason).toBe('string')
  expect(result.reason.length).toBeGreaterThan(0)
  expect(Object.isFrozen(result)).toBe(true)
  expect('event' in result).toBe(false)
  expect('state' in result).toBe(false)
  return result
}

describe('live team board creation and lifecycle', () => {
  it('creates an empty immutable projection with documented defaults', () => {
    const board = createTeamBoard()
    expect(board).toEqual({
      version: 1,
      revision: 0,
      nextTaskNumber: 1,
      maxTasks: 256,
      tasks: [],
    })
    expect(TEAM_BOARD_DEFAULT_MAX_TASKS).toBe(256)
    expect(Object.isFrozen(board)).toBe(true)
    expect(Object.isFrozen(board.tasks)).toBe(true)
    expect(listTeamBoardTasks(board)).toEqual([])
    expect(getTeamBoardTask(board, 'task-1')).toBeUndefined()
    expect(JSON.parse(JSON.stringify(board))).toEqual(board)
    expect(createTeamBoard({ maxTasks: 3 })).toMatchObject({ maxTasks: 3, revision: 0, tasks: [] })
    expect(() => createTeamBoard(JSON.parse('{"maxTasks":0}'))).toThrow(TypeError)
    expect(() => createTeamBoard(JSON.parse('{"maxTasks":1.5}'))).toThrow(TypeError)
    expect(() => createTeamBoard(JSON.parse('{"maxTasks":"2"}'))).toThrow(TypeError)
    expect(() => createTeamBoard(JSON.parse('{"maxTasks":2,"extra":true}'))).toThrow(TypeError)
    expect(() => replayTeamBoard(null)).toThrow(TypeError)
    expect(() => replayTeamBoard([], { maxTasks: 0 })).toThrow(TypeError)
  })

  it('allows any member to create, trims text, normalizes scopes, and never mutates inputs', () => {
    const h = host()
    const actor = { id: 'agent-alice', name: 'alice' }
    const scopes = ['./src\\api\\', 'src/api', 'src\\api\\', '././docs//']
    const command = {
      type: 'create',
      actor,
      expectedRevision: 0,
      title: '  Inspect API  ',
      details: '  Read the handlers.  ',
      blockedBy: [],
      writeScopes: scopes,
    }
    const before = h.state
    const result = h.commit(command)
    expect(result.task).toEqual({
      id: 'task-1',
      revision: 1,
      title: 'Inspect API',
      details: 'Read the handlers.',
      status: 'pending',
      blockedBy: [],
      writeScopes: ['src/api', 'docs'],
      ready: true,
      writeScopeWarnings: [],
    })
    expect(result.event).toEqual({
      version: 1,
      revision: 1,
      command: {
        type: 'create',
        actor: { id: 'agent-alice', name: 'alice' },
        expectedRevision: 0,
        title: 'Inspect API',
        details: 'Read the handlers.',
        blockedBy: [],
        writeScopes: ['src/api', 'docs'],
      },
    })
    expect(before).toEqual(createTeamBoard())
    expect(result.state).toMatchObject({ revision: 1, nextTaskNumber: 2 })
    expect(JSON.parse(JSON.stringify(result.state))).toEqual(result.state)
    expect(Object.isFrozen(result.task)).toBe(true)
    expect(Object.isFrozen(result.task.writeScopes)).toBe(true)
    expect(Object.isFrozen(result.event)).toBe(true)
    expect(Object.isFrozen(result.event.command)).toBe(true)
    expect(Object.isFrozen(result.event.command.writeScopes)).toBe(true)
    expect(Object.isFrozen(result.state.tasks[0])).toBe(true)
    // Mutating original inputs after the transition must not alter snapshots or events.
    actor.name = 'changed'
    scopes.push('late/file')
    command.title = 'changed'
    expect(result.task.title).toBe('Inspect API')
    expect(result.task.writeScopes).toEqual(['src/api', 'docs'])
    expect(result.event.command.actor).toEqual({ id: 'agent-alice', name: 'alice' })
    expect(result.state.tasks[0].title).toBe('Inspect API')
    expect(() => result.state.tasks.push(result.state.tasks[0])).toThrow(TypeError)
  })

  it('assigns stable sequential ids and deterministic creation order', () => {
    const h = host()
    h.create(alice, { title: 'first' })
    h.create(bob, { title: 'second' })
    h.create(lead, { title: 'third' })
    expect(h.state.tasks.map(task => task.id)).toEqual(['task-1', 'task-2', 'task-3'])
    expect(h.list().map(task => task.title)).toEqual(['first', 'second', 'third'])
    expect(h.state.nextTaskNumber).toBe(4)
    expect(h.state.revision).toBe(3)
    h.reopen()
    expect(h.list().map(task => task.id)).toEqual(['task-1', 'task-2', 'task-3'])
    expect(h.events.map(event => event.revision)).toEqual([1, 2, 3])
  })

  it('keeps tombstones for get/history, omits them from list, and frees slots without reusing ids', () => {
    const h = host({ maxTasks: 2 })
    h.create(lead, { title: 'one' })
    h.create(lead, { title: 'two', writeScopes: ['src/a.ts'] })
    const before = h.state
    const full = rejected(h.send({
      type: 'create', actor: lead, expectedRevision: h.state.revision, title: 'three',
    }), 'task-limit')
    expect(full.reason).toContain('2')
    expect(h.state).toBe(before)
    expect(h.state.nextTaskNumber).toBe(3)
    expect(h.find('task-3')).toBeUndefined()
    expect(h.events).toHaveLength(2)

    const deleted = h.act('delete', lead, 'task-1')
    expect(deleted.task).toMatchObject({ id: 'task-1', status: 'deleted', revision: 2, ready: false })
    expect(deleted.task.writeScopeWarnings).toEqual([])
    expect(h.get('task-1')).toMatchObject({ id: 'task-1', status: 'deleted' })
    expect(h.list().map(task => task.id)).toEqual(['task-2'])
    expect(h.state.tasks.map(task => task.id)).toEqual(['task-1', 'task-2'])

    const third = h.create(lead, { title: 'three' })
    expect(third.task.id).toBe('task-3')
    expect(h.state.nextTaskNumber).toBe(4)
    expect(h.list().map(task => task.id)).toEqual(['task-2', 'task-3'])
    expect(h.get('task-1').status).toBe('deleted')
    expect(h.get('task-1').title).toBe('one')
    rejected(h.send({
      type: 'create', actor: lead, expectedRevision: h.state.revision, title: 'four',
    }), 'task-limit')

    h.act('delete', lead, 'task-2')
    const fourth = h.create(lead, { title: 'four' })
    expect(fourth.task.id).toBe('task-4')
    expect(h.list().map(task => task.id)).toEqual(['task-3', 'task-4'])
    h.reopen()
    expect(h.list().map(task => task.id)).toEqual(['task-3', 'task-4'])
    expect(h.get('task-1')).toMatchObject({ id: 'task-1', status: 'deleted', revision: 2 })
  })

  it('enforces the default 256 non-deleted task boundary', () => {
    const h = host()
    for (let index = 0; index < 256; index++) h.create(alice, { title: `Task number ${index}` })
    expect(h.state.tasks).toHaveLength(256)
    expect(h.state.nextTaskNumber).toBe(257)
    rejected(h.send({
      type: 'create', actor: alice, expectedRevision: h.state.revision, title: 'Overflow',
    }), 'task-limit')
    h.act('delete', lead, 'task-1')
    const replacement = h.create(alice, { title: 'Replacement' })
    expect(replacement.task.id).toBe('task-257')
    expect(h.state.tasks).toHaveLength(257)
    expect(h.list()).toHaveLength(256)
    expect(h.list().some(task => task.id === 'task-1')).toBe(false)
  })

  it('rejects deleted task mutations with current revisions and keeps the tombstone', () => {
    const h = host()
    h.create(alice, { title: 'keep history' })
    h.act('delete', lead, 'task-1')
    const before = h.state
    for (const [type, extra] of [
      ['claim', {}],
      ['release', {}],
      ['complete', {}],
      ['reopen', {}],
      ['edit', { title: 'changed' }],
      ['setDependencies', { blockedBy: [] }],
      ['reassign', { assignee: bob }],
      ['delete', {}],
    ]) {
      const result = rejected(h.reject(type, lead, 'task-1', extra), 'task-deleted')
      expect(result.code).toBe('task-deleted')
    }
    expect(h.state).toBe(before)
    expect(h.get('task-1')).toMatchObject({ status: 'deleted', title: 'keep history', revision: 2 })
    // Stale revision checks still precede the deleted check.
    rejected(h.send({
      type: 'edit', actor: lead, taskId: 'task-1', expectedRevision: h.state.revision,
      expectedTaskRevision: 1, title: 'stale',
    }), 'stale-task-revision')
  })
})

describe('claims, ownership, and lead reassignment', () => {
  it('claims only ready pending tasks for the acting member and reports readiness', () => {
    const h = host()
    h.create(alice, { title: 'first' })
    h.create(bob, { title: 'second', blockedBy: ['task-1'] })
    expect(h.list().map(task => [task.id, task.ready])).toEqual([['task-1', true], ['task-2', false]])
    const before = h.state
    rejected(h.reject('claim', alice, 'task-2'), 'not-ready')
    expect(h.state).toBe(before)
    const claimed = h.act('claim', bob, 'task-1')
    expect(claimed.task).toMatchObject({
      id: 'task-1', status: 'in_progress', ownerId: bob.id, ownerName: 'bob',
      revision: 2, ready: false,
    })
    rejected(h.reject('claim', alice, 'task-1'), 'already-claimed')
    rejected(h.reject('claim', bob, 'task-1'), 'invalid-transition')
    expect(h.list().map(task => [task.id, task.ready])).toEqual([['task-1', false], ['task-2', false]])
    const completed = h.act('complete', bob, 'task-1')
    expect(completed.task).toMatchObject({
      status: 'completed', ownerId: bob.id, ownerName: 'bob', revision: 3, ready: false,
    })
    expect(h.get('task-2').ready).toBe(true)
    const second = h.act('claim', alice, 'task-2')
    expect(second.task).toMatchObject({
      status: 'in_progress', ownerId: alice.id, ownerName: 'alice', revision: 2, ready: false,
    })
    rejected(h.reject('claim', lead, 'task-2'), 'already-claimed')
  })

  it('records optional display names once and does not let later actor names edit owner metadata', () => {
    const h = host()
    h.create(lead)
    const claimed = h.act('claim', { id: alice.id, name: 'alice' }, 'task-1')
    expect(claimed.task).toMatchObject({ ownerId: alice.id, ownerName: 'alice' })
    const renamed = { ...alice, name: 'Alicia' }
    const edited = h.act('edit', renamed, 'task-1', { title: 'renamed task' })
    expect(edited.task).toMatchObject({ title: 'renamed task', ownerId: alice.id, ownerName: 'alice' })
    const byLead = h.act('edit', lead, 'task-1', { details: 'lead edit' })
    expect(byLead.task).toMatchObject({ ownerId: alice.id, ownerName: 'alice' })
    const released = h.act('release', renamed, 'task-1')
    expect(released.task.status).toBe('pending')
    expect('ownerId' in released.task).toBe(false)
    expect('ownerName' in released.task).toBe(false)
    const claimedByNameless = h.act('claim', nameless, 'task-1')
    expect(claimedByNameless.task.ownerId).toBe(nameless.id)
    expect('ownerName' in claimedByNameless.task).toBe(false)
    const reassigned = h.act('reassign', lead, 'task-1', { assignee: { id: bob.id, name: 'bob' } })
    expect(reassigned.task).toMatchObject({ ownerId: bob.id, ownerName: 'bob', status: 'in_progress' })
    const unnamedReassign = h.act('reassign', lead, 'task-1', { assignee: { id: 'agent-new' } })
    expect(unnamedReassign.task.ownerId).toBe('agent-new')
    expect('ownerName' in unnamedReassign.task).toBe(false)
    for (const extra of [{ ownerId: 'agent-mallory' }, { ownerName: 'mallory' }]) {
      rejected(h.reject('claim', alice, 'task-1', extra), 'invalid-command')
      rejected(h.reject('edit', bob, 'task-1', { title: 'x', ...extra }), 'invalid-command')
    }
  })

  it('enforces owner-or-lead authority and legal status transitions', () => {
    const h = host()
    h.create(alice, { title: 'one' })
    h.create(alice, { title: 'two' })
    // Unowned pending tasks can only be mutated by the lead.
    for (const [type, extra] of [
      ['edit', { title: 'x' }], ['setDependencies', { blockedBy: [] }],
      ['release', {}], ['complete', {}], ['reopen', {}], ['delete', {}],
    ]) {
      rejected(h.reject(type, alice, 'task-1', extra), 'unauthorized')
    }
    h.act('edit', lead, 'task-1', { title: 'lead edited pending' })
    rejected(h.reject('release', lead, 'task-1'), 'invalid-transition')
    rejected(h.reject('complete', lead, 'task-1'), 'invalid-transition')
    rejected(h.reject('reopen', lead, 'task-1'), 'invalid-transition')

    h.act('claim', alice, 'task-1')
    for (const [type, extra] of [
      ['edit', { title: 'x' }], ['setDependencies', { blockedBy: [] }],
      ['release', {}], ['complete', {}], ['delete', {}],
    ]) {
      rejected(h.reject(type, bob, 'task-1', extra), 'unauthorized')
    }
    rejected(h.reject('edit', bob, 'task-1', { title: 'x', actor: { ...bob, lead: false } }), 'unauthorized')
    // Reassign is lead-only even for the owner and for pending tasks.
    rejected(h.reject('reassign', alice, 'task-1', { assignee: bob }), 'lead-required')
    rejected(h.reject('reassign', bob, 'task-2', { assignee: bob }), 'lead-required')

    const released = h.act('release', alice, 'task-1')
    expect(released.task).toMatchObject({ status: 'pending', revision: 4 })
    rejected(h.reject('reopen', alice, 'task-1'), 'unauthorized')
    h.act('claim', alice, 'task-1')
    const done = h.act('complete', alice, 'task-1')
    expect(done.task).toMatchObject({ status: 'completed', ownerId: alice.id, revision: 6 })
    rejected(h.reject('claim', alice, 'task-1'), 'invalid-transition')
    rejected(h.reject('release', alice, 'task-1'), 'invalid-transition')
    rejected(h.reject('complete', alice, 'task-1'), 'invalid-transition')
    rejected(h.reject('edit', bob, 'task-1', { title: 'x' }), 'unauthorized')
    const reopened = h.act('reopen', alice, 'task-1')
    expect(reopened.task).toMatchObject({ status: 'pending', revision: 7 })
    expect('ownerId' in reopened.task).toBe(false)
    rejected(h.reject('reopen', alice, 'task-1'), 'unauthorized')
    const leadDone = h.act('reassign', lead, 'task-1', { assignee: lead })
    expect(leadDone.task).toMatchObject({ status: 'in_progress', ownerId: lead.id, ownerName: 'lead' })
    const leadCompleted = h.act('complete', lead, 'task-1')
    expect(leadCompleted.task.status).toBe('completed')
    const leadReopened = h.act('reopen', lead, 'task-1')
    expect(leadReopened.task).toMatchObject({ status: 'pending', revision: 10 })
    expect('ownerId' in leadReopened.task).toBe(false)
  })

  it('lets only the lead reassign to a host-resolved ready target identity', () => {
    const h = host()
    h.create(alice, { title: 'ready' })
    h.create(alice, { title: 'blocked', blockedBy: ['task-1'] })
    rejected(h.reject('reassign', alice, 'task-1', { assignee: bob }), 'lead-required')
    rejected(h.reject('reassign', bob, 'task-1', { assignee: bob }), 'lead-required')
    rejected(h.reject('reassign', lead, 'task-2', { assignee: bob }), 'not-ready')
    rejected(h.reject('reassign', lead, 'task-1', { assignee: 'agent-bob' }), 'invalid-assignee')
    rejected(h.reject('reassign', lead, 'task-1', { assignee: { id: '  agent-bob' } }), 'invalid-assignee')
    rejected(h.reject('reassign', lead, 'task-1', { assignee: { id: 'agent-bob', lead: 'yes' } }), 'invalid-assignee')
    // The host resolves a reachable continuable member and passes its identity object.
    const reachable = { id: 'agent-reviewer', name: 'reviewer/checker' }
    const result = h.act('reassign', lead, 'task-1', { assignee: reachable })
    expect(result.task).toMatchObject({
      status: 'in_progress', ownerId: 'agent-reviewer', ownerName: 'reviewer/checker', revision: 2,
    })
    expect(result.event.command.assignee).toEqual(reachable)
    const completed = h.act('complete', reachable, 'task-1')
    expect(completed.task.status).toBe('completed')
    rejected(h.reject('reassign', lead, 'task-1', { assignee: lead }), 'invalid-transition')
    // A ready pending task can be assigned directly to the lead or another member.
    const selfAssigned = h.act('reassign', lead, 'task-2', { assignee: lead })
    expect(selfAssigned.task).toMatchObject({
      status: 'in_progress', ownerId: lead.id, ownerName: 'lead', revision: 2,
    })
  })
})

describe('edits, dependencies, and derived readiness', () => {
  it('edits trimmed title, optional details including clear-to-null, and normalized scopes', () => {
    const h = host()
    h.create(alice, {
      title: '  Original  ', details: '  Details  ', writeScopes: ['./src\\api\\', 'src/api'],
    })
    const renamed = h.act('edit', lead, 'task-1', { title: '  New title  ' })
    expect(renamed.task).toMatchObject({
      title: 'New title', details: 'Details', writeScopes: ['src/api'], revision: 2,
    })
    const editedDetails = h.act('edit', lead, 'task-1', { details: '  More detail  ' })
    expect(editedDetails.task).toMatchObject({ title: 'New title', details: 'More detail' })
    const cleared = h.act('edit', lead, 'task-1', { details: null, writeScopes: [] })
    expect(cleared.task.title).toBe('New title')
    expect('details' in cleared.task).toBe(false)
    expect(cleared.task.writeScopes).toEqual([])
    const rescoped = h.act('edit', lead, 'task-1', { writeScopes: ['docs\\guide\\', 'docs\\guide'] })
    expect(rescoped.task.writeScopes).toEqual(['docs/guide'])
    expect(rescoped.task.revision).toBe(5)
    rejected(h.reject('edit', lead, 'task-1', {}), 'invalid-command')
    rejected(h.reject('edit', lead, 'task-1', { title: '   ' }), 'invalid-title')
    rejected(h.reject('edit', lead, 'task-1', { details: '   ' }), 'invalid-details')
    rejected(h.reject('edit', lead, 'task-1', { writeScopes: ['../outside'] }), 'invalid-write-scope')
    rejected(h.reject('edit', lead, 'task-1', { ownerId: bob.id, title: 'x' }), 'invalid-command')
    h.reopen()
  })

  it('rejects missing, deleted, duplicate, self, and cyclic dependencies without changing state', () => {
    const h = host()
    h.create(alice, { title: 'one' })
    h.create(alice, { title: 'two' })
    h.create(alice, { title: 'three' })
    h.act('setDependencies', lead, 'task-1', { blockedBy: ['task-2'] })
    expect(h.get('task-1').blockedBy).toEqual(['task-2'])
    h.act('setDependencies', lead, 'task-2', { blockedBy: ['task-3'] })
    expect(h.get('task-2').blockedBy).toEqual(['task-3'])
    const before = h.state
    rejected(h.reject('setDependencies', lead, 'task-2', { blockedBy: ['task-1'] }), 'dependency-cycle')
    rejected(h.reject('setDependencies', lead, 'task-2', { blockedBy: ['task-2'] }), 'self-dependency')
    rejected(h.reject('setDependencies', lead, 'task-2', { blockedBy: ['task-99'] }), 'missing-dependency')
    rejected(h.reject('setDependencies', lead, 'task-2', { blockedBy: ['task-1', 'task-1'] }), 'duplicate-dependency')
    rejected(h.reject('setDependencies', lead, 'task-2', { blockedBy: ['task-1', 'task-99'] }), 'missing-dependency')
    expect(h.state).toBe(before)
    rejected(h.reject('setDependencies', lead, 'task-3', { blockedBy: ['task-1'] }), 'dependency-cycle')
    expect(h.list().map(task => [task.id, task.ready])).toEqual([
      ['task-1', false], ['task-2', false], ['task-3', true],
    ])
    // Create validates its initial blockers too.
    rejected(h.send({
      type: 'create', actor: lead, expectedRevision: h.state.revision, title: 'bad', blockedBy: ['task-99'],
    }), 'missing-dependency')
    rejected(h.send({
      type: 'create', actor: lead, expectedRevision: h.state.revision, title: 'bad', blockedBy: ['task-1', 'task-1'],
    }), 'duplicate-dependency')
    // Clearing blockers makes a pending task ready without changing its revision.
    const revision = h.get('task-1').revision
    h.act('setDependencies', lead, 'task-1', { blockedBy: [] })
    expect(h.get('task-1').ready).toBe(true)
    expect(h.get('task-1').revision).toBe(revision + 1)
    // Completing blockers updates derived readiness without touching pending dependents.
    h.act('claim', alice, 'task-1')
    h.act('complete', alice, 'task-1')
    expect(h.get('task-1').status).toBe('completed')
    expect(h.get('task-2').ready).toBe(false)
    h.act('claim', alice, 'task-3')
    h.act('complete', alice, 'task-3')
    expect(h.get('task-2').ready).toBe(true)
  })

  it('never treats a deleted dependency as satisfied and refuses deleting a blocker with dependents', () => {
    const h = host()
    h.create(lead, { title: 'blocker' })
    h.create(lead, { title: 'dependent', blockedBy: ['task-1'] })
    rejected(h.reject('delete', lead, 'task-1'), 'has-dependents')
    rejected(h.reject('claim', alice, 'task-2'), 'not-ready')
    const blocked = h.state
    expect(h.get('task-2').ready).toBe(false)
    h.act('delete', lead, 'task-2')
    h.act('delete', lead, 'task-1')
    expect(h.state).not.toBe(blocked)
    expect(h.get('task-1')).toMatchObject({ status: 'deleted', ready: false })
    expect(h.get('task-2')).toMatchObject({ status: 'deleted', ready: false })
    rejected(h.send({
      type: 'create', actor: lead, expectedRevision: h.state.revision,
      title: 'late dependent', blockedBy: ['task-1'],
    }), 'deleted-dependency')
    h.create(lead, { title: 'fresh' })
    rejected(h.reject('setDependencies', lead, 'task-3', { blockedBy: ['task-1'] }), 'deleted-dependency')
    expect(h.get('task-3').ready).toBe(true)
    h.reopen()
  })

  it('prevents completing a dependent after its blocker reopens, while preserving explicit ownership', () => {
    const h = host()
    h.create(alice, { title: 'blocker' })
    h.create(bob, { title: 'dependent', blockedBy: ['task-1'] })
    h.act('claim', alice, 'task-1')
    h.act('complete', alice, 'task-1')
    expect(h.get('task-2').ready).toBe(true)
    h.act('claim', bob, 'task-2')
    const reopenedBlocker = h.act('reopen', lead, 'task-1')
    expect(reopenedBlocker.task).toMatchObject({ status: 'pending', revision: 4 })
    expect('ownerId' in reopenedBlocker.task).toBe(false)
    // Reopening does not release the dependent's owner.
    expect(h.get('task-2')).toMatchObject({ status: 'in_progress', ownerId: bob.id, ownerName: 'bob' })
    expect(h.get('task-2').ready).toBe(false)
    rejected(h.reject('complete', bob, 'task-2'), 'not-ready')
    const released = h.act('release', bob, 'task-2')
    expect(released.task).toMatchObject({ status: 'pending', revision: 3 })
    rejected(h.reject('claim', bob, 'task-2'), 'not-ready')
    rejected(h.reject('reassign', lead, 'task-2', { assignee: bob }), 'not-ready')
    // Re-completing the blocker restores readiness. No automatic owner release occurred.
    h.act('claim', alice, 'task-1')
    h.act('complete', alice, 'task-1')
    expect(h.get('task-2').ready).toBe(true)
    h.act('claim', bob, 'task-2')
    const done = h.act('complete', bob, 'task-2')
    expect(done.task).toMatchObject({ status: 'completed', ownerId: bob.id, ownerName: 'bob' })
    h.reopen()
  })
})

describe('advisory write-scope overlap warnings', () => {
  it('warns in both directions for containment and exact matches without blocking or granting ownership', () => {
    const h = host()
    h.create(alice, { title: 'broad', writeScopes: ['src'] })
    h.create(bob, { title: 'nested', writeScopes: ['./src\\api\\', 'src/api'] })
    h.create(lead, { title: 'unrelated', writeScopes: ['docs', 'srcx', 'SRC/api'] })
    const first = h.act('claim', alice, 'task-1')
    expect(first.task.writeScopeWarnings).toEqual([])
    expect(h.get('task-2').writeScopeWarnings).toEqual(['write scopes overlap with task-1'])
    expect(h.get('task-3').writeScopeWarnings).toEqual([])
    // Overlap is advisory: Bob still claims successfully and gets his own warning.
    const second = h.act('claim', bob, 'task-2')
    expect(second.task.writeScopeWarnings).toEqual(['write scopes overlap with task-1'])
    expect(h.get('task-1').writeScopeWarnings).toEqual(['write scopes overlap with task-2'])
    expect(h.get('task-3').writeScopeWarnings).toEqual([])
    // Duplicate normalized scopes do not duplicate warnings; direction also works with narrow running work.
    h.create(alice, { title: 'narrow', writeScopes: ['pkg/lib/index.ts'] })
    h.create(bob, { title: 'wide', writeScopes: ['pkg'] })
    h.act('claim', alice, 'task-4')
    expect(h.get('task-5').writeScopeWarnings).toEqual(['write scopes overlap with task-4'])
    h.act('claim', bob, 'task-5')
    expect(h.get('task-5').writeScopeWarnings).toEqual(['write scopes overlap with task-4'])
    expect(h.get('task-4').writeScopeWarnings).toEqual(['write scopes overlap with task-5'])
    // Claiming a task never grants ownerId of another task or mutates its ownership.
    expect(h.get('task-1')).toMatchObject({ ownerId: alice.id })
    expect(h.get('task-2')).toMatchObject({ ownerId: bob.id })
  })

  it('reports no warnings for terminal tasks or pending/pending overlaps, and updates when scopes change', () => {
    const h = host()
    h.create(alice, { title: 'one', writeScopes: ['src'] })
    h.create(bob, { title: 'two', writeScopes: ['src/a.ts'] })
    expect(h.get('task-1').writeScopeWarnings).toEqual([])
    expect(h.get('task-2').writeScopeWarnings).toEqual([])
    h.act('claim', alice, 'task-1')
    expect(h.get('task-2').writeScopeWarnings).toEqual(['write scopes overlap with task-1'])
    const completed = h.act('complete', alice, 'task-1')
    expect(completed.task.writeScopeWarnings).toEqual([])
    expect(h.get('task-2').writeScopeWarnings).toEqual([])
    // A completed task reports no warnings even when another task is in progress.
    h.act('claim', bob, 'task-2')
    expect(h.get('task-1').writeScopeWarnings).toEqual([])
    const reopened = h.act('reopen', alice, 'task-1')
    expect(reopened.task.status).toBe('pending')
    expect(h.get('task-2').writeScopeWarnings).toEqual([])
    // Pending task overlapping an in-progress task warns; editing scopes removes it.
    h.create(lead, { title: 'three', writeScopes: ['src/a.ts'] })
    expect(h.get('task-3').writeScopeWarnings).toEqual(['write scopes overlap with task-2'])
    const edited = h.act('edit', lead, 'task-3', { writeScopes: ['tests'] })
    expect(edited.task.writeScopeWarnings).toEqual([])
    expect(h.get('task-2').writeScopeWarnings).toEqual([])
    // Broadening scopes creates a warning for the pending task; deleting an in-progress task removes it.
    h.act('edit', lead, 'task-3', { writeScopes: ['src'] })
    expect(h.get('task-3').writeScopeWarnings).toEqual(['write scopes overlap with task-2'])
    expect(h.get('task-2').writeScopeWarnings).toEqual([])
    const deleted = h.act('delete', bob, 'task-2')
    expect(deleted.task.writeScopeWarnings).toEqual([])
    expect(h.get('task-3').writeScopeWarnings).toEqual([])
    h.act('edit', lead, 'task-3', { title: 'terminal warning check' })
    const listed = h.list().find(task => task.id === 'task-3')
    expect(listed.writeScopeWarnings).toEqual([])
    h.reopen()
  })
})

describe('compare-and-set and replay integrity', () => {
  it('rejects stale board and task revisions without changing state or emitting events', () => {
    const h = host()
    h.create(alice, { title: 'one' })
    h.create(alice, { title: 'two' })
    const before = h.state
    rejected(h.send({
      type: 'edit', actor: lead, taskId: 'task-1', expectedRevision: 0,
      expectedTaskRevision: 1, title: 'stale board',
    }), 'stale-revision')
    rejected(h.send({
      type: 'create', actor: alice, expectedRevision: -1, title: 'bad revision',
    }), 'invalid-command')
    rejected(h.send({
      type: 'edit', actor: lead, taskId: 'task-1', expectedRevision: h.state.revision,
      expectedTaskRevision: 0, title: 'bad revision',
    }), 'invalid-command')
    expect(h.state).toBe(before)
    expect(h.events).toHaveLength(2)
    const edited = h.act('edit', lead, 'task-1', { title: 'fresh' })
    expect(edited.task.revision).toBe(2)
    expect(h.get('task-2').revision).toBe(1)
    expect(h.state.revision).toBe(3)
    // A command built from the task's earlier revision is now stale.
    rejected(h.send({
      type: 'edit', actor: lead, taskId: 'task-1', expectedRevision: h.state.revision,
      expectedTaskRevision: 1, title: 'still stale',
    }), 'stale-task-revision')
    expect(h.state).toBe(edited.state)
    // A command built from the old board revision is now stale even for an untouched task.
    rejected(h.send({
      type: 'edit', actor: lead, taskId: 'task-2', expectedRevision: 2, expectedTaskRevision: 1, title: 'late',
    }), 'stale-revision')
    rejected(h.send({
      type: 'edit', actor: lead, taskId: 'missing-task', expectedRevision: h.state.revision,
      expectedTaskRevision: 1, title: 'x',
    }), 'task-not-found')
    expect(h.state).toBe(edited.state)
  })

  it('roundtrips JSON history, tolerates exact duplicate events, and leaves snapshots detached', () => {
    const h = host({ maxTasks: 5 })
    h.create(alice, { title: 'one', writeScopes: ['src\\a.ts'] })
    h.create(bob, { title: 'two', blockedBy: ['task-1'] })
    h.create(lead, { title: 'three', writeScopes: ['src/a.ts', 'docs'] })
    h.act('claim', alice, 'task-1')
    h.act('complete', alice, 'task-1')
    h.act('claim', bob, 'task-2')
    h.act('edit', bob, 'task-2', { details: 'checked', writeScopes: [] })
    h.act('release', bob, 'task-2')
    h.act('reassign', lead, 'task-2', { assignee: { id: 'agent-carol', name: 'carol' } })
    h.act('setDependencies', lead, 'task-3', { blockedBy: ['task-2'] })
    h.act('delete', lead, 'task-3')
    h.act('reopen', lead, 'task-1')
    const expected = h.state
    const [first, second] = h.events
    const serialized = JSON.parse(JSON.stringify(h.events))
    expect(replayTeamBoard(serialized, { maxTasks: 5 })).toEqual(expected)
    expect(replayTeamBoard([first, structuredClone(first), second, ...serialized, structuredClone(serialized.at(-1))], { maxTasks: 5 }))
      .toEqual(expected)
    expect(Object.isFrozen(replayTeamBoard(serialized, { maxTasks: 5 }))).toBe(true)
    expect(JSON.parse(JSON.stringify(expected))).toEqual(expected)
    h.reopen()
    expect(h.state).toEqual(expected)
    // Replay with a smaller task limit rejects history that exceeded it.
    expect(() => replayTeamBoard(serialized.slice(0, 4), { maxTasks: 2 })).toThrow(TypeError)
  })

  it('rejects gaps, conflicts, malformed events, invalid commands, and inconsistent history', () => {
    const h = host()
    h.create(alice, { title: 'one' })
    h.create(bob, { title: 'two' })
    h.act('claim', alice, 'task-1')
    const [first, second, third] = h.events
    expect(() => replayTeamBoard([second])).toThrow(TypeError)
    expect(() => replayTeamBoard([first, third])).toThrow(TypeError)
    expect(() => replayTeamBoard([second, first])).toThrow(TypeError)
    expect(() => replayTeamBoard([first, second, third, third])).not.toThrow()
    expect(() => replayTeamBoard([first, { ...second, revision: 3 }])).toThrow(TypeError)
    expect(() => replayTeamBoard([first, { ...second, version: 2 }])).toThrow(TypeError)
    expect(() => replayTeamBoard([first, { ...second, extra: true }])).toThrow(TypeError)
    expect(() => replayTeamBoard([first, { ...second, command: { ...second.command, extra: true } }])).toThrow(TypeError)
    expect(() => replayTeamBoard([
      first, { ...second, command: { ...second.command, title: 'tampered' } }, second,
    ])).toThrow(TypeError)
    expect(() => replayTeamBoard([{ ...first, revision: 0 }])).toThrow(TypeError)
    expect(() => replayTeamBoard([{ ...first, revision: '1' }])).toThrow(TypeError)
    expect(() => replayTeamBoard([{ ...first, command: null }])).toThrow(TypeError)
    expect(() => replayTeamBoard([
      first, second, third,
      { version: 1, revision: 4, command: {
        type: 'reassign', actor: bob, taskId: 'task-1', expectedRevision: 3,
        expectedTaskRevision: 2, assignee: lead,
      } },
    ])).toThrow(TypeError)
    // An edit applied by a non-owner is valid syntax but inconsistent with the board's owner.
    expect(() => replayTeamBoard([
      first, second, third,
      { version: 1, revision: 4, command: {
        type: 'edit', actor: bob, taskId: 'task-1', expectedRevision: 3,
        expectedTaskRevision: 2, title: 'forged owner edit',
      } },
    ])).toThrow(TypeError)
    expect(() => replayTeamBoard([...h.events, { ...third, command: second.command }])).toThrow(TypeError)
    // Non-list and sparse/accessor journals are rejected before use.
    const sparse = new Array(1)
    const getterEvent = {}
    Object.defineProperty(getterEvent, 'version', { enumerable: true, get() { throw new Error('must not run') } })
    expect(() => replayTeamBoard(getterEvent)).toThrow(TypeError)
    expect(() => replayTeamBoard(sparse)).toThrow(TypeError)
  })

  it('does not invoke getters, mutate inputs, or accept forged/non-projection state', () => {
    const h = host()
    h.create(alice, { title: 'safe' })
    const input = {
      type: 'create', actor: alice, expectedRevision: h.state.revision, title: 'next',
      blockedBy: [], writeScopes: [],
    }
    const before = h.state
    const result = h.commit(input)
    expect(result.task.id).toBe('task-2')
    input.title = 'changed'
    input.blockedBy.push('task-1')
    expect(h.get('task-2').title).toBe('next')
    expect(h.get('task-2').blockedBy).toEqual([])
    expect(h.state).not.toBe(before)

    const dangerous = { type: 'create', actor: alice, expectedRevision: h.state.revision, title: 'x' }
    Object.defineProperty(dangerous, 'title', { enumerable: true, get() { throw new Error('getter ran') } })
    rejected(h.send(dangerous), 'invalid-command')
    const dangerousList = []
    Object.defineProperty(dangerousList, '0', { enumerable: true, get() { throw new Error('getter ran') } })
    dangerousList.length = 1
    rejected(h.send({
      type: 'create', actor: alice, expectedRevision: h.state.revision, title: 'x', blockedBy: dangerousList,
    }), 'invalid-dependency')
    rejected(h.send(null), 'invalid-command')
    rejected(h.send({}), 'invalid-command')
    rejected(h.send({ ...input, type: 'unknown' }), 'invalid-command')
    expect(h.state.revision).toBe(2)

    const plain = JSON.parse(JSON.stringify(h.state))
    expect(() => transitionTeamBoard(plain, {
      type: 'create', actor: alice, expectedRevision: 2, title: 'forged state',
    })).toThrow(TypeError)
    expect(() => getTeamBoardTask(plain, 'task-1')).toThrow(TypeError)
    expect(() => listTeamBoardTasks(plain)).toThrow(TypeError)
    expect(() => getTeamBoardTask(null, 'task-1')).toThrow(TypeError)
  })
})

describe('input validation', () => {
  it('rejects malformed actors, command fields, titles, details, dependencies, and scopes with typed codes', () => {
    const h = host()
    h.create(lead)
    const revision = h.state.revision
    const invalidActor = [
      null, 'agent-alice', [], {},
      { id: '' }, { id: '  ' }, { id: ' alice' }, { id: 'alice ' }, { id: 'a\u0000b' },
      { id: 'a\uD800' }, { id: 3 }, { id: alice.id, name: ' ' }, { id: alice.id, name: ' alice' },
      { id: alice.id, lead: 'yes' }, { id: alice.id, ownerId: 'x' },
    ]
    for (const actor of invalidActor) {
      rejected(h.send({ type: 'create', actor, expectedRevision: revision, title: 'x' }), 'invalid-actor')
    }
    rejected(h.send({ type: 'create', actor: undefined, expectedRevision: revision, title: 'x' }), 'invalid-command')
    for (const [patch, code] of [
      [{ id: 'task-1' }, 'invalid-command'], [{ extra: true }, 'invalid-command'],
      [{ expectedRevision: -1 }, 'invalid-command'], [{ expectedRevision: 1.5 }, 'invalid-command'],
      [{ expectedRevision: '1' }, 'invalid-command'],
      [{ title: '   ' }, 'invalid-title'], [{ title: 'x'.repeat(201) }, 'invalid-title'],
      [{ title: 'a\uD800' }, 'invalid-title'], [{ title: null }, 'invalid-title'],
      [{ details: '   ' }, 'invalid-details'],
      [{ details: 'x'.repeat(TEAM_BOARD_DETAILS_MAX_LENGTH + 1) }, 'invalid-details'],
      [{ details: null }, 'invalid-details'],
      [{ blockedBy: 'task-1' }, 'invalid-dependency'], [{ blockedBy: ['  task-1'] }, 'invalid-dependency'],
      [{ blockedBy: [1] }, 'invalid-dependency'], [{ blockedBy: {} }, 'invalid-dependency'],
      [{ writeScopes: 'src' }, 'invalid-write-scope'], [{ writeScopes: [''] }, 'invalid-write-scope'],
      [{ writeScopes: ['/etc/passwd'] }, 'invalid-write-scope'],
      [{ writeScopes: ['C:/src'] }, 'invalid-write-scope'], [{ writeScopes: ['C:\\src'] }, 'invalid-write-scope'],
      [{ writeScopes: ['\\\\server\\share'] }, 'invalid-write-scope'],
      [{ writeScopes: ['../outside'] }, 'invalid-write-scope'],
      [{ writeScopes: ['src/../outside'] }, 'invalid-write-scope'],
      [{ writeScopes: ['src/./a'] }, 'invalid-write-scope'],
      [{ writeScopes: ['.'] }, 'invalid-write-scope'], [{ writeScopes: ['..'] }, 'invalid-write-scope'],
      [{ writeScopes: ['src//a'] }, 'invalid-write-scope'], [{ writeScopes: ['./'] }, 'invalid-write-scope'],
      [{ writeScopes: ['src\nfile'] }, 'invalid-write-scope'],
      [{ writeScopes: ['a\uD800'] }, 'invalid-write-scope'], [{ writeScopes: [1] }, 'invalid-write-scope'],
      [{ writeScopes: {} }, 'invalid-write-scope'],
    ]) {
      const result = h.send({
        type: 'create', actor: alice, expectedRevision: revision, title: 'valid title',
        ...patch,
      })
      rejected(result, code)
    }
    // Exact boundary lengths are accepted and trimmed.
    const max = h.create(alice, {
      title: ` ${'t'.repeat(TEAM_BOARD_TITLE_MAX_LENGTH)} `,
      details: ` ${'d'.repeat(TEAM_BOARD_DETAILS_MAX_LENGTH)} `,
      writeScopes: ['src\\api\\', './src/api', '././docs\\guide\\'],
    })
    expect(max.task.title).toHaveLength(200)
    expect(max.task.details).toHaveLength(16_384)
    expect(max.task.writeScopes).toEqual(['src/api', 'docs/guide'])
    // Malformed task command fields.
    const current = h.state
    for (const command of [
      { type: 'claim', actor: alice, taskId: 'task-1', expectedRevision: current.revision, expectedTaskRevision: 1, extra: true },
      { type: 'claim', actor: alice, taskId: '', expectedRevision: current.revision, expectedTaskRevision: 1 },
      { type: 'claim', actor: alice, taskId: ' task-1', expectedRevision: current.revision, expectedTaskRevision: 1 },
      { type: 'claim', actor: alice, taskId: 'task-1', expectedRevision: current.revision, expectedTaskRevision: 0 },
      { type: 'claim', actor: alice, taskId: 'task-1', expectedRevision: current.revision, expectedTaskRevision: 1.5 },
      { type: 'claim', actor: alice, taskId: 'task-1', expectedRevision: current.revision, expectedTaskRevision: 1, ownerId: 'x' },
      { type: 'edit', actor: alice, taskId: 'task-1', expectedRevision: current.revision, expectedTaskRevision: 1 },
      { type: 'setDependencies', actor: lead, taskId: 'task-1', expectedRevision: current.revision, expectedTaskRevision: 1 },
      { type: 'setDependencies', actor: lead, taskId: 'task-1', expectedRevision: current.revision, expectedTaskRevision: 1, blockedBy: null },
      { type: 'reassign', actor: lead, taskId: 'task-1', expectedRevision: current.revision, expectedTaskRevision: 1, assignee: 'agent-alice' },
    ]) rejected(h.send(command), command.type === 'setDependencies' && Object.hasOwn(command, 'blockedBy') ? 'invalid-dependency' : command.type === 'reassign' ? 'invalid-assignee' : 'invalid-command')
    expect(h.state).toBe(current)
  })
})
