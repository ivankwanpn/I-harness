// Opt-in real Windows input smoke: IH_CUA_WINDOWS_INPUT_SMOKE=1.
// It takes the foreground briefly with its OWN temp WinForms fixture and sends system input only to
// that fixture's executable and window. It never targets another application window. It was left
// unrun in the automated implementing environment; run it only on an attended, unlocked desktop.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { NativeError } from '@ih-neo/computer-use'
import { createWindowsNativeCuaPort } from '../src/index.ts'

const enabled = process.env.IH_CUA_WINDOWS_INPUT_SMOKE === '1' && process.platform === 'win32'
const FIXTURE_TITLE = 'IH Input CUA Fixture'
const TYPED_TEXT = 'Hi \u00e9 \u{1F600}'

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs, intervalMs = 100) {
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
    if (Date.now() > deadline) throw lastError ?? new Error('Own input fixture did not reach the expected state in time.')
    await sleep(intervalMs)
  }
}

it.skipIf(!enabled)('sends guarded system input to its own explicitly foregrounded WinForms fixture', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ih-cua-win-input-smoke-'))
  const source = fileURLToPath(new URL('./fixtures/input-fixture.cs', import.meta.url))
  const exePath = join(dir, 'ih-cua-input-fixture.exe')
  const statusPath = join(dir, 'status.log')
  let fixture
  const port = createWindowsNativeCuaPort({ allowInput: true, requestTimeoutMs: 20000, inputTimeoutMs: 30000 })
  const status = () => existsSync(statusPath) ? readFileSync(statusPath, 'utf8').split('\n').filter(Boolean) : []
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
    fixture = spawn(exePath, [statusPath], { stdio: 'ignore', windowsHide: false })
    let fixtureExit = null
    fixture.once('exit', (code, signal) => { fixtureExit = { code, signal } })

    const caps = await port.getCapabilities()
    expect(caps.sessionLocked).toBe(false)
    expect(caps.systemInput).toBe(true)
    expect(caps.keyboard).toEqual(['window'])
    expect(caps.methods).toEqual([
      'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot',
      'mouseMove', 'click', 'toggleMouse', 'drag', 'scroll', 'typeText', 'pressKey', 'sendKeyEvent',
      'invoke', 'performAction', 'setValue', 'selectText',
      'activate', 'show',
    ])
    const selector = await waitFor(async () => {
      if (fixtureExit !== null) throw new Error('Input fixture exited before its window appeared: ' + JSON.stringify(fixtureExit))
      try {
        return await port.resolveApp(exePath)
      } catch (error) {
        if (error instanceof NativeError && error.code === 'APP_NOT_FOUND') return undefined
        throw error
      }
    }, 15000)
    const handle = await port.selectApp(selector.id)
    const windows = await waitFor(async () => {
      const listed = await port.listWindows(handle)
      return listed.length > 0 ? listed : undefined
    }, 8000)
    const win = windows.find((entry) => entry.title === FIXTURE_TITLE)
    expect(win).toBeDefined()
    const size = await port.windowSize(handle, win.windowId)
    await waitFor(() => status().includes('shown') ? true : undefined, 8000)
    const lines = status()
    const origin = lines.find((line) => line.startsWith('client-origin:'))
    const outer = lines.find((line) => line.startsWith('outer:'))
    expect(origin).toBeDefined()
    expect(outer).toBeDefined()
    const [originX, originY] = origin.split(':').slice(1).map(Number)
    const [outerWidth, outerHeight] = outer.split(':').slice(1).map(Number)
    expect(outerWidth).toBe(size.width)
    expect(outerHeight).toBe(size.height)

    const buttonPoint = { x: originX + 20 + 75, y: originY + 20 + 16 }
    const inputPoint = { x: originX + 20 + 150, y: originY + 70 + 12 }
    expect(await port.dispatch(handle, win.windowId, {
      method: 'click', target: buttonPoint, button: 'left', count: 1, modifiers: [], holdMs: 0, useSystemInput: true,
    })).toEqual({ dispatched: true })
    await waitFor(() => status().includes('click') ? true : undefined, 5000)
    expect(status()).toContain('button-down:left')
    expect(status()).toContain('button-up:left')

    await port.dispatch(handle, win.windowId, {
      method: 'click', target: inputPoint, button: 'left', count: 1, modifiers: [], holdMs: 0, useSystemInput: true,
    })
    expect(await port.dispatch(handle, win.windowId, { method: 'typeText', text: TYPED_TEXT })).toEqual({ dispatched: true })
    const expectedText = Buffer.from(TYPED_TEXT, 'utf8').toString('base64')
    await waitFor(() => status().includes('text:' + expectedText) ? true : undefined, 5000)

    expect(await port.dispatch(handle, win.windowId, {
      method: 'pressKey', key: 'K', modifiers: ['ctrl', 'shift'], useSystemInput: true,
    })).toEqual({ dispatched: true })
    await waitFor(() => status().includes('key:K:ctrl,shift,') ? true : undefined, 5000)

    // Scroll, drag and move acknowledgements are checked; this fixture does not interpret a drag or wheel gesture.
    expect(await port.dispatch(handle, win.windowId, { method: 'scroll', target: inputPoint, delta: { x: 0, y: 120 } })).toEqual({ dispatched: true })
    expect(await port.dispatch(handle, win.windowId, { method: 'mouseMove', target: { x: inputPoint.x + 4, y: inputPoint.y + 4 }, useSystemInput: true })).toEqual({ dispatched: true })
    expect(await port.dispatch(handle, win.windowId, {
      method: 'drag', from: buttonPoint, to: { x: buttonPoint.x + 40, y: buttonPoint.y + 10 }, button: 'left', modifiers: [], useSystemInput: true,
    })).toEqual({ dispatched: true })

    // Held toggle and key transitions on the same own fixture, released through the protocol.
    const downCount = status().filter((line) => line === 'button-down:left').length
    const upCount = status().filter((line) => line === 'button-up:left').length
    expect(await port.dispatch(handle, win.windowId, { method: 'mouseMove', target: buttonPoint, useSystemInput: true })).toEqual({ dispatched: true })
    expect(await port.dispatch(handle, win.windowId, {
      method: 'toggleMouse', button: 'left', direction: 'down', useSystemInput: true,
    })).toEqual({ dispatched: true })
    await waitFor(() => status().filter((line) => line === 'button-down:left').length > downCount ? true : undefined, 5000)
    expect(await port.dispatch(handle, win.windowId, { method: 'toggleMouse', button: 'left', direction: 'up' })).toEqual({ dispatched: true })
    await waitFor(() => status().filter((line) => line === 'button-up:left').length > upCount ? true : undefined, 5000)
    const beforeHeldKey = status().filter((line) => line.startsWith('key:J:')).length
    expect(await port.dispatch(handle, win.windowId, {
      method: 'sendKeyEvent', key: 'J', direction: 'down', useSystemInput: true,
    })).toEqual({ dispatched: true })
    await waitFor(() => status().filter((line) => line.startsWith('key:J:')).length > beforeHeldKey ? true : undefined, 5000)
    expect(await port.dispatch(handle, win.windowId, {
      method: 'sendKeyEvent', key: 'J', direction: 'up', useSystemInput: true,
    })).toEqual({ dispatched: true })

    // The sampler is read-only; own SendInput above is included in Windows' last-input tick.
    const activity = await port.getInputActivity()
    expect(Object.keys(activity).sort()).toEqual(['keyboardAt', 'pointerAt'])
    const activityAge = Date.now() - Math.max(activity.keyboardAt, activity.pointerAt)
    expect(Number.isFinite(activityAge) && activityAge >= -1000 && activityAge < 10000).toBe(true)
    expect(fixtureExit).toBeNull()
    await port.dispose()
    console.log('[cua-windows-input-smoke] sessionLocked=false click=true typedUnits=' + TYPED_TEXT.length + ' key=true scroll=true move=true drag=true toggleMouse=true sendKeyEvent=true activityAgeMs=' + Math.max(0, Math.round(activityAge)))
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
