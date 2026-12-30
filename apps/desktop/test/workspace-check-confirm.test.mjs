import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import { WORKSPACE_CHECK_UNCONFINED_WARNING } from '@ih-neo/workspace-checks'

const require = createRequire(import.meta.url)
const {
  createWorkspaceCheckConfirmations,
  normalizeWorkspaceCheckRequest,
  setWorkspaceCheckHashFactory,
  workspaceCheckDigest,
  workspaceCheckDialogText,
} = require('../src/workspace-check-confirm.cjs')
const nativeCreateHash = require('node:crypto').createHash

const details = {
  checkId: 'unit',
  title: 'Unit checks',
  description: 'fixed fixture',
  argv: [process.execPath, 'fixture.mjs', '; literal && $HOME'],
  cwd: 'C:\\workspace',
  timeoutMs: 4321,
  unconfined: true,
  warning: WORKSPACE_CHECK_UNCONFINED_WARNING,
}
const base = { owner: 'owner-1', visit: 'visit-1', sessionId: 'session-1', birth: 'birth-1', requestId: 'request-1' }

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function queueFixture() {
  const dialogs = []
  const coordinator = createWorkspaceCheckConfirmations({
    confirm({ checkId }, { signal }) {
      const { promise, resolve } = deferred()
      dialogs.push({ checkId, signal, resolve })
      return promise
    },
  })
  const request = (id, options = {}) => coordinator.request({
    ...base, requestId: id, details: { ...details, checkId: id }, isCurrent: () => true, ...options,
  })
  return { coordinator, request, dialogs }
}

describe('main-process workspace check confirmation coordinator', () => {
  it('uses the host-injected hash implementation so bundled workers avoid dynamic builtin require', () => {
    const calls = []
    try {
      setWorkspaceCheckHashFactory((algorithm) => {
        calls.push(algorithm)
        return {
          update(value) { calls.push(value); return this },
          digest(encoding) { calls.push(encoding); return 'injected-digest' },
        }
      })
      expect(workspaceCheckDigest(details)).toBe('injected-digest')
      expect(calls[0]).toBe('sha256')
      expect(calls.at(-1)).toBe('hex')
      expect(() => setWorkspaceCheckHashFactory(null)).toThrow('hash factory must be a function')
    } finally {
      setWorkspaceCheckHashFactory(nativeCreateHash)
    }
    expect(workspaceCheckDigest(details)).toMatch(/^[a-f0-9]{64}$/)
  })

  it('validates exact details, binds timeout/cwd/argv into the digest and formats the UNCONFINED dialog text', () => {
    const normalized = normalizeWorkspaceCheckRequest(details)
    expect(normalized).toEqual(details)
    expect(Object.isFrozen(normalized)).toBe(true)
    const digest = workspaceCheckDigest(details)
    expect(digest).toMatch(/^[a-f0-9]{64}$/)
    expect(workspaceCheckDigest({ ...details, description: 'fixed fixture' })).toBe(digest)
    for (const change of [
      { argv: [process.execPath, 'other.mjs'] },
      { cwd: 'D:\\other' },
      { timeoutMs: 4322 },
      { checkId: 'other' },
      { title: 'Other' },
      { warning: 'UNCONFINED: custom warning says not sandboxed' },
    ])
      expect(workspaceCheckDigest({ ...details, ...change })).not.toBe(digest)

    const text = workspaceCheckDialogText(details)
    expect(text.title).toMatch(/UNCONFINED/)
    expect(text.detail).toContain('Unit checks')
    expect(text.detail).toContain(JSON.stringify(details.argv))
    expect(text.detail).toContain('C:\\workspace')
    expect(text.detail).toContain('4321 ms')
    expect(text.detail).toContain(WORKSPACE_CHECK_UNCONFINED_WARNING)
    expect(text.detail).toMatch(/Allow once only.*not remembered/i)

    const invalid = [
      null, [], {}, { ...details, unconfined: false }, { ...details, warning: 'trust me' },
      { ...details, timeoutMs: 0 }, { ...details, timeoutMs: 1.5 }, { ...details, argv: [] },
      { ...details, argv: ['node', ''] }, { ...details, argv: ['node', 4] }, { ...details, cwd: '' },
      { ...details, title: '   ' }, { ...details, checkId: 'Bad Id' }, { ...details, command: 'rm' },
      { ...details, env: { TOKEN: 'x' } }, { ...details, shell: true },
    ]
    for (const request of invalid) {
      expect(() => normalizeWorkspaceCheckRequest(request)).toThrow(TypeError)
      expect(() => workspaceCheckDialogText(request)).toThrow(TypeError)
    }
  })

  it('allows once only after native confirmation; replay, cancelled waiters and bad responses never approve', async () => {
    const dialogs = []
    const native = deferred()
    const coordinator = createWorkspaceCheckConfirmations({ confirm: (request, context) => { dialogs.push({ request, context }); return native.promise } })
    const pending = coordinator.request({ ...base, details, isCurrent: () => true })
    await Promise.resolve()
    expect(dialogs).toHaveLength(1)
    expect(dialogs[0].request).toEqual(normalizeWorkspaceCheckRequest(details))
    expect(dialogs[0].context.signal.aborted).toBe(false)
    expect(coordinator.pendingCount()).toBe(1)
    const next = { ...base, requestId: 'request-2', details, isCurrent: () => true }
    const queued = coordinator.request(next)
    expect(coordinator.pendingCount()).toBe(2)
    expect(await coordinator.request(next)).toEqual({ approved: false, code: 'replayed' })
    expect(coordinator.cancel(next.requestId, { checkDigest: 'wrong' })).toBe(false)
    expect(coordinator.cancel(next.requestId, { owner: base.owner })).toBe(true)
    expect(await queued).toEqual({ approved: false, code: 'cancelled' })
    expect(await coordinator.request(next)).toEqual({ approved: false, code: 'replayed' })
    expect(dialogs).toHaveLength(1)
    native.resolve(true)
    const approved = await pending
    expect(approved).toEqual({
      approved: true,
      grant: { ...base, checkDigest: workspaceCheckDigest(details) },
    })
    expect(Object.isFrozen(approved.grant)).toBe(true)
    expect(coordinator.pendingCount()).toBe(0)
    expect(dialogs[0].context.signal.aborted).toBe(true)

    // The same host requestId can never open a second dialog or mint a second grant.
    const replay = await coordinator.request({ ...base, details, isCurrent: () => true })
    expect(replay).toEqual({ approved: false, code: 'replayed' })
    expect(dialogs).toHaveLength(1)

    // An explicit deny resolves with no grant.
    let deniedConfirm = false
    const denyCoordinator = createWorkspaceCheckConfirmations({
      confirm: async () => { deniedConfirm = true; return false },
    })
    const denied = await denyCoordinator.request({ ...base, requestId: 'deny-1', details, isCurrent: () => true })
    expect(denied).toEqual({ approved: false, code: 'denied' })
    expect(deniedConfirm).toBe(true)

    // An invalid request never invokes the native dialog; a throwing dialog is fail-closed.
    let invalidCalls = 0
    const invalidCoordinator = createWorkspaceCheckConfirmations({ confirm: async () => { invalidCalls++; return true } })
    expect(await invalidCoordinator.request({ ...base, requestId: 'bad', details: { ...details, warning: 'none' }, isCurrent: () => true }))
      .toEqual({ approved: false, code: 'invalid-request' })
    expect(invalidCalls).toBe(0)
    const throwing = createWorkspaceCheckConfirmations({ confirm: async () => { throw new Error('dialog failed') } })
    expect(await throwing.request({ ...base, requestId: 'throw', details, isCurrent: () => true }))
      .toEqual({ approved: false, code: 'dialog-error' })
  })

  it('shows one dialog per owner in FIFO order and binds each decision separately', async () => {
    const { coordinator, request, dialogs } = queueFixture()
    const first = request('first')
    const second = request('second')
    const third = request('third')
    const other = request('other', { owner: 'owner-2' })
    await Promise.resolve()
    expect(dialogs.map(d => d.checkId)).toEqual(['first', 'other'])
    expect(coordinator.pendingFor(base.owner).requestId).toBe('first')
    dialogs[0].resolve(false)
    expect(await first).toEqual({ approved: false, code: 'denied' })
    expect(dialogs.map(d => d.checkId)).toEqual(['first', 'other', 'second'])
    expect(coordinator.pendingFor(base.owner).requestId).toBe('second')
    dialogs[2].resolve('allow')
    expect(await second).toEqual({ approved: true, grant: {
      ...base, requestId: 'second', checkDigest: workspaceCheckDigest({ ...details, checkId: 'second' }),
    } })
    expect(dialogs[3].checkId).toBe('third')
    dialogs[3].resolve(true)
    expect((await third).grant.requestId).toBe('third')
    expect(coordinator.pendingFor(base.owner)).toBeNull()
    dialogs[1].resolve(false)
    expect(await other).toEqual({ approved: false, code: 'denied' })
    expect(coordinator.pendingCount()).toBe(0)
  })

  it('cancels all owner requests but waits for the old dialog to close and skips stale waiters', async () => {
    const { coordinator, request, dialogs } = queueFixture()
    const old = request('old')
    const queued = request('queued')
    await Promise.resolve()
    expect(coordinator.cancelOwner(base.owner, 'view-replaced')).toBe(true)
    expect(coordinator.cancelOwner(base.owner)).toBe(false)
    for (const result of await Promise.all([old, queued]))
      expect(result).toEqual({ approved: false, code: 'view-replaced' })
    expect(dialogs[0].signal.aborted).toBe(true)
    let current = true
    const stale = request('stale', { isCurrent: () => current })
    const fresh = request('fresh')
    current = false
    await Promise.resolve()
    expect(dialogs).toHaveLength(1)
    expect(coordinator.pendingFor(base.owner).requestId).toBe('stale')
    dialogs[0].resolve(true)
    expect(await stale).toEqual({ approved: false, code: 'stale' })
    expect(dialogs.map(d => d.checkId)).toEqual(['old', 'fresh'])
    dialogs[1].resolve(false)
    expect(await fresh).toEqual({ approved: false, code: 'denied' })
  })

  it('counts queue time against the same 120 second deadline, even after presentation', async () => {
    vi.useFakeTimers()
    try {
      const { coordinator, request, dialogs } = queueFixture()
      const first = request('first')
      const second = request('second')
      const waiting = request('waiting')
      await Promise.resolve()
      vi.advanceTimersByTime(90_000)
      dialogs[0].resolve(true)
      expect((await first).approved).toBe(true)
      expect(dialogs[1].checkId).toBe('second')
      vi.advanceTimersByTime(30_000)
      expect(coordinator.pendingCount()).toBe(0)
      for (const result of await Promise.all([second, waiting]))
        expect(result).toEqual({ approved: false, code: 'timeout' })
      expect(dialogs[1].signal.aborted).toBe(true)
      dialogs[1].resolve(true)
      await Promise.resolve()
      expect(dialogs).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels on host/stale/view cancellation, rejects late allow and mismatched cancel bindings, and resolves timeout deny', async () => {
    const dialog = deferred()
    let current = true
    const coordinator = createWorkspaceCheckConfirmations({ confirm: () => dialog.promise })
    const pending = coordinator.request({ ...base, details, isCurrent: () => current })
    await Promise.resolve()
    // Wrong binding cannot cancel the real one.
    expect(coordinator.cancel('request-1', { sessionId: 'wrong-session' })).toBe(false)
    expect(coordinator.pendingCount()).toBe(1)
    // The view is replaced; a late "Allow once" from the orphaned native dialog is rejected stale.
    current = false
    dialog.resolve(true)
    expect(await pending).toEqual({ approved: false, code: 'stale' })
    expect(coordinator.pendingCount()).toBe(0)
    // Cancelled request id cannot later be replayed with a fresh dialog.
    expect(await coordinator.request({ ...base, details, isCurrent: () => true })).toEqual({ approved: false, code: 'replayed' })

    const late = deferred()
    let lateCurrent = true
    const second = createWorkspaceCheckConfirmations({ confirm: () => late.promise })
    const secondPending = second.request({ ...base, requestId: 'late', details, isCurrent: () => lateCurrent })
    await Promise.resolve()
    expect(second.cancelOwner('owner-1', 'view-replaced')).toBe(true)
    lateCurrent = true
    late.resolve(true)
    expect(await secondPending).toEqual({ approved: false, code: 'view-replaced' })
    expect(second.pendingCount()).toBe(0)

    const closing = deferred()
    const third = createWorkspaceCheckConfirmations({ confirm: () => closing.promise })
    const thirdPending = third.request({ ...base, requestId: 'closing', details, isCurrent: () => true })
    const waiting = third.request({ ...base, requestId: 'waiting', details, isCurrent: () => true })
    await Promise.resolve()
    expect(third.cancelAll('window-closed')).toBe(2)
    closing.resolve(true)
    expect(await thirdPending).toEqual({ approved: false, code: 'window-closed' })
    expect(await waiting).toEqual({ approved: false, code: 'window-closed' })

    let lateTimeout
    const timed = createWorkspaceCheckConfirmations({
      confirm: () => new Promise((resolve) => { lateTimeout = resolve }),
      timeoutMs: 25,
    })
    const timedPending = timed.request({ ...base, requestId: 'timeout', details, isCurrent: () => true })
    expect(await timedPending).toEqual({ approved: false, code: 'timeout' })
    lateTimeout(true)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(timed.pendingCount()).toBe(0)
    expect(await timed.request({ ...base, requestId: 'timeout', details, isCurrent: () => true }))
      .toEqual({ approved: false, code: 'replayed' })
  })

  it('aborts pending and rejects new confirmations when the main lifetime closes', async () => {
    const lifetime = new AbortController()
    const dialog = deferred()
    let calls = 0
    const coordinator = createWorkspaceCheckConfirmations({
      confirm: () => { calls++; return dialog.promise },
      lifetime: lifetime.signal,
    })
    const pending = coordinator.request({ ...base, details, isCurrent: () => true })
    const waiting = coordinator.request({ ...base, requestId: 'waiting', details, isCurrent: () => true })
    await Promise.resolve()
    lifetime.abort()
    dialog.resolve(true)
    expect(await pending).toEqual({ approved: false, code: 'cancelled' })
    expect(await waiting).toEqual({ approved: false, code: 'cancelled' })
    expect(coordinator.pendingCount()).toBe(0)
    expect(await coordinator.request({ ...base, requestId: 'after-abort', details, isCurrent: () => true }))
      .toEqual({ approved: false, code: 'cancelled' })
    expect(calls).toBe(1)
  })
})
