// Opt-in real Windows smoke: IH_CUA_WINDOWS_SMOKE=1.
// It drives only a self-compiled WinForms fixture whose executable path is unique, so the
// provider never enumerates or captures any user application window. No input is sent.
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { NativeError } from '@ih-neo/computer-use'
import { createWindowsNativeCuaPort } from '../src/index.ts'

const enabled = process.env.IH_CUA_WINDOWS_SMOKE === '1' && process.platform === 'win32'
const FIXTURE_TITLE = 'IH Read-Only CUA Fixture'

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function collectNodes(nodes) {
  const out = []
  const stack = [...nodes]
  while (stack.length > 0) {
    const node = stack.pop()
    out.push(node)
    if (Array.isArray(node.children)) stack.push(...node.children)
  }
  return out
}

async function waitFor(predicate, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs
  let lastError
  for (;;) {
    try {
      const value = await predicate()
      if (value !== undefined) return value
    } catch (error) {
      lastError = error
      if (!(error instanceof NativeError) && !(error instanceof Error)) throw error
    }
    if (Date.now() > deadline) throw lastError ?? new Error('Fixture did not become observable in time.')
    await sleep(intervalMs)
  }
}

it.skipIf(!enabled)('reads back its own WinForms fixture through the real PowerShell worker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ih-cua-win-smoke-'))
  const source = fileURLToPath(new URL('./fixtures/fixture.cs', import.meta.url))
  const exePath = join(dir, 'ih-cua-fixture.exe')
  let fixture
  const port = createWindowsNativeCuaPort({
    saveAttachment: async (input) => {
      writeFileSync(join(dir, 'fixture.png'), input.png)
      return 'real-fixture-attachment'
    },
  })
  try {
    const compile = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -Path $env:FIXTURE_SOURCE -OutputAssembly $env:FIXTURE_EXE -OutputType WindowsApplication -ReferencedAssemblies @('System.Windows.Forms', 'System.Drawing')",
    ].join('; ')
    execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', compile], {
      env: { ...process.env, FIXTURE_SOURCE: source, FIXTURE_EXE: exePath },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    })
    fixture = spawn(exePath, [], { stdio: 'ignore', windowsHide: false })
    let fixtureExit = null
    fixture.once('exit', (code, signal) => { fixtureExit = { code, signal } })

    const caps = await port.getCapabilities()
    expect(caps.platform).toBe('windows')
    // The real worker probes the active input desktop; only a boolean is returned, never a name.
    expect(caps.sessionLocked).toBe(false)
    expect(caps.systemInput).toBe(false)
    expect(caps.methods).toEqual(['listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot'])
    // Read-only input-activity sampler: report only whether fields exist and an age range.
    const activity = await port.getInputActivity()
    for (const key of Object.keys(activity)) expect(['keyboardAt', 'pointerAt']).toContain(key)
    for (const value of Object.values(activity)) {
      expect(typeof value).toBe('number')
      expect(Number.isFinite(value)).toBe(true)
    }
    const activityAgeMs = Object.keys(activity).length === 0
      ? null
      : Math.max(0, Math.round(Date.now() - Math.max(activity.keyboardAt, activity.pointerAt)))
    const apps = await port.listApps()
    expect(apps.every((app) => app.isRunning && app.identity === null && /^winapp\.1\./.test(app.id))).toBe(true)

    const selector = await waitFor(async () => {
      if (fixtureExit !== null) throw new Error('Fixture exited before its window appeared: ' + JSON.stringify(fixtureExit))
      try {
        return await port.resolveApp(exePath)
      } catch (error) {
        if (error instanceof NativeError && error.code === 'APP_NOT_FOUND') return undefined
        throw error
      }
    }, 15000)
    expect(selector.attributes.executable[0].toLowerCase()).toBe(exePath.toLowerCase())
    expect((await port.findApps('ih-cua-fixture')).some((app) => app.id === selector.id)).toBe(true)
    const handle = await port.selectApp(selector.id)
    const windows = await waitFor(async () => {
      const listed = await port.listWindows(handle)
      return listed.length > 0 ? listed : undefined
    }, 8000)
    const win = windows.find((entry) => entry.title === FIXTURE_TITLE)
    expect(win).toBeDefined()
    expect(await port.listWindows(handle)).toEqual(windows)
    const size = await port.windowSize(handle, win.windowId)
    expect(Number.isSafeInteger(size.width) && size.width > 100).toBe(true)
    expect(Number.isSafeInteger(size.height) && size.height > 100).toBe(true)

    const full = await port.readAccessibility(handle, win.windowId, {})
    const nodes = collectNodes(full.nodes)
    expect(full.nodes.length).toBeGreaterThanOrEqual(1)
    expect(full.nodes[0].id).toBe('ax.1.1.0')
    expect(nodes.length).toBeGreaterThan(1)
    const roles = [...new Set(nodes.map((node) => node.role))]
    const ownButton = nodes.find((node) => node.role === 'button' && node.name.includes('Fixture Action'))
    const bounded = await port.readAccessibility(handle, win.windowId, { maxElements: 2 })
    expect(collectNodes(bounded.nodes).length).toBeLessThanOrEqual(2)
    expect(bounded.truncated).toBe(true)
    const second = await port.readAccessibility(handle, win.windowId, {})
    expect(second.nodes[0].id).toBe('ax.1.3.0')
    expect(collectNodes(second.nodes).some((node) => node.id === full.nodes[0].id)).toBe(false)

    const shot = await port.screenshot(handle, win.windowId)
    const png = readFileSync(join(dir, 'fixture.png'))
    expect(shot.attachment).toBe('real-fixture-attachment')
    expect(shot.width).toBe(size.width)
    expect(shot.height).toBe(size.height)
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(png.readUInt32BE(16)).toBe(size.width)
    expect(png.readUInt32BE(20)).toBe(size.height)
    expect(png.length).toBeGreaterThan(1000)
    const probe = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.Drawing',
      '$bitmap = New-Object System.Drawing.Bitmap($env:PNG_PATH)',
      "$colors = New-Object 'System.Collections.Generic.HashSet[int]'",
      '$samples = 0',
      'for ($y = 0; $y -lt $bitmap.Height; $y += 8) { for ($x = 0; $x -lt $bitmap.Width; $x += 8) { [void]$colors.Add($bitmap.GetPixel($x, $y).ToArgb()); $samples++ } }',
      '$distinct = $colors.Count',
      '$bitmapWidth = $bitmap.Width',
      '$bitmapHeight = $bitmap.Height',
      '$bitmap.Dispose()',
      "[Console]::Out.WriteLine(('{0} {1} {2} {3}' -f $bitmapWidth, $bitmapHeight, $samples, $distinct))",
    ].join('; ')
    const decoded = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', probe], {
      env: { ...process.env, PNG_PATH: join(dir, 'fixture.png') },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    }).trim().split(' ').map(Number)
    expect(decoded[0]).toBe(shot.width)
    expect(decoded[1]).toBe(shot.height)
    expect(decoded[2]).toBeGreaterThan(50)
    expect(decoded[3]).toBeGreaterThanOrEqual(3)

    // Unsupported operations never contact the worker and never mutate the fixture.
    await expect(port.activate(handle, win.windowId)).rejects.toMatchObject({ name: 'NativeError', code: 'UNSUPPORTED_METHOD' })
    await expect(port.dispatch(handle, win.windowId, { method: 'typeText', text: 'x' })).rejects.toMatchObject({ name: 'NativeError', code: 'UNSUPPORTED_METHOD' })
    expect(fixtureExit).toBeNull()
    await port.dispose()
    console.log('[cua-windows-smoke] sessionLocked=' + String(caps.sessionLocked) + ' activityAgeMs=' + String(activityAgeMs) + ' apps=' + apps.length + ' fixtureWindows=' + windows.length + ' bounds=' + size.width + 'x' + size.height + ' axNodes=' + nodes.length + ' axRoles=' + roles.join('/') + ' ownButton=' + String(ownButton !== undefined) + ' bounded=' + collectNodes(bounded.nodes).length + ' pngBytes=' + png.length + ' screenshot=' + shot.width + 'x' + shot.height + ' pngSamples=' + decoded[2] + ' pngDistinctColors=' + decoded[3])
  } finally {
    await port.dispose().catch(() => {})
    if (fixture !== undefined && fixture.exitCode === null && fixture.signalCode === null) {
      const exited = new Promise((resolve) => fixture.once('exit', resolve))
      fixture.kill()
      await Promise.race([exited, sleep(3000)])
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}, 60000)
