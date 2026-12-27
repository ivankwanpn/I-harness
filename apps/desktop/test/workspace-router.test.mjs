import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, onTestFinished, vi } from 'vitest'
import { workspaceRouter } from '../src/workspace-router.cjs'

const preload = readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8')
const ok = (value) => ({ ok: true, value })
const replaced = { code: 'VIEW_REPLACED' }
const unavailable = { code: 'WORKSPACE_UNAVAILABLE' }
const anchor = '1.' + 'a'.repeat(64)
const session = { sessionId: 'shared' }
const preflight = [
  ['bootstrap', {}],
  ['list', { withIssues: true }],
]

function host(router, key) {
  const ctx = {
    key,
    home: key === 'home',
    bootstrap: ok(key === 'home' ? { mode: 'home', workspace: null } : { sessionScope: key }),
    catalog: ok({ sessions: [{ id: session.sessionId, title: key }], unavailable: 0 }),
    online: vi.fn(() => true),
    check: vi.fn(async () => {}),
    leave: vi.fn(),
    shutdown: vi.fn(async () => {}),
    reveal: vi.fn((sessionId, anchor, _notify, expectedBirth) =>
      ({ sessionId, anchor, sequence: 1, ...(expectedBirth && { expectedBirth }) })),
    calls: [],
    async handle(_event, kind, params) {
      ctx.calls.push([kind, params])
      if (kind === 'bootstrap') return ctx.bootstrap
      if (kind === 'list') return ctx.catalog
      if (kind === 'navigation/choose') return ok(router.propose(ctx, router.get('B')))
      if (kind === 'navigation/open' || kind === 'search/open')
        return ok(router.propose(ctx, router.get(params.folderId), params))
      // Accept every other call so a routing mistake is observable at the receiving host.
      return ok(key)
    },
  }
  router.add(ctx)
  return ctx
}

async function desktop(start = 'A') {
  const router = workspaceRouter()
  onTestFinished(() => router.close())
  const a = host(router, start)
  router.initial(a)
  const b = host(router, 'B')
  const world = {}
  const contextBridge = { exposeInMainWorld: (name, value) => (world[name] = value) }
  const ipc = new EventEmitter()
  const event = {}
  ipc.invoke = (channel, kind, params, visit) => {
    if (channel !== 'neo:request') throw Error('Unexpected channel ' + channel)
    return router.handle(event, kind, params, visit)
  }
  // Load once. Every visit, including a return to A, shares the original renderer.
  runInNewContext(preload, {
    process: { argv: [] },
    require: (name) => (name === 'electron' ? { contextBridge, ipcRenderer: ipc } : undefined),
  })
  const { neo } = world
  const changes = []
  const stopWorkspace = neo.onWorkspace((next) => changes.push(next))
  onTestFinished(stopWorkspace)
  const initial = await neo.request('window/location')
  return { router, a, b, neo, ipc, initial, port: neo.forWorkspace(initial.visit), changes, stopWorkspace }
}

it('listens only while mounted and delivers exactly one secondary launch to each workspace observer', async () => {
  const { router, a, b, neo, ipc, initial, changes, stopWorkspace } = await desktop()
  const extra = vi.fn()
  const remove = neo.onWorkspace(extra)
  expect(ipc.listenerCount('neo:reopen-workspace')).toBe(1)
  const handoff = router.propose(a, b, { sessionId: session.sessionId })
  ipc.emit('neo:reopen-workspace', {}, handoff.workspaceTicket, initial.visit)
  await vi.waitFor(() => expect(changes).toHaveLength(1))
  expect(extra).toHaveBeenCalledOnce()
  expect(router.active).toBe(b)
  stopWorkspace()
  expect(ipc.listenerCount('neo:reopen-workspace')).toBe(1)
  remove()
  expect(ipc.listenerCount('neo:reopen-workspace')).toBe(0)
})

it.each([0, 1])('checks a known custom draft against a catalog with %i unavailable entries', async (count) => {
  const { port, b, changes } = await desktop()
  const draft = { folderId: 'B', sessionId: 'review', draft: true }
  b.hasDraftOrigin = (id) => id === 'review'
  b.catalog = ok({ sessions: [], unavailable: count })
  if (count) {
    await expect(port.request('navigation/open', draft)).rejects.toMatchObject(unavailable)
    expect(changes).toEqual([])
  } else {
    await expect(port.request('navigation/open', draft)).resolves.toEqual({ opened: true })
    expect(changes[0].sessionId).toBe('review')
  }
})

it('only restores an unwritten starting chat when chosen explicitly as a draft', async () => {
  const { port, b, changes } = await desktop()
  b.catalog = ok({ sessions: [], unavailable: 0 })
  const draft = { folderId: 'B', sessionId: 'main', draft: true }
  await expect(port.request('navigation/open', draft)).resolves.toEqual({ opened: true })
  expect(changes[0].sessionId).toBe('main')
  expect(b.calls).toEqual(preflight)
})

it('preflights the visited generation and carries it to the ordinary open without a passage or a delivery', async () => {
  const { port, a, b, changes } = await desktop()
  const expectedBirth = 'b'.repeat(64)
  b.catalog = ok({ sessions: [{ id: session.sessionId, birth: expectedBirth }] })
  await port.request('navigation/open', { folderId: 'B', ...session, expectedBirth })
  expect(changes).toMatchObject([{ ...session, reveal: { ...session, expectedBirth, anchor: undefined } }])
  expect(a.leave).toHaveBeenCalledOnce()
  expect(b.calls).toEqual(preflight)
})

it.each([
  ['a replacement', { id: 'shared', birth: 'c'.repeat(64) }, 0, 'VISIT_UNAVAILABLE'],
  ['a missing chat', null, 0, 'VISIT_UNAVAILABLE'],
  ['an incomplete list', null, 1, 'WORKSPACE_UNAVAILABLE'],
  ['an unverified generation', { id: 'shared' }, 0, 'WORKSPACE_UNAVAILABLE'],
])('does not switch to %s when returning to an existing chat', async (_case, row, unavailable, code) => {
  const { port, a, b, changes, router } = await desktop()
  b.catalog = ok({ sessions: row ? [row] : [], unavailable })
  await expect(port.request('navigation/open', { folderId: 'B', ...session, expectedBirth: 'a'.repeat(64) }))
    .rejects.toMatchObject({ code })
  expect(changes).toEqual([])
  expect(b.calls).toEqual(preflight)
  expect(router.active).toBe(a)
  expect(a.leave).not.toHaveBeenCalled()
})

it('does not apply a draft visit to a same-id materialized chat', async () => {
  const { port, b, changes } = await desktop()
  b.catalog = ok({ sessions: [{ id: 'main', birth: 'c'.repeat(64) }] })
  await expect(port.request('navigation/open', { folderId: 'B', sessionId: 'main', expectedBirth: null, draft: true }))
    .rejects.toMatchObject({ code: 'VISIT_UNAVAILABLE' })
  expect(changes).toEqual([])
})

it('restores the original unwritten draft over an older search reveal without creating another conversation', async () => {
  const { port, b, changes } = await desktop()
  b.catalog = ok({ sessions: [] })
  b.bootstrap = ok({ sessionScope: 'B', reveal: { sessionId: 'old', anchor, sequence: 0 } })
  await port.request('navigation/open', { folderId: 'B', sessionId: 'main', expectedBirth: null, draft: true })
  expect(changes[0].reveal).toMatchObject({ sessionId: 'main', anchor: undefined })
  expect(changes[0].reveal).not.toHaveProperty('expectedBirth')
  expect(b.calls).toEqual(preflight)
})

it.each([
  { sessionId: 'main' },
  { sessionId: 'unknown', draft: true },
  { sessionId: 'main', draft: true, anchor },
])('does not restore a missing history entry as an implicit chat (%j)', async (intent) => {
  const { port, b, changes } = await desktop()
  b.catalog = ok({ sessions: [], unavailable: 0 })
  await expect(port.request('navigation/open', { folderId: 'B', ...intent })).rejects.toMatchObject(
    unavailable,
  )
  expect(changes).toEqual([])
})

async function expectBlocked(port) {
  await expect(port.request('open', session)).rejects.toMatchObject(replaced)
  const approval = { ...session, policy: 'full-access', selectionVersion: 1 }
  await expect(port.request('approval/enable-full', approval)).rejects.toMatchObject(replaced)
  const scoped = { token: 'old', kind: 'automations/change', params: { enabled: true } }
  await expect(port.request('settings/for-folder', scoped)).rejects.toMatchObject(replaced)
  await expect(port.request('automations/change', { enabled: true })).rejects.toMatchObject(replaced)
  await expect(port.deliver('submit', session)).resolves.toMatchObject({ ok: false, error: replaced })
  await expect(port.changeSubscription({ action: 'disconnect' })).resolves.toMatchObject({
    ok: false,
    error: replaced,
  })
}

it('keeps home unbound until a folder is chosen and never opens a session during preflight', async () => {
  const { a: home, b, initial, port, changes, neo } = await desktop('home')
  expect(initial).toEqual({ home: true, visit: expect.any(String) })
  await expect(port.request('settings/prices')).resolves.toBe('home')
  expect(b.calls).toEqual([])
  expect(changes).toEqual([])

  b.catalog = ok({ sessions: [], unavailable: 1 })
  await expect(port.request('navigation/choose')).resolves.toEqual({ opened: true })
  expect(changes).toEqual([
    expect.objectContaining({
      visit: b.visit,
      home: false,
      firstVisit: true,
      config: b.bootstrap.value,
      history: b.catalog.value,
    }),
  ])
  expect(home.calls).toEqual([
    ['settings/prices', {}],
    ['navigation/choose', {}],
  ])
  expect(b.calls).toEqual(preflight)
  expect(home.leave).toHaveBeenCalledOnce()
  await expect(neo.request('window/location')).resolves.toEqual({ home: false, visit: b.visit })
})

it('retires the first A binding on A → B → A and only allows cleanup while A is inactive', async () => {
  const { a, b, initial, port, changes, neo, router } = await desktop()
  const toB = { folderId: 'B', ...session }
  await expect(port.request('navigation/open', toB)).resolves.toEqual({ opened: true })
  expect(changes).toHaveLength(1)
  expect(changes[0]).toMatchObject({ ...session, firstVisit: true, config: { sessionScope: 'B' } })
  const other = neo.forWorkspace(changes[0].visit)
  await expectBlocked(port)
  const cleanup = [
    'settings/unbind',
    'terminal/detach',
    'files/unwatch',
    'browser/detach',
    'browser/hide',
    'closeFilePicker',
    'search/close',
  ]
  for (const kind of cleanup) await expect(port.request(kind, { token: 'old' })).resolves.toBe('A')
  await expect(port.request('terminal/close')).rejects.toMatchObject(replaced)
  const beforeReturn = [['navigation/open', toB], ...cleanup.map((kind) => [kind, { token: 'old' }])]
  expect(a.calls).toEqual(beforeReturn)
  expect(b.calls).toEqual(preflight)

  const back = { folderId: 'A', create: true }
  await expect(other.request('navigation/open', back)).resolves.toEqual({ opened: true })
  expect(changes).toHaveLength(2)
  expect(changes[1]).toMatchObject({ create: true, firstVisit: false, config: { sessionScope: 'A' } })
  expect(new Set([initial.visit, changes[0].visit, changes[1].visit]).size).toBe(3)
  expect(router.active).toBe(a)
  expect(router.isActive(b)).toBe(false)
  const current = neo.forWorkspace(changes[1].visit)
  await expectBlocked(port)
  await expectBlocked(other)
  await expect(port.request('settings/unbind', { token: 'old' })).rejects.toMatchObject(replaced)
  await expect(port.request('navigation/open', toB)).rejects.toMatchObject(replaced)
  await expect(current.deliver('submit', session)).resolves.toEqual(ok('A'))
  expect(a.calls).toEqual([...beforeReturn, ...preflight, ['submit', session]])
  expect(b.calls).toEqual([...preflight, ['navigation/open', back]])
  expect(changes).toHaveLength(2)
})

it('filters queued notices by visit even when both workspaces have the same session ID', async () => {
  const { initial, port, ipc, neo, changes } = await desktop()
  const previous = vi.fn()
  const off = port.onEvent(previous)
  await port.request('navigation/open', { folderId: 'B' })
  const b = neo.forWorkspace(changes[0].visit)
  const notice = { type: 'title/changed', ...session }
  ipc.emit('neo:event', {}, notice, changes[0].visit)
  expect(previous).not.toHaveBeenCalled()
  off()

  await b.request('navigation/open', { folderId: 'A' })
  const received = vi.fn()
  const unsubscribe = neo.forWorkspace(changes[1].visit).onEvent(received)
  ipc.emit('neo:event', {}, notice, initial.visit)
  ipc.emit('neo:event', {}, notice, changes[0].visit)
  ipc.emit('neo:event', {}, notice)
  expect(received).not.toHaveBeenCalled()
  ipc.emit('neo:event', {}, notice, changes[1].visit)
  expect(received).toHaveBeenCalledExactlyOnceWith(notice)
  expect(previous).not.toHaveBeenCalled()
  unsubscribe()
  expect(ipc.listenerCount('neo:event')).toBe(0)
})

async function expectPreserved({ router, a, b, neo, initial, port, changes }) {
  expect(changes).toEqual([])
  expect(router.active).toBe(a)
  expect(a.leave).not.toHaveBeenCalled()
  expect(a.shutdown).not.toHaveBeenCalled()
  expect(b.reveal).not.toHaveBeenCalled()
  expect(b.shutdown).toHaveBeenCalledOnce()
  expect(router.get(b.key)).toBeUndefined()
  await expect(neo.request('window/location')).resolves.toEqual(initial)
  await expect(port.request('settings/prices')).resolves.toBe(a.key)
}

it.each(['bootstrap', 'list'])('cannot activate or operate with only %s loaded', async (kind) => {
  const view = await desktop()
  const { router, a, b, neo } = view
  const { workspaceTicket } = router.propose(a, b)
  const pending = neo.forWorkspace(workspaceTicket)
  const params = kind === 'list' ? { withIssues: true } : {}
  await pending.request(kind, params)
  await expectBlocked(pending)
  await expect(pending.request('settings/unbind')).rejects.toMatchObject(replaced)
  expect(a.calls).toEqual([])
  expect(b.calls).toEqual([[kind, params]])
  await expect(pending.request('window/workspace-ready', { ok: true })).rejects.toMatchObject(unavailable)
  expect(b.check).not.toHaveBeenCalled()
  await expectPreserved(view)
  await expect(pending.request('bootstrap')).rejects.toMatchObject(replaced)
})

function pauseVerification(target) {
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  target.check.mockImplementationOnce(() => {
    entered.resolve()
    return finish.promise
  })
  return { entered: entered.promise, resolve: finish.resolve, reject: finish.reject }
}

it('blocks competing opens during verification and reveals the search hit once', async () => {
  const { a, b, port, changes, router } = await desktop()
  const check = pauseVerification(b)
  const hit = { folderId: 'B', ...session, anchor }
  const moving = port.request('search/open', hit)
  await check.entered
  for (const kind of ['navigation/open', 'navigation/choose', 'search/open'])
    await expect(port.request(kind, hit)).resolves.toEqual({ opened: false })
  expect(router.propose(a, b)).toEqual({ opened: false })
  expect(b.shutdown).not.toHaveBeenCalled()
  expect(a.calls).toEqual([['search/open', hit]])
  expect(b.calls).toEqual(preflight)
  expect(router.active).toBe(a)
  expect(changes).toEqual([])
  expect(a.leave).not.toHaveBeenCalled()
  expect(b.reveal).not.toHaveBeenCalled()

  check.resolve()
  await expect(moving).resolves.toEqual({ opened: true, accepted: true })
  expect(router.active).toBe(b)
  expect(a.leave).toHaveBeenCalledOnce()
  expect(b.reveal).toHaveBeenCalledExactlyOnceWith(session.sessionId, anchor, false)
  expect(changes).toEqual([
    expect.objectContaining({
      ...session,
      reveal: { ...session, anchor, sequence: 1 },
      config: b.bootstrap.value,
      history: b.catalog.value,
    }),
  ])
})

it('rechecks the bookmark after loading, without activating a removed project', async () => {
  const { router, a, b, neo } = await desktop()
  const check = pauseVerification(b)
  const access = { valid: true }
  const { workspaceTicket } = router.propose(a, b, {
    verify: () => {
      if (!access.valid) throw Error('removed')
    },
  })
  const selection = neo.forWorkspace(workspaceTicket)
  await selection.request('bootstrap')
  await selection.request('list', { withIssues: true })
  const commit = selection.request('window/workspace-ready', { ok: true })
  await check.entered
  access.valid = false
  check.resolve()
  await expect(commit).rejects.toMatchObject(unavailable)
  expect(router.active).toBe(a)
  expect(a.leave).not.toHaveBeenCalled()
  expect(b.shutdown).toHaveBeenCalledOnce()
})

it.each([true, false])('closes only an unclaimed terminal launch (created: %s)', async (created) => {
  const { a, port } = await desktop()
  const native = Promise.withResolvers()
  const closed = []
  const fallback = a.handle
  a.handle = (event, kind, params) => {
    if (kind === 'terminal/start') return native.promise
    if (kind === 'terminal/close') closed.push(params)
    return fallback(event, kind, params)
  }
  const tab = { sessionId: 'shared', id: 'test' }
  const started = port.request('terminal/start', tab)
  await port.request('navigation/open', { folderId: 'B' })
  native.resolve(ok({ id: tab.id, created }))
  await expect(started).rejects.toMatchObject(replaced)
  expect(closed).toEqual(created ? [tab] : [])
})

async function prepareConfirmation({ router, a, b, neo }) {
  const { workspaceTicket } = router.propose(a, b, { ...session, anchor })
  const pending = neo.forWorkspace(workspaceTicket)
  await pending.request('bootstrap')
  await pending.request('list', { withIssues: true })
  await expectBlocked(pending)
  expect(b.calls).toEqual(preflight)
  return () => pending.request('window/workspace-ready', { ok: true })
}

it('commits only once for concurrent confirmations of the same ticket', async () => {
  const view = await desktop()
  const { router, a, b } = view
  const confirm = await prepareConfirmation(view)
  const results = await Promise.allSettled([confirm(), confirm()])
  expect(results).toContainEqual({
    status: 'fulfilled',
    value: expect.objectContaining({ visit: b.visit, ...session }),
  })
  expect(results).toContainEqual({ status: 'rejected', reason: expect.objectContaining(replaced) })
  expect(router.active).toBe(b)
  expect(a.leave).toHaveBeenCalledOnce()
  expect(b.reveal).toHaveBeenCalledOnce()
})

it('does not let a duplicate confirmation bypass a failing directory check', async () => {
  const view = await desktop()
  const confirm = await prepareConfirmation(view)
  const check = pauseVerification(view.b)
  const first = confirm()
  await check.entered
  const attempts = Promise.allSettled([first, confirm()])
  check.reject(Error('WORKSPACE_CHANGED'))
  const [original, duplicate] = await attempts
  expect(original).toMatchObject({ status: 'rejected', reason: unavailable })
  expect(duplicate).toMatchObject({ status: 'rejected', reason: replaced })
  await expectPreserved(view)
})

const failed = { ok: false, error: { code: 'HOST_OFFLINE' } }
it.each([
  ['bootstrap fails', (b) => (b.bootstrap = failed)],
  ['the session list fails', (b) => (b.catalog = failed)],
  ['the session list is malformed', (b) => (b.catalog = ok({ sessions: null }))],
  ['the target is offline', (b) => b.online.mockReturnValue(false)],
  ['the folder identity changes', (b) => b.check.mockRejectedValueOnce(Error('WORKSPACE_CHANGED'))],
  [
    'the target goes offline during verification',
    (b) =>
      b.check.mockImplementationOnce(async () => {
        b.online.mockReturnValue(false)
      }),
  ],
])('keeps the original visit when %s', async (_label, inject) => {
  const view = await desktop()
  inject(view.b)
  await expect(view.port.request('navigation/open', { folderId: 'B' })).rejects.toMatchObject(unavailable)
  await expectPreserved(view)
})

it.each([
  ['navigation/open', {}],
  ['search/open', { anchor }],
])('rejects %s if the requested conversation is gone from the destination catalog', async (kind, params) => {
  const view = await desktop()
  // Even a previously resolved search hit can disappear before the new host loads its catalog.
  view.b.catalog = ok({ sessions: [{ id: 'other' }], unavailable: 0 })
  const request = { folderId: 'B', ...session, ...params }
  await expect(view.port.request(kind, request)).rejects.toMatchObject(unavailable)
  await expectPreserved(view)
})

it('discards a late catalog after cancellation without invalidating the original visit', async () => {
  const view = await desktop()
  const { router, a, b, neo, port, changes } = view
  const delayed = Promise.withResolvers()
  b.catalog = delayed.promise
  const { workspaceTicket } = router.propose(a, b)
  const pending = neo.forWorkspace(workspaceTicket)
  await pending.request('bootstrap')
  const loading = pending.request('list', { withIssues: true })
  await router.cancel()
  await expectPreserved(view)

  const retry = host(router, 'B')
  await expect(port.request('navigation/open', { folderId: 'B' })).resolves.toEqual({ opened: true })
  delayed.resolve(ok({ sessions: [], unavailable: 0 }))
  await expect(loading).rejects.toMatchObject(replaced)
  await expect(pending.request('window/workspace-ready', { ok: true })).rejects.toMatchObject(replaced)
  expect(router.active).toBe(retry)
  expect(changes).toHaveLength(1)
  expect(changes[0].history).toEqual(retry.catalog.value)
})

it('keeps the home binding when a folder switch is cancelled during final verification', async () => {
  const view = await desktop('home')
  const check = pauseVerification(view.b)
  const moving = view.port.request('navigation/choose')
  await check.entered
  await view.router.cancel()
  check.resolve()
  await expect(moving).rejects.toMatchObject(replaced)
  await expectPreserved(view)
  expect(view.b.calls).toEqual(preflight)
})

it('expires a stalled return visit without shutting down the previously used host', async () => {
  vi.useFakeTimers()
  onTestFinished(() => vi.useRealTimers())
  const { router, a, b, neo, port, changes } = await desktop()
  await port.request('navigation/open', { folderId: 'B' })
  const current = neo.forWorkspace(changes[0].visit)
  const { workspaceTicket } = router.propose(b, a)
  await vi.advanceTimersByTimeAsync(60_000)
  await expect(neo.forWorkspace(workspaceTicket).request('bootstrap')).rejects.toMatchObject(replaced)
  expect(router.active).toBe(b)
  expect(router.get('A')).toBe(a)
  expect(a.shutdown).not.toHaveBeenCalled()
  expect(b.leave).not.toHaveBeenCalled()
  await expect(current.request('navigation/open', { folderId: 'A' })).resolves.toEqual({ opened: true })
  expect(changes[1]).toMatchObject({ firstVisit: false, config: { sessionScope: 'A' } })
})

it('shuts down all hosts despite a failed shutdown and a late verification result', async () => {
  const { router, a, b, port, neo, changes } = await desktop()
  await port.request('navigation/open', { folderId: 'B' })
  const current = neo.forWorkspace(changes[0].visit)
  const c = host(router, 'C')
  const check = pauseVerification(c)
  const moving = current.request('navigation/open', { folderId: 'C' })
  await check.entered
  a.shutdown.mockRejectedValueOnce(Error('shutdown failed'))
  await router.close()
  check.resolve()
  await expect(moving).rejects.toMatchObject(replaced)
  await expect(neo.request('window/location')).rejects.toMatchObject(replaced)
  await expect(current.request('open', session)).rejects.toMatchObject(replaced)
  await expect(port.request('settings/unbind')).rejects.toMatchObject(replaced)
  expect(changes).toHaveLength(1)
  expect(router.active).toBeUndefined()
  expect([...router.list()]).toEqual([])
  await router.close()
  for (const ctx of [a, b, c]) expect(ctx.shutdown).toHaveBeenCalledOnce()
})
