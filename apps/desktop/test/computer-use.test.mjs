import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable, readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { computerUseGrantsPath, createDesktopComputerUse } from '../src/computer-use.mjs'
import { startDesktopWorker } from '../src/worker.mjs'

const require = createRequire(import.meta.url)
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAAGElEQVR4nGNkYPitqvkYjph4xb8iI3Q+AIgAEL+UzqFgAAAAAElFTkSuQmCC'
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')
const PNG_WIDTH = 5
const PNG_HEIGHT = 3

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
    'getScreenshot',
  ])
  expect(item.actions).toContain('getScreenshot')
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
    label: '電腦使用 · 唯讀觀察與截圖',
  })
  expect(entry.description).toContain('無障礙文字')
  expect(entry.description).toContain('截圖傳送給模型')
  expect(entry.description).toContain('敏感內容')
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

it('binds the workspace image publisher, publishes validated screenshot PNG bytes, and clears the binding on close', async () => {
  const { workspace, home } = await fixture()
  const fake = fakeNative()
  let sink
  let savedId
  fake.native.screenshot = async () => {
    fake.state.calls.push({ method: 'screenshot', args: [] })
    savedId = await sink({ png: PNG_BYTES, width: PNG_WIDTH, height: PNG_HEIGHT })
    return { attachment: savedId, width: PNG_WIDTH, height: PNG_HEIGHT }
  }
  const nativeFactory = (saveAttachment) => {
    sink = saveAttachment
    return fake.native
  }
  const bus = events()
  const computerUse = await createDesktopComputerUse({
    workspace,
    home,
    emit: bus.emit,
    nativeFactory,
  })
  expect(sink).toBeUndefined()
  const mounted = await mountPackage(computerUse)
  const session = context('session-shot')
  expect(() => computerUse.bindWorkspace({})).toThrow(TypeError)

  // Unbound screenshots fail closed without a prompt or native work.
  const unbound = await mounted.service.execute('cua_observe', { action: 'getScreenshot' }, session)
  expect(unbound.errorCode).toBe('CUA_SCREENSHOT_PUBLISH_UNAVAILABLE')
  expect(unbound.images).toBeUndefined()
  expect(sink).toBeUndefined()
  expect(fake.state.calls).toEqual([])

  const published = []
  const ws = {
    async publishToolImages(sessionId, payloads, signal) {
      published.push({ sessionId, payloads, signal })
      const bytes = Buffer.from(payloads[0].bytes)
      return [
        {
          sha256: createHash('sha256').update(bytes).digest('hex'),
          mediaType: 'image/png',
          bytes: bytes.length,
          width: PNG_WIDTH,
          height: PNG_HEIGHT,
          name: 'screenshot.png',
        },
      ]
    },
  }
  computerUse.bindWorkspace(ws)
  const appRun = mounted.service.execute('cua_observe', { action: 'getApp', selector: 'Demo' }, session)
  const prompt = await bus.wait(
    (notice) => pendingItem(notice) && notice.item.sessionId === 'session-shot',
  )
  computerUse.answer({ requestId: prompt.item.requestId, sessionId: 'session-shot', decision: 'allow' })
  const app = await appRun
  expect(app.errorCode).toBeUndefined()
  const appHandle = JSON.parse(app.content).appHandle
  const windows = await mounted.service.execute(
    'cua_observe',
    { action: 'listWindows', appHandle },
    session,
  )
  expect(windows.errorCode).toBeUndefined()
  const windowId = JSON.parse(windows.content)[0].windowId
  const output = await mounted.service.execute(
    'cua_observe',
    { action: 'getScreenshot', appHandle, windowId },
    session,
  )
  expect(output.errorCode).toBeUndefined()
  expect(published).toHaveLength(1)
  expect(published[0].sessionId).toBe('session-shot')
  expect(published[0].signal).toBe(session.signal)
  expect(published[0].payloads).toHaveLength(1)
  expect(published[0].payloads[0].mediaType).toBe('image/png')
  expect(Buffer.from(published[0].payloads[0].bytes).equals(PNG_BYTES)).toBe(true)
  expect(JSON.parse(output.content)).toEqual({
    attachment: savedId,
    width: PNG_WIDTH,
    height: PNG_HEIGHT,
  })
  expect(JSON.parse(output.content).attachment).toMatch(/^cua-shot-[0-9a-f]{36}$/)
  expect(output.images).toEqual([
    {
      sha256: createHash('sha256').update(PNG_BYTES).digest('hex'),
      mediaType: 'image/png',
      bytes: PNG_BYTES.length,
      width: PNG_WIDTH,
      height: PNG_HEIGHT,
      name: 'screenshot.png',
    },
  ])
  expect(JSON.stringify(output)).not.toContain(PNG_BASE64)
  expect(fake.state.calls.filter((call) => call.method === 'screenshot')).toHaveLength(1)
  for (const method of ['dispatch', 'launchApp', 'activate', 'show']) {
    expect(fake.state.calls.some((call) => call.method === method), method).toBe(false)
  }

  await mounted.release()
  await computerUse.close()
  expect(fake.state.disposeCalls).toBe(1)
  const callsAfterClose = fake.state.calls.length
  const afterClose = await mounted.service.execute(
    'cua_observe',
    { action: 'getScreenshot', appHandle, windowId },
    session,
  )
  expect(afterClose.errorCode).toBe('CUA_SCREENSHOT_PUBLISH_UNAVAILABLE')
  expect(afterClose.images).toBeUndefined()
  expect(fake.state.calls).toHaveLength(callsAfterClose)
  expect(() => computerUse.bindWorkspace(ws)).toThrow(/closed/i)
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
