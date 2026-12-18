import { describe, expect, it } from 'vitest'
import {
  applyTodoChanges,
  countTodos,
  createSessionTodos,
  reconcileTodoList,
} from '../src/index.ts'

function memoryStore() {
  const sessions = new Map()
  return {
    async load(sessionId, operationId) {
      const session = sessions.get(sessionId)
      return structuredClone({
        snapshot: session?.snapshot,
        receipt: operationId === undefined ? undefined : session?.receipts.get(operationId),
      })
    },
    async commit({ expectedRevision, snapshot, receipt }) {
      const session = sessions.get(snapshot.sessionId)
      if ((session?.snapshot.revision ?? 0) !== expectedRevision) return false
      const receipts = new Map(session?.receipts)
      receipts.set(receipt.request.operationId, structuredClone(receipt))
      sessions.set(snapshot.sessionId, { snapshot: structuredClone(snapshot), receipts })
      return true
    },
  }
}

const add = (id, content, status) => ({ type: 'add', id, content, status })
const request = (operationId, expectedRevision, ...changes) => ({
  operationId,
  expectedRevision,
  changes,
})

describe('session todos', () => {
  it('edits stable IDs in place, removes a cancelled item, and appends new work', async () => {
    const todos = createSessionTodos(memoryStore())
    await todos.update(
      'session',
      request(
        'plan',
        0,
        add('read', 'Read the guide'),
        add('cancel', 'Prototype a second approach'),
        add('write', 'Write the migration'),
      ),
    )
    const result = await todos.update(
      'session',
      request(
        'progress',
        1,
        { type: 'edit', id: 'write', content: 'Write the schema migration', status: 'in_progress' },
        { type: 'remove', id: 'cancel' },
        { type: 'edit', id: 'read', status: 'completed' },
        add('test', 'Run the migration tests'),
      ),
    )
    expect(result).toEqual({
      status: 'applied',
      committedRevision: 2,
      snapshot: {
        sessionId: 'session',
        revision: 2,
        items: [
          { id: 'read', content: 'Read the guide', status: 'completed' },
          { id: 'write', content: 'Write the schema migration', status: 'in_progress' },
          { id: 'test', content: 'Run the migration tests', status: 'pending' },
        ],
      },
    })
    expect(await todos.read('session')).toEqual(result.snapshot)
  })

  it('distinguishes a fresh and a cleared list and scopes item and operation IDs per session', async () => {
    const todos = createSessionTodos(memoryStore())
    expect(await todos.read('a')).toEqual({ sessionId: 'a', revision: 0, items: [] })
    expect(await todos.read('b')).toEqual({ sessionId: 'b', revision: 0, items: [] })
    await todos.update('a', request('plan', 0, add('step', 'Work on A')))
    await todos.update('b', request('plan', 0, add('step', 'Work on B')))
    const cleared = await todos.update('a', request('clear', 1, { type: 'clear' }))
    expect(cleared.snapshot).toEqual({ sessionId: 'a', revision: 2, items: [] })
    expect(await todos.read('b')).toEqual({
      sessionId: 'b',
      revision: 1,
      items: [{ id: 'step', content: 'Work on B', status: 'pending' }],
    })
    expect(await todos.read('a')).toEqual(cleared.snapshot)
  })

  it('replays a durable receipt after a lost acknowledgement and later edits', async () => {
    const store = memoryStore()
    const unreliable = createSessionTodos({
      load: store.load,
      async commit(write) {
        await store.commit(write)
        throw new Error('connection lost after commit')
      },
    })
    const first = request('plan', 0, add('build', '  Build  '))
    await expect(unreliable.update('session', first)).rejects.toThrow('connection lost')
    const restarted = createSessionTodos(store)
    await restarted.update('session', request('done', 1, { type: 'edit', id: 'build', status: 'completed' }))
    const replay = await restarted.update('session', request('plan', 0, add('build', 'Build', 'pending')))
    expect(replay).toEqual({
      status: 'replayed',
      committedRevision: 1,
      snapshot: {
        sessionId: 'session',
        revision: 2,
        items: [{ id: 'build', content: 'Build', status: 'completed' }],
      },
    })
    expect(await restarted.update('session', request('plan', 2, { type: 'clear' }))).toEqual({
      status: 'operation-id-reused',
      snapshot: replay.snapshot,
    })
  })

  it('returns a conflict for a stale request with no matching receipt', async () => {
    const todos = createSessionTodos(memoryStore())
    await todos.update('session', request('winner', 0, add('winner', 'Keep the newer plan')))
    const latest = await todos.read('session')
    expect(await todos.update('session', request('stale', 0, { type: 'clear' }))).toEqual({
      status: 'conflict',
      snapshot: latest,
    })
    expect(await todos.read('session')).toEqual(latest)
  })

  it('handles duplicate and competing concurrent updates with a single revision advance', async () => {
    const store = memoryStore()
    const first = createSessionTodos(store)
    const second = createSessionTodos(store)
    const initial = request('first', 0, add('winner', 'Plan once'))
    const results = await Promise.all([
      first.update('session', initial),
      second.update('session', initial),
      second.update('session', request('competing', 0, { type: 'clear' })),
    ])
    expect(results.map((result) => result.status).sort()).toEqual(['applied', 'conflict', 'replayed'])
    const stored = await first.read('session')
    expect(stored.revision).toBe(1)
    expect(stored.items.map((item) => item.id)).toEqual(['winner'])
    expect(results.every((result) => result.snapshot.revision === 1)).toBe(true)
  })

  it('rejects a success acknowledgement with a missing receipt', async () => {
    const store = memoryStore()
    const todos = createSessionTodos({
      async load(sessionId) {
        return store.load(sessionId)
      },
      commit: store.commit,
    })
    await expect(todos.update('session', request('plan', 0, add('step', 'Plan')))).rejects.toThrow(
      'without its matching receipt',
    )
  })

  it('rejects receipts for another operation or session, and receipts ahead of the snapshot', async () => {
    const todoRequest = request('plan', 0, add('step', 'Plan'))
    const snapshot = { sessionId: 'session', revision: 1, items: [] }
    const cases = [
      [
        { sessionId: 'session', request: { ...todoRequest, operationId: 'old' } },
        /another session or operation/,
      ],
      [{ sessionId: 'other', request: todoRequest }, /another session or operation/],
      [{ sessionId: 'session', request: { ...todoRequest, expectedRevision: 1 } }, /ahead of the snapshot/],
    ]
    for (const [receipt, error] of cases) {
      const todos = createSessionTodos({
        async load() {
          return { snapshot, receipt }
        },
      })
      await expect(todos.update('session', todoRequest)).rejects.toThrow(error)
    }
  })

  it('validates an entire batch before making any writes', async () => {
    const todos = createSessionTodos(memoryStore())
    const start = await todos.update('session', request('plan', 0, add('step', 'Plan')))
    const invalidBatches = [
      [add('new', 'Add a step'), { type: 'edit', id: 'missing', status: 'completed' }],
      [add('step', 'Duplicate ID')],
      [add('blank', '  ')],
      [add('bad-status', 'Bad status', 'done')],
      [{ type: 'edit', id: 'step', replacementId: 'other', status: 'completed' }],
      [{ type: 'edit', id: 'step' }],
      [],
    ]
    for (const changes of invalidBatches) {
      await expect(todos.update('session', request('retryable', 1, ...changes))).rejects.toThrow(TypeError)
      expect(await todos.read('session')).toEqual(start.snapshot)
    }
    expect((await todos.update('session', request('retryable', 1, { type: 'clear' }))).status).toBe('applied')
  })

  it('applies changes without mutating a caller’s items or returning their references', () => {
    const original = Object.freeze([
      Object.freeze({ id: 'first', content: 'First', status: 'pending' }),
      Object.freeze({ id: 'second', content: 'Second', status: 'pending' }),
    ])
    const result = applyTodoChanges(original, [
      { type: 'edit', id: 'first', status: 'in_progress' },
      add('third', '  Third  ', 'in_progress'),
    ])
    expect(result).toEqual([
      { id: 'first', content: 'First', status: 'in_progress' },
      { id: 'second', content: 'Second', status: 'pending' },
      { id: 'third', content: 'Third', status: 'in_progress' },
    ])
    expect(original[0].status).toBe('pending')
    expect(result[1]).not.toBe(original[1])
  })
})

const replace = (operationId, expectedRevision, todos) => ({
  operationId,
  expectedRevision,
  todos,
})
const entry = (content, status = 'pending') => ({ content, status })

describe('whole-list todos', () => {
  it('canonicalizes model entries, keeps several in_progress tasks, and returns todos and counts', async () => {
    const todos = createSessionTodos(memoryStore())
    const applied = await todos.replace(
      'session',
      replace('plan', 0, [
        entry('  Read the guide  ', 'completed'),
        entry('Write the fix', 'in_progress'),
        entry('Run the checks', 'in_progress'),
        entry('Report the result'),
      ]),
    )
    expect(applied).toMatchObject({
      status: 'applied',
      committedRevision: 1,
      todos: [
        entry('Read the guide', 'completed'),
        entry('Write the fix', 'in_progress'),
        entry('Run the checks', 'in_progress'),
        entry('Report the result', 'pending'),
      ],
      counts: { pending: 1, inProgress: 2, completed: 1 },
      snapshot: { sessionId: 'session', revision: 1 },
    })
    expect(applied.snapshot.items.map(({ id, content, status }) => ({ id: Boolean(id), content, status }))).toEqual([
      { id: true, content: 'Read the guide', status: 'completed' },
      { id: true, content: 'Write the fix', status: 'in_progress' },
      { id: true, content: 'Run the checks', status: 'in_progress' },
      { id: true, content: 'Report the result', status: 'pending' },
    ])
    // Model-facing values never leak host-private IDs.
    expect(JSON.stringify(applied.todos)).not.toMatch(/"id"/)
    expect(await todos.read('session')).toEqual(applied.snapshot)
  })

  it('preserves IDs for same-content tasks through status edits and reorders, and reconciles add/edit/remove', async () => {
    const todos = createSessionTodos(memoryStore())
    const first = await todos.replace(
      'session',
      replace('plan', 0, [
        entry('Read the guide'),
        entry('Write the fix', 'in_progress'),
        entry('Run the checks'),
      ]),
    )
    const original = Object.fromEntries(first.snapshot.items.map((item) => [item.content, item.id]))

    const second = await todos.replace(
      'session',
      replace('progress', 1, [
        entry('Run the checks', 'in_progress'), // reordered and activated
        entry('Read the guide', 'completed'), // status edit keeps the ID
        entry('Report the result'), // added
      ]),
    )
    expect(second).toMatchObject({
      status: 'applied',
      committedRevision: 2,
      todos: [
        entry('Run the checks', 'in_progress'),
        entry('Read the guide', 'completed'),
        entry('Report the result'),
      ],
      counts: { pending: 1, inProgress: 1, completed: 1 },
    })
    const byContent = Object.fromEntries(second.snapshot.items.map((item) => [item.content, item.id]))
    expect(byContent['Run the checks']).toBe(original['Run the checks'])
    expect(byContent['Read the guide']).toBe(original['Read the guide'])
    expect(byContent['Report the result']).not.toBe(original['Write the fix'])
    // Removed work is gone; a content edit is a remove plus an add with a new ID.
    expect(second.snapshot.items.some((item) => item.content === 'Write the fix')).toBe(false)
    expect(new Set(second.snapshot.items.map((item) => item.id)).size).toBe(3)
    expect(second.snapshot.items.find((item) => item.content === 'Report the result').id).toMatch(/^todo-/)

    const third = await todos.replace(
      'session',
      replace('finish', 2, [
        entry('Run the checks', 'completed'),
        entry('Read the guide', 'completed'),
        entry('Write the final report', 'completed'),
      ]),
    )
    expect(third.snapshot.revision).toBe(3)
    expect(third.snapshot.items.map((item) => item.id)).not.toContain(byContent['Report the result'])
    expect(third.snapshot.items[0].id).toBe(byContent['Run the checks'])
    expect(third.snapshot.items[1].id).toBe(byContent['Read the guide'])
    expect(third.counts).toEqual({ pending: 0, inProgress: 0, completed: 3 })
  })

  it('clears the whole list with an empty todos array and advances the revision once', async () => {
    const todos = createSessionTodos(memoryStore())
    await todos.replace('session', replace('plan', 0, [entry('Work')]))
    const cleared = await todos.replace('session', replace('clear', 1, []))
    expect(cleared).toEqual({
      status: 'applied',
      committedRevision: 2,
      snapshot: { sessionId: 'session', revision: 2, items: [] },
      todos: [],
      counts: { pending: 0, inProgress: 0, completed: 0 },
    })
    expect(await todos.read('session')).toEqual(cleared.snapshot)
  })

  it('rejects duplicate trimmed content, blank content, missing or unknown statuses, and extra item fields atomically', async () => {
    const todos = createSessionTodos(memoryStore())
    const start = await todos.replace('session', replace('plan', 0, [entry('Existing')]))
    const invalidLists = [
      [entry('Same'), entry('  Same  ')],
      [entry('   ')],
      [entry('')],
      [{ content: 'No status' }],
      [entry('Bad status', 'done')],
      [{ content: 'Private ID', status: 'pending', id: 'injected' }],
      [{ content: 'Extra field', status: 'pending', revision: 1 }],
      'not-an-array',
    ]
    for (const list of invalidLists) {
      await expect(todos.replace('session', replace('bad', 1, list))).rejects.toThrow(TypeError)
      expect(await todos.read('session')).toEqual(start.snapshot)
    }
    await expect(
      todos.replace('session', { operationId: 'bad', expectedRevision: 1, todos: [entry('X')], extra: true }),
    ).rejects.toThrow(/Unknown todo request field/)
    // Update-shaped requests are rejected by replace, and replace-shaped requests by update.
    await expect(todos.replace('session', request('bad', 1, add('x', 'X')))).rejects.toThrow(TypeError)
    await expect(todos.update('session', replace('bad', 1, [entry('X')]))).rejects.toThrow(TypeError)
    // Non-string contents are rejected too.
    await expect(todos.replace('session', replace('bad', 1, [{ content: 42, status: 'pending' }]))).rejects.toThrow(
      /non-empty string/,
    )
    expect((await todos.replace('session', replace('good', 1, [entry('Next')]))).status).toBe('applied')
  })

  it('returns a CAS conflict with the latest snapshot and canonical list without overwriting it', async () => {
    const store = memoryStore()
    const first = createSessionTodos(store)
    const second = createSessionTodos(store)
    const winner = await first.replace('session', replace('winner', 0, [entry('Winner', 'in_progress')]))
    const stale = await second.replace('session', replace('stale', 0, [entry('Loser')]))
    expect(stale).toEqual({
      status: 'conflict',
      snapshot: winner.snapshot,
      todos: [entry('Winner', 'in_progress')],
      counts: { pending: 0, inProgress: 1, completed: 0 },
    })
    expect(await first.read('session')).toEqual(winner.snapshot)

    const racing = await Promise.all([
      first.replace('session', replace('race-a', 1, [entry('A')])),
      second.replace('session', replace('race-b', 1, [entry('B')])),
    ])
    expect(racing.map((result) => result.status).sort()).toEqual(['applied', 'conflict'])
    const latest = await first.read('session')
    expect(latest.revision).toBe(2)
    expect(latest.items.map((item) => item.content)).toEqual(
      racing.find((result) => result.status === 'applied').todos.map((todo) => todo.content),
    )
  })

  it('replays a replace receipt after a lost acknowledgement and later edits, and detects operation ID reuse', async () => {
    const store = memoryStore()
    const unreliable = createSessionTodos({
      load: store.load,
      async commit(write) {
        await store.commit(write)
        throw new Error('connection lost after commit')
      },
    })
    const first = replace('plan', 0, [entry('  Build  ', 'in_progress')])
    await expect(unreliable.replace('session', first)).rejects.toThrow('connection lost')
    const committed = await store.load('session')
    expect(committed.snapshot.items).toEqual([
      { id: 'todo-1-1', content: 'Build', status: 'in_progress' },
    ])
    const restarted = createSessionTodos(store)
    await restarted.replace('session', replace('done', 1, [entry('Build', 'completed'), entry('Verify')]))
    const replay = await restarted.replace('session', replace('plan', 0, [entry('Build', 'in_progress')]))
    expect(replay).toEqual({
      status: 'replayed',
      committedRevision: 1,
      snapshot: {
        sessionId: 'session',
        revision: 2,
        items: [
          { id: replay.snapshot.items[0].id, content: 'Build', status: 'completed' },
          { id: replay.snapshot.items[1].id, content: 'Verify', status: 'pending' },
        ],
      },
      todos: [entry('Build', 'completed'), entry('Verify')],
      counts: { pending: 1, inProgress: 0, completed: 1 },
    })
    expect(replay.snapshot.items[0].id).toBe(committed.snapshot.items[0].id)
    expect(await restarted.replace('session', replace('plan', 2, [entry('Build', 'in_progress')]))).toEqual({
      status: 'operation-id-reused',
      snapshot: replay.snapshot,
      todos: [entry('Build', 'completed'), entry('Verify')],
      counts: { pending: 1, inProgress: 0, completed: 1 },
    })
    // The same operation ID cannot switch between the ID-based and whole-list request shapes.
    expect(await restarted.update('session', request('plan', 0, { type: 'clear' }))).toEqual({
      status: 'operation-id-reused',
      snapshot: replay.snapshot,
    })
  })

  it('keeps ID-based history, receipts, and revisions interoperable with whole-list replacement', async () => {
    const store = memoryStore()
    const legacy = createSessionTodos(store)
    const added = await legacy.update(
      'session',
      request('legacy-add', 0, add('read', '  Read the guide  '), add('write', 'Write the fix')),
    )
    expect(added.status).toBe('applied')
    // Replay an old receipt without expecting a second commit.
    expect(await legacy.update('session', request('legacy-add', 0, add('read', 'Read the guide', 'pending'), add('write', 'Write the fix')))).toMatchObject({
      status: 'replayed',
      committedRevision: 1,
      snapshot: added.snapshot,
    })
    const whole = await legacy.replace(
      'session',
      replace('whole', 1, [entry('Write the fix', 'in_progress'), entry('Read the guide', 'completed')]),
    )
    expect(whole.status).toBe('applied')
    expect(whole.snapshot.items.map((item) => item.id)).toEqual(['write', 'read'])
    // An old update after a whole-list write still applies by ID.
    const edited = await legacy.update('session', request('legacy-edit', 2, { type: 'edit', id: 'write', status: 'completed' }))
    expect(edited.status).toBe('applied')
    expect(edited.snapshot.items.map(({ id, content, status }) => ({ id, content, status }))).toEqual([
      { id: 'write', content: 'Write the fix', status: 'completed' },
      { id: 'read', content: 'Read the guide', status: 'completed' },
    ])
  })

  it('reconciles pure lists without mutating inputs, keeping earliest duplicate IDs and revision-scoped new IDs', () => {
    const existing = Object.freeze([
      Object.freeze({ id: 'todo-2-1', content: 'Duplicate', status: 'pending' }),
      Object.freeze({ id: 'first', content: 'Duplicate', status: 'completed' }),
      Object.freeze({ id: 'keep', content: 'Keep', status: 'pending' }),
    ])
    const input = Object.freeze([Object.freeze(entry('  Keep  ', 'in_progress')), Object.freeze(entry('Duplicate'))])
    const result = reconcileTodoList(existing, input, 2)
    expect(result).toEqual([
      { id: 'keep', content: 'Keep', status: 'in_progress' },
      { id: 'todo-2-1', content: 'Duplicate', status: 'pending' },
    ])
    expect(existing[2].status).toBe('pending')
    expect(result[0]).not.toBe(existing[2])
    expect(countTodos(result)).toEqual({ pending: 1, inProgress: 1, completed: 0 })
    expect(
      reconcileTodoList(
        [{ id: 'todo-3-1', content: 'Old', status: 'pending' }],
        [entry('Old'), entry('New'), entry('Other')],
        3,
      ),
    ).toEqual([
      { id: 'todo-3-1', content: 'Old', status: 'pending' },
      { id: 'todo-3-2', content: 'New', status: 'pending' },
      { id: 'todo-3-3', content: 'Other', status: 'pending' },
    ])
    expect(() => reconcileTodoList([], [entry('X')], 0)).toThrow(/positive safe integer/)
  })
})
