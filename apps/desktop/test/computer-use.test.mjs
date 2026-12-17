import { EventEmitter } from 'node:events'
import { mkdir, mkdtempDisposable, readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { computerUseGrantsPath, createDesktopComputerUse } from '../src/computer-use.mjs'
import { startDesktopWorker } from '../src/worker.mjs'

const require = createRequire(import.meta.url)

function fakeNative() {
  const state = {
    calls: [],
    disposeCalls: 0,
    selector: {
      id: 'app-demo',
      name: 'Demo',
      attributes: { aumid: ['DEMO.AUMID'], executable: ['C:\\fixture\\demo.exe'] },
    },
  }
  const record = (method, args) => {
    state.calls.push({ method, args })
  }
  return {
    state,
    native: {
      async getCapabilities() {
        record('getCapabilities', [])
        return {
          platform: 'win32',
          methods: ['listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot'],
          appLevelAccessibility: false,
          systemInput: false,
          keyboard: [],
          browser: false,
          coordinateSpace: 'screenshot-pixels',
          sessionLocked: false,
        }
      },
      async listApps() {
        record('listApps', [])
        return [{ id: 'app-demo', name: 'Demo', identity: null, isRunning: true }]
      },
      async findApps(query) {
        record('findApps', [query])
        return []
      },
      async resolveApp(selector) {
        record('resolveApp', [selector])
        return state.selector
      },
      async selectApp(appId) {
        record('selectApp', [appId])
        return 'raw-handle'
      },
      async listWindows() {
        record('listWindows', [])
        return [{ windowId: 'w1', title: 'Demo Window' }]
      },
      async windowSize() {
        return { width: 1, height: 1 }
      },
      async readAccessibility() {
        record('readAccessibility', [])
        return { nodes: [{ id: 'n1', role: 'button', name: 'Save' }], truncated: false }
      },
      async screenshot() {
        record('screenshot', [])
        throw Error('screenshots must not be requested')
      },
      async dispatch() {
        record('dispatch', [])
        throw Error('input must not be dispatched')
      },
      async dispose() {
        state.disposeCalls += 1
        record('dispose', [])
      },
    },
  }
}

async function fixture() {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-desktop-computer-use-'))
  const root = await realpath(scratch.path)
  const workspace = path.join(root, 'project')
  await mkdir(workspace)
  onTestFinished(() => scratch.remove())
  return { workspace, home: path.join(root, 'state'), root }
}

function events() {
  const log = []
  const waiters = new Set()
  const emit = (notice) => {
    log.push(notice)
    for (const waiter of [...waiters]) {
      if (waiter.match(notice)) {
        waiters.delete(waiter)
        waiter.resolve(notice)
      }
    }
  }
  const wait = (match) => {
    const existing = log.find(match)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve) => waiters.add({ match, resolve }))
  }
  return { log, emit, wait }
}

function pendingItem(notice) {
  return notice.type === 'computer-use/pending' && notice.item?.requestId
}

async function mountPackage(computerUse) {
  const disposers = []
  const service = await computerUse.toolPackage.mount({
    signal: new AbortController().signal,
    onDispose: (release) => disposers.push(release),
  })
  return {
    service,
    release: () => Promise.all(disposers.map((release) => release())),
  }
}

const context = (sessionId) => ({ sessionId, signal: new AbortController().signal })
const parse = (output) => JSON.parse(output.content)

it('round-trips a Desktop consent prompt with a fake native port and persists always-allow', async () => {
  const { workspace, home } = await fixture()
  const first = fakeNative()
  const bus = events()
  const computerUse = await createDesktopComputerUse({
    workspace,
    home,
    emit: bus.emit,
    native: first.native,
  })
  expect(computerUse.grantsPath).toBe(computerUseGrantsPath({ workspace, home }))
  expect(first.state.calls).toEqual([])
  const mounted = await mountPackage(computerUse)
  expect(first.state.calls).toEqual([])

  const running = mounted.service.execute(
    'cua_observe',
    { action: 'getApp', selector: 'Demo' },
    context('session-a'),
  )
  const notice = await bus.wait(pendingItem)
  const item = notice.item
  expect(item).toMatchObject({
    sessionId: 'session-a',
    name: 'Demo',
    executablePaths: ['C:\\fixture\\demo.exe'],
    readOnly: true,
  })
  expect(item.actions).toEqual([
    'getCapabilities',
    'listApps',
    'findApps',
    'getApp',
    'listWindows',
    'getAccessibilityTree',
  ])
  expect(item.actions).not.toContain('getScreenshot')
  expect(JSON.stringify(item)).not.toContain('DEMO.AUMID')
  expect(item.requestId).toMatch(/^[0-9a-f-]{36}$/)
  // Nothing is allowed before the operator answers.
  expect(first.state.calls.some((call) => call.method === 'selectApp')).toBe(false)
  expect(computerUse.pending()).toHaveLength(1)

  // Wrong view/session or unknown request ids cannot answer a pending prompt.
  expect(() =>
    computerUse.answer({ requestId: item.requestId, sessionId: 'other-session', decision: 'allow' }),
  ).toThrowError(expect.objectContaining({ code: 'COMPUTER_USE_REQUEST_UNKNOWN' }))
  expect(() => computerUse.answer({ requestId: 'unknown', decision: 'allow' })).toThrowError(
    expect.objectContaining({ code: 'COMPUTER_USE_REQUEST_UNKNOWN' }),
  )
  expect(() =>
    computerUse.answer({ requestId: item.requestId, sessionId: 'session-a', decision: 'allow-all' }),
  ).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }))
  expect(computerUse.pending()).toHaveLength(1)

  expect(
    computerUse.answer({ requestId: item.requestId, sessionId: 'session-a', decision: 'allow-always' }),
  ).toEqual({ requestId: item.requestId, sessionId: 'session-a' })
  const output = await running
  expect(output.errorCode).toBeUndefined()
  expect(parse(output).name).toBe('Demo')
  expect(computerUse.pending()).toEqual([])
  await bus.wait(
    (notice) =>
      notice.type === 'computer-use/pending' && notice.requestId === item.requestId && notice.item === null,
  )
  const saved = JSON.parse(await readFile(computerUse.grantsPath, 'utf8'))
  expect(saved).toEqual({
    version: 1,
    decisions: [
      {
        id: 'app-demo',
        name: 'Demo',
        decision: 'allow',
        attributes: { aumid: ['DEMO.AUMID'], executable: ['C:\\fixture\\demo.exe'] },
      },
    ],
  })

  // A fresh host-owned runtime reuses the saved decision without prompting.
  await mounted.release()
  await computerUse.close()
  const second = fakeNative()
  const secondBus = events()
  const reopened = await createDesktopComputerUse({
    workspace,
    home,
    emit: secondBus.emit,
    native: second.native,
  })
  expect(reopened.grantStatus()).toBe('ok')
  const again = await mountPackage(reopened)
  const reused = await again.service.execute(
    'cua_observe',
    { action: 'getApp', selector: 'Demo' },
    context('session-b'),
  )
  expect(reused.errorCode).toBeUndefined()
  expect(parse(reused).name).toBe('Demo')
  expect(secondBus.log.filter(pendingItem)).toEqual([])
  await again.release()
  await reopened.close()
  expect(first.state.disposeCalls).toBe(1)
  expect(second.state.disposeCalls).toBe(1)
})

it('handles deny, dismiss and close while a prompt is pending without hanging or leaking access', async () => {
  const { workspace, home } = await fixture()
  const fake = fakeNative()
  const bus = events()
  const computerUse = await createDesktopComputerUse({
    workspace,
    home,
    emit: bus.emit,
    native: fake.native,
  })
  const mounted = await mountPackage(computerUse)
  const session = context('session-c')
  const ask = () => mounted.service.execute('cua_observe', { action: 'getApp', selector: 'Demo' }, session)

  const deniedRun = ask()
  const deniedPrompt = await bus.wait(pendingItem)
  const seen = new Set([deniedPrompt.item.requestId])
  computerUse.answer({ requestId: deniedPrompt.item.requestId, decision: 'deny' })
  const denied = await deniedRun
  expect(denied.errorCode).toBe('APP_ACCESS_DENIED')
  expect(fake.state.calls.some((call) => call.method === 'selectApp')).toBe(false)

  const dismissedRun = ask()
  const dismissedPrompt = await bus.wait((notice) => pendingItem(notice) && !seen.has(notice.item.requestId))
  seen.add(dismissedPrompt.item.requestId)
  computerUse.answer({ requestId: dismissedPrompt.item.requestId, decision: 'dismissed' })
  const dismissed = await dismissedRun
  expect(dismissed.errorCode).toBe('APP_APPROVAL_DISMISSED')

  // Pending replay returns the still-unanswered sanitized prompt.
  const waitingRun = ask()
  const waitingPrompt = await bus.wait((notice) => pendingItem(notice) && !seen.has(notice.item.requestId))
  expect(computerUse.pending()).toEqual([waitingPrompt.item])

  // Closing the host dismisses the waiting prompt and drains the runtime.
  const closed = computerUse.close()
  const waiting = await waitingRun
  expect(waiting.errorCode).toBe('APP_APPROVAL_DISMISSED')
  await closed
  await computerUse.close()
  expect(fake.state.disposeCalls).toBe(1)
  expect(computerUse.pending()).toEqual([])
  expect(() =>
    computerUse.answer({ requestId: waitingPrompt.item.requestId, decision: 'allow' }),
  ).toThrowError(expect.objectContaining({ code: 'HOST_CLOSED' }))
  await mounted.release()
})

it('wires the default-off catalog entry into the Desktop host and lazy runtime lifecycle', async () => {
  const { workspace, home } = await fixture()
  const fake = fakeNative()
  const bus = events()
  const host = await createDesktopHost(
    { workspace, home, computerUseNative: fake.native },
    (notice) => bus.emit(notice),
  )
  onTestFinished(() => host.close().catch(() => {}))
  expect(fake.state.calls).toEqual([])

  const catalog = await host.request('extensions/list')
  const entry = catalog.entries.find((row) => row.id === 'computer-use')
  expect(entry).toMatchObject({
    id: 'computer-use',
    kind: 'optional',
    enabled: false,
    label: '電腦使用 · 唯讀觀察',
  })
  expect(entry.description).toContain('無障礙文字')
  expect(entry.description).toContain('不會取得畫面截圖')
  expect(entry.description).toContain('不能點擊、輸入')
  expect(catalog.snapshot.bundleIds).not.toContain('computer-use')
  await expect(
    stat(path.join(home, 'computer-use')).then(
      () => null,
      (error) => error.code,
    ),
  ).resolves.toBe('ENOENT')

  expect(await host.request('computer-use/pending')).toEqual({ items: [] })
  await expect(
    host.request('computer-use/answer', { requestId: 'missing', decision: 'allow' }),
  ).rejects.toMatchObject({ code: 'COMPUTER_USE_REQUEST_UNKNOWN' })

  const enabled = await host.request('extensions/change', {
    operationId: 'enable-computer-use',
    expectedRevision: catalog.snapshot.revision,
    bundleId: 'computer-use',
    action: 'enable',
  })
  expect(enabled.entries.find((row) => row.id === 'computer-use').enabled).toBe(true)
  expect(bus.log.some((notice) => notice.type === 'extensions/changed')).toBe(true)
  // No native provider call happens merely by opening or enabling the extension.
  expect(fake.state.calls).toEqual([])

  const disabled = await host.request('extensions/change', {
    operationId: 'disable-computer-use',
    expectedRevision: enabled.snapshot.revision,
    bundleId: 'computer-use',
    action: 'disable',
  })
  expect(disabled.entries.find((row) => row.id === 'computer-use').enabled).toBe(false)
  expect(fake.state.calls).toEqual([])

  await host.close()
  expect(fake.state.calls.map((call) => call.method)).toEqual(['dispose'])
  expect(fake.state.disposeCalls).toBe(1)
})

it('dispatches computer-use routes through the worker only for the live channel and keeps them out of home requests', async () => {
  const { desktopRequestKinds, homeRequestKinds } = require('../src/desktop-requests.cjs')
  expect(desktopRequestKinds).toContain('computer-use/pending')
  expect(desktopRequestKinds).toContain('computer-use/answer')
  expect(homeRequestKinds).not.toContain('computer-use/pending')
  expect(homeRequestKinds).not.toContain('computer-use/answer')
  const source = await readFile(path.join(import.meta.dirname, '../src/main.cjs'), 'utf8')
  expect(source).toContain('const allowed = desktopRequestKinds')
  expect(source).toContain('const homeRequests = new Set(homeRequestKinds)')

  class FakeIpc extends EventEmitter {
    connected = true
    sent = []
    exitCode = 0
    send(message, callback) {
      this.sent.push(message)
      callback?.()
    }
    disconnect() {
      this.connected = false
    }
    exit() {}
  }
  const ipc = new FakeIpc()
  const calls = []
  let closed = 0
  startDesktopWorker(ipc, async () => ({
    async request(kind, params) {
      calls.push({ kind, params })
      return { kind, params }
    },
    async close() {
      closed += 1
    },
  }))
  const waitFor = async (match) => {
    await vi.waitFor(() => expect(ipc.sent.some(match)).toBe(true))
    return ipc.sent.find(match)
  }
  const channel = 'workspace-channel'
  ipc.emit('message', { channel, kind: 'init', id: 1, config: {} })
  await waitFor((msg) => msg.channel === channel && msg.id === 1 && msg.ok === true)
  const answer = { requestId: 'req-1', sessionId: 'session-a', decision: 'allow-always' }
  ipc.emit('message', { channel, kind: 'computer-use/answer', id: 2, params: answer })
  const answered = await waitFor((msg) => msg.channel === channel && msg.id === 2)
  expect(answered).toMatchObject({ ok: true, value: { kind: 'computer-use/answer', params: answer } })
  ipc.emit('message', { channel, kind: 'computer-use/pending', id: 3, params: {} })
  const pending = await waitFor((msg) => msg.channel === channel && msg.id === 3)
  expect(pending).toMatchObject({ ok: true, value: { kind: 'computer-use/pending' } })
  expect(calls.map((call) => call.kind)).toEqual(['computer-use/answer', 'computer-use/pending'])
  ipc.emit('message', { channel, kind: 'shutdown', id: 4, params: {} })
  await waitFor((msg) => msg.channel === channel && msg.id === 4 && msg.ok === true)
  expect(closed).toBe(1)
})
