import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { beforeAll, expect, it } from 'vitest'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const fakeWorker = join(packageRoot, 'test', 'fake-worker.mjs')

beforeAll(() => {
  const tsc = require.resolve('typescript/lib/tsc.js')
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
    cwd: packageRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  execFileSync(process.execPath, [join(packageRoot, 'scripts', 'copy-worker.mjs')], {
    cwd: packageRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
}, 30000)

it('builds a dependency-light ESM entry with declarations and the bundled worker script', async () => {
  const built = await import(pathToFileURL(join(packageRoot, 'dist', 'index.js')).href)
  expect(Object.keys(built)).toEqual(['createWindowsNativeCuaPort'])
  expect(typeof built.createWindowsNativeCuaPort).toBe('function')
  expect(readFileSync(join(packageRoot, 'dist', 'index.d.ts'), 'utf8')).toContain('createWindowsNativeCuaPort')
  const declarations = readFileSync(join(packageRoot, 'dist', 'port.d.ts'), 'utf8')
  for (const name of ['WindowsInputActivity', 'WindowsNativeCuaPort', 'WindowsNativeCuaPortOptions', 'WindowsSaveAttachment', 'WindowsScreenshotInput']) {
    expect(declarations).toContain(name)
  }
  expect(readFileSync(join(packageRoot, 'dist', 'index.d.ts'), 'utf8')).toContain('WindowsInputActivity')
  expect(declarations).toContain('getInputActivity')
  const worker = join(packageRoot, 'dist', 'worker.ps1')
  expect(existsSync(worker)).toBe(true)
  expect(readFileSync(worker, 'utf8')).toBe(readFileSync(join(packageRoot, 'src', 'worker.ps1'), 'utf8'))
  const portSource = readFileSync(join(packageRoot, 'dist', 'port.js'), 'utf8')
  expect(portSource).toContain("new URL('./worker.ps1', import.meta.url)")
  expect(portSource).not.toContain('src/worker.ps1')
  expect(portSource).not.toMatch(/sendInput|SendInput|SetForegroundWindow|clipboard/i)
  const inputSource = readFileSync(join(packageRoot, 'dist', 'input.js'), 'utf8')
  expect(readFileSync(join(packageRoot, 'dist', 'input.d.ts'), 'utf8')).toContain('mapInputCall')
  expect(inputSource).toContain('INPUT_ROUTE_UNSUPPORTED')
  expect(inputSource).not.toMatch(/sendInput|SendInput|SetForegroundWindow|clipboard/i)
  const workerText = readFileSync(worker, 'utf8')
  expect(workerText).toBe(readFileSync(join(packageRoot, 'src', 'worker.ps1'), 'utf8'))
  expect(workerText).toContain("ValidateSet('read-only', 'input')")
  expect(workerText).toContain('[NeoCuaInput.Input]')
  expect(workerText).toContain('[NeoCuaInput.Actions]')
  expect(workerText).toContain('SnapshotStore')
  expect(workerText).toContain('SetForegroundWindow')
  expect(workerText).toContain('ShowWindowAsync')
  expect(workerText).toContain('OpenInputDesktop')
  expect(workerText).not.toMatch(/SetClipboard|OpenClipboard|GetClipboard|SendMessageW|PostMessageW/i)
  expect([...workerText].every((character) => character.charCodeAt(0) < 128)).toBe(true)
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
  expect(manifest.name).toBe('@ih-neo/computer-use-windows')
  expect(manifest.version).toBe('0.1.0-dev.0')
  expect(manifest.private).toBe(true)
  expect(manifest.type).toBe('module')
  expect(manifest.files).toEqual(['dist'])
  expect(manifest.exports).toEqual({ '.': './src/index.ts' })
  expect(manifest.publishConfig.exports['.'].default).toBe('./dist/index.js')
  expect(manifest.dependencies).toEqual({ '@ih-neo/computer-use': 'workspace:*' })
})

it('runs the built entry in a fresh Node process against the fake worker', () => {
  if (process.platform !== 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'ih-cua-windows-entry-'))
  try {
    const script = [
      "const api = await import(process.env.ENTRY_URL)",
      "const port = api.createWindowsNativeCuaPort({ workerScript: process.env.FAKE_WORKER })",
      'const caps = await port.getCapabilities()',
      'const apps = await port.listApps()',
      'const selector = await port.resolveApp(apps[0].id)',
      'const handle = await port.selectApp(selector.id)',
      'const windows = await port.listWindows(handle)',
      'const size = await port.windowSize(handle, windows[0].windowId)',
      'const tree = await port.readAccessibility(handle, windows[0].windowId, {})',
      'await port.dispose()',
      'console.log(JSON.stringify({ methods: caps.methods.length, apps: apps.length, windows: windows.length, width: size.width, nodes: tree.nodes.length, ids: tree.nodes[0].id }))',
    ].join(';')
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: packageRoot,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        ENTRY_URL: pathToFileURL(join(packageRoot, 'dist', 'index.js')).href,
        FAKE_WORKER: fakeWorker,
        FAKE_WORKER_MODE: 'normal',
        FAKE_WORKER_LOG: join(dir, 'worker.log'),
      },
    })
    expect(result.status, result.stderr).toBe(0)
    const summary = JSON.parse(result.stdout.trim())
    expect(summary).toEqual({ methods: 6, apps: 4, windows: 2, width: 640, nodes: 1, ids: 'ax.1.1.0' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('runs the built allowInput entry in a fresh Node process against the fake worker', () => {
  if (process.platform !== 'win32') return
  const dir = mkdtempSync(join(tmpdir(), 'ih-cua-windows-entry-input-'))
  try {
    const log = join(dir, 'worker.log')
    const script = [
      "const api = await import(process.env.ENTRY_URL)",
      'const port = api.createWindowsNativeCuaPort({ workerScript: process.env.FAKE_WORKER, allowInput: true })',
      'const caps = await port.getCapabilities()',
      'const apps = await port.listApps()',
      'const selector = await port.resolveApp(apps[0].id)',
      'const handle = await port.selectApp(selector.id)',
      'const windows = await port.listWindows(handle)',
      'const result = await port.dispatch(handle, windows[0].windowId, { method: "click", target: { x: 20, y: 30 }, button: "left", count: 1, modifiers: [], holdMs: 0, useSystemInput: true })',
      'const activity = await port.getInputActivity()',
      'let routeCode = null',
      'try { await port.dispatch(handle, windows[0].windowId, { method: "click", target: { x: 20, y: 30 }, button: "left", count: 1, modifiers: [], holdMs: 0, useSystemInput: false }) } catch (error) { routeCode = error.code }',
      'await port.dispose()',
      'console.log(JSON.stringify({ methods: caps.methods.length, systemInput: caps.systemInput, keyboard: caps.keyboard, result, activityKeys: Object.keys(activity).sort(), routeCode }))',
    ].join(';')
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: packageRoot,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        ENTRY_URL: pathToFileURL(join(packageRoot, 'dist', 'index.js')).href,
        FAKE_WORKER: fakeWorker,
        FAKE_WORKER_MODE: 'normal',
        FAKE_LOCK_STATE: 'unlocked',
        FAKE_WORKER_LOG: log,
      },
    })
    expect(result.status, result.stderr).toBe(0)
    const summary = JSON.parse(result.stdout.trim())
    expect(summary).toEqual({ methods: 20, systemInput: true, keyboard: ['window'], result: { dispatched: true }, activityKeys: ['keyboardAt', 'pointerAt'], routeCode: 'INPUT_ROUTE_UNSUPPORTED' })
    const entries = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const boot = entries.find((entry) => entry.event === 'boot')
    expect(boot.workerMode).toBe('input')
    expect(boot.inputEnabled).toBe(true)
    expect(entries.filter((entry) => entry.event === 'input').map((entry) => entry.method)).toEqual(['click'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
