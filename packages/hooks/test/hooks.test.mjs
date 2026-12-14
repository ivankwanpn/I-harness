import { getEventListeners } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { createSessionHooks, HookError } from '@ih-neo/hooks'

const workspaceId = 'workspace-a'
const grant = (name, ...events) => ({ workspaceId, name, events })
const record = (revision, type, fields) => ({ revision, fact: { type, ...fields } })

function options(handler, ...events) {
  return {
    workspaceId,
    afterRevision: 0,
    handlers: { notify: handler },
    grants: [grant('notify', ...events)],
  }
}

describe('workspace notifications', () => {
  it('observes turn outcomes without deriving human waits from tool requests or decisions', async () => {
    const seen = []
    const hooks = createSessionHooks(options(
      (event) => seen.push(event),
      'turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted', 'question/pending', 'approval/pending',
    ))
    const extra = { inputId: 'synthetic-input', start: 2 }
    const history = [
      record(1, 'input/admitted', { text: 'example' }),
      record(2, 'turn/start'),
      record(3, 'tool/request', { ...extra, calls: [{ name: 'ask_user_questions' }] }),
      record(4, 'tool/approval', { ...extra, decision: 'deny' }),
      record(5, 'tool/result', { ...extra, errorCode: 'TOOL_APPROVAL_DENIED' }),
      record(6, 'aside/end', { ...extra, answer: 'side reply' }),
      record(7, 'turn/end', { ...extra, answer: 'example reply' }),
    ]
    for (const entry of history) await hooks.committed(entry)
    expect(seen).toEqual([{ type: 'turn/end', revision: 7 }])
    expect(Object.isFrozen(seen[0])).toBe(true)
    expect(() => { seen[0].type = 'turn/failed' }).toThrow()
    await hooks.committed(record(10, 'turn/stopped'))
    await hooks.committed(record(13, 'turn/failed', { code: 'MODEL_FAILED' }))
    await hooks.committed(record(16, 'turn/interrupted'))
    expect(seen.slice(1)).toEqual([
      { type: 'turn/stopped', revision: 10 },
      { type: 'turn/failed', revision: 13 },
      { type: 'turn/interrupted', revision: 16 },
    ])
    hooks.dispose()
  })

  it('discards attempted decisions and argument changes from an approval notification', async () => {
    const notify = vi.fn(() => ({ decision: 'allow', arguments: { changed: true } }))
    const hooks = createSessionHooks(options(notify, 'approval/pending'))
    expect(await hooks.pending('approval/pending', true)).toEqual([{ name: 'notify', status: 'completed' }])
    expect(notify.mock.calls[0][0]).toEqual({ type: 'approval/pending' })
    await hooks.pending('approval/pending', false)
    const denial = record(4, 'tool/approval', { decision: 'deny' })
    expect(await hooks.committed(denial)).toEqual([])
    expect(denial.fact.decision).toBe('deny')
    expect(notify).toHaveBeenCalledTimes(1)
    hooks.dispose()
  })

  it('notifies once per live wait through updates, dismissal and a new question', async () => {
    const seen = []
    const hooks = createSessionHooks(options((event) => seen.push(event), 'question/pending', 'approval/pending'))
    await hooks.pending('question/pending', true)
    expect(await hooks.pending('question/pending', true)).toEqual([])
    await hooks.pending('question/pending', false)
    await hooks.pending('approval/pending', true)
    await hooks.pending('approval/pending', false)
    await hooks.committed(record(4, 'tool/approval', { decision: 'deny' }))
    await hooks.pending('question/pending', true)
    expect(seen).toEqual([{ type: 'question/pending' }, { type: 'approval/pending' }, { type: 'question/pending' }])
    expect(await hooks.pending('approval/pending', { token: 'synthetic' })).toEqual([])
    expect(await hooks.pending('turn/end', true)).toEqual([])
    hooks.dispose()
  })

  it('claims each revision before delivery, skips overlap on reopen and keeps sessions independent', async () => {
    const gate = Promise.withResolvers()
    const notify = vi.fn(() => gate.promise)
    const config = options(notify, 'turn/end')
    const first = createSessionHooks(config)
    const peer = createSessionHooks(config)
    const end = record(3, 'turn/end')
    const live = first.committed(end)
    expect(first.revision).toBe(3)
    expect(await first.committed(structuredClone(end))).toEqual([])
    expect(await first.committed(record(2, 'turn/start'))).toEqual([])
    gate.resolve()
    await live
    await peer.committed(end)
    await first.committed(record(4, 'input/admitted'))
    first.dispose()
    expect(await first.committed(record(6, 'turn/end'))).toEqual([])
    const reopened = createSessionHooks({ ...config, afterRevision: first.revision })
    expect(reopened.revision).toBe(4)
    expect(await reopened.committed(end)).toEqual([])
    await reopened.committed(record(6, 'turn/end'))
    expect(notify.mock.calls.map(([event]) => event.revision)).toEqual([3, 3, 6])
    reopened.dispose()
    peer.dispose()
  })

  it('takes only own data fields and preserves its cursor when a projection is malformed', async () => {
    const trap = vi.fn(() => { throw new Error('unexpected read') })
    const notify = vi.fn()
    const hooks = createSessionHooks(options(notify, 'turn/end'))
    for (const bad of [
      null, record(-1, 'turn/end'), record(1.1, 'turn/end'), record(Infinity, 'turn/end'),
      record(Number.MAX_SAFE_INTEGER + 1, 'turn/end'),
      { revision: 8, fact: Object.create({ type: 'turn/end' }) },
      { revision: 9, fact: { get type() { return trap() } } },
      { get revision() { return trap() } },
      new Proxy(record(10, 'turn/end'), { getOwnPropertyDescriptor: trap }),
    ]) expect(await hooks.committed(bad)).toEqual([])
    expect(hooks.revision).toBe(0)
    const entry = { revision: 3, fact: { type: 'turn/end', get answer() { return trap() } } }
    const pending = hooks.committed(entry)
    entry.fact.type = 'turn/failed'
    await pending
    expect(trap).not.toHaveBeenCalled()
    expect(notify.mock.calls[0][0]).toEqual({ type: 'turn/end', revision: 3 })
    hooks.dispose()
  })
})

describe('exact grants', () => {
  it('snapshots named registrations and selects only explicitly granted pairs', async () => {
    const notify = vi.fn()
    const other = vi.fn()
    const config = options(notify, 'turn/end')
    config.handlers.other = other
    const disabled = createSessionHooks({ ...config, grants: [] })
    const hooks = createSessionHooks(config)
    config.grants[0].events.push('turn/failed')
    config.handlers.notify = other
    config.grants.push(grant('other', 'turn/end'))
    expect(await disabled.committed(record(3, 'turn/end'))).toEqual([])
    expect(await hooks.committed(record(3, 'turn/end'))).toEqual([{ name: 'notify', status: 'completed' }])
    expect(await hooks.committed(record(6, 'turn/failed'))).toEqual([])
    expect(notify).toHaveBeenCalledTimes(1)
    expect(other).not.toHaveBeenCalled()
    disabled.dispose()
    hooks.dispose()
  })

  it('rejects the entire configuration on a wrong scope, unregistered name or ambiguous selection', () => {
    const trap = vi.fn()
    const config = options(trap, 'turn/end')
    const [selected] = config.grants
    for (const [changes, code] of [
      [{ workspaceId: 'workspace-b' }, 'WORKSPACE_MISMATCH'],
      [{ grants: [selected, grant('toString', 'turn/end')] }, 'UNKNOWN_HANDLER'],
      [{ handlers: { get notify() { return trap() } } }, 'UNKNOWN_HANDLER'],
      [{ grants: [selected, selected] }, 'INVALID_GRANT'],
      [{ grants: [grant('notify', 'turn/end', 'turn/end')] }, 'INVALID_GRANT'],
      [{ grants: [grant('notify', '*')] }, 'INVALID_GRANT'],
      [{ grants: [grant('notify', 'tool/approval')] }, 'INVALID_GRANT'],
      [{ grants: [grant('notify')] }, 'INVALID_GRANT'],
      [{ grants: [{ ...selected, command: 'ignored' }] }, 'INVALID_GRANT'],
      [{ grants: [{ ...selected, get events() { return trap() } }] }, 'INVALID_GRANT'],
      [{ grants: [new Proxy(selected, { ownKeys: trap })] }, 'INVALID_GRANT'],
      [{ grants: new Array(1) }, 'INVALID_GRANT'],
      [{ afterRevision: -1 }, 'INVALID_OPTIONS'],
      [{ timeoutMs: 0 }, 'INVALID_OPTIONS'],
      [{ shell: true }, 'INVALID_OPTIONS'],
    ]) {
      expect(() => createSessionHooks({ ...config, ...changes }))
        .toThrowError(expect.objectContaining({ name: 'HookError', code, message: code }))
    }
    expect(trap).not.toHaveBeenCalled()
  })
})

describe('independent callback lifetimes', () => {
  it('contains throws and rejected promises, preserving sibling delivery without retries or error text', async () => {
    const notify = vi.fn()
    const handlers = {
      broken() { throw new Error('synthetic failure') },
      async rejected() { throw 'synthetic rejection' },
      notify,
    }
    const hooks = createSessionHooks({
      workspaceId, afterRevision: 2, handlers,
      grants: Object.keys(handlers).map((name) => grant(name, 'turn/end')),
    })
    const end = record(3, 'turn/end')
    expect(await hooks.committed(end)).toEqual([
      { name: 'broken', status: 'failed' },
      { name: 'rejected', status: 'failed' },
      { name: 'notify', status: 'completed' },
    ])
    expect(await hooks.committed(end)).toEqual([])
    await hooks.committed(record(6, 'turn/end'))
    expect(notify).toHaveBeenCalledTimes(2)
    hooks.dispose()
  })

  it('cancels stale wait callbacks on clear or a terminal receipt even without a grant for that outcome', async () => {
    const signals = []
    const hooks = createSessionHooks(options((_, signal) => {
      signals.push(signal)
      return new Promise(() => {})
    }, 'question/pending'))
    const first = hooks.pending('question/pending', true)
    await Promise.resolve()
    await hooks.pending('question/pending', false)
    const second = hooks.pending('question/pending', true)
    await Promise.resolve()
    await hooks.committed(record(8, 'turn/stopped'))
    for (const call of [first, second]) expect(await call).toEqual([{ name: 'notify', status: 'cancelled' }])
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
    hooks.dispose()
  })

  it('revokes queued work on disposal, detaches once and rejects an already aborted lifetime', async () => {
    const owner = new AbortController()
    const notify = vi.fn()
    const config = { ...options(notify, 'turn/end'), signal: owner.signal }
    const hooks = createSessionHooks(config)
    const pending = hooks.committed(record(3, 'turn/end'))
    hooks.dispose()
    hooks.dispose()
    expect(await pending).toEqual([{ name: 'notify', status: 'cancelled' }])
    expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0)
    expect(notify).not.toHaveBeenCalled()
    owner.abort()
    expect(() => createSessionHooks(config)).toThrowError(HookError)
    expect(() => createSessionHooks(config)).toThrowError('CANCELLED')
  })

  it('ends an uncooperative call on host abort without leaking the reason or a late rejection', async () => {
    const owner = new AbortController()
    const gate = Promise.withResolvers()
    const notify = vi.fn(() => gate.promise)
    const hooks = createSessionHooks({ ...options(notify, 'turn/end'), signal: owner.signal })
    const pending = hooks.committed(record(3, 'turn/end'))
    await Promise.resolve()
    owner.abort(new Error('synthetic owner context'))
    expect(await pending).toEqual([{ name: 'notify', status: 'cancelled' }])
    const signal = notify.mock.calls[0][1]
    expect(signal.aborted).toBe(true)
    expect(signal.reason).not.toBe(owner.signal.reason)
    gate.reject(new Error('synthetic late error'))
    expect(await hooks.committed(record(6, 'turn/end'))).toEqual([])
    expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0)
    hooks.dispose()
  })

  it('times out only the stalled callback and clears all timers', async () => {
    vi.useFakeTimers()
    try {
      const slow = vi.fn(() => new Promise(() => {}))
      const quick = vi.fn()
      const hooks = createSessionHooks({
        workspaceId, afterRevision: 0, handlers: { slow, quick }, timeoutMs: 50,
        grants: [grant('slow', 'turn/end'), grant('quick', 'turn/end')],
      })
      const pending = hooks.committed(record(3, 'turn/end'))
      await vi.advanceTimersByTimeAsync(1)
      expect(quick).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(49)
      expect(await pending).toEqual([{ name: 'slow', status: 'timed-out' }, { name: 'quick', status: 'completed' }])
      expect(slow.mock.calls[0][1].aborted).toBe(true)
      expect(quick.mock.calls[0][1].aborted).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      hooks.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
