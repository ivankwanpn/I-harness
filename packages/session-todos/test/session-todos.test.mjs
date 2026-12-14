import { describe, expect, it } from 'vitest'
import { applyTodoChanges, createSessionTodos } from '../src/index.ts'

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
