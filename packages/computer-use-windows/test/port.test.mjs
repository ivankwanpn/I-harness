import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ConsentStore, NativeError, createConsentPort, createCua } from '@ih-neo/computer-use'
import { createWindowsNativeCuaPort } from '../src/index.ts'

const fakeWorker = fileURLToPath(new URL('./fake-worker.mjs', import.meta.url))
const ENV_KEYS = ['FAKE_WORKER_MODE', 'FAKE_WORKER_LOG', 'FAKE_DELAY_METHOD', 'FAKE_DELAY_MS', 'FAKE_HANG_METHOD']
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
const SECRET = 'SecretOwner'
const PORTS = []
const DIRS = []

afterEach(async () => {
  await Promise.allSettled(PORTS.splice(0).map((port) => port.dispose()))
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function makePort(env = {}, options = {}) {
  for (const key of ENV_KEYS) delete process.env[key]
  const dir = mkdtempSync(join(tmpdir(), 'ih-cua-windows-'))
  DIRS.push(dir)
  const log = join(dir, 'worker.log')
  process.env.FAKE_WORKER_LOG = log
  for (const [key, value] of Object.entries(env)) process.env[key] = String(value)
  const port = createWindowsNativeCuaPort({
    workerScript: fakeWorker,
    requestTimeoutMs: 3000,
    screenshotTimeoutMs: 3000,
    ...options,
  })
  PORTS.push(port)
  return { port, log }
}

function readLog(log) {
  if (!existsSync(log)) return []
  return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for worker event')
}

async function rejection(promise, code) {
  let failed
  try {
    await promise
  } catch (error) {
    failed = error
  }
  expect(failed).toBeInstanceOf(NativeError)
  expect(failed.name).toBe('NativeError')
  expect(failed.code).toBe(code)
  expect(failed.message).not.toContain(SECRET)
  expect(failed.message).not.toContain('private-notes')
  return failed
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function openAlpha(port) {
  const apps = await port.listApps()
  const alpha = apps.find((app) => app.name === 'Alpha Tool')
  const resolved = await port.resolveApp(alpha.id)
  const handle = await port.selectApp(resolved.id)
  const windows = await port.listWindows(handle)
  return { apps, alpha, resolved, handle, windows }
}

const describeWindows = process.platform === 'win32' ? describe : describe.skip

describeWindows('read-only Windows port (fake worker)', () => {
  it('reports read-only capabilities and reuses one handshaken worker', async () => {
    const { port, log } = makePort()
    const caps = await port.getCapabilities()
    expect(caps).toEqual({
      platform: 'windows',
      methods: ['listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot'],
      appLevelAccessibility: false,
      systemInput: false,
      keyboard: [],
      browser: false,
      coordinateSpace: 'screenshot-pixels',
      sessionLocked: null,
    })
    expect(Object.isFrozen(caps)).toBe(true)
    expect(Object.isFrozen(caps.methods)).toBe(true)
    expect(await port.getCapabilities()).toBe(caps)
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
  })

  it('discovers running apps, filters case-insensitively and mints opaque stable tokens', async () => {
    const { port } = makePort()
    const apps = await port.listApps()
    expect(apps.map((app) => app.name)).toEqual(['Alpha Tool', 'Beta Viewer', 'Duplicate Name', 'Duplicate Name'])
    expect(new Set(apps.map((app) => app.id)).size).toBe(4)
    for (const app of apps) {
      expect(app.id).toMatch(/^winapp\.1\.[0-9a-f]{24}$/)
      expect(app.id).not.toMatch(/Apps|alpha|beta|Duplicate/i)
      expect(app.identity).toBeNull()
      expect(app.isRunning).toBe(true)
      expect(Number.isSafeInteger(app.pid)).toBe(true)
    }
    expect((await port.findApps(null)).map((app) => app.name)).toEqual(apps.map((app) => app.name))
    expect((await port.findApps('')).map((app) => app.name)).toEqual(apps.map((app) => app.name))
    expect((await port.findApps('ALPHA tool')).map((app) => app.name)).toEqual(['Alpha Tool'])
    expect((await port.findApps('apps\\beta')).map((app) => app.name)).toEqual(['Beta Viewer'])
    expect((await port.findApps('zzz-no-match'))).toEqual([])
  })

  it('resolves tokens, absolute executable paths and exact names, refusing ambiguity', async () => {
    const { port } = makePort()
    const apps = await port.listApps()
    const alpha = apps[0]
    const beta = apps[1]
    const [dupOne, dupTwo] = apps.slice(2)
    expect(await port.resolveApp(alpha.id)).toEqual({
      id: alpha.id,
      name: 'Alpha Tool',
      attributes: { executable: ['C:\\Apps\\Alpha\\alpha.exe'] },
    })
    expect((await port.resolveApp('c:/apps/beta/beta.exe')).id).toBe(beta.id)
    expect((await port.resolveApp('C:\\APPS\\ALPHA\\ALPHA.EXE')).id).toBe(alpha.id)
    expect((await port.resolveApp('alpha.exe')).id).toBe(alpha.id)
    expect((await port.resolveApp('alpha tool')).id).toBe(alpha.id)
    expect((await port.resolveApp('C:\\Apps\\Dup\\one.exe')).id).toBe(dupOne.id)
    expect((await port.resolveApp('C:\\Apps\\Dup\\two.exe')).id).toBe(dupTwo.id)
    await rejection(port.resolveApp('Duplicate Name'), 'AMBIGUOUS_APP')
    await rejection(port.resolveApp('Duplicate'), 'APP_NOT_FOUND')
    await rejection(port.resolveApp('C:\\Apps\\Missing\\none.exe'), 'APP_NOT_FOUND')
    await rejection(port.resolveApp('winapp.1.000000000000000000000000'), 'STALE_APP')
    await rejection(port.resolveApp('   '), 'INVALID_ARGUMENT')
  })

  it('selects apps into opaque handles and maps per-handle window tokens to owned bounds', async () => {
    const { port } = makePort()
    const { alpha, handle, windows } = await openAlpha(port)
    expect(handle).toMatch(/^winhandle\.1\.1\.[0-9a-f]{12}$/)
    expect(windows).toHaveLength(2)
    expect(windows[0].title).toBe('Alpha Main')
    expect(windows[0].windowId).toMatch(/^winwindow\.1\.1\.[0-9a-f]{12}$/)
    expect(windows[0].windowId).not.toBe('a1b2')
    expect('title' in windows[1]).toBe(false)
    expect(await port.listWindows(handle)).toEqual(windows)
    expect(await port.windowSize(handle, windows[0].windowId)).toEqual({ width: 640, height: 480 })
    expect(await port.windowSize(handle, windows[1].windowId)).toEqual({ width: 200, height: 150 })

    const apps = await port.listApps()
    const beta = apps.find((app) => app.name === 'Beta Viewer')
    const betaHandle = await port.selectApp(beta.id)
    const betaWindows = await port.listWindows(betaHandle)
    expect(betaWindows).toHaveLength(1)
    expect(await port.windowSize(betaHandle, betaWindows[0].windowId)).toEqual({ width: 800, height: 600 })
    await rejection(port.windowSize(handle, betaWindows[0].windowId), 'STALE_WINDOW')
    await rejection(port.windowSize(betaHandle, windows[0].windowId), 'STALE_WINDOW')
    await rejection(port.windowSize(handle, 'winwindow.1.999.deadbeefdead'), 'STALE_WINDOW')
    await rejection(port.windowSize('winhandle.1.999.deadbeefdead', windows[0].windowId), 'STALE_APP')
    await rejection(port.windowSize('not-a-handle', windows[0].windowId), 'INVALID_ARGUMENT')
    await rejection(port.listWindows(''), 'INVALID_ARGUMENT')
    const secondAlphaHandle = await port.selectApp(alpha.id)
    expect(secondAlphaHandle).not.toBe(handle)
    await rejection(port.windowSize(secondAlphaHandle, windows[0].windowId), 'STALE_WINDOW')
    await rejection(port.selectApp('not-an-app-id'), 'APP_NOT_FOUND')
    await rejection(port.selectApp('winapp.1.000000000000000000000000'), 'STALE_APP')
  })

  it('reads bounded accessibility trees with snapshot-scoped opaque IDs and truthful flags', async () => {
    const { port } = makePort()
    const { handle, windows } = await openAlpha(port)
    const first = await port.readAccessibility(handle, windows[0].windowId, {})
    expect(first).toEqual({
      nodes: [{
        id: 'ax.1.1.0',
        role: 'window',
        name: 'Alpha Window',
        children: [
          { id: 'ax.1.1.1', role: 'group', name: 'Panel', children: [{ id: 'ax.1.1.2', role: 'button', name: 'OK' }] },
          { id: 'ax.1.1.3', role: 'button', name: 'Cancel' },
        ],
      }],
      truncated: false,
      hasUnreadableElements: false,
    })
    const second = await port.readAccessibility(handle, windows[0].windowId, { maxElements: 250, maxDepth: 8 })
    expect(second.nodes[0].id).toBe('ax.1.2.0')
    expect(JSON.stringify(second)).not.toContain('ax.1.1.')
    const limited = await port.readAccessibility(handle, windows[0].windowId, { maxElements: 2 })
    expect(limited.truncated).toBe(true)
    expect(limited.nodes[0].children).toHaveLength(1)
    expect(limited.nodes[0].children[0]).toEqual({ id: 'ax.1.3.1', role: 'group', name: 'Panel' })
    const shallow = await port.readAccessibility(handle, windows[0].windowId, { maxDepth: 1 })
    expect(shallow.truncated).toBe(true)
    expect(shallow.nodes[0].children).toEqual([
      { id: 'ax.1.4.1', role: 'group', name: 'Panel' },
      { id: 'ax.1.4.2', role: 'button', name: 'Cancel' },
    ])
    const clampless = await port.readAccessibility(handle, windows[0].windowId, { maxElements: 5000, maxDepth: 999 })
    expect(clampless.truncated).toBe(false)
    const partial = await port.readAccessibility(handle, windows[1].windowId, {})
    expect(partial.truncated).toBe(true)
    expect(partial.hasUnreadableElements).toBe(true)
    await rejection(port.readAccessibility(handle, undefined, {}), 'UNSUPPORTED_METHOD')
    await rejection(port.readAccessibility(handle, 'winwindow.1.999.deadbeefdead', {}), 'STALE_WINDOW')
    await rejection(port.readAccessibility(handle, windows[0].windowId, { maxElements: 0 }), 'INVALID_ARGUMENT')
    await rejection(port.readAccessibility(handle, windows[0].windowId, { maxDepth: -1 }), 'INVALID_ARGUMENT')
    await rejection(port.readAccessibility(handle, windows[0].windowId, { maxElements: 1.5 }), 'INVALID_ARGUMENT')
    await rejection(port.readAccessibility(handle, windows[0].windowId, undefined), 'INVALID_ARGUMENT')
  })

  it('validates worker accessibility payloads without leaking raw worker text', async () => {
    const { port } = makePort({ FAKE_WORKER_MODE: 'bad-ax' })
    const { handle, windows } = await openAlpha(port)
    await rejection(port.readAccessibility(handle, windows[0].windowId, {}), 'NATIVE_OPERATION')
    expect((await port.listApps())).toHaveLength(4)
  })

  it('stores screenshots only through the injected sink and validates PNG bytes', async () => {
    const calls = []
    const { port, log } = makePort({}, {
      saveAttachment: async (input) => {
        calls.push(input)
        return 'attachment-1'
      },
    })
    const { handle, windows } = await openAlpha(port)
    const shot = await port.screenshot(handle, windows[0].windowId)
    expect(shot).toEqual({ attachment: 'attachment-1', width: 1, height: 1 })
    expect(calls).toHaveLength(1)
    expect(calls[0].png).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(calls[0].png).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(calls[0].width).toBe(1)
    expect(calls[0].height).toBe(1)
    expect((await port.screenshot(handle, windows[0].windowId)).attachment).toBe('attachment-1')
    expect(calls).toHaveLength(2)
  })

  it('rejects screenshots without a sink before touching the worker', async () => {
    const { port, log } = makePort()
    const { handle, windows } = await openAlpha(port)
    await rejection(port.screenshot(handle, windows[0].windowId), 'SCREENSHOT_SINK_UNAVAILABLE')
    expect(readLog(log).filter((entry) => entry.method === 'screenshot')).toHaveLength(0)
  })

  it('rejects invalid PNG payloads and mismatched dimensions before calling the sink', async () => {
    for (const mode of ['bad-png', 'wrong-dims']) {
      let calls = 0
      const { port } = makePort({ FAKE_WORKER_MODE: mode }, {
        saveAttachment: () => {
          calls++
          return 'never'
        },
      })
      const { handle, windows } = await openAlpha(port)
      await rejection(port.screenshot(handle, windows[0].windowId), 'SCREENSHOT_INVALID')
      expect(calls).toBe(0)
    }
  })

  it('sanitizes sink failures and keeps the worker alive for later requests', async () => {
    const failures = [
      async () => { throw new Error('failed writing ' + SECRET + '\\private-notes.txt') },
      () => '',
      () => 42,
    ]
    for (const saveAttachment of failures) {
      const { port, log } = makePort({}, { saveAttachment })
      const { handle, windows } = await openAlpha(port)
      const error = await rejection(port.screenshot(handle, windows[0].windowId), 'SAVE_ATTACHMENT_FAILED')
      expect(error.message).not.toContain('failed writing')
      expect((await port.listApps())).toHaveLength(4)
      expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    }
  })

  it('serializes concurrent requests: one worker request in flight at a time', async () => {
    const { port, log } = makePort({ FAKE_DELAY_METHOD: 'listWindows', FAKE_DELAY_MS: '80' })
    const { handle, windows } = await openAlpha(port)
    const [listed, size, again] = await Promise.all([
      port.listWindows(handle),
      port.windowSize(handle, windows[0].windowId),
      port.listWindows(handle),
    ])
    expect(listed).toEqual(windows)
    expect(again).toEqual(windows)
    expect(size).toEqual({ width: 640, height: 480 })
    const starts = readLog(log).filter((entry) => entry.event === 'start' && entry.method === 'listWindows')
    expect(starts.length).toBeGreaterThanOrEqual(3)
    expect(starts.every((entry) => entry.active === 1)).toBe(true)
    expect(readLog(log).filter((entry) => entry.event === 'start').every((entry) => entry.active === 1)).toBe(true)
  })

  it('kills a timed-out worker, never retries, and invalidates every old token after replacement', async () => {
    const { port, log } = makePort(
      { FAKE_WORKER_MODE: 'timeout', FAKE_HANG_METHOD: 'windowSize' },
      { requestTimeoutMs: 180 },
    )
    const { alpha, handle, windows } = await openAlpha(port)
    const oldAx = await port.readAccessibility(handle, windows[0].windowId, {})
    const oldAxId = oldAx.nodes[0].id
    const started = Date.now()
    await rejection(port.windowSize(handle, windows[0].windowId), 'WORKER_TIMEOUT')
    expect(Date.now() - started).toBeLessThan(2000)
    const afterTimeout = readLog(log)
    expect(afterTimeout.filter((entry) => entry.method === 'windowSize' && entry.event === 'start')).toHaveLength(1)
    expect(afterTimeout.filter((entry) => entry.event === 'hang')).toHaveLength(1)
    expect(afterTimeout.filter((entry) => entry.event === 'boot')).toHaveLength(1)

    // The next call is a new request, not a retry: it starts a new worker session.
    const apps = await port.listApps()
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(2)
    expect(apps[0].id).toMatch(/^winapp\.2\./)
    expect(apps[0].id).not.toBe(alpha.id)
    await rejection(port.resolveApp(alpha.id), 'STALE_APP')
    await rejection(port.selectApp(alpha.id), 'STALE_APP')
    await rejection(port.listWindows(handle), 'STALE_APP')
    await rejection(port.windowSize(handle, windows[0].windowId), 'STALE_APP')
    await rejection(port.readAccessibility(handle, windows[0].windowId, {}), 'STALE_APP')
    await rejection(port.screenshot(handle, windows[0].windowId), 'SCREENSHOT_SINK_UNAVAILABLE')

    const resolvedAgain = await port.resolveApp(apps[0].id)
    const newHandle = await port.selectApp(resolvedAgain.id)
    const newWindows = await port.listWindows(newHandle)
    expect(newHandle).not.toBe(handle)
    expect(newWindows[0].windowId).not.toBe(windows[0].windowId)
    await rejection(port.windowSize(newHandle, windows[0].windowId), 'STALE_WINDOW')
    const newAx = await port.readAccessibility(newHandle, newWindows[0].windowId, {})
    expect(newAx.nodes[0].id).toMatch(/^ax\.2\.1\.0$/)
    expect(newAx.nodes[0].id).not.toBe(oldAxId)
  })

  it('uses the screenshot timeout for capture and leaves metadata timeouts unchanged', async () => {
    const { port, log } = makePort(
      { FAKE_WORKER_MODE: 'timeout', FAKE_HANG_METHOD: 'screenshot' },
      { requestTimeoutMs: 2000, screenshotTimeoutMs: 160, saveAttachment: () => 'never' },
    )
    const { handle, windows } = await openAlpha(port)
    const started = Date.now()
    await rejection(port.screenshot(handle, windows[0].windowId), 'WORKER_TIMEOUT')
    expect(Date.now() - started).toBeLessThan(1200)
    expect(readLog(log).filter((entry) => entry.event === 'hang')).toHaveLength(1)
  })

  it('times out a silent handshake and a crashing worker with sanitized errors', async () => {
    const silent = makePort({ FAKE_WORKER_MODE: 'no-ready' }, { requestTimeoutMs: 160 })
    const timedOut = await rejection(silent.port.getCapabilities(), 'WORKER_TIMEOUT')
    expect(timedOut.message).not.toContain('diagnostic')
    const crashing = makePort({ FAKE_WORKER_MODE: 'crash' })
    const { handle, windows } = await openAlpha(crashing.port)
    const crashed = await rejection(crashing.port.windowSize(handle, windows[0].windowId), 'WORKER_EXITED')
    expect(crashed.message).not.toContain('fatal')
    expect(readLog(crashing.log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    expect(await crashing.port.listApps()).toHaveLength(4)
    expect(readLog(crashing.log).filter((entry) => entry.event === 'boot')).toHaveLength(2)
    await rejection(crashing.port.windowSize(handle, windows[0].windowId), 'STALE_APP')
    const stderrOnly = makePort({ FAKE_WORKER_MODE: 'stderr-exit' })
    await rejection(stderrOnly.port.getCapabilities(), 'WORKER_EXITED')
  })

  it('rejects malformed, mismatched, oversized and invalid-handshake frames as WORKER_PROTOCOL', async () => {
    const badReady = makePort({ FAKE_WORKER_MODE: 'bad-ready' })
    await rejection(badReady.port.getCapabilities(), 'WORKER_PROTOCOL')
    for (const mode of ['malformed', 'wrong-id', 'oversize']) {
      const { port } = makePort({ FAKE_WORKER_MODE: mode })
      await rejection(port.listApps(), 'WORKER_PROTOCOL')
    }
  })

  it('maps worker error codes through an allowlist and ignores worker messages', async () => {
    let sinkCalls = 0
    const { port, log } = makePort({ FAKE_WORKER_MODE: 'errors' }, {
      saveAttachment: () => {
        sinkCalls++
        return 'never'
      },
    })
    const { handle, windows } = await openAlpha(port)
    await rejection(port.windowSize(handle, windows[0].windowId), 'WINDOW_NOT_FOUND')
    const unknown = await rejection(port.readAccessibility(handle, windows[0].windowId, {}), 'NATIVE_OPERATION')
    expect(unknown.message).not.toMatch(/SecretOwner|Users|private-notes/)
    await rejection(port.screenshot(handle, windows[0].windowId), 'SCREENSHOT_UNAVAILABLE')
    expect(sinkCalls).toBe(0)
    expect(await port.listApps()).toHaveLength(4)
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    const unknownCode = makePort({ FAKE_WORKER_MODE: 'unknown-code' })
    const unknownApps = await unknownCode.port.listApps()
    const unknownHandle = await unknownCode.port.selectApp(unknownApps[0].id)
    await rejection(unknownCode.port.listWindows(unknownHandle), 'NATIVE_OPERATION')
  })

  it('rejects malformed app and window payloads as sanitized NATIVE_OPERATION', async () => {
    const badApps = makePort({ FAKE_WORKER_MODE: 'bad-apps' })
    await rejection(badApps.port.listApps(), 'NATIVE_OPERATION')
    const badWindow = makePort({ FAKE_WORKER_MODE: 'bad-hwnd' })
    const listedBad = await badWindow.port.listApps()
    const badHandle = await badWindow.port.selectApp(listedBad[0].id)
    await rejection(badWindow.port.listWindows(badHandle), 'NATIVE_OPERATION')
  })

  it('guards every unsupported mutating entry point without contacting the worker', async () => {
    const { port, log } = makePort()
    const { handle } = await openAlpha(port)
    const before = readLog(log).length
    await rejection(port.launchApp('winapp.1.whatever'), 'UNSUPPORTED_METHOD')
    await rejection(port.activate(handle), 'UNSUPPORTED_METHOD')
    await rejection(port.activate(handle, 'winwindow.whatever'), 'UNSUPPORTED_METHOD')
    await rejection(port.show(handle), 'UNSUPPORTED_METHOD')
    await rejection(port.show(handle, 'winwindow.whatever'), 'UNSUPPORTED_METHOD')
    await rejection(port.dispatch(handle, 'winwindow.whatever', { method: 'click', target: { x: 1, y: 1 }, button: 'left', count: 1, modifiers: [], holdMs: 0, useSystemInput: false }), 'UNSUPPORTED_METHOD')
    await rejection(port.dispatch(handle, 'winwindow.whatever', { method: 'typeText', text: 'hello' }), 'UNSUPPORTED_METHOD')
    expect(readLog(log).length).toBe(before)
  })

  it('disposes idempotently, joins process exit and rejects queued or later calls', async () => {
    const { port, log } = makePort()
    expect(await port.listApps()).toHaveLength(4)
    const boot = readLog(log).find((entry) => entry.event === 'boot')
    expect(isAlive(boot.pid)).toBe(true)
    await Promise.all([port.dispose(), port.dispose()])
    await port.dispose()
    expect(isAlive(boot.pid)).toBe(false)
    await rejection(port.listApps(), 'DISPOSED')
    await rejection(port.getCapabilities(), 'DISPOSED')
    await rejection(port.selectApp('x'), 'DISPOSED')
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
  })

  it('dispose cancels an in-flight request and kills a worker that ignores EOF', async () => {
    const busy = makePort({ FAKE_DELAY_METHOD: 'listApps', FAKE_DELAY_MS: '2000' })
    const pending = rejection(busy.port.listApps(), 'DISPOSED')
    await waitFor(() => readLog(busy.log).some((entry) => entry.event === 'start' && entry.method === 'listApps'))
    const busyPid = readLog(busy.log).find((entry) => entry.event === 'boot').pid
    await busy.port.dispose()
    await pending
    expect(isAlive(busyPid)).toBe(false)

    const stubborn = makePort({ FAKE_WORKER_MODE: 'ignore-eof' })
    expect(await stubborn.port.listApps()).toHaveLength(4)
    const stubbornPid = readLog(stubborn.log).find((entry) => entry.event === 'boot').pid
    expect(isAlive(stubbornPid)).toBe(true)
    await stubborn.port.dispose()
    expect(isAlive(stubbornPid)).toBe(false)
  })

  it('integrates with the core facade, which blocks input before native dispatch', async () => {
    const asked = []
    const { port, log } = makePort({}, { saveAttachment: () => 'att-facade' })
    const store = new ConsentStore()
    const consent = createConsentPort(store, async (selector) => {
      asked.push(selector)
      return { decision: 'allow', remember: false }
    })
    const cua = createCua({ native: port, consent, session: { conversationId: 'c1' } })
    const caps = await cua.getCapabilities()
    expect(caps.methods).not.toContain('click')
    expect(caps.methods).not.toContain('launchApp')
    const state = await cua.getState()
    expect(state.apps).toHaveLength(4)
    expect(state.browsers).toEqual([])
    const app = await cua.getApp('Alpha Tool')
    expect(asked).toHaveLength(1)
    expect(asked[0].attributes).toEqual({ executable: ['C:\\Apps\\Alpha\\alpha.exe'] })
    const windows = await app.getWindows()
    expect(windows).toHaveLength(2)
    for (const call of [() => app.launch(), () => app.activate(), () => app.show(), () => app.getAccessibilityTree()]) {
      await expect(call()).rejects.toMatchObject({ name: 'CuaError', code: 'UNSUPPORTED_METHOD' })
    }
    const window = app.getWindow(windows[0].windowId)
    const tree = await window.getAccessibilityTree()
    expect(tree.nodes[0].role).toBe('window')
    expect(await window.getScreenshot()).toEqual({ attachment: 'att-facade', width: 1, height: 1 })
    await expect(window.click({ x: 10, y: 10 })).rejects.toMatchObject({ name: 'CuaError', code: 'UNSUPPORTED_METHOD' })
    await expect(window.typeText('nope')).rejects.toMatchObject({ name: 'CuaError', code: 'UNSUPPORTED_METHOD' })
    await expect(window.pressKey('a')).rejects.toMatchObject({ name: 'CuaError', code: 'UNSUPPORTED_METHOD' })
    const methods = readLog(log).filter((entry) => entry.event === 'start').map((entry) => entry.method)
    expect(methods.every((method) => ['listApps', 'listWindows', 'windowSize', 'readAccessibility', 'screenshot'].includes(method))).toBe(true)
  })
})

describe('platform guard and factory validation', () => {
  it('rejects every operation with WINDOWS_ONLY outside Windows without spawning a worker', async () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')
    for (const key of ENV_KEYS) delete process.env[key]
    const dir = mkdtempSync(join(tmpdir(), 'ih-cua-windows-'))
    DIRS.push(dir)
    const log = join(dir, 'worker.log')
    process.env.FAKE_WORKER_LOG = log
    Object.defineProperty(process, 'platform', { value: process.platform === 'win32' ? 'darwin' : 'linux', configurable: true })
    let port
    try {
      port = createWindowsNativeCuaPort({ workerScript: fakeWorker, saveAttachment: () => 'never' })
      PORTS.push(port)
      const calls = [
        () => port.getCapabilities(),
        () => port.listApps(),
        () => port.findApps(null),
        () => port.resolveApp('Alpha Tool'),
        () => port.selectApp('winapp.1.x'),
        () => port.launchApp('x'),
        () => port.activate('x'),
        () => port.show('x'),
        () => port.listWindows('x'),
        () => port.windowSize('x', 'y'),
        () => port.readAccessibility('x', 'y', {}),
        () => port.screenshot('x', 'y'),
        () => port.dispatch('x', 'y', { method: 'typeText', text: 'x' }),
      ]
      for (const call of calls) await rejection(call(), 'WINDOWS_ONLY')
      expect(existsSync(log)).toBe(false)
      await port.dispose()
    } finally {
      if (original !== undefined) Object.defineProperty(process, 'platform', original)
    }
  })

  it('validates timeouts, sink and worker options synchronously', () => {
    for (const value of [0, -1, 1.5, Number.NaN, 600001, '100']) {
      expect(() => createWindowsNativeCuaPort({ requestTimeoutMs: value })).toThrow(TypeError)
      expect(() => createWindowsNativeCuaPort({ screenshotTimeoutMs: value })).toThrow(TypeError)
    }
    expect(() => createWindowsNativeCuaPort({ saveAttachment: 'nope' })).toThrow(TypeError)
    expect(() => createWindowsNativeCuaPort({ workerScript: '' })).toThrow(TypeError)
    expect(() => createWindowsNativeCuaPort({ powershellPath: '   ' })).toThrow(TypeError)
    expect(() => createWindowsNativeCuaPort(null)).toThrow(TypeError)
    expect(() => createWindowsNativeCuaPort([])).toThrow(TypeError)
  })
})
