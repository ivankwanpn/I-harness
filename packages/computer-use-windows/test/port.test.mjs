import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ConsentStore, NativeError, createConsentPort, createCua } from '@ih-neo/computer-use'
import { createWindowsNativeCuaPort } from '../src/index.ts'

const fakeWorker = fileURLToPath(new URL('./fake-worker.mjs', import.meta.url))
const ENV_KEYS = [
  'FAKE_WORKER_MODE',
  'FAKE_WORKER_LOG',
  'FAKE_DELAY_METHOD',
  'FAKE_DELAY_MS',
  'FAKE_HANG_METHOD',
  'FAKE_LOCK_STATE',
  'FAKE_INPUT_ERROR',
  'FAKE_INPUT_RESULT',
  'FAKE_MINIMIZED_HWND',
  'FAKE_LIFECYCLE_RESULT',
  'FAKE_AX_SHAPE',
  'FAKE_ACTIVITY_RESULT',
  'FAKE_ACTIVITY_AGE_MS',
  'FAKE_ACTIVITY_NOW_TICK',
  'FAKE_ACTIVITY_LAST_TICK',
  'FAKE_RELEASE_RESULT',
  'FAKE_CRASH_METHOD',
]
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
  it('reports read-only capabilities, probes lock state and reuses one handshaken worker', async () => {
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
    const entries = readLog(log)
    const boot = entries.filter((entry) => entry.event === 'boot')
    expect(boot).toHaveLength(1)
    expect(boot[0].workerMode).toBe('read-only')
    expect(boot[0].inputEnabled).toBe(false)
    expect(entries.filter((entry) => entry.event === 'start' && entry.method === 'lockState')).toHaveLength(2)
    expect(entries.filter((entry) => entry.event === 'start' && ['mouseMove', 'click', 'drag', 'scroll', 'typeText', 'pressKey'].includes(entry.method))).toHaveLength(0)
  })

  it('re-probes lock state on every capability query and reports only the worker tri-state', async () => {
    for (const [setting, expected] of [['unlocked', false], ['locked', true], ['unknown', null]]) {
      const { port, log } = makePort({ FAKE_LOCK_STATE: setting })
      const caps = await port.getCapabilities()
      expect(caps.sessionLocked).toBe(expected)
      expect(caps.systemInput).toBe(false)
      expect(caps.methods).toEqual(['listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot'])
      expect(Object.isFrozen(caps)).toBe(true)
      expect(readLog(log).filter((entry) => entry.event === 'start' && entry.method === 'lockState')).toHaveLength(1)
    }
    const alternating = makePort({ FAKE_LOCK_STATE: 'alternate' })
    expect((await alternating.port.getCapabilities()).sessionLocked).toBe(false)
    expect((await alternating.port.getCapabilities()).sessionLocked).toBe(true)
    expect((await alternating.port.getCapabilities()).sessionLocked).toBeNull()
    expect((await alternating.port.getCapabilities()).sessionLocked).toBe(false)
    expect(readLog(alternating.log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    expect(readLog(alternating.log).filter((entry) => entry.event === 'start' && entry.method === 'lockState')).toHaveLength(4)
  })

  it('rejects malformed, missing and failed lock-state payloads with sanitized errors', async () => {
    for (const setting of ['malformed', 'missing', 'worker-error']) {
      const { port } = makePort({ FAKE_LOCK_STATE: setting })
      const error = await rejection(port.getCapabilities(), 'NATIVE_OPERATION')
      expect(error.message).not.toContain('SecretOwner')
    }
    const silent = makePort({ FAKE_WORKER_MODE: 'timeout', FAKE_HANG_METHOD: 'lockState' }, { requestTimeoutMs: 600 })
    const error = await rejection(silent.port.getCapabilities(), 'WORKER_TIMEOUT')
    expect(error.message).not.toContain('SecretOwner')
    const pids = readLog(silent.log).filter((entry) => entry.event === 'boot').map((entry) => entry.pid)
    expect(pids).toHaveLength(1)
    await waitFor(() => !isAlive(pids[0]))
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

  it('forwards only explicit, consistent state flags from the native observer', async () => {
    const { port } = makePort({ FAKE_WORKER_MODE: 'reported-state' })
    const { handle, windows } = await openAlpha(port)
    const tree = await port.readAccessibility(handle, windows[0].windowId, {})
    expect(tree.nodes[0]).not.toHaveProperty('states')
    expect(tree.nodes[0].children[0].states).toEqual(['expanded', 'selected'])
    expect(tree.nodes[0].children[1].states).toEqual(['unchecked'])
    const other = makePort({ FAKE_WORKER_MODE: 'bad-state' }).port
    const b = await openAlpha(other)
    await rejection(other.readAccessibility(b.handle, b.windows[0].windowId, {}), 'NATIVE_OPERATION')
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
      { requestTimeoutMs: 600 },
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
    await rejection(port.dispatch(handle, 'winwindow.whatever', { method: 'invoke', elementId: 'ax.1.1.0' }), 'UNSUPPORTED_METHOD')
    await rejection(port.dispatch(handle, 'winwindow.whatever', { method: 'performAction', elementId: 'ax.1.1.0', action: 'toggle' }), 'UNSUPPORTED_METHOD')
    await rejection(port.dispatch(handle, 'winwindow.whatever', { method: 'setValue', elementId: 'ax.1.1.0', value: 'x' }), 'UNSUPPORTED_METHOD')
    await rejection(port.dispatch(handle, 'winwindow.whatever', { method: 'selectText', elementId: 'ax.1.1.0', text: 'x', mode: 'select' }), 'UNSUPPORTED_METHOD')
    await rejection(port.dispatch(handle, 'winwindow.whatever', { method: 'toggleMouse', button: 'left', direction: 'down', useSystemInput: true }), 'UNSUPPORTED_METHOD')
    await rejection(port.dispatch(handle, 'winwindow.whatever', { method: 'sendKeyEvent', key: 'a', direction: 'down', useSystemInput: true }), 'UNSUPPORTED_METHOD')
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

  it('fails closed through the core facade when the reported lock state is unknown or locked', async () => {
    for (const [setting, expected] of [['unknown', null], ['locked', true]]) {
      const { port, log } = makePort({ FAKE_LOCK_STATE: setting }, { saveAttachment: () => 'att-facade' })
      const cua = createCua({
        native: port,
        consent: createConsentPort(new ConsentStore(), async () => ({ decision: 'allow', remember: false })),
        session: { conversationId: 'c-locked' },
      })
      const caps = await cua.getCapabilities()
      expect(caps.sessionLocked).toBe(expected)
      await expect(cua.getState()).rejects.toMatchObject({ name: 'CuaError', code: 'SESSION_LOCKED' })
      await expect(cua.getApp('Alpha Tool')).rejects.toMatchObject({ name: 'CuaError', code: 'SESSION_LOCKED' })
      const started = readLog(log).filter((entry) => entry.event === 'start').map((entry) => entry.method)
      expect(started).toEqual(['lockState'])
    }
  })

  it('integrates read-only default with the core facade once lock state is confirmed unlocked', async () => {
    const asked = []
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { saveAttachment: () => 'att-facade' })
    const store = new ConsentStore()
    const consent = createConsentPort(store, async (selector) => {
      asked.push(selector)
      return { decision: 'allow', remember: false }
    })
    const cua = createCua({ native: port, consent, session: { conversationId: 'c1' } })
    const caps = await cua.getCapabilities()
    expect(caps.sessionLocked).toBe(false)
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
    expect(methods.every((method) => ['lockState', 'listApps', 'listWindows', 'windowSize', 'readAccessibility', 'screenshot'].includes(method))).toBe(true)
    expect(readLog(log).filter((entry) => entry.event === 'input')).toHaveLength(0)
  })

  it('drives only system-routed input through the core facade when allowInput is enabled', async () => {
    const asked = []
    const gates = []
    let systemRequests = 0
    const { port, log } = makePort(
      { FAKE_LOCK_STATE: 'unlocked' },
      { allowInput: true, saveAttachment: () => 'att-facade-input' },
    )
    const cua = createCua({
      native: port,
      consent: createConsentPort(new ConsentStore(), async (selector) => {
        asked.push(selector)
        return { decision: 'allow', remember: false }
      }),
      session: { conversationId: 'c2' },
      requestSystemInput: async () => {
        systemRequests++
        return 'granted'
      },
      beforeInput: async (request) => {
        gates.push(request)
        return 'proceed'
      },
    })
    const caps = await cua.getCapabilities()
    expect(caps.sessionLocked).toBe(false)
    expect(caps.systemInput).toBe(true)
    expect(caps.keyboard).toEqual(['window'])
    expect(caps.methods).toEqual([
      'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot',
      'mouseMove', 'click', 'toggleMouse', 'drag', 'scroll', 'typeText', 'pressKey', 'sendKeyEvent',
      'invoke', 'performAction', 'setValue', 'selectText',
      'activate', 'show',
    ])
    const app = await cua.getApp('Alpha Tool')
    expect(asked).toHaveLength(1)
    const windows = await app.getWindows()
    const window = app.getWindow(windows[0].windowId)
    expect(await window.getScreenshot()).toEqual({ attachment: 'att-facade-input', width: 1, height: 1 })

    // A background click reaches the native port only to be refused; no fallback input is sent.
    await expect(window.click({ x: 500, y: 500, relative: true })).rejects.toMatchObject({
      name: 'NativeError',
      code: 'INPUT_ROUTE_UNSUPPORTED',
    })
    expect(readLog(log).filter((entry) => entry.event === 'input')).toHaveLength(0)
    expect(systemRequests).toBe(0)

    expect(await window.click({ x: 500, y: 500, relative: true }, { useSystemInput: true, button: 'right', count: 2, modifiers: ['control', 'shift'], holdMs: 25 })).toEqual({ dispatched: true })
    expect(systemRequests).toBe(1)
    expect(await window.typeText('A\u{1F600}')).toEqual({ dispatched: true })
    expect(await window.scroll({ x: 500, y: 500, relative: true }, { x: 0, y: 120 })).toEqual({ dispatched: true })
    expect(await window.mouseMove({ x: 250, y: 250, relative: true }, { useSystemInput: true })).toEqual({ dispatched: true })
    expect(await window.drag({ x: 100, y: 100, relative: true }, { x: 200, y: 200, relative: true }, { useSystemInput: true, button: 'middle', modifiers: ['win'] })).toEqual({ dispatched: true })
    expect(await window.pressKey('S', ['ctrl', 'shift'], { useSystemInput: true })).toEqual({ dispatched: true })
    await expect(window.toggleMouse('right', 'down')).rejects.toMatchObject({
      name: 'NativeError',
      code: 'INPUT_ROUTE_UNSUPPORTED',
    })
    expect(await window.toggleMouse('left', 'down', { useSystemInput: true })).toEqual({ dispatched: true })
    expect(await window.mouseMove({ x: 260, y: 240, relative: true }, { useSystemInput: true })).toEqual({ dispatched: true })
    expect(await window.toggleMouse('left', 'up')).toEqual({ dispatched: true })
    expect(await window.sendKeyEvent('a', 'down', { useSystemInput: true })).toEqual({ dispatched: true })
    expect(await window.sendKeyEvent('a', 'up', { useSystemInput: true })).toEqual({ dispatched: true })
    expect(systemRequests).toBe(1)
    expect(gates).toEqual([
      { method: 'click', useSystemInput: false },
      { method: 'click', useSystemInput: true },
      { method: 'typeText', useSystemInput: true },
      { method: 'scroll', useSystemInput: true },
      { method: 'mouseMove', useSystemInput: true },
      { method: 'drag', useSystemInput: true },
      { method: 'pressKey', useSystemInput: true },
      { method: 'toggleMouse', useSystemInput: false },
      { method: 'toggleMouse', useSystemInput: true },
      { method: 'mouseMove', useSystemInput: true },
      { method: 'toggleMouse', useSystemInput: false },
      { method: 'sendKeyEvent', useSystemInput: true },
      { method: 'sendKeyEvent', useSystemInput: true },
    ])
    const inputs = readLog(log).filter((entry) => entry.event === 'input')
    expect(inputs.map((entry) => entry.method)).toEqual([
      'click', 'typeText', 'scroll', 'mouseMove', 'drag', 'pressKey',
      'toggleMouse', 'mouseMove', 'toggleMouse', 'sendKeyEvent', 'sendKeyEvent',
    ])
    expect(inputs[0].params).toMatchObject({ hwnd: 'a1b2', path: 'C:\\Apps\\Alpha\\alpha.exe', x: 320, y: 240, button: 'right', count: 2, modifiers: [0xa2, 0xa0], holdMs: 25 })
    expect(inputs[1].params.text).toBe('A\u{1F600}')
    expect(inputs[2].params).toMatchObject({ x: 320, y: 240, verticalSteps: 1, horizontalSteps: 0 })
    expect(inputs[3].params).toMatchObject({ x: 160, y: 120 })
    expect(inputs[4].params).toMatchObject({ fromX: 64, fromY: 48, toX: 128, toY: 96, button: 'middle', modifiers: [0x5b] })
    expect(inputs[5].params).toMatchObject({ vk: 0x53, modifiers: [0xa2, 0xa0] })
    expect(inputs[6].params).toMatchObject({ hwnd: 'a1b2', path: 'C:\\Apps\\Alpha\\alpha.exe', button: 'left', direction: 'down' })
    expect(inputs[7].params).toMatchObject({ hwnd: 'a1b2', path: 'C:\\Apps\\Alpha\\alpha.exe', x: 166, y: 115 })
    expect(inputs[8].params).toMatchObject({ hwnd: 'a1b2', path: 'C:\\Apps\\Alpha\\alpha.exe', button: 'left', direction: 'up' })
    expect(inputs[9].params).toMatchObject({ hwnd: 'a1b2', path: 'C:\\Apps\\Alpha\\alpha.exe', vk: 0x41, direction: 'down' })
    expect(inputs[10].params).toMatchObject({ hwnd: 'a1b2', path: 'C:\\Apps\\Alpha\\alpha.exe', vk: 0x41, direction: 'up' })
    await expect(window.paste('no')).rejects.toMatchObject({ name: 'CuaError', code: 'UNSUPPORTED_METHOD' })
    expect(readLog(log).filter((entry) => entry.event === 'input')).toHaveLength(11)
  })

  it('requires operator system-input approval before the core facade dispatches allowInput work', async () => {
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true, saveAttachment: () => 'att' })
    const cua = createCua({
      native: port,
      consent: createConsentPort(new ConsentStore(), async () => ({ decision: 'allow', remember: false })),
      session: { conversationId: 'c3' },
      requestSystemInput: async () => 'denied',
      beforeInput: async () => 'proceed',
    })
    const app = await cua.getApp('Alpha Tool')
    const windows = await app.getWindows()
    const window = app.getWindow(windows[0].windowId)
    await expect(window.click({ x: 10, y: 10 }, { useSystemInput: true })).rejects.toMatchObject({ name: 'CuaError', code: 'SYSTEM_INPUT_DENIED' })
    await expect(window.typeText('x')).rejects.toMatchObject({ name: 'CuaError', code: 'SYSTEM_INPUT_DENIED' })
    await expect(window.scroll({ x: 500, y: 500, relative: true }, { x: 0, y: 120 })).rejects.toMatchObject({ name: 'CuaError', code: 'SYSTEM_INPUT_DENIED' })
    expect(readLog(log).filter((entry) => entry.event === 'input')).toHaveLength(0)
  })
})

const INPUT_METHODS = ['mouseMove', 'click', 'drag', 'scroll', 'typeText', 'pressKey']

function clickCall(overrides = {}) {
  return {
    method: 'click',
    target: { x: 100, y: 80 },
    button: 'left',
    count: 1,
    modifiers: [],
    holdMs: 0,
    useSystemInput: true,
    ...overrides,
  }
}
function dragCall(overrides = {}) {
  return {
    method: 'drag',
    from: { x: 20, y: 30 },
    to: { x: 200, y: 160 },
    button: 'left',
    modifiers: [],
    useSystemInput: true,
    ...overrides,
  }
}
function pressCall(key, modifiers = [], overrides = {}) {
  return { method: 'pressKey', key, modifiers, useSystemInput: true, ...overrides }
}
function toggleCall(button, direction, overrides = {}) {
  return { method: 'toggleMouse', button, direction, ...overrides }
}
function keyEventCall(key, direction, overrides = {}) {
  return { method: 'sendKeyEvent', key, direction, useSystemInput: true, ...overrides }
}
function inputLog(log) {
  return readLog(log).filter((entry) => entry.event === 'input')
}
function workerInputStarts(log) {
  return readLog(log).filter((entry) => entry.event === 'start' && INPUT_METHODS.includes(entry.method))
}

describeWindows('opt-in guarded system input (fake worker)', () => {
  it('advertises guarded input methods including held toggles with explicit worker input mode', async () => {
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    const caps = await port.getCapabilities()
    expect(caps).toEqual({
      platform: 'windows',
      methods: [
        'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot',
        'mouseMove', 'click', 'toggleMouse', 'drag', 'scroll', 'typeText', 'pressKey', 'sendKeyEvent',
        'invoke', 'performAction', 'setValue', 'selectText',
        'activate', 'show',
      ],
      appLevelAccessibility: false,
      systemInput: true,
      keyboard: ['window'],
      browser: false,
      coordinateSpace: 'screenshot-pixels',
      sessionLocked: false,
    })
    expect(Object.isFrozen(caps)).toBe(true)
    expect(Object.isFrozen(caps.methods)).toBe(true)
    expect(Object.isFrozen(caps.keyboard)).toBe(true)
    expect(caps.methods).toContain('toggleMouse')
    expect(caps.methods).toContain('sendKeyEvent')
    expect(caps.methods).toHaveLength(20)
    for (const excluded of ['paste', 'launchApp']) {
      expect(caps.methods).not.toContain(excluded)
    }
    expect(await port.getCapabilities()).toBe(caps)
    const boot = readLog(log).filter((entry) => entry.event === 'boot')
    expect(boot).toHaveLength(1)
    expect(boot[0].workerMode).toBe('input')
    expect(boot[0].inputEnabled).toBe(true)

    const explicitFalse = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: false })
    const readOnlyCaps = await explicitFalse.port.getCapabilities()
    expect(readOnlyCaps.methods).toEqual(['listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot'])
    expect(readOnlyCaps.systemInput).toBe(false)
    expect(readOnlyCaps.keyboard).toEqual([])
    expect(readOnlyCaps.sessionLocked).toBe(false)
    const readOnlyBoot = readLog(explicitFalse.log).find((entry) => entry.event === 'boot')
    expect(readOnlyBoot.workerMode).toBe('read-only')
    expect(readOnlyBoot.inputEnabled).toBe(false)
  })

  it('rejects a ready frame that does not confirm the requested input mode', async () => {
    for (const mode of ['wrong-input-ready', 'missing-input-ready']) {
      const readOnly = makePort({ FAKE_WORKER_MODE: mode })
      await rejection(readOnly.port.getCapabilities(), 'WORKER_PROTOCOL')
      const input = makePort({ FAKE_WORKER_MODE: mode }, { allowInput: true })
      await rejection(input.port.getCapabilities(), 'WORKER_PROTOCOL')
    }
  })

  it('still refuses launch, paste and unknown dispatch methods before the worker', async () => {
    const { port, log } = makePort({}, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const before = readLog(log).length
    const calls = [
      { method: 'paste', text: 'x' },
      { method: 'notARealMethod' },
    ]
    for (const call of calls) await rejection(port.dispatch(handle, windowId, call), 'UNSUPPORTED_METHOD')
    await rejection(port.launchApp('winapp.1.whatever'), 'UNSUPPORTED_METHOD')
    expect(readLog(log).length).toBe(before)
  })

  it('rejects background-only routes for the explicit methods without fallback or worker contact', async () => {
    const { port, log } = makePort({}, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const before = readLog(log).length
    const calls = [
      { method: 'mouseMove', target: { x: 10, y: 10 } },
      { method: 'mouseMove', target: { x: 10, y: 10 }, useSystemInput: false },
      clickCall({ useSystemInput: false }),
      clickCall({ useSystemInput: undefined }),
      dragCall({ useSystemInput: false }),
      dragCall({ useSystemInput: undefined }),
      pressCall('a', [], { useSystemInput: false }),
      pressCall('a', [], { useSystemInput: undefined }),
    ]
    for (const call of calls) {
      const error = await rejection(port.dispatch(handle, windowId, call), 'INPUT_ROUTE_UNSUPPORTED')
      expect(error.message).toContain('useSystemInput: true')
    }
    await rejection(port.dispatch(handle, windowId, clickCall({ useSystemInput: 'yes' })), 'INVALID_ARGUMENT')
    expect(readLog(log).length).toBe(before)
    expect(inputLog(log)).toHaveLength(0)
  })

  it('maps every supported system call and always-system text and scroll precisely', async () => {
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const calls = [
      { method: 'mouseMove', target: { x: 12.5, y: 34 }, useSystemInput: true },
      clickCall({ button: 'right', count: 2, modifiers: ['control', 'shift', 'ctrl'], holdMs: 250 }),
      clickCall({ target: { x: 0, y: 0 }, button: 'middle', modifiers: ['alt', 'win'] }),
      dragCall({ modifiers: ['shift'] }),
      { method: 'scroll', target: { x: 50, y: 60 }, delta: { x: 0, y: 120 } },
      { method: 'scroll', target: { x: 50, y: 60 }, delta: { x: -250, y: 239 } },
      { method: 'scroll', target: { x: 50, y: 60 }, delta: { x: 0, y: -120 } },
      { method: 'scroll', target: { x: 50, y: 60 }, delta: { x: 120, y: 0 }, useSystemInput: false },
      { method: 'typeText', text: 'Hi \u00e9 \u{1F600}' },
      { method: 'typeText', text: 'abc', useSystemInput: false },
      pressCall('S', ['ctrl', 'shift']),
      pressCall('enter'),
      pressCall('PageUp'),
      pressCall('ArrowRight', ['alt']),
      pressCall('F12'),
      pressCall('Numpad7'),
      pressCall('-'),
      pressCall(' '),
      pressCall('ctrl'),
      pressCall('Control'),
      pressCall('Escape'),
      pressCall('Backspace'),
      pressCall('Delete'),
      pressCall('Home'),
      pressCall('End'),
      pressCall('Tab'),
      pressCall('CapsLock'),
      pressCall('PrintScreen'),
      pressCall('ContextMenu'),
      pressCall('NumpadDivide'),
    ]
    for (const call of calls) {
      const result = await port.dispatch(handle, windowId, call)
      expect(result).toEqual({ dispatched: true })
    }
    const entries = inputLog(log)
    expect(entries.map((entry) => entry.method)).toEqual([
      'mouseMove', 'click', 'click', 'drag', 'scroll', 'scroll', 'scroll', 'scroll',
      'typeText', 'typeText',
      'pressKey', 'pressKey', 'pressKey', 'pressKey', 'pressKey', 'pressKey', 'pressKey',
      'pressKey', 'pressKey', 'pressKey', 'pressKey', 'pressKey', 'pressKey', 'pressKey',
      'pressKey', 'pressKey', 'pressKey', 'pressKey', 'pressKey', 'pressKey',
    ])
    const base = { hwnd: 'a1b2', path: 'C:\\Apps\\Alpha\\alpha.exe' }
    expect(entries[0].params).toEqual({ ...base, x: 12.5, y: 34 })
    expect(entries[1].params).toEqual({ ...base, x: 100, y: 80, button: 'right', count: 2, modifiers: [0xa2, 0xa0], holdMs: 250 })
    expect(entries[2].params).toEqual({ ...base, x: 0, y: 0, button: 'middle', count: 1, modifiers: [0xa4, 0x5b], holdMs: 0 })
    expect(entries[3].params).toEqual({ ...base, fromX: 20, fromY: 30, toX: 200, toY: 160, button: 'left', modifiers: [0xa0] })
    expect(entries[4].params).toEqual({ ...base, x: 50, y: 60, verticalSteps: 1, horizontalSteps: 0 })
    expect(entries[5].params).toEqual({ ...base, x: 50, y: 60, verticalSteps: 2, horizontalSteps: -2 })
    expect(entries[6].params).toEqual({ ...base, x: 50, y: 60, verticalSteps: -1, horizontalSteps: 0 })
    expect(entries[7].params).toEqual({ ...base, x: 50, y: 60, verticalSteps: 0, horizontalSteps: 1 })
    expect(entries[8].params).toEqual({ ...base, text: 'Hi \u00e9 \u{1F600}' })
    expect(entries[9].params).toEqual({ ...base, text: 'abc' })
    const keys = entries.slice(10).map((entry) => entry.params)
    expect(keys.map((params) => [params.vk, params.modifiers])).toEqual([
      [0x53, [0xa2, 0xa0]],
      [0x0d, []],
      [0x21, []],
      [0x27, [0xa4]],
      [0x7b, []],
      [0x67, []],
      [0xbd, []],
      [0x20, []],
      [0xa2, []],
      [0xa2, []],
      [0x1b, []],
      [0x08, []],
      [0x2e, []],
      [0x24, []],
      [0x23, []],
      [0x09, []],
      [0x14, []],
      [0x2c, []],
      [0x5d, []],
      [0x6f, []],
    ])
    for (const params of keys) expect(params).toMatchObject(base)
  })

  it('rejects unsupported keys, modifiers, values and coordinates before touching the worker', async () => {
    const { port, log } = makePort({}, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const before = readLog(log).length
    const unsupported = [
      pressCall('NotAKey'),
      pressCall('F25'),
      pressCall('+'),
      pressCall('Hyper'),
      pressCall('a', ['win']),
      pressCall('a', ['hyper']),
      pressCall('a', ['control', 'meta']),
      clickCall({ button: 'back' }),
      clickCall({ modifiers: ['hyper'] }),
      dragCall({ button: 'side' }),
      dragCall({ modifiers: ['meta'] }),
    ]
    for (const call of unsupported) await rejection(port.dispatch(handle, windowId, call), 'UNSUPPORTED_INPUT')
    const invalid = [
      null,
      [],
      {},
      { method: 7 },
      pressCall(''),
      pressCall('x'.repeat(65)),
      pressCall(42),
      pressCall('a', 'ctrl'),
      pressCall('a', Array.from({ length: 17 }, () => 'ctrl')),
      pressCall('a', [1]),
      clickCall({ target: { elementId: 'ax.1.1.0' } }),
      clickCall({ target: { relative: true, x: 10, y: 10 } }),
      clickCall({ target: { x: -1, y: 5 } }),
      clickCall({ target: { x: 10, y: Number.NaN } }),
      clickCall({ target: { x: Number.POSITIVE_INFINITY, y: 5 } }),
      clickCall({ target: { x: 65536, y: 5 } }),
      clickCall({ target: null }),
      clickCall({ button: 5 }),
      clickCall({ count: 3 }),
      clickCall({ count: 0 }),
      clickCall({ count: 1.5 }),
      clickCall({ modifiers: 'ctrl' }),
      clickCall({ modifiers: [1] }),
      clickCall({ holdMs: -1 }),
      clickCall({ holdMs: 5001 }),
      clickCall({ holdMs: 1.5 }),
      clickCall({ holdMs: '10' }),
      dragCall({ from: { elementId: 'ax.1.1.0' } }),
      dragCall({ to: { x: 1, y: Number.NaN } }),
      dragCall({ from: undefined }),
      dragCall({ modifiers: 'shift' }),
      { method: 'mouseMove', target: { x: -0.5, y: 1 }, useSystemInput: true },
      { method: 'scroll', target: { x: -1, y: 1 }, delta: { x: 0, y: 120 } },
      { method: 'scroll', target: { x: 10, y: 10 }, delta: { x: 0, y: Number.NaN } },
      { method: 'scroll', target: { x: 10, y: 10 }, delta: { x: Number.POSITIVE_INFINITY, y: 0 } },
      { method: 'scroll', target: { x: 10, y: 10 }, delta: { x: '0', y: 120 } },
      { method: 'scroll', target: { x: 10, y: 10 }, delta: null },
      { method: 'scroll', target: { x: 10, y: 10 }, delta: { x: 0, y: 0 } },
      { method: 'scroll', target: { x: 10, y: 10 }, delta: { x: 1, y: 0 } },
      { method: 'scroll', target: { x: 10, y: 10 }, delta: { x: 0, y: 1 } },
      { method: 'scroll', target: { x: 10, y: 10 }, delta: { x: 0, y: 12600 } },
      { method: 'scroll', target: { x: 10, y: 10 }, delta: { x: -12600, y: 0 } },
      { method: 'scroll', target: { x: 10, y: 10 } },
      { method: 'typeText', text: '' },
      { method: 'typeText', text: 5 },
      { method: 'typeText', text: null },
      { method: 'typeText' },
      { method: 'typeText', text: 'x'.repeat(4097) },
    ]
    for (const call of invalid) await rejection(port.dispatch(handle, windowId, call), 'INVALID_ARGUMENT')
    expect(readLog(log).length).toBe(before)
    expect(inputLog(log)).toHaveLength(0)
  })

  it('lets the worker reject out-of-window coordinates with a sanitized error', async () => {
    const { port, log } = makePort({}, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    await rejection(port.dispatch(handle, windows[0].windowId, clickCall({ target: { x: 640, y: 10 } })), 'INVALID_ARGUMENT')
    await rejection(port.dispatch(handle, windows[0].windowId, clickCall({ target: { x: 10, y: 480 } })), 'INVALID_ARGUMENT')
    await rejection(port.dispatch(handle, windows[0].windowId, dragCall({ to: { x: 640, y: 10 } })), 'INVALID_ARGUMENT')
    await rejection(port.dispatch(handle, windows[1].windowId, { method: 'mouseMove', target: { x: 200, y: 10 }, useSystemInput: true }), 'INVALID_ARGUMENT')
    expect(inputLog(log)).toHaveLength(4)
    expect(await port.dispatch(handle, windows[1].windowId, { method: 'mouseMove', target: { x: 199, y: 149 }, useSystemInput: true })).toEqual({ dispatched: true })
    expect(inputLog(log)[4].params).toMatchObject({ hwnd: 'c3d4', x: 199, y: 149 })
  })

  it('sanitizes worker input failures, keeps the worker alive and maps only allowlisted codes', async () => {
    for (const [setting, expected] of [
      ['INPUT_FAILED', 'INPUT_FAILED'],
      ['TARGET_NOT_FOREGROUND', 'TARGET_NOT_FOREGROUND'],
      ['WINDOW_MINIMIZED', 'WINDOW_MINIMIZED'],
      ['UNSUPPORTED_INPUT', 'UNSUPPORTED_INPUT'],
      ['WINDOW_NOT_FOUND', 'WINDOW_NOT_FOUND'],
      ['FUTURE_UNKNOWN_CODE', 'NATIVE_OPERATION'],
    ]) {
      const { port, log } = makePort({ FAKE_INPUT_ERROR: setting }, { allowInput: true })
      const { handle, windows } = await openAlpha(port)
      const first = await rejection(port.dispatch(handle, windows[0].windowId, clickCall()), expected)
      expect(first.message).not.toContain('Users')
      const second = await rejection(port.dispatch(handle, windows[0].windowId, clickCall()), expected)
      expect(second.message).not.toContain('Users')
      expect(workerInputStarts(log).filter((entry) => entry.method === 'click')).toHaveLength(2)
      expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
      expect(await port.listApps()).toHaveLength(4)
    }
  })

  it('rejects malformed or incomplete input acknowledgements without retrying or claiming dispatch', async () => {
    const minimal = makePort({ FAKE_INPUT_RESULT: 'missing-events' }, { allowInput: true })
    const minimalSession = await openAlpha(minimal.port)
    expect(await minimal.port.dispatch(minimalSession.handle, minimalSession.windows[0].windowId, clickCall())).toEqual({ dispatched: true })
    expect(inputLog(minimal.log)).toHaveLength(1)
    expect(readLog(minimal.log).filter((entry) => entry.event === 'boot')).toHaveLength(1)

    const results = [
      'missing-dispatched', 'false-dispatched', 'string-dispatched', 'zero-events', 'negative-events',
      'string-events', 'fractional-events', 'null-result', 'array-result',
    ]
    for (const result of results) {
      const { port, log } = makePort({ FAKE_INPUT_RESULT: result }, { allowInput: true })
      const { handle, windows } = await openAlpha(port)
      const error = await rejection(port.dispatch(handle, windows[0].windowId, clickCall()), 'NATIVE_OPERATION')
      expect(error.message).not.toContain('Users')
      expect(workerInputStarts(log).filter((entry) => entry.method === 'click')).toHaveLength(1)
      expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
      expect(await port.listApps()).toHaveLength(4)
    }
  })

  it('turns an input worker crash into sanitized WORKER_EXITED and invalidates old tokens', async () => {
    const { port, log } = makePort({ FAKE_WORKER_MODE: 'input-crash' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const error = await rejection(port.dispatch(handle, windows[0].windowId, clickCall()), 'WORKER_EXITED')
    expect(error.message).not.toContain('Users')
    expect(workerInputStarts(log).filter((entry) => entry.method === 'click')).toHaveLength(1)
    expect(await port.listApps()).toHaveLength(4)
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(2)
    await rejection(port.dispatch(handle, windows[0].windowId, clickCall()), 'STALE_APP')
    expect(workerInputStarts(log).filter((entry) => entry.method === 'click')).toHaveLength(1)
  })

  it('kills a timed-out input, never retries it, and rejects stale tokens after replacement', async () => {
    const { port, log } = makePort(
      { FAKE_WORKER_MODE: 'timeout', FAKE_HANG_METHOD: 'click' },
      { allowInput: true, requestTimeoutMs: 2000, inputTimeoutMs: 180 },
    )
    const { alpha, handle, windows } = await openAlpha(port)
    const started = Date.now()
    await rejection(port.dispatch(handle, windows[0].windowId, clickCall()), 'WORKER_TIMEOUT')
    expect(Date.now() - started).toBeLessThan(2000)
    const entries = readLog(log)
    expect(entries.filter((entry) => entry.event === 'start' && entry.method === 'click')).toHaveLength(1)
    expect(entries.filter((entry) => entry.event === 'hang')).toHaveLength(1)
    expect(entries.filter((entry) => entry.event === 'boot')).toHaveLength(1)
    const pid = entries.find((entry) => entry.event === 'boot').pid
    await waitFor(() => !isAlive(pid))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(readLog(log).filter((entry) => entry.event === 'start' && entry.method === 'click')).toHaveLength(1)
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    // The fake hangs before its input log line; one start and one hang prove no automatic retry.
    expect(inputLog(log)).toHaveLength(0)

    const apps = await port.listApps()
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(2)
    expect(apps[0].id).toMatch(/^winapp\.2\./)
    expect(apps[0].id).not.toBe(alpha.id)
    await rejection(port.dispatch(handle, windows[0].windowId, clickCall()), 'STALE_APP')
    expect(readLog(log).filter((entry) => entry.event === 'start' && entry.method === 'click')).toHaveLength(1)
    expect(inputLog(log)).toHaveLength(0)
  })

  it('serializes concurrent input dispatches with one worker input in flight at a time', async () => {
    const { port, log } = makePort({ FAKE_DELAY_METHOD: 'click', FAKE_DELAY_MS: '80' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const results = await Promise.all([
      port.dispatch(handle, windowId, clickCall()),
      port.dispatch(handle, windowId, { method: 'typeText', text: 'abc' }),
      port.dispatch(handle, windowId, { method: 'mouseMove', target: { x: 5, y: 5 }, useSystemInput: true }),
    ])
    expect(results).toEqual([{ dispatched: true }, { dispatched: true }, { dispatched: true }])
    const starts = readLog(log).filter((entry) => entry.event === 'start' && INPUT_METHODS.includes(entry.method))
    expect(starts.map((entry) => entry.method)).toEqual(['click', 'typeText', 'mouseMove'])
    expect(starts.every((entry) => entry.active === 1)).toBe(true)
    expect(inputLog(log).map((entry) => entry.method)).toEqual(['click', 'typeText', 'mouseMove'])
  })

  it('validates opaque app and window tokens before input and sends only raw hwnd and executable path', async () => {
    const { port, log } = makePort({}, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const beta = (await port.findApps('Beta Viewer'))[0]
    const betaHandle = await port.selectApp(beta.id)
    const betaWindows = await port.listWindows(betaHandle)
    const before = readLog(log).length
    await rejection(port.dispatch(handle, 'winwindow.1.999.deadbeefdead', clickCall()), 'STALE_WINDOW')
    await rejection(port.dispatch(handle, betaWindows[0].windowId, clickCall()), 'STALE_WINDOW')
    await rejection(port.dispatch(betaHandle, windowId, clickCall()), 'STALE_WINDOW')
    await rejection(port.dispatch('winhandle.1.999.deadbeefdead', windowId, clickCall()), 'STALE_APP')
    await rejection(port.dispatch('not-a-handle', windowId, clickCall()), 'INVALID_ARGUMENT')
    await rejection(port.dispatch('', windowId, clickCall()), 'INVALID_ARGUMENT')
    await rejection(port.dispatch(handle, 42, clickCall()), 'INVALID_ARGUMENT')
    await rejection(port.dispatch(handle, '', clickCall()), 'INVALID_ARGUMENT')
    await rejection(port.dispatch(handle, 'winwindow.1.999.deadbeefdead', { method: 'typeText', text: 'x' }), 'STALE_WINDOW')
    expect(readLog(log).length).toBe(before)
    expect(await port.dispatch(handle, windowId, clickCall())).toEqual({ dispatched: true })
    const params = inputLog(log)[0].params
    expect(params).toMatchObject({ hwnd: 'a1b2', path: 'C:\\Apps\\Alpha\\alpha.exe' })
    expect(JSON.stringify(params)).not.toMatch(/winhandle|winwindow|winapp/)
  })

  it('dispose is idempotent, cancels and kills an in-flight input, and refuses later dispatches', async () => {
    const { port, log } = makePort({ FAKE_DELAY_METHOD: 'click', FAKE_DELAY_MS: '2000' }, { allowInput: true, inputTimeoutMs: 5000 })
    const { handle, windows } = await openAlpha(port)
    const pending = rejection(port.dispatch(handle, windows[0].windowId, clickCall()), 'DISPOSED')
    await waitFor(() => readLog(log).some((entry) => entry.event === 'start' && entry.method === 'click'))
    const pid = readLog(log).find((entry) => entry.event === 'boot').pid
    expect(isAlive(pid)).toBe(true)
    await Promise.all([port.dispose(), port.dispose()])
    await pending
    await port.dispose()
    await waitFor(() => !isAlive(pid))
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    expect(readLog(log).filter((entry) => entry.event === 'start' && entry.method === 'click')).toHaveLength(1)
    await rejection(port.dispatch(handle, windows[0].windowId, clickCall()), 'DISPOSED')
    await rejection(port.listApps(), 'DISPOSED')
    await rejection(port.getCapabilities(), 'DISPOSED')
  })
})

describeWindows('system input activity sampling (fake worker)', () => {
  it('converts worker-measured age into both caller-clock timestamps in read-only mode', async () => {
    const { port, log } = makePort({ FAKE_ACTIVITY_AGE_MS: 250 })
    const before = Date.now()
    const activity = await port.getInputActivity()
    const after = Date.now()
    expect(Object.keys(activity).sort()).toEqual(['keyboardAt', 'pointerAt'])
    expect(activity.keyboardAt).toBe(activity.pointerAt)
    expect(Number.isInteger(activity.keyboardAt)).toBe(true)
    expect(activity.keyboardAt).toBeGreaterThanOrEqual(before - 250)
    expect(activity.keyboardAt).toBeLessThanOrEqual(after - 250)
    expect(JSON.stringify(activity)).not.toMatch(/SecretOwner|private-notes|Users/)
    const entries = readLog(log)
    expect(entries.find((entry) => entry.event === 'boot')).toMatchObject({ workerMode: 'read-only', inputEnabled: false })
    expect(entries.filter((entry) => entry.event === 'start' && entry.method === 'activity')).toHaveLength(1)
    expect(entries.filter((entry) => entry.event === 'input')).toHaveLength(0)
    expect(await port.getCapabilities()).toMatchObject({ systemInput: false })
  })

  it('supports age zero, the 32-bit maximum and input-mode workers', async () => {
    const zero = makePort({ FAKE_ACTIVITY_AGE_MS: 0 })
    const beforeZero = Date.now()
    const atZero = await zero.port.getInputActivity()
    const afterZero = Date.now()
    expect(Object.keys(atZero).sort()).toEqual(['keyboardAt', 'pointerAt'])
    expect(atZero.keyboardAt).toBeGreaterThanOrEqual(beforeZero)
    expect(atZero.keyboardAt).toBeLessThanOrEqual(afterZero)
    expect(atZero.pointerAt).toBe(atZero.keyboardAt)

    const max = makePort({ FAKE_ACTIVITY_AGE_MS: 4294967295 }, { allowInput: true })
    const beforeMax = Date.now()
    const atMax = await max.port.getInputActivity()
    const afterMax = Date.now()
    expect(atMax.keyboardAt).toBeGreaterThanOrEqual(beforeMax - 4294967295)
    expect(atMax.keyboardAt).toBeLessThanOrEqual(afterMax - 4294967295)
    expect(atMax.pointerAt).toBe(atMax.keyboardAt)
    expect(readLog(max.log).find((entry) => entry.event === 'boot')).toMatchObject({ workerMode: 'input', inputEnabled: true })
  })

  it('handles wrap-safe ages and omits fields when no activity was measured', async () => {
    const wrapped = makePort({
      FAKE_ACTIVITY_RESULT: 'wrapped',
      FAKE_ACTIVITY_NOW_TICK: '256',
      FAKE_ACTIVITY_LAST_TICK: '4294967000',
    })
    const before = Date.now()
    const activity = await wrapped.port.getInputActivity()
    const after = Date.now()
    // Unsigned 32-bit subtraction: last tick just before rollover, now just after => 552 ms.
    expect(activity.keyboardAt).toBeGreaterThanOrEqual(before - 552)
    expect(activity.keyboardAt).toBeLessThanOrEqual(after - 552)
    expect(activity.pointerAt).toBe(activity.keyboardAt)

    const never = makePort({ FAKE_ACTIVITY_RESULT: 'never' })
    expect(await never.port.getInputActivity()).toEqual({})
    expect(Object.keys(await never.port.getInputActivity())).toEqual([])
  })

  it('sanitizes worker errors and malformed activity payloads and keeps the worker alive', async () => {
    const modes = [
      ['error', 'INPUT_ACTIVITY_UNAVAILABLE'],
      ['unknown-error', 'NATIVE_OPERATION'],
      ['missing', 'INPUT_ACTIVITY_UNAVAILABLE'],
      ['negative', 'INPUT_ACTIVITY_UNAVAILABLE'],
      ['fractional', 'INPUT_ACTIVITY_UNAVAILABLE'],
      ['string', 'INPUT_ACTIVITY_UNAVAILABLE'],
      ['too-large', 'INPUT_ACTIVITY_UNAVAILABLE'],
      ['bool', 'INPUT_ACTIVITY_UNAVAILABLE'],
      ['null-result', 'INPUT_ACTIVITY_UNAVAILABLE'],
      ['array-result', 'INPUT_ACTIVITY_UNAVAILABLE'],
    ]
    for (const [setting, code] of modes) {
      const { port, log } = makePort({ FAKE_ACTIVITY_RESULT: setting })
      const failed = await rejection(port.getInputActivity(), code)
      expect(failed.message).not.toContain('Users')
      expect(await port.listApps()).toHaveLength(4)
      expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    }
  })

  it('times out activity reads by killing the worker without retry and cancels in-flight reads on dispose', async () => {
    const { port, log } = makePort({ FAKE_WORKER_MODE: 'timeout', FAKE_HANG_METHOD: 'activity' }, { requestTimeoutMs: 180 })
    const started = Date.now()
    await rejection(port.getInputActivity(), 'WORKER_TIMEOUT')
    expect(Date.now() - started).toBeLessThan(2000)
    const entries = readLog(log)
    const pid = entries.find((entry) => entry.event === 'boot').pid
    await waitFor(() => !isAlive(pid))
    expect(readLog(log).filter((entry) => entry.event === 'start' && entry.method === 'activity')).toHaveLength(1)
    expect(readLog(log).filter((entry) => entry.event === 'hang')).toHaveLength(1)
    expect(await port.listApps()).toHaveLength(4)
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(2)
    expect(readLog(log).filter((entry) => entry.event === 'start' && entry.method === 'activity')).toHaveLength(1)

    const slow = makePort({ FAKE_DELAY_METHOD: 'activity', FAKE_DELAY_MS: '2000' }, { requestTimeoutMs: 3000 })
    const pending = rejection(slow.port.getInputActivity(), 'DISPOSED')
    await waitFor(() => readLog(slow.log).some((entry) => entry.event === 'start' && entry.method === 'activity'))
    const slowPid = readLog(slow.log).find((entry) => entry.event === 'boot').pid
    await slow.port.dispose()
    await pending
    await rejection(slow.port.getInputActivity(), 'DISPOSED')
    expect(isAlive(slowPid)).toBe(false)
  })
})

describeWindows('held system input and graceful release (fake worker)', () => {
  it('maps toggleMouse and sendKeyEvent to system-only worker requests and mirrors held transitions', async () => {
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const base = { hwnd: 'a1b2', path: 'C:\\Apps\\Alpha\\alpha.exe' }
    const calls = [
      toggleCall('left', 'down', { useSystemInput: true }),
      { method: 'mouseMove', target: { x: 50, y: 40 }, useSystemInput: true },
      toggleCall('left', 'up'),
      toggleCall('right', 'down', { useSystemInput: true }),
      toggleCall('right', 'up'),
      toggleCall('middle', 'down', { useSystemInput: true }),
      toggleCall('middle', 'up'),
      keyEventCall('a', 'down'),
      keyEventCall('A', 'up'),
      keyEventCall('control', 'down'),
      keyEventCall('Ctrl', 'up'),
      keyEventCall('Shift', 'down'),
      keyEventCall('shift', 'up'),
      keyEventCall('win', 'down'),
      keyEventCall('meta', 'up'),
      keyEventCall('F12', 'down'),
      keyEventCall('f12', 'up'),
      keyEventCall('-', 'down'),
      keyEventCall('minus', 'up'),
    ]
    for (const call of calls) expect(await port.dispatch(handle, windowId, call)).toEqual({ dispatched: true })
    const entries = inputLog(log)
    expect(entries.map((entry) => entry.method)).toEqual([
      'toggleMouse', 'mouseMove', 'toggleMouse', 'toggleMouse', 'toggleMouse', 'toggleMouse', 'toggleMouse',
      'sendKeyEvent', 'sendKeyEvent', 'sendKeyEvent', 'sendKeyEvent', 'sendKeyEvent', 'sendKeyEvent',
      'sendKeyEvent', 'sendKeyEvent', 'sendKeyEvent', 'sendKeyEvent', 'sendKeyEvent', 'sendKeyEvent',
    ])
    expect(entries[0].params).toEqual({ ...base, button: 'left', direction: 'down' })
    expect(entries[1].params).toEqual({ ...base, x: 50, y: 40 })
    expect(entries[2].params).toEqual({ ...base, button: 'left', direction: 'up' })
    expect(entries[3].params).toEqual({ ...base, button: 'right', direction: 'down' })
    expect(entries[4].params).toEqual({ ...base, button: 'right', direction: 'up' })
    expect(entries[5].params).toEqual({ ...base, button: 'middle', direction: 'down' })
    expect(entries[6].params).toEqual({ ...base, button: 'middle', direction: 'up' })
    expect(entries[7].params).toEqual({ ...base, vk: 0x41, direction: 'down' })
    expect(entries[8].params).toEqual({ ...base, vk: 0x41, direction: 'up' })
    expect(entries[9].params).toEqual({ ...base, vk: 0xa2, direction: 'down' })
    expect(entries[10].params).toEqual({ ...base, vk: 0xa2, direction: 'up' })
    expect(entries[11].params).toEqual({ ...base, vk: 0xa0, direction: 'down' })
    expect(entries[12].params).toEqual({ ...base, vk: 0xa0, direction: 'up' })
    expect(entries[13].params).toEqual({ ...base, vk: 0x5b, direction: 'down' })
    expect(entries[14].params).toEqual({ ...base, vk: 0x5b, direction: 'up' })
    expect(entries[15].params).toEqual({ ...base, vk: 0x7b, direction: 'down' })
    expect(entries[16].params).toEqual({ ...base, vk: 0x7b, direction: 'up' })
    expect(entries[17].params).toEqual({ ...base, vk: 0xbd, direction: 'down' })
    expect(entries[18].params).toEqual({ ...base, vk: 0xbd, direction: 'up' })
    for (const entry of entries) expect(JSON.stringify(entry.params)).not.toMatch(/winhandle|winwindow|winapp/)
    await port.dispose()
    expect(inputLog(log).some((entry) => entry.method === 'releaseHeld')).toBe(false)
  })

  it('rejects route, button, direction, key and malformed arguments before touching the worker', async () => {
    const { port, log } = makePort({}, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const before = readLog(log).length
    const route = [
      toggleCall('left', 'down'),
      toggleCall('left', 'down', { useSystemInput: false }),
      { method: 'sendKeyEvent', key: 'a', direction: 'down' },
      keyEventCall('a', 'down', { useSystemInput: false }),
      keyEventCall('a', 'up', { useSystemInput: false }),
    ]
    for (const call of route) {
      const error = await rejection(port.dispatch(handle, windowId, call), 'INPUT_ROUTE_UNSUPPORTED')
      expect(error.message).toContain('useSystemInput: true')
    }
    const invalid = [
      toggleCall('left', 'down', { useSystemInput: 'yes' }),
      toggleCall('left', 'up', { useSystemInput: true }),
      toggleCall('left', 'up', { useSystemInput: false }),
      { method: 'toggleMouse', button: 'left', direction: 'press', useSystemInput: true },
      { method: 'toggleMouse', button: 'left', useSystemInput: true },
      { method: 'toggleMouse', button: 5, direction: 'down', useSystemInput: true },
      { method: 'toggleMouse', direction: 'down', useSystemInput: true },
      { method: 'sendKeyEvent', key: 'a', direction: 'sideways', useSystemInput: true },
      { method: 'sendKeyEvent', key: 'a', useSystemInput: true },
      { method: 'sendKeyEvent', key: 42, direction: 'down', useSystemInput: true },
      { method: 'sendKeyEvent', key: '', direction: 'down', useSystemInput: true },
      { method: 'sendKeyEvent', key: 'x'.repeat(65), direction: 'down', useSystemInput: true },
      { method: 'sendKeyEvent', key: 'a', direction: 'down', useSystemInput: 'yes' },
      { method: 'sendKeyEvent', key: 'a', direction: 'up', useSystemInput: 1 },
    ]
    for (const call of invalid) await rejection(port.dispatch(handle, windowId, call), 'INVALID_ARGUMENT')
    const unsupported = [
      toggleCall('back', 'down', { useSystemInput: true }),
      toggleCall('side', 'up'),
      keyEventCall('NotAKey', 'down'),
      keyEventCall('Hyper', 'up'),
      keyEventCall('+', 'down'),
      keyEventCall('F25', 'up'),
    ]
    for (const call of unsupported) await rejection(port.dispatch(handle, windowId, call), 'UNSUPPORTED_INPUT')
    expect(readLog(log).length).toBe(before)
    expect(inputLog(log)).toHaveLength(0)
  })

  it('rejects duplicate presses, transient collisions and releases of unheld buttons or keys before sending', async () => {
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    await rejection(port.dispatch(handle, windowId, toggleCall('left', 'up')), 'INVALID_ARGUMENT')
    await rejection(port.dispatch(handle, windowId, keyEventCall('a', 'up')), 'INVALID_ARGUMENT')
    expect(await port.dispatch(handle, windowId, toggleCall('left', 'down', { useSystemInput: true }))).toEqual({ dispatched: true })
    const failed = await rejection(port.dispatch(handle, windowId, toggleCall('left', 'down', { useSystemInput: true })), 'INVALID_ARGUMENT')
    expect(failed.message).not.toContain('Users')
    expect(await port.dispatch(handle, windowId, keyEventCall('ctrl', 'down'))).toEqual({ dispatched: true })
    await rejection(port.dispatch(handle, windowId, keyEventCall('Control', 'down')), 'INVALID_ARGUMENT')
    await rejection(port.dispatch(handle, windowId, keyEventCall('a', 'up')), 'INVALID_ARGUMENT')
    await rejection(port.dispatch(handle, windowId, clickCall()), 'INVALID_ARGUMENT')
    await rejection(port.dispatch(handle, windowId, pressCall('a', ['ctrl'])), 'INVALID_ARGUMENT')
    expect(await port.dispatch(handle, windowId, keyEventCall('ctrl', 'up'))).toEqual({ dispatched: true })
    await rejection(port.dispatch(handle, windowId, keyEventCall('ctrl', 'up')), 'INVALID_ARGUMENT')
    expect(await port.dispatch(handle, windowId, toggleCall('left', 'up'))).toEqual({ dispatched: true })
    await rejection(port.dispatch(handle, windowId, toggleCall('left', 'up')), 'INVALID_ARGUMENT')
    await port.dispose()
    expect(inputLog(log).some((entry) => entry.method === 'releaseHeld')).toBe(false)
  })

  it('maps worker input failures for held requests without changing local held state', async () => {
    const { port, log } = makePort({ FAKE_INPUT_ERROR: 'TARGET_NOT_FOREGROUND' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    await rejection(port.dispatch(handle, windowId, toggleCall('left', 'down', { useSystemInput: true })), 'TARGET_NOT_FOREGROUND')
    await rejection(port.dispatch(handle, windowId, keyEventCall('a', 'down')), 'TARGET_NOT_FOREGROUND')
    await port.dispose()
    expect(inputLog(log).some((entry) => entry.method === 'releaseHeld')).toBe(false)
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
  })

  it('releases every held button and key in reverse acquisition order before closing on dispose', async () => {
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    for (const call of [
      toggleCall('left', 'down', { useSystemInput: true }),
      keyEventCall('a', 'down'),
      keyEventCall('ctrl', 'down'),
      toggleCall('right', 'down', { useSystemInput: true }),
      toggleCall('middle', 'down', { useSystemInput: true }),
    ]) {
      expect(await port.dispatch(handle, windowId, call)).toEqual({ dispatched: true })
    }
    const pid = readLog(log).find((entry) => entry.event === 'boot').pid
    await Promise.all([port.dispose(), port.dispose()])
    await port.dispose()
    expect(isAlive(pid)).toBe(false)
    const entries = readLog(log)
    expect(entries.filter((entry) => entry.event === 'boot')).toHaveLength(1)
    expect(entries.filter((entry) => entry.event === 'input').map((entry) => entry.method)).toEqual([
      'toggleMouse', 'sendKeyEvent', 'sendKeyEvent', 'toggleMouse', 'toggleMouse', 'releaseHeld',
    ])
    expect(entries.find((entry) => entry.event === 'release').order).toEqual([
      'middle', 'right', 'vk:' + 0xa2, 'vk:' + 0x41, 'left',
    ])
    expect(entries.find((entry) => entry.event === 'input' && entry.method === 'releaseHeld').params).toEqual({})
    expect(entries.filter((entry) => entry.event === 'input' && entry.method === 'releaseHeld')).toHaveLength(1)
    await rejection(port.dispatch(handle, windowId, toggleCall('left', 'down', { useSystemInput: true })), 'DISPOSED')
    await rejection(port.getInputActivity(), 'DISPOSED')
    expect(readLog(log).filter((entry) => entry.event === 'input')).toHaveLength(6)
  })

  it('reports a sanitized INPUT_RELEASE_FAILED and still closes the worker when release fails or is malformed', async () => {
    const modes = [
      'error', 'unknown-error', 'missing-dispatched', 'false-dispatched', 'missing-released', 'short-released',
      'extra-released', 'remaining', 'missing-remaining', 'negative', 'string', 'fractional', 'null-result', 'array-result',
    ]
    for (const setting of modes) {
      const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked', FAKE_RELEASE_RESULT: setting }, { allowInput: true })
      const { handle, windows } = await openAlpha(port)
      const windowId = windows[0].windowId
      expect(await port.dispatch(handle, windowId, toggleCall('left', 'down', { useSystemInput: true }))).toEqual({ dispatched: true })
      expect(await port.dispatch(handle, windowId, keyEventCall('a', 'down'))).toEqual({ dispatched: true })
      const pid = readLog(log).find((entry) => entry.event === 'boot').pid
      const failed = await rejection(port.dispose(), 'INPUT_RELEASE_FAILED')
      expect(failed.message).not.toContain('Users')
      expect(failed.message).toMatch(/held input/i)
      await waitFor(() => !isAlive(pid))
      await rejection(port.dispose(), 'INPUT_RELEASE_FAILED')
      const entries = readLog(log)
      expect(entries.filter((entry) => entry.event === 'boot')).toHaveLength(1)
      expect(entries.filter((entry) => entry.event === 'input' && entry.method === 'releaseHeld')).toHaveLength(1)
    }
  })

  it('does not hang when release times out or crashes, and never spawns a replacement to release', async () => {
    const hang = makePort(
      { FAKE_WORKER_MODE: 'timeout', FAKE_HANG_METHOD: 'releaseHeld' },
      { allowInput: true, requestTimeoutMs: 2000, inputTimeoutMs: 180 },
    )
    let session = await openAlpha(hang.port)
    expect(await hang.port.dispatch(session.handle, session.windows[0].windowId, toggleCall('left', 'down', { useSystemInput: true }))).toEqual({ dispatched: true })
    let pid = readLog(hang.log).find((entry) => entry.event === 'boot').pid
    const started = Date.now()
    await rejection(hang.port.dispose(), 'INPUT_RELEASE_FAILED')
    expect(Date.now() - started).toBeLessThan(2500)
    await waitFor(() => !isAlive(pid))
    expect(readLog(hang.log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    expect(readLog(hang.log).filter((entry) => entry.event === 'hang')).toHaveLength(1)
    expect(readLog(hang.log).filter((entry) => entry.event === 'start' && entry.method === 'releaseHeld')).toHaveLength(1)

    const crash = makePort({ FAKE_RELEASE_RESULT: 'crash', FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    session = await openAlpha(crash.port)
    expect(await crash.port.dispatch(session.handle, session.windows[0].windowId, keyEventCall('a', 'down'))).toEqual({ dispatched: true })
    pid = readLog(crash.log).find((entry) => entry.event === 'boot').pid
    await rejection(crash.port.dispose(), 'INPUT_RELEASE_FAILED')
    await waitFor(() => !isAlive(pid))
    expect(readLog(crash.log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    expect(readLog(crash.log).filter((entry) => entry.event === 'input' && entry.method === 'releaseHeld')).toHaveLength(1)

    // Worker lost after a successful press: no live worker remains, so disposal must not spawn one.
    const dead = makePort({ FAKE_LOCK_STATE: 'unlocked', FAKE_CRASH_METHOD: 'windowSize' }, { allowInput: true })
    session = await openAlpha(dead.port)
    expect(await dead.port.dispatch(session.handle, session.windows[0].windowId, toggleCall('left', 'down', { useSystemInput: true }))).toEqual({ dispatched: true })
    pid = readLog(dead.log).find((entry) => entry.event === 'boot').pid
    await rejection(dead.port.windowSize(session.handle, session.windows[0].windowId), 'WORKER_EXITED')
    await waitFor(() => !isAlive(pid))
    await rejection(dead.port.dispose(), 'INPUT_RELEASE_FAILED')
    expect(readLog(dead.log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    expect(inputLog(dead.log).some((entry) => entry.method === 'releaseHeld')).toBe(false)
  })

  it('treats held input as residual when the worker is lost to timeout or replacement and never replays it', async () => {
    const { port, log } = makePort(
      { FAKE_WORKER_MODE: 'timeout', FAKE_HANG_METHOD: 'windowSize' },
      { allowInput: true, requestTimeoutMs: 180, inputTimeoutMs: 1000 },
    )
    const { handle, windows } = await openAlpha(port)
    expect(await port.dispatch(handle, windows[0].windowId, toggleCall('right', 'down', { useSystemInput: true }))).toEqual({ dispatched: true })
    const pid = readLog(log).find((entry) => entry.event === 'boot').pid
    await rejection(port.windowSize(handle, windows[0].windowId), 'WORKER_TIMEOUT')
    await waitFor(() => !isAlive(pid))
    await rejection(port.dispose(), 'INPUT_RELEASE_FAILED')
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    expect(inputLog(log).filter((entry) => entry.method === 'releaseHeld')).toHaveLength(0)

    const replaced = makePort({ FAKE_LOCK_STATE: 'unlocked', FAKE_CRASH_METHOD: 'windowSize' }, { allowInput: true })
    const first = await openAlpha(replaced.port)
    expect(await replaced.port.dispatch(first.handle, first.windows[0].windowId, keyEventCall('a', 'down'))).toEqual({ dispatched: true })
    await rejection(replaced.port.windowSize(first.handle, first.windows[0].windowId), 'WORKER_EXITED')
    // A deliberate later call starts a replacement; old tokens stay invalid and the residual is reported.
    expect(await replaced.port.listApps()).toHaveLength(4)
    expect(readLog(replaced.log).filter((entry) => entry.event === 'boot')).toHaveLength(2)
    await rejection(replaced.port.dispatch(first.handle, first.windows[0].windowId, keyEventCall('a', 'up')), 'STALE_APP')
    await rejection(replaced.port.dispose(), 'INPUT_RELEASE_FAILED')
    expect(inputLog(replaced.log).some((entry) => entry.method === 'releaseHeld')).toBe(false)
  })

  it('skips release on a busy worker being disposed and reports the residual held input', async () => {
    const { port, log } = makePort(
      { FAKE_LOCK_STATE: 'unlocked', FAKE_DELAY_METHOD: 'windowSize', FAKE_DELAY_MS: '2000' },
      { allowInput: true, requestTimeoutMs: 3000, inputTimeoutMs: 3000 },
    )
    const { handle, windows } = await openAlpha(port)
    expect(await port.dispatch(handle, windows[0].windowId, toggleCall('left', 'down', { useSystemInput: true }))).toEqual({ dispatched: true })
    const pid = readLog(log).find((entry) => entry.event === 'boot').pid
    const pending = rejection(port.windowSize(handle, windows[0].windowId), 'DISPOSED')
    await waitFor(() => readLog(log).some((entry) => entry.event === 'start' && entry.method === 'windowSize'))
    await rejection(port.dispose(), 'INPUT_RELEASE_FAILED')
    await pending
    await waitFor(() => !isAlive(pid))
    expect(inputLog(log).some((entry) => entry.method === 'releaseHeld')).toBe(false)
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
  })
})

const ACTION_PAIRS = [
  ['invoke', 'invoke'], ['Invoke.Invoke', 'invoke'],
  ['toggle', 'toggle'], ['Toggle.Toggle', 'toggle'],
  ['expand', 'expand'], ['ExpandCollapse.Expand', 'expand'],
  ['collapse', 'collapse'], ['ExpandCollapse.Collapse', 'collapse'],
  ['select', 'select'], ['SelectionItem.Select', 'select'],
  ['addToSelection', 'addToSelection'], ['SelectionItem.AddToSelection', 'addToSelection'],
  ['removeFromSelection', 'removeFromSelection'], ['SelectionItem.RemoveFromSelection', 'removeFromSelection'],
  ['scroll', 'scrollIntoView'], ['scrollIntoView', 'scrollIntoView'], ['ScrollItem.ScrollIntoView', 'scrollIntoView'],
]
const ELEMENT_METHODS = ['invoke', 'performAction', 'setValue', 'selectText']
const LIFECYCLE_METHODS = ['activate', 'show']
function elementStarts(log) {
  return readLog(log).filter((entry) => entry.event === 'start' && (ELEMENT_METHODS.includes(entry.method) || LIFECYCLE_METHODS.includes(entry.method)))
}
function guardedInputs(log) {
  return inputLog(log).filter((entry) => ELEMENT_METHODS.includes(entry.method) || LIFECYCLE_METHODS.includes(entry.method))
}

describeWindows('guarded UI Automation element actions and window lifecycle (fake worker)', () => {
  it('resolves opaque accessibility IDs to the worker snapshot and dispatches every action', async () => {
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const base = { hwnd: 'a1b2', path: 'C:\\Apps\\Alpha\\alpha.exe' }

    await rejection(port.dispatch(handle, windowId, { method: 'invoke', elementId: 'ax.1.1.2' }), 'STALE_SNAPSHOT')
    expect(elementStarts(log)).toHaveLength(0)

    const tree = await port.readAccessibility(handle, windowId, {})
    const serialized = JSON.stringify(tree)
    expect(serialized).not.toContain('snapshotId')
    expect(serialized).not.toContain('fake-snapshot')
    expect(tree.nodes[0].id).toBe('ax.1.1.0')
    const rawSnapshotId = readLog(log).find((entry) => entry.event === 'ax').snapshotId
    expect(rawSnapshotId).toMatch(/^fake-snapshot-\d+$/)
    const groupId = tree.nodes[0].children[0].id
    const okId = tree.nodes[0].children[0].children[0].id
    const cancelId = tree.nodes[0].children[1].id

    expect(await port.dispatch(handle, windowId, { method: 'invoke', elementId: okId })).toEqual({ dispatched: true })
    for (const [publicAction] of ACTION_PAIRS) {
      expect(await port.dispatch(handle, windowId, {
        method: 'performAction', elementId: groupId, action: publicAction,
      })).toEqual({ dispatched: true })
    }
    const value = 'New \u00e9 \u{1F600}'
    expect(await port.dispatch(handle, windowId, { method: 'setValue', elementId: cancelId, value })).toEqual({ dispatched: true })
    for (const mode of ['select', 'before', 'after']) {
      expect(await port.dispatch(handle, windowId, {
        method: 'selectText', elementId: cancelId, text: 'beta \u00e9', mode,
      })).toEqual({ dispatched: true })
    }

    const entries = guardedInputs(log)
    expect(entries.map((entry) => entry.method)).toEqual([
      'invoke',
      ...Array.from({ length: ACTION_PAIRS.length }, () => 'performAction'),
      'setValue', 'selectText', 'selectText', 'selectText',
    ])
    expect(entries[0].params).toEqual({ ...base, snapshotId: rawSnapshotId, index: 2 })
    const perform = entries.slice(1, 1 + ACTION_PAIRS.length)
    expect(perform.map((entry) => entry.params.action)).toEqual(ACTION_PAIRS.map((pair) => pair[1]))
    expect(perform.every((entry) => entry.params.index === 1 && entry.params.snapshotId === rawSnapshotId)).toBe(true)
    expect(perform.every((entry) => entry.params.hwnd === base.hwnd && entry.params.path === base.path)).toBe(true)
    expect(entries[1 + ACTION_PAIRS.length].params).toEqual({ ...base, snapshotId: rawSnapshotId, index: 3, value })
    expect(entries.slice(2 + ACTION_PAIRS.length).map((entry) => [entry.params.text, entry.params.mode])).toEqual([
      ['beta \u00e9', 'select'], ['beta \u00e9', 'before'], ['beta \u00e9', 'after'],
    ])
    for (const entry of entries) {
      expect(JSON.stringify(entry.params)).not.toMatch(/winhandle|winwindow|winapp|ax\./)
    }
  })

  it('rejects unknown actions, non-empty actionArguments and malformed element arguments before the worker', async () => {
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const tree = await port.readAccessibility(handle, windowId, {})
    const okId = tree.nodes[0].children[0].children[0].id
    const before = readLog(log).length
    for (const action of ['explode', 'Toggle.Toggle ', 'toggle.Toggle', 'Value.SetValue', 'SelectionItem.Select ', 'TOGGLE']) {
      await rejection(port.dispatch(handle, windowId, { method: 'performAction', elementId: okId, action }), 'UNSUPPORTED_ACTION')
    }
    for (const actionArguments of [{ on: true }, { value: 'x' }, { 0: 'a' }]) {
      await rejection(port.dispatch(handle, windowId, {
        method: 'performAction', elementId: okId, action: 'toggle', actionArguments,
      }), 'UNSUPPORTED_ACTION')
    }
    const invalid = [
      { method: 'invoke' },
      { method: 'invoke', elementId: '' },
      { method: 'invoke', elementId: 42 },
      { method: 'invoke', elementId: 'x'.repeat(257) },
      { method: 'performAction', elementId: okId },
      { method: 'performAction', elementId: okId, action: '' },
      { method: 'performAction', elementId: okId, action: 7 },
      { method: 'performAction', elementId: okId, action: 'x'.repeat(129) },
      { method: 'performAction', elementId: okId, action: 'toggle', actionArguments: null },
      { method: 'performAction', elementId: okId, action: 'toggle', actionArguments: [] },
      { method: 'performAction', elementId: okId, action: 'toggle', actionArguments: 'on' },
      { method: 'setValue', elementId: okId },
      { method: 'setValue', elementId: okId, value: null },
      { method: 'setValue', elementId: okId, value: 7 },
      { method: 'setValue', elementId: okId, value: 'x'.repeat(4097) },
      { method: 'selectText', elementId: okId, mode: 'select' },
      { method: 'selectText', elementId: okId, text: '', mode: 'select' },
      { method: 'selectText', elementId: okId, text: 7, mode: 'select' },
      { method: 'selectText', elementId: okId, text: 'x'.repeat(4097), mode: 'select' },
      { method: 'selectText', elementId: okId, text: 'x' },
      { method: 'selectText', elementId: okId, text: 'x', mode: 'side' },
      { method: 'selectText', elementId: okId, text: 'x', mode: 'SELECT' },
    ]
    for (const call of invalid) await rejection(port.dispatch(handle, windowId, call), 'INVALID_ARGUMENT')
    expect(readLog(log).length).toBe(before)
    expect(guardedInputs(log)).toHaveLength(0)

    expect(await port.dispatch(handle, windowId, {
      method: 'performAction', elementId: okId, action: 'toggle', actionArguments: {},
    })).toEqual({ dispatched: true })
    expect(await port.dispatch(handle, windowId, { method: 'setValue', elementId: okId, value: '' })).toEqual({ dispatched: true })
    expect(await port.dispatch(handle, windowId, { method: 'setValue', elementId: okId, value: 'x'.repeat(4096) })).toEqual({ dispatched: true })
    expect(await port.dispatch(handle, windowId, {
      method: 'selectText', elementId: okId, text: 'x'.repeat(4096), mode: 'select',
    })).toEqual({ dispatched: true })
  })

  it('invalidates old elements on new snapshots, failed reads and across windows or handles', async () => {
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const otherWindowId = windows[1].windowId
    const first = await port.readAccessibility(handle, windowId, {})
    const firstRoot = first.nodes[0].id
    const okId = first.nodes[0].children[0].children[0].id
    expect(await port.dispatch(handle, windowId, { method: 'invoke', elementId: okId })).toEqual({ dispatched: true })

    const second = await port.readAccessibility(handle, windowId, { maxElements: 2 })
    expect(second.nodes[0].id).toBe('ax.1.2.0')
    expect(second.nodes[0].children[0].id).toBe('ax.1.2.1')
    const afterNewSnapshot = inputLog(log).length
    for (const id of [firstRoot, okId]) {
      await rejection(port.dispatch(handle, windowId, { method: 'invoke', elementId: id }), 'STALE_SNAPSHOT')
    }
    expect(inputLog(log).length).toBe(afterNewSnapshot)
    expect(await port.dispatch(handle, windowId, { method: 'invoke', elementId: second.nodes[0].children[0].id })).toEqual({ dispatched: true })

    const third = await port.readAccessibility(handle, windowId, {})
    const thirdOkId = third.nodes[0].children[0].children[0].id
    const beforeCross = inputLog(log).length
    await rejection(port.dispatch(handle, otherWindowId, { method: 'invoke', elementId: thirdOkId }), 'STALE_SNAPSHOT')
    const beta = (await port.findApps('Beta Viewer'))[0]
    const betaHandle = await port.selectApp(beta.id)
    const betaWindows = await port.listWindows(betaHandle)
    await rejection(port.dispatch(betaHandle, betaWindows[0].windowId, { method: 'invoke', elementId: thirdOkId }), 'STALE_SNAPSHOT')
    expect(inputLog(log).length).toBe(beforeCross)

    // A failed read invalidates the previous observation: the worker fake still holds the old
    // snapshot, so only Node's invalidation can produce STALE_SNAPSHOT here.
    await rejection(port.readAccessibility(handle, windowId, { maxElements: 0 }), 'INVALID_ARGUMENT')
    await rejection(port.dispatch(handle, windowId, { method: 'invoke', elementId: thirdOkId }), 'STALE_SNAPSHOT')
    expect(inputLog(log).length).toBe(beforeCross)

    const fourth = await port.readAccessibility(handle, windowId, {})
    const fourthOkId = fourth.nodes[0].children[0].children[0].id
    const blank = await port.readAccessibility(handle, otherWindowId, {})
    await rejection(port.dispatch(handle, windowId, { method: 'invoke', elementId: fourthOkId }), 'STALE_SNAPSHOT')
    await rejection(port.dispatch(handle, windowId, { method: 'invoke', elementId: blank.nodes[0].id }), 'STALE_SNAPSHOT')
    expect(await port.dispatch(handle, otherWindowId, { method: 'invoke', elementId: blank.nodes[0].id })).toEqual({ dispatched: true })
    const last = inputLog(log).at(-1)
    expect(last.params).toMatchObject({ hwnd: 'c3d4', snapshotId: readLog(log).filter((entry) => entry.event === 'ax').at(-1).snapshotId, index: 0 })
  })

  it('rejects malformed snapshot IDs or element indexes without retaining a usable mapping', async () => {
    for (const shape of ['missing-snapshot', 'missing-index', 'fractional-index', 'negative-index', 'string-index']) {
      const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked', FAKE_AX_SHAPE: shape }, { allowInput: true })
      const { handle, windows } = await openAlpha(port)
      await rejection(port.readAccessibility(handle, windows[0].windowId, {}), 'NATIVE_OPERATION')
      await rejection(port.dispatch(handle, windows[0].windowId, { method: 'invoke', elementId: 'ax.1.1.2' }), 'STALE_SNAPSHOT')
      expect(elementStarts(log)).toHaveLength(0)
      expect(await port.listApps()).toHaveLength(4)
      expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    }
  })

  it('sends the provider element index when Node-visible pre-order differs after truncation', async () => {
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const shallow = await port.readAccessibility(handle, windows[0].windowId, { maxDepth: 1 })
    expect(shallow.truncated).toBe(true)
    expect(shallow.nodes[0].children.map((node) => node.id)).toEqual(['ax.1.1.1', 'ax.1.1.2'])
    expect(shallow.nodes[0].children[1].role).toBe('button')
    expect(await port.dispatch(handle, windows[0].windowId, {
      method: 'invoke', elementId: shallow.nodes[0].children[1].id,
    })).toEqual({ dispatched: true })
    const last = guardedInputs(log).at(-1)
    expect(last.params).toMatchObject({ index: 3, snapshotId: readLog(log).find((entry) => entry.event === 'ax').snapshotId })
  })

  it('maps worker element errors through the allowlist and keeps the worker alive', async () => {
    for (const [setting, expected] of [
      ['UNSUPPORTED_PATTERN', 'UNSUPPORTED_PATTERN'],
      ['READ_ONLY', 'READ_ONLY'],
      ['TEXT_NOT_FOUND', 'TEXT_NOT_FOUND'],
      ['TEXT_TOO_LONG', 'TEXT_TOO_LONG'],
      ['ACTION_FAILED', 'ACTION_FAILED'],
      ['STALE_SNAPSHOT', 'STALE_SNAPSHOT'],
      ['SESSION_LOCKED', 'SESSION_LOCKED'],
      ['WINDOW_NOT_FOUND', 'WINDOW_NOT_FOUND'],
      ['FUTURE_UNKNOWN_CODE', 'NATIVE_OPERATION'],
    ]) {
      const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked', FAKE_INPUT_ERROR: setting }, { allowInput: true })
      const { handle, windows } = await openAlpha(port)
      const tree = await port.readAccessibility(handle, windows[0].windowId, {})
      const okId = tree.nodes[0].children[0].children[0].id
      const first = await rejection(port.dispatch(handle, windows[0].windowId, { method: 'invoke', elementId: okId }), expected)
      const second = await rejection(port.dispatch(handle, windows[0].windowId, { method: 'setValue', elementId: okId, value: 'x' }), expected)
      expect(first.message).not.toContain('Users')
      expect(second.message).not.toContain('Users')
      expect(guardedInputs(log)).toHaveLength(2)
      expect(await port.listApps()).toHaveLength(4)
      expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    }
  })

  it('refuses guarded element actions in the worker while the lock state is not confirmed unlocked', async () => {
    for (const setting of ['unknown', 'locked']) {
      const { port, log } = makePort({ FAKE_LOCK_STATE: setting }, { allowInput: true })
      const { handle, windows } = await openAlpha(port)
      const tree = await port.readAccessibility(handle, windows[0].windowId, {})
      const okId = tree.nodes[0].children[0].children[0].id
      await rejection(port.dispatch(handle, windows[0].windowId, { method: 'invoke', elementId: okId }), 'SESSION_LOCKED')
      expect(guardedInputs(log)).toHaveLength(1)
      await rejection(port.dispatch(handle, windows[0].windowId, { method: 'performAction', elementId: okId, action: 'toggle' }), 'SESSION_LOCKED')
      expect(guardedInputs(log)).toHaveLength(2)
      expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    }
  })

  it('rejects malformed element acknowledgements without retrying or claiming dispatch', async () => {
    for (const result of [
      'missing-dispatched', 'false-dispatched', 'string-dispatched', 'zero-events', 'negative-events',
      'string-events', 'fractional-events', 'null-result', 'array-result',
    ]) {
      const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked', FAKE_INPUT_RESULT: result }, { allowInput: true })
      const { handle, windows } = await openAlpha(port)
      const tree = await port.readAccessibility(handle, windows[0].windowId, {})
      const okId = tree.nodes[0].children[0].children[0].id
      await rejection(port.dispatch(handle, windows[0].windowId, { method: 'invoke', elementId: okId }), 'NATIVE_OPERATION')
      expect(elementStarts(log).filter((entry) => entry.method === 'invoke')).toHaveLength(1)
      expect(await port.listApps()).toHaveLength(4)
      expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    }
  })

  it('times out a blocking element action, kills the worker, never retries and invalidates tokens', async () => {
    const { port, log } = makePort(
      { FAKE_LOCK_STATE: 'unlocked', FAKE_WORKER_MODE: 'timeout', FAKE_HANG_METHOD: 'invoke' },
      { allowInput: true, requestTimeoutMs: 2000, inputTimeoutMs: 180 },
    )
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    const tree = await port.readAccessibility(handle, windowId, {})
    const okId = tree.nodes[0].children[0].children[0].id
    const started = Date.now()
    await rejection(port.dispatch(handle, windowId, { method: 'invoke', elementId: okId }), 'WORKER_TIMEOUT')
    expect(Date.now() - started).toBeLessThan(2000)
    const entries = readLog(log)
    expect(entries.filter((entry) => entry.event === 'start' && entry.method === 'invoke')).toHaveLength(1)
    expect(entries.filter((entry) => entry.event === 'hang')).toHaveLength(1)
    expect(entries.filter((entry) => entry.event === 'boot')).toHaveLength(1)
    const pid = entries.find((entry) => entry.event === 'boot').pid
    await waitFor(() => !isAlive(pid))
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(readLog(log).filter((entry) => entry.event === 'start' && entry.method === 'invoke')).toHaveLength(1)
    expect(guardedInputs(log)).toHaveLength(0)

    const apps = await port.listApps()
    expect(apps[0].id).toMatch(/^winapp\.2\./)
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(2)
    await rejection(port.dispatch(handle, windowId, { method: 'invoke', elementId: okId }), 'STALE_APP')
    const newHandle = await port.selectApp(apps.find((app) => app.name === 'Alpha Tool').id)
    const newWindows = await port.listWindows(newHandle)
    await rejection(port.dispatch(newHandle, newWindows[0].windowId, { method: 'invoke', elementId: okId }), 'STALE_SNAPSHOT')
    expect(readLog(log).filter((entry) => entry.event === 'start' && entry.method === 'invoke')).toHaveLength(1)
    const newTree = await port.readAccessibility(newHandle, newWindows[0].windowId, {})
    expect(newTree.nodes[0].id).toBe('ax.2.1.0')
    const newOkId = newTree.nodes[0].children[0].children[0].id
    expect(newOkId).toBe('ax.2.1.2')
    expect(readLog(log).filter((entry) => entry.event === 'start' && entry.method === 'invoke')).toHaveLength(1)
  })

  it('dispose cancels an in-flight element action and kills the worker', async () => {
    const { port, log } = makePort(
      { FAKE_LOCK_STATE: 'unlocked', FAKE_DELAY_METHOD: 'invoke', FAKE_DELAY_MS: '2000' },
      { allowInput: true, inputTimeoutMs: 5000 },
    )
    const { handle, windows } = await openAlpha(port)
    const tree = await port.readAccessibility(handle, windows[0].windowId, {})
    const okId = tree.nodes[0].children[0].children[0].id
    const pending = rejection(port.dispatch(handle, windows[0].windowId, { method: 'invoke', elementId: okId }), 'DISPOSED')
    await waitFor(() => readLog(log).some((entry) => entry.event === 'start' && entry.method === 'invoke'))
    const pid = readLog(log).find((entry) => entry.event === 'boot').pid
    await Promise.all([port.dispose(), port.dispose()])
    await pending
    await waitFor(() => !isAlive(pid))
    await rejection(port.dispatch(handle, windows[0].windowId, { method: 'invoke', elementId: okId }), 'DISPOSED')
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
  })

  it('activates and shows explicit windows and forwards only raw hwnd and executable path', async () => {
    const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    const { handle, windows } = await openAlpha(port)
    const windowId = windows[0].windowId
    expect(await port.activate(handle, windowId)).toEqual({ dispatched: true, foregroundChanged: true, windowId })
    expect(await port.show(handle, windowId)).toEqual({ dispatched: true, foregroundChanged: true, windowId })
    const entries = guardedInputs(log)
    expect(entries.map((entry) => entry.method)).toEqual(['activate', 'show'])
    for (const entry of entries) {
      expect(entry.params).toEqual({ hwnd: 'a1b2', path: 'C:\\Apps\\Alpha\\alpha.exe' })
      expect(JSON.stringify(entry.params)).not.toMatch(/winhandle|winwindow|winapp/)
    }

    const beta = (await port.findApps('Beta Viewer'))[0]
    const betaHandle = await port.selectApp(beta.id)
    const before = readLog(log).length
    await rejection(port.activate(handle, 'winwindow.1.999.deadbeefdead'), 'STALE_WINDOW')
    await rejection(port.activate(betaHandle, windowId), 'STALE_WINDOW')
    await rejection(port.show(handle, 'winwindow.1.999.deadbeefdead'), 'STALE_WINDOW')
    await rejection(port.activate('winhandle.1.999.deadbeefdead', windowId), 'STALE_APP')
    await rejection(port.activate('not-a-handle', windowId), 'INVALID_ARGUMENT')
    await rejection(port.activate(handle, 42), 'INVALID_ARGUMENT')
    await rejection(port.activate(handle, ''), 'INVALID_ARGUMENT')
    await rejection(port.activate(handle, null), 'INVALID_ARGUMENT')
    await rejection(port.show(handle, {}), 'INVALID_ARGUMENT')
    expect(readLog(log).length).toBe(before)
    expect(guardedInputs(log)).toHaveLength(2)
  })

  it('selects deterministic default windows for activate and show and fails for an app without windows', async () => {
    const minimized = makePort({ FAKE_LOCK_STATE: 'unlocked', FAKE_MINIMIZED_HWND: 'a1b2' }, { allowInput: true })
    const first = await openAlpha(minimized.port)
    expect(await minimized.port.activate(first.handle)).toEqual({
      dispatched: true, foregroundChanged: true, windowId: first.windows[1].windowId,
    })
    expect(await minimized.port.show(first.handle)).toEqual({
      dispatched: true, foregroundChanged: true, windowId: first.windows[0].windowId,
    })
    const [activateEntry, showEntry] = guardedInputs(minimized.log)
    expect(activateEntry.method).toBe('activate')
    expect(activateEntry.params.hwnd).toBe('c3d4')
    expect(showEntry.method).toBe('show')
    expect(showEntry.params.hwnd).toBe('a1b2')

    const allMinimized = makePort({ FAKE_LOCK_STATE: 'unlocked', FAKE_MINIMIZED_HWND: 'a1b2,c3d4' }, { allowInput: true })
    const second = await openAlpha(allMinimized.port)
    await rejection(allMinimized.port.activate(second.handle), 'WINDOW_NOT_FOUND')
    expect(guardedInputs(allMinimized.log)).toHaveLength(0)
    expect(await allMinimized.port.show(second.handle)).toEqual({
      dispatched: true, foregroundChanged: true, windowId: second.windows[0].windowId,
    })
    expect(guardedInputs(allMinimized.log)[0].params.hwnd).toBe('a1b2')

    const empty = makePort({ FAKE_LOCK_STATE: 'unlocked' }, { allowInput: true })
    const apps = await empty.port.listApps()
    const duplicate = apps.find((app) => app.name === 'Duplicate Name')
    const handle = await empty.port.selectApp(duplicate.id)
    await rejection(empty.port.activate(handle), 'WINDOW_NOT_FOUND')
    await rejection(empty.port.show(handle), 'WINDOW_NOT_FOUND')
    expect(guardedInputs(empty.log)).toHaveLength(0)
    expect(await empty.port.listApps()).toHaveLength(4)
  })

  it('reports foregroundChanged truthfully and sanitizes lifecycle failures', async () => {
    for (const [setting, expected] of [['unchanged', false], ['unknown-foreground', null]]) {
      const { port } = makePort({ FAKE_LOCK_STATE: 'unlocked', FAKE_LIFECYCLE_RESULT: setting }, { allowInput: true })
      const { handle, windows } = await openAlpha(port)
      expect(await port.activate(handle, windows[0].windowId)).toEqual({
        dispatched: true, foregroundChanged: expected, windowId: windows[0].windowId,
      })
      expect(await port.show(handle, windows[0].windowId)).toEqual({
        dispatched: true, foregroundChanged: expected, windowId: windows[0].windowId,
      })
    }
    for (const [setting, expected] of [
      ['FOREGROUND_DENIED', 'FOREGROUND_DENIED'],
      ['SHOW_FAILED', 'SHOW_FAILED'],
      ['SESSION_LOCKED', 'SESSION_LOCKED'],
      ['WINDOW_NOT_FOUND', 'WINDOW_NOT_FOUND'],
      ['ACTION_FAILED', 'ACTION_FAILED'],
      ['FUTURE_UNKNOWN_CODE', 'NATIVE_OPERATION'],
    ]) {
      const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked', FAKE_INPUT_ERROR: setting }, { allowInput: true })
      const { handle, windows } = await openAlpha(port)
      const first = await rejection(port.activate(handle, windows[0].windowId), expected)
      const second = await rejection(port.show(handle, windows[0].windowId), expected)
      expect(first.message).not.toContain('Users')
      expect(second.message).not.toContain('Users')
      expect(guardedInputs(log)).toHaveLength(2)
      expect(await port.listApps()).toHaveLength(4)
      expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    }
    for (const setting of ['unknown', 'locked']) {
      const { port, log } = makePort({ FAKE_LOCK_STATE: setting }, { allowInput: true })
      const { handle, windows } = await openAlpha(port)
      await rejection(port.activate(handle, windows[0].windowId), 'SESSION_LOCKED')
      await rejection(port.show(handle, windows[0].windowId), 'SESSION_LOCKED')
      expect(guardedInputs(log)).toHaveLength(2)
    }
  })

  it('rejects malformed lifecycle acknowledgements and times out a blocked lifecycle worker', async () => {
    for (const result of ['missing-foreground', 'string-foreground', 'missing-dispatched', 'false-dispatched', 'null-result', 'array-result']) {
      const { port, log } = makePort({ FAKE_LOCK_STATE: 'unlocked', FAKE_LIFECYCLE_RESULT: result }, { allowInput: true })
      const { handle, windows } = await openAlpha(port)
      await rejection(port.activate(handle, windows[0].windowId), 'NATIVE_OPERATION')
      await rejection(port.show(handle, windows[0].windowId), 'NATIVE_OPERATION')
      expect(guardedInputs(log)).toHaveLength(2)
      expect(await port.listApps()).toHaveLength(4)
      expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    }
    const { port, log } = makePort(
      { FAKE_LOCK_STATE: 'unlocked', FAKE_WORKER_MODE: 'timeout', FAKE_HANG_METHOD: 'activate' },
      { allowInput: true, requestTimeoutMs: 2000, inputTimeoutMs: 160 },
    )
    const { handle, windows } = await openAlpha(port)
    const started = Date.now()
    await rejection(port.activate(handle, windows[0].windowId), 'WORKER_TIMEOUT')
    expect(Date.now() - started).toBeLessThan(2000)
    expect(readLog(log).filter((entry) => entry.event === 'hang')).toHaveLength(1)
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(1)
    const pid = readLog(log).find((entry) => entry.event === 'boot').pid
    await waitFor(() => !isAlive(pid))
    await rejection(port.show(handle, windows[0].windowId), 'STALE_APP')
    expect(await port.listApps()).toHaveLength(4)
    expect(readLog(log).filter((entry) => entry.event === 'boot')).toHaveLength(2)
  })

  it('drives guarded element actions and app lifecycle through the core facade', async () => {
    const asked = []
    const gates = []
    let systemRequests = 0
    const { port, log } = makePort(
      { FAKE_LOCK_STATE: 'unlocked' },
      { allowInput: true, saveAttachment: () => 'att-facade-guarded' },
    )
    const cua = createCua({
      native: port,
      consent: createConsentPort(new ConsentStore(), async (selector) => {
        asked.push(selector)
        return { decision: 'allow', remember: false }
      }),
      session: { conversationId: 'c-guarded' },
      requestSystemInput: async () => {
        systemRequests++
        return 'granted'
      },
      beforeInput: async (request) => {
        gates.push(request)
        return 'proceed'
      },
    })
    const caps = await cua.getCapabilities()
    expect(caps.methods).toEqual([
      'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot',
      'mouseMove', 'click', 'toggleMouse', 'drag', 'scroll', 'typeText', 'pressKey', 'sendKeyEvent',
      'invoke', 'performAction', 'setValue', 'selectText', 'activate', 'show',
    ])
    const app = await cua.getApp('Alpha Tool')
    expect(asked).toHaveLength(1)
    const windows = await app.getWindows()
    const window = app.getWindow(windows[0].windowId)
    const tree = await window.getAccessibilityTree()
    const okId = tree.nodes[0].children[0].children[0].id
    expect(await window.invoke(okId)).toEqual({ dispatched: true })
    expect(await window.performAction(okId, 'toggle')).toEqual({ dispatched: true })
    expect(await window.setValue(okId, 'facade value')).toEqual({ dispatched: true })
    expect(await window.selectText(okId, 'facade', 'after')).toEqual({ dispatched: true })
    expect(await app.show()).toEqual({ dispatched: true, foregroundChanged: true, windowId: windows[0].windowId })
    expect(await app.activate()).toEqual({ dispatched: true, foregroundChanged: true, windowId: windows[0].windowId })
    expect(systemRequests).toBe(0)
    expect(gates).toEqual([
      { method: 'invoke', useSystemInput: false },
      { method: 'performAction', useSystemInput: false },
      { method: 'setValue', useSystemInput: false },
      { method: 'selectText', useSystemInput: false },
    ])
    expect(guardedInputs(log).map((entry) => entry.method)).toEqual([
      'invoke', 'performAction', 'setValue', 'selectText', 'show', 'activate',
    ])
    expect(readLog(log).some((entry) => entry.event === 'input' && INPUT_METHODS.includes(entry.method))).toBe(false)
    await expect(window.performAction(okId, 'toggle', { on: true })).rejects.toMatchObject({
      name: 'NativeError',
      code: 'UNSUPPORTED_ACTION',
    })
    await expect(app.launch()).rejects.toMatchObject({ name: 'CuaError', code: 'UNSUPPORTED_METHOD' })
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
        () => port.getInputActivity(),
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
      const inputPort = createWindowsNativeCuaPort({ workerScript: fakeWorker, allowInput: true })
      PORTS.push(inputPort)
      await rejection(inputPort.getCapabilities(), 'WINDOWS_ONLY')
      await rejection(inputPort.getInputActivity(), 'WINDOWS_ONLY')
      await rejection(inputPort.dispatch('x', 'y', { method: 'typeText', text: 'x' }), 'WINDOWS_ONLY')
      await rejection(inputPort.dispatch('x', 'y', { method: 'click', target: { x: 1, y: 1 }, button: 'left', count: 1, modifiers: [], holdMs: 0, useSystemInput: true }), 'WINDOWS_ONLY')
      await rejection(inputPort.dispatch('x', 'y', { method: 'invoke', elementId: 'ax.1.1.0' }), 'WINDOWS_ONLY')
      await rejection(inputPort.dispatch('x', 'y', { method: 'performAction', elementId: 'ax.1.1.0', action: 'toggle' }), 'WINDOWS_ONLY')
      await rejection(inputPort.dispatch('x', 'y', { method: 'toggleMouse', button: 'left', direction: 'down', useSystemInput: true }), 'WINDOWS_ONLY')
      await rejection(inputPort.dispatch('x', 'y', { method: 'sendKeyEvent', key: 'a', direction: 'down', useSystemInput: true }), 'WINDOWS_ONLY')
      await rejection(inputPort.activate('x'), 'WINDOWS_ONLY')
      await rejection(inputPort.show('x'), 'WINDOWS_ONLY')
      expect(existsSync(log)).toBe(false)
      await port.dispose()
      await inputPort.dispose()
    } finally {
      if (original !== undefined) Object.defineProperty(process, 'platform', original)
    }
  })

  it('validates timeouts, sink and worker options synchronously', () => {
    for (const value of [0, -1, 1.5, Number.NaN, 600001, '100']) {
      expect(() => createWindowsNativeCuaPort({ requestTimeoutMs: value })).toThrow(TypeError)
      expect(() => createWindowsNativeCuaPort({ screenshotTimeoutMs: value })).toThrow(TypeError)
      expect(() => createWindowsNativeCuaPort({ inputTimeoutMs: value })).toThrow(TypeError)
    }
    for (const value of ['true', 1, null, {}, []]) {
      expect(() => createWindowsNativeCuaPort({ allowInput: value })).toThrow(TypeError)
    }
    expect(() => createWindowsNativeCuaPort({ allowInput: false })).not.toThrow()
    expect(() => createWindowsNativeCuaPort({ allowInput: true })).not.toThrow()
    expect(() => createWindowsNativeCuaPort({ saveAttachment: 'nope' })).toThrow(TypeError)
    expect(() => createWindowsNativeCuaPort({ workerScript: '' })).toThrow(TypeError)
    expect(() => createWindowsNativeCuaPort({ powershellPath: '   ' })).toThrow(TypeError)
    expect(() => createWindowsNativeCuaPort(null)).toThrow(TypeError)
    expect(() => createWindowsNativeCuaPort([])).toThrow(TypeError)
  })
})
