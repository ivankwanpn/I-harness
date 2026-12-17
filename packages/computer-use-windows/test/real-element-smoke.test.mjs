// Opt-in real Windows element-action smoke: IH_CUA_WINDOWS_ELEMENT_SMOKE=1.
// It compiles and launches only its own no-activate WinForms fixture (WS_EX_NOACTIVATE,
// ShowWithoutActivation) and drives only that fixture's executable and window through
// allowInput: true. It never calls activate/show/SendInput and never takes the foreground.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { NativeError } from '@ih-neo/computer-use'
import { createWindowsNativeCuaPort } from '../src/index.ts'

const enabled = process.env.IH_CUA_WINDOWS_ELEMENT_SMOKE === '1' && process.platform === 'win32'
const FIXTURE_TITLE = 'IH Element CUA Fixture'
const EXPECTED_METHODS = [
  'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'screenshot',
  'mouseMove', 'click', 'toggleMouse', 'drag', 'scroll', 'typeText', 'pressKey', 'sendKeyEvent',
  'invoke', 'performAction', 'setValue', 'selectText',
  'activate', 'show',
]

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
    if (Date.now() > deadline) throw lastError ?? new Error('Own element fixture did not reach the expected state in time.')
    await sleep(intervalMs)
  }
}

it.skipIf(!enabled)('drives guarded UIA element actions on its own no-activate WinForms fixture', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ih-cua-win-element-smoke-'))
  const source = fileURLToPath(new URL('./fixtures/element-fixture.cs', import.meta.url))
  const exePath = join(dir, 'ih-cua-element-fixture.exe')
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
    expect(caps.appLevelAccessibility).toBe(false)
    expect(caps.methods).toEqual(EXPECTED_METHODS)

    const selector = await waitFor(async () => {
      if (fixtureExit !== null) throw new Error('Element fixture exited before its window appeared: ' + JSON.stringify(fixtureExit))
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
    expect(win, 'fixture window').toBeDefined()
    await waitFor(() => status().includes('shown') ? true : undefined, 8000)

    const tree = await port.readAccessibility(handle, win.windowId, { maxElements: 400, maxDepth: 16 })
    const nodes = collectNodes(tree.nodes)
    const summary = nodes.map((node) => node.role + ':' + node.name).join('|')
    const byRoleAndName = (role, namePart) => nodes.find((node) => node.role === role && node.name.includes(namePart))
    const button = byRoleAndName('button', 'Fixture Invoke') ?? byRoleAndName('button', 'Element Action')
    const edit = byRoleAndName('edit', 'Fixture Value') ?? byRoleAndName('edit', 'alpha beta alpha')
    const readOnly = byRoleAndName('edit', 'Fixture ReadOnly') ?? byRoleAndName('edit', 'fixed value')
    const check = byRoleAndName('checkbox', 'Fixture Toggle') ?? byRoleAndName('checkbox', 'Element Toggle')
    const label = byRoleAndName('text', 'Fixture Static') ?? byRoleAndName('text', 'Static label')
    expect(button, summary).toBeDefined()
    expect(edit, summary).toBeDefined()
    expect(readOnly, summary).toBeDefined()
    expect(check, summary).toBeDefined()
    expect(label, summary).toBeDefined()
    expect(JSON.stringify(tree)).not.toMatch(/snapshotId|winwindow|winhandle|winapp/)

    // Primary InvokePattern on an own button.
    expect(await port.dispatch(handle, win.windowId, { method: 'invoke', elementId: button.id })).toEqual({ dispatched: true })
    await waitFor(() => status().filter((line) => line === 'invoke').length >= 1 ? true : undefined, 5000)
    expect(status().filter((line) => line === 'invoke')).toHaveLength(1)

    // Unsupported patterns are rejected before any action; the fixture state is unchanged.
    await expect(port.dispatch(handle, win.windowId, { method: 'invoke', elementId: label.id }))
      .rejects.toMatchObject({ name: 'NativeError', code: 'UNSUPPORTED_PATTERN' })
    await expect(port.dispatch(handle, win.windowId, { method: 'setValue', elementId: label.id, value: 'nope' }))
      .rejects.toMatchObject({ name: 'NativeError', code: 'UNSUPPORTED_PATTERN' })
    await expect(port.dispatch(handle, win.windowId, { method: 'selectText', elementId: label.id, text: 'Static', mode: 'select' }))
      .rejects.toMatchObject({ name: 'NativeError', code: 'UNSUPPORTED_PATTERN' })
    await expect(port.dispatch(handle, win.windowId, { method: 'performAction', elementId: button.id, action: 'expand' }))
      .rejects.toMatchObject({ name: 'NativeError', code: 'UNSUPPORTED_PATTERN' })
    await expect(port.dispatch(handle, win.windowId, { method: 'setValue', elementId: readOnly.id, value: 'changed' }))
      .rejects.toMatchObject({ name: 'NativeError', code: 'READ_ONLY' })
    expect(status().filter((line) => line === 'invoke')).toHaveLength(1)
    expect(status().some((line) => line.startsWith('checked:'))).toBe(false)

    // TextPattern selection for select/before/after on the fixture's own editable TextBox.
    for (const [mode, expected] of [['select', 'selection:6:4'], ['before', 'selection:6:0'], ['after', 'selection:10:0']]) {
      expect(await port.dispatch(handle, win.windowId, { method: 'selectText', elementId: edit.id, text: 'beta', mode }))
        .toEqual({ dispatched: true })
      await waitFor(() => status().includes(expected) ? true : undefined, 5000)
    }
    const selectionBefore = status().filter((line) => line.startsWith('selection:')).length
    await expect(port.dispatch(handle, win.windowId, { method: 'selectText', elementId: edit.id, text: 'missing-literal', mode: 'select' }))
      .rejects.toMatchObject({ name: 'NativeError', code: 'TEXT_NOT_FOUND' })
    await sleep(120)
    expect(status().filter((line) => line.startsWith('selection:')).length).toBe(selectionBefore)

    // ValuePattern.SetValue with non-ASCII text and a supplementary character.
    const newValue = 'changed \u00e9 \u{1F600}'
    expect(await port.dispatch(handle, win.windowId, { method: 'setValue', elementId: edit.id, value: newValue }))
      .toEqual({ dispatched: true })
    const expectedValue = 'value:' + Buffer.from(newValue, 'utf8').toString('base64')
    await waitFor(() => status().includes(expectedValue) ? true : undefined, 5000)

    // A fresh snapshot after the value change; invoke falls back to Toggle for a checkbox and
    // performAction("toggle") toggles it back.
    const fresh = await port.readAccessibility(handle, win.windowId, { maxElements: 400, maxDepth: 16 })
    const freshCheck = collectNodes(fresh.nodes).find((node) => node.role === 'checkbox' && node.name.includes('Fixture Toggle')) ??
      collectNodes(fresh.nodes).find((node) => node.role === 'checkbox')
    expect(freshCheck).toBeDefined()
    expect(await port.dispatch(handle, win.windowId, { method: 'invoke', elementId: freshCheck.id })).toEqual({ dispatched: true })
    await waitFor(() => status().includes('checked:true') ? true : undefined, 5000)
    expect(await port.dispatch(handle, win.windowId, { method: 'performAction', elementId: freshCheck.id, action: 'toggle' }))
      .toEqual({ dispatched: true })
    await waitFor(() => status().includes('checked:false') ? true : undefined, 5000)

    // Background show of the already visible no-activate fixture: SW_SHOWNOACTIVATE must not
    // request foreground. Real activate is intentionally not exercised here.
    const shown = await port.show(handle, win.windowId)
    expect(shown.windowId).toBe(win.windowId)
    expect(shown.dispatched).toBe(true)
    expect(shown.foregroundChanged === false || shown.foregroundChanged === null).toBe(true)

    await expect(port.dispatch(handle, win.windowId, { method: 'invoke', elementId: button.id }))
      .rejects.toMatchObject({ name: 'NativeError', code: 'STALE_SNAPSHOT' })
    expect(status().filter((line) => line === 'invoke')).toHaveLength(1)
    expect(JSON.stringify(fresh)).not.toMatch(/snapshotId|winwindow|winhandle|winapp/)
    expect(fixtureExit).toBeNull()
    await port.dispose()
    console.log('[cua-windows-element-smoke] sessionLocked=false invoke=true toggle=true setValue=true select=true before=true after=true unsupportedPattern=true readOnly=true textNotFound=true staleSnapshot=true backgroundShow=true foregroundTouched=false')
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
