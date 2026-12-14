import { expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createDesktopHost } from '../src/host.mjs'

it.skipIf(process.platform !== 'win32').each(['natural', 'quiet'])(
  'drains ConPTY and releases its host on %s exit',
  async (mode) => {
    const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-pty-exit-'))
    const result = path.join(root, 'pty.json'),
      pack = process.env.IH_NEO_PANE_PORTABLE
    const moduleRoot = pack
      ? path.join(pack, 'resources/app/node_modules/node-pty')
      : path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json'))
    const node = pack ? path.join(pack, 'resources/node/node.exe') : process.execPath
    const probe = fileURLToPath(new URL('../../../audit/probe-conpty-release.cjs', import.meta.url))
    await promisify(execFile)(node, [probe, moduleRoot, mode, result], {
      cwd: root,
      windowsHide: true,
      timeout: 12000,
    })
    const observed = JSON.parse(await readFile(result, 'utf8'))
    expect(observed.mode).toBe(mode)
    if (mode === 'natural') expect(observed).toMatchObject({ terminalCode: 0, rows: 120, tail: true })
    expect(() => process.kill(observed.pid, 0)).toThrow()
  },
  20000,
)

it.skipIf(process.platform !== 'win32' || !process.env.IH_AUDIT_GATEWAY)(
  'bounds a stalled terminal screen and restores the latest screen without restarting the process or repeating input',
  async () => {
    const root = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-slow-terminal-'),
    )
    const workspace = path.join(root, 'work')
    await mkdir(workspace)
    const sessionId = 'stall',
      id = randomUUID(),
      watch = randomUUID(),
      next = randomUUID()
    let resync = 0,
      frames = 0,
      bytes = 0,
      following = false,
      tail = ''
    const host = await createDesktopHost(
      { workspace, home: path.join(root, 'state'), runtime: process.env.IH_AUDIT_GATEWAY },
      (e) => {
        if (following && e.watch === next && e.type === 'terminal/data') {
          tail = (tail + e.data).slice(-65536)
          void host.request('terminal/ack', { sessionId, id, watch: next, end: e.end })
        }
        if (e.watch !== watch) return
        if (e.type === 'terminal/resync') resync++
        if (e.type === 'terminal/data') {
          frames++
          bytes += Buffer.byteLength(e.data)
        }
      },
    )
    const call = (kind, p = {}) => host.request('terminal/' + kind, { sessionId, id, watch, ...p })
    try {
      await host.request('open', { sessionId })
      await call('start')
      await expect
        .poll(async () => (await call('attach', { watch: next })).screen, { timeout: 15000 })
        .toContain('PS ')
      const baseline = await call('attach')
      await call('ack', { end: baseline.end })
      await call('input', {
        data: "[Console]::WriteLine((('x'*240)+[char]10)*12288);[Console]::WriteLine('PANE_FLOOD_'+(8*9));Add-Content -LiteralPath 'finished.txt' -Value $PID\r",
      })
      const marker = path.join(workspace, 'finished.txt')
      await expect
        .poll(() => readFile(marker, 'utf8').catch(() => ''), { timeout: 30000 })
        .toContain(String(baseline.pid))
      await expect.poll(() => resync || bytes > 2 * 1024 * 1024, { timeout: 15000 }).toBeTruthy()
      expect({ resync, withinBudget: bytes <= 2 * 1024 * 1024, atMostOneInFlight: frames <= 1 }).toEqual({
        resync: 1,
        withinBudget: true,
        atMostOneInFlight: true,
      })
      following = true
      const restored = await call('attach', { watch: next })
      await call('ack', { watch: next, end: restored.end })
      expect(restored.pid).toBe(baseline.pid)
      await expect
        .poll(() => restored.screen.includes('PANE_FLOOD_72') || tail.includes('PANE_FLOOD_72'), {
          timeout: 10000,
        })
        .toBe(true)
      expect((await readFile(marker, 'utf8')).trim()).toBe(String(baseline.pid))
      await expect(call('input', { data: 'x' })).rejects.toMatchObject({ code: 'TERMINAL_UNAVAILABLE' })
      console.log(
        'NEO_SLOW_TERMINAL ' +
          JSON.stringify({
            pid: baseline.pid,
            frames,
            bytes,
            resync,
            samePid: restored.pid === baseline.pid,
            oneInput: true,
          }),
      )
    } finally {
      await host.close()
    }
  },
  65000,
)

it.skipIf(process.platform !== 'win32' || !process.env.IH_AUDIT_GATEWAY)(
  'a real ConPTY stays with its conversation, restores the terminal screen and releases its original PID on close',
  async () => {
    const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-human-pty-'))
    const workspace = path.join(root, 'project')
    await mkdir(workspace)
    const id = randomUUID(),
      watch = randomUUID(),
      sessionId = 'one',
      notices = []
    const host = await createDesktopHost(
      { workspace, home: path.join(root, 'home'), runtime: process.env.IH_AUDIT_GATEWAY },
      (e) => {
        if (e.type?.startsWith('terminal/')) notices.push(e)
        if (e.type === 'terminal/data')
          void host.request('terminal/ack', { sessionId: e.sessionId, id: e.id, watch: e.watch, end: e.end })
      },
    )
    const ask = (kind, extra = {}) => host.request('terminal/' + kind, { sessionId, id, watch, ...extra })
    let pid
    try {
      await host.request('open', { sessionId })
      await ask('start', { cols: 97, rows: 28 })
      const first = await ask('attach')
      pid = first.pid
      await ask('start')
      const again = await ask('attach')
      expect(again.pid).toBe(pid)
      await ask('ack', { end: again.end })
      await expect
        .poll(() => first.screen + again.screen + notices.map((e) => e.data ?? '').join(''), {
          timeout: 15000,
        })
        .toContain('PS ')
      await ask('input', { data: "Write-Output ('PANE_READY_' + (7*6))\r" })
      await expect
        .poll(() => notices.map((e) => e.data ?? '').join(''), { timeout: 10000 })
        .toContain('PANE_READY_42')
      await host.request('open', { sessionId: 'two' })
      await expect(ask('input', { data: 'x' })).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
      await expect(ask('attach', { sessionId: 'two' })).rejects.toMatchObject({
        code: 'TERMINAL_UNAVAILABLE',
      })
      await host.request('open', { sessionId })
      const newer = randomUUID()
      const restored = await ask('attach', { watch: newer })
      expect(restored).toMatchObject({ pid, cols: 97, rows: 28, exited: false })
      expect(restored.screen).toContain('PANE_READY_42')
      await ask('detach') // A delayed unmount cannot detach the new screen.
      await expect(ask('input', { data: 'x' })).rejects.toMatchObject({ code: 'TERMINAL_UNAVAILABLE' })
      await ask('resize', { watch: newer, cols: 82, rows: 20 })
      expect(await ask('attach', { watch: newer })).toMatchObject({ pid, cols: 82, rows: 20 })
      await ask('close')
      await ask('close')
      await expect(ask('attach', { watch: newer })).rejects.toMatchObject({ code: 'TERMINAL_UNAVAILABLE' })
      expect(() => process.kill(pid, 0)).toThrow()
      expect(await host.request('list')).toEqual([])
      const liveId = randomUUID()
      await ask('start', { id: liveId })
      let shellAtShutdown
      await expect
        .poll(
          async () => {
            shellAtShutdown = await ask('attach', { id: liveId })
            await ask('ack', { id: liveId, end: shellAtShutdown.end })
            return shellAtShutdown.screen
          },
          { timeout: 15000 },
        )
        .toContain('PS ')
      const childFile = path.join(workspace, 'child-pid.txt')
      await writeFile(
        path.join(workspace, 'foreground.cjs'),
        "require('node:fs').writeFileSync('child-pid.txt',String(process.pid));setTimeout(()=>{},20000)",
      )
      await ask('input', {
        id: liveId,
        data: "& '" + process.execPath.replaceAll("'", "''") + "' './foreground.cjs'\r",
      })
      await expect
        .poll(() => readFile(childFile, 'utf8').catch(() => ''), { timeout: 12000 })
        .toMatch(/^\d+$/)
      const foreground = Number(await readFile(childFile, 'utf8'))
      await host.close()
      expect(() => process.kill(shellAtShutdown.pid, 0)).toThrow()
      expect(() => process.kill(foreground, 0)).toThrow()
    } finally {
      await host.close()
    }
  },
  40000,
)
