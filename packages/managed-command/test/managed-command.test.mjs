import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile, mkdir } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import {
  DEFAULT_TIMEOUT_MS, MAX_OUTPUT_BYTES, managedCommandTool, runManagedCommand,
} from '../src/index.mjs'

let base, workspace, outputDir, options
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// Fixture scripts avoid platform-specific quoting of inline programs in this contract suite.
async function hasExited(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid fixture PID')
  try { process.kill(pid, 0) } catch (error) {
    if (error.code === 'ESRCH') return true
    throw error
  }
  if (process.platform !== 'linux') return false
  // Unreaped zombies still pass kill(pid, 0). The comm field can itself contain ')'.
  try {
    const line = await readFile(`/proc/${pid}/stat`, 'utf8')
    return line.startsWith(') Z ', line.lastIndexOf(')'))
  } catch (error) {
    if (error.code === 'ENOENT') return false // Let the next kill probe confirm reaping.
    throw error
  }
}
async function dead(pid, timeout = 5000) {
  const until = Date.now() + timeout
  while (Date.now() < until) { if (await hasExited(pid)) return true; await sleep(100) }
  return hasExited(pid)
}
async function waitFile(file, timeout = 5000) {
  const until = Date.now() + timeout
  while (Date.now() < until) { try { return await readFile(file, 'utf8') } catch { await sleep(80) } }
  throw new Error('Timed out waiting for child marker ' + path.basename(file))
}

beforeAll(async () => {
  const temp = await realpath(os.tmpdir())
  base = await mkdtemp(path.join(temp, 'neo-managed-command-'))
  workspace = path.join(base, 'work')
  outputDir = path.join(base, 'private-output')
  await mkdir(workspace)
  const fixtures = {
    'fixture-success.mjs': 'console.log(process.cwd()); console.log(["FAKE_API_TOKEN","OPENAI_API_KEY"].map(k=>process.env[k]||"absent").join(",")); console.log(Boolean(process.env.PATH)); console.error("stderr-proof"); console.log("你好")',
    'fixture-env.mjs': 'console.log(process.env.TEMP)',
    'fixture-exit.mjs': 'process.exit(7)',
    'fixture-stdin.mjs': 'process.stdin.on("data",()=>{console.log("DATA");process.exit(9)});process.stdin.on("end",()=>console.log("EOF"));process.stdin.resume()',
    'fixture-marker.mjs': 'import {writeFileSync} from "node:fs"; writeFileSync("invalid-marker.txt","bad")',
    'fixture-changed.mjs': 'import {writeFileSync} from "node:fs"; writeFileSync("changed-marker.txt","bad")',
    'fixture-large.mjs': 'process.stdout.write("A".repeat(100000));process.stderr.write("B".repeat(100000));process.stdout.write("END-OUT");process.stderr.write("END-ERR")',
  }
  for (const [name, source] of Object.entries(fixtures)) await writeFile(path.join(workspace, name), source)
  const tree = 'import {spawn} from "node:child_process";import fs from "node:fs";const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});fs.writeFileSync("PIDS_FILE",JSON.stringify([process.pid,child.pid]));setInterval(()=>{},1000)'
  await writeFile(path.join(workspace, 'fixture-tree-timeout.mjs'), tree.replace('PIDS_FILE', 'timeout-pids.txt'))
  await writeFile(path.join(workspace, 'fixture-tree-cancel.mjs'), tree.replace('PIDS_FILE', 'cancel-pids.txt'))
  const identity = await stat(workspace, { bigint: true })
  const env = { ...process.env, FAKE_API_TOKEN: 'must-not-leak', OPENAI_API_KEY: 'must-not-leak', PATH: process.env.PATH }
  options = {
    workspace, identity: { dev: identity.dev, ino: identity.ino }, outputDir, env,
    assertWorkspace: async () => { await stat(workspace, { bigint: true }) },
  }
})
afterAll(async () => { await rm(base, { recursive: true, force: true }) })

it('declares one execute tool requiring fresh per-call approval and an honest authority warning', () => {
  const tool = managedCommandTool(options)
  expect(tool.definition.name).toBe('run_command')
  expect(tool.effect).toBe('execute')
  expect(tool.confirmEachCall).toBe(true)
  expect(tool.requiresLiveAdmission).toBe(true)
  expect(tool.concurrencySafe).toBeUndefined()
  expect(tool.definition.inputSchema).toMatchObject({ type: 'object', required: ['command'], additionalProperties: false })
  expect(Object.keys(tool.definition.inputSchema.properties)).toEqual(['command', 'timeoutMs'])
  expect(tool.definition.inputSchema.properties.timeoutMs.type).toBe('integer')
  expect(tool.definition.description).toMatch(/active approval policy.*Full access permits automatic execution/)
  expect(tool.definition.description).toMatch(/not a sandbox/)
  expect(tool.definition.description).toMatch(/network/)
  expect(tool.definition.description).toMatch(/managed minimal environment.*does not inherit APPDATA on Windows/)
  expect(tool.definition.description).toMatch(/different login state/)
  expect(tool.definition.description).toContain('last 32 KiB of each stream')
  expect(tool.definition.description).toMatch(/timeoutMs is an execution deadline.*tries to stop the process tree/)
  expect(Object.isFrozen(tool)).toBe(true)
  expect(Object.isFrozen(tool.definition.inputSchema)).toBe(true)
})

it('labels the managed environment without forwarding Windows APPDATA or reporting its value', async () => {
  const spawnImpl = vi.fn(() => {
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('close', 0, null))
    return child
  })
  const tool = managedCommandTool({
    ...options, platform: 'win32', spawnImpl,
    env: { APPDATA: 'fixture-profile', AppData: 'fixture-profile', LOCALAPPDATA: 'fixture-profile',
      psmoduleanalysiscachepath: 'fixture-cache', FAKE_API_TOKEN: 'must-not-leak' },
  })
  const result = await tool.execute({ command: 'fixture' }, { signal: new AbortController().signal })
  expect(JSON.parse(result.content)).toMatchObject({ status: 'completed', environmentMode: 'managed-minimal', sandbox: false })
  const keys = Object.keys(spawnImpl.mock.calls[0][2].env).map(key => key.toUpperCase())
  expect(keys).not.toContain('APPDATA')
  expect(keys).not.toContain('LOCALAPPDATA')
  expect(keys.filter(key => key === 'PSMODULEANALYSISCACHEPATH')).toHaveLength(1)
  expect(spawnImpl.mock.calls[0][2].env.PSModuleAnalysisCachePath).toBe('NUL')
  expect(keys).not.toContain('FAKE_API_TOKEN')
  expect(result.content).not.toMatch(/fixture-profile|must-not-leak/)
  const refused = await tool.execute({ command: 'fixture', environmentMode: 'local-user' }, {})
  expect(refused.errorCode).toBe('COMMAND_INVALID')
  expect(JSON.parse(refused.content)).toMatchObject({ status: 'refused', environmentMode: 'managed-minimal' })
  expect(spawnImpl).toHaveBeenCalledOnce()
})

it('runs a real foreground command in the pinned cwd with scrubbed env, bounded streams and private spill', async () => {
  const receipt = await runManagedCommand({ command: 'node fixture-success.mjs' }, options)
  expect(receipt.environmentMode).toBe('managed-minimal')
  expect(receipt).toMatchObject({ status: 'completed', exitCode: 0, timedOut: false, cancelled: false, cleanupConfirmed: null, authority: 'host-user', sandbox: false, cwd: workspace, stdoutTruncated: false, stderrTruncated: false, timeoutMs: DEFAULT_TIMEOUT_MS })
  const lines = receipt.stdout.trimEnd().split(/\r?\n/)
  expect(lines[0]).toBe(workspace)
  expect(lines[1]).toBe('absent,absent')
  expect(lines[2]).toBe('true')
  expect(lines[3]).toBe('你好')
  expect(receipt.stderr.trim()).toBe('stderr-proof')
  expect(path.dirname(receipt.outputFiles.stdout)).toContain(path.join('private-output', 'runs'))
  expect(await readFile(receipt.outputFiles.stdout, 'utf8')).toBe(receipt.stdout)
  expect(await readFile(receipt.outputFiles.stderr, 'utf8')).toBe(receipt.stderr)
  if (process.platform === 'win32') {
    const temp = (await runManagedCommand({ command: 'node fixture-env.mjs' }, options)).stdout.trim()
    expect(temp.startsWith(outputDir)).toBe(true)
    expect(temp).not.toBe(process.env.TEMP)
  }
})

it('preserves a nonzero exit as a normal completed receipt without retrying', async () => {
  const receipt = await runManagedCommand({ command: 'node fixture-exit.mjs' }, options)
  expect(receipt.status).toBe('completed')
  expect(receipt.exitCode).toBe(7)
  expect(receipt.errorCode).toBeUndefined()
})

it.skipIf(process.platform !== 'win32')('keeps delayed PowerShell module analysis out of the workspace', async () => {
  // Cache writes can occur well after startup. Test the real shell, not only the spawn options.
  await Promise.all([undefined, outputDir].map(async outputDir => {
    const root = await mkdtemp(path.join(base, 'shell-cache-'))
    const identity = await stat(root, { bigint: true })
    const result = await runManagedCommand({
      command: '$env:PSModuleAnalysisCachePath; Start-Sleep -Seconds 18', timeoutMs: 32000,
    }, { workspace: root, identity, outputDir })
    expect(result).toMatchObject({ status: 'completed', exitCode: 0 })
    expect(result.stdout.trim()).toBe('NUL')
    expect(await readdir(root)).toEqual([])
  }))
}, 40000)

it.skipIf(process.platform !== 'win32')('uses the final PowerShell status even after a handled native failure', async () => {
  for (const [command, expected] of [
    ["cmd /c exit 7; Write-Output '已處理 🌱'", 0],
    ['cmd /c exit 7', 7],
    ['node -e "process.exit(3)" # final call', 3],
    ['cmd /c exit 7; exit 11', 11],
  ]) {
    const result = await runManagedCommand({ command }, options)
    expect(result, command).toMatchObject({ status: 'completed', exitCode: expected })
    if (expected === 0) expect(result.stdout.trim()).toBe('已處理 🌱')
  }
}, 20000)

it('closes stdin so interactive readers observe EOF instead of hanging', async () => {
  const receipt = await runManagedCommand({ command: 'node fixture-stdin.mjs', timeoutMs: 5000 }, options)
  expect(receipt).toMatchObject({ status: 'completed', exitCode: 0 })
  expect(receipt.stdout.trim()).toBe('EOF')
})

it('validates strict schema and refuses invalid requests without spawning', async () => {
  const marker = path.join(workspace, 'invalid-marker.txt')
  const command = 'node fixture-marker.mjs'
  const tool = managedCommandTool(options)
  const signal = new AbortController().signal
  for (const args of [{}, { command: '' }, { command: '   ' }, { command: 'echo ok', cwd: workspace }, { command: 'echo ok', env: {} }, { command: 'a\0b' }, { command: 'a', timeoutMs: 0 }, { command: 'a', timeoutMs: 600001 }, { command: '\ud800' }]) {
    const result = await tool.execute(args, { signal })
    expect(result.errorCode).toBe('COMMAND_INVALID')
    expect(JSON.parse(result.content).status).toBe('refused')
  }
  expect((await tool.execute({ command, timeoutMs: 'fast' }, { signal })).errorCode).toBe('COMMAND_INVALID')
  await expect(runManagedCommand({ command, timeoutMs: 99 }, options)).rejects.toMatchObject({ code: 'COMMAND_INVALID' })
  await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('refuses a changed workspace identity or abort before spawn', async () => {
  const marker = path.join(workspace, 'changed-marker.txt')
  const command = 'node fixture-changed.mjs'
  await expect(runManagedCommand({ command }, { ...options, identity: { dev: options.identity.dev, ino: options.identity.ino + 1n } })).rejects.toMatchObject({ code: 'COMMAND_WORKSPACE_CHANGED' })
  const aborted = new AbortController(); aborted.abort()
  const receipt = await runManagedCommand({ command }, { ...options, signal: aborted.signal })
  expect(receipt).toMatchObject({ status: 'cancelled-before-spawn', environmentMode: 'managed-minimal', errorCode: 'COMMAND_CANCELLED', cancelled: true, stdoutBytes: 0, stderrBytes: 0 })
  const tool = managedCommandTool(options)
  expect(await tool.execute({ command }, { signal: aborted.signal })).toMatchObject({ errorCode: 'COMMAND_CANCELLED' })
  await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('drains large stdout/stderr without deadlock and keeps bounded UTF-8 tails while spilling raw output privately', async () => {
  const receipt = await runManagedCommand({ command: 'node fixture-large.mjs' }, options)
  expect(receipt).toMatchObject({ status: 'completed', exitCode: 0, stdoutTruncated: true, stderrTruncated: true, stdoutBytes: 100007, stderrBytes: 100007 })
  expect(Buffer.byteLength(receipt.stdout)).toBe(MAX_OUTPUT_BYTES)
  expect(Buffer.byteLength(receipt.stderr)).toBe(MAX_OUTPUT_BYTES)
  expect(receipt.stdout.endsWith('END-OUT')).toBe(true)
  expect(receipt.stderr.endsWith('END-ERR')).toBe(true)
  expect(receipt.stdout).not.toContain('\uFFFD')
  const fullOut = await readFile(receipt.outputFiles.stdout)
  expect(fullOut.length).toBe(100007)
  expect(fullOut.subarray(0, 10).toString()).toBe('AAAAAAAAAA')
  expect((await readFile(receipt.outputFiles.stderr)).length).toBe(100007)
})

it('times out and terminates a real parent/grandchild process tree, reporting confirmed cleanup', async () => {
  const receipt = await runManagedCommand({ command: 'node fixture-tree-timeout.mjs', timeoutMs: 1800 }, options)
  expect(receipt.timedOut).toBe(true)
  expect(['timed-out', 'cleanup-unconfirmed']).toContain(receipt.status)
  const pids = JSON.parse(await waitFile(path.join(workspace, 'timeout-pids.txt')))
  expect(pids).toHaveLength(2)
  expect(receipt.cleanupConfirmed).toBe(true)
  expect(receipt.status).toBe('timed-out')
  expect(receipt.errorCode).toBe('COMMAND_TIMEOUT')
  expect(await dead(pids[0])).toBe(true)
  expect(await dead(pids[1])).toBe(true)
}, 20000)

it('aborts a running command and terminates both parent and grandchild', async () => {
  const controller = new AbortController()
  const running = runManagedCommand({ command: 'node fixture-tree-cancel.mjs', timeoutMs: 20000 }, { ...options, signal: controller.signal })
  const pids = JSON.parse(await waitFile(path.join(workspace, 'cancel-pids.txt')))
  try {
    expect(await Promise.all(pids.map(hasExited))).toEqual([false, false])
  } finally {
    controller.abort()
  }
  const receipt = await running
  expect(receipt).toMatchObject({ status: 'cancelled', cancelled: true, timedOut: false, cleanupConfirmed: true, errorCode: 'COMMAND_CANCELLED' })
  expect(await dead(pids[0])).toBe(true)
  expect(await dead(pids[1])).toBe(true)
}, 20000)

it('releases the cleanup timer when a cancelled process group closes promptly', async () => {
  const controller = new AbortController()
  const child = Object.assign(new EventEmitter(), { pid: 123456 })
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
    child.emit('exit', null, 'SIGTERM')
    child.emit('close', null, 'SIGTERM')
    return true
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const result = await runManagedCommand({ command: 'fixture' }, {
      workspace, identity: options.identity, signal: controller.signal, platform: 'linux',
      spawnImpl() {
        queueMicrotask(() => controller.abort())
        return child
      },
    })
    expect(kill).toHaveBeenCalledExactlyOnceWith(-child.pid, 'SIGTERM')
    expect(result).toMatchObject({ status: 'cancelled', cleanupConfirmed: true })
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
    kill.mockRestore()
  }
})

it('maps spawn failures to an explicit failed receipt and tool error without claiming execution', async () => {
  const broken = { ...options, spawnImpl: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) } }
  const receipt = await runManagedCommand({ command: 'echo never' }, broken)
  expect(receipt).toMatchObject({ status: 'spawn-failed', errorCode: 'COMMAND_SPAWN_FAILED', spawnErrorCode: 'ENOENT', stdoutBytes: 0, stderrBytes: 0 })
  const result = await managedCommandTool(broken).execute({ command: 'echo never' }, { signal: new AbortController().signal })
  expect(result.errorCode).toBe('COMMAND_SPAWN_FAILED')
  expect(result.outcomeUnknown).toBeUndefined()
  expect(JSON.parse(result.content).status).toBe('spawn-failed')
})

it('refuses an output directory inside the workspace and missing configuration', () => {
  for (const outputDir of [workspace, path.join(workspace, 'private')]) {
    expect(() => managedCommandTool({ ...options, outputDir })).toThrow(
      expect.objectContaining({
        code: 'COMMAND_OUTPUT_LOCATION_INVALID',
        message: expect.stringMatching(/outside the workspace/),
      }),
    )
  }
  expect(() => managedCommandTool({ ...options, workspace: 'relative' })).toThrow(/canonical absolute/)
})
it('preserves PowerShell cmdlet and terminating failures as nonzero exits, not false success', async () => {
  for (const command of ["Write-Error 'cmdlet-boom'", "Get-Item 'Z:\\\\neo-definitely-missing-item-xyz'", "throw 'terminating-boom'"]) {
    const receipt = await runManagedCommand({ command, timeoutMs: 15000 }, options)
    expect(receipt.status).toBe('completed')
    expect(receipt.exitCode === 0, command + ' => ' + JSON.stringify(receipt)).toBe(false)
    expect(typeof receipt.exitCode).toBe('number')
  }
})

it('keeps UTF-8 valid when the byte tail starts inside a multibyte character', async () => {
  await writeFile(path.join(workspace, 'fixture-utf8-boundary.mjs'), "process.stdout.write('你' + 'A'.repeat(32766)); process.stderr.write('€' + 'B'.repeat(32766))")
  const receipt = await runManagedCommand({ command: 'node fixture-utf8-boundary.mjs' }, options)
  expect(receipt).toMatchObject({ status: 'completed', exitCode: 0, stdoutTruncated: true, stderrTruncated: true })
  expect(receipt.stdout).not.toContain('\uFFFD')
  expect(receipt.stderr).not.toContain('\uFFFD')
  expect(receipt.stdout).toBe('A'.repeat(32766))
  expect(receipt.stderr).toBe('B'.repeat(32766))
  expect(Buffer.from(receipt.stdout, 'utf8').toString('utf8')).toBe(receipt.stdout)
  await writeFile(path.join(workspace, 'fixture-utf8-four.mjs'), "process.stdout.write('😀' + 'C'.repeat(32765))")
  const four = await runManagedCommand({ command: 'node fixture-utf8-four.mjs' }, options)
  expect(four.stdoutTruncated).toBe(true)
  expect(four.stdout).toBe('C'.repeat(32765))
  expect(four.stdout).not.toContain('\uFFFD')
})

it('classifies Node asynchronous spawn errors as spawn-failed with a safe code', async () => {
  // POSIX uses a fixed /bin/sh, so substitute only the executable passed to Node.
  const missingShell = process.platform === 'win32'
    ? { ...options, env: { SYSTEMROOT: path.join(base, 'missing-system-root') } }
    : { ...options, spawnImpl: (_, args, opts) => spawn(path.join(base, 'missing-shell'), args, opts) }
  const receipt = await runManagedCommand({ command: 'echo never' }, missingShell)
  expect(receipt).toMatchObject({ status: 'spawn-failed', errorCode: 'COMMAND_SPAWN_FAILED', spawnErrorCode: 'ENOENT', exitCode: null, stdoutBytes: 0, stderrBytes: 0 })
  const result = await managedCommandTool(missingShell).execute({ command: 'echo never' }, { signal: new AbortController().signal })
  expect(result.errorCode).toBe('COMMAND_SPAWN_FAILED')
  expect(result.outcomeUnknown).toBeUndefined()
  expect(JSON.parse(result.content).status).toBe('spawn-failed')
})

it('settles cleanup-unconfirmed instead of hanging when a root exited and an escaped descendant holds pipes', async () => {
  const binRoot = path.join(base, 'empty-system-root')
  await mkdir(binRoot)
  const fakeSpawn = () => {
    const child = new EventEmitter()
    child.pid = 2147483646
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    queueMicrotask(() => child.emit('exit', 0, null))
    return child
  }
  const started = Date.now()
  const receipt = await runManagedCommand({ command: 'escaped-child', timeoutMs: 120 }, {
    workspace, identity: options.identity, outputDir: path.join(base, 'cleanup-spill'), env: { ...process.env, SystemRoot: binRoot }, spawnImpl: fakeSpawn,
  })
  expect(Date.now() - started).toBeLessThan(15000)
  expect(receipt).toMatchObject({ status: 'cleanup-unconfirmed', errorCode: 'COMMAND_CLEANUP_UNCONFIRMED', timedOut: true, cleanupConfirmed: false, sandbox: false })
  const result = await managedCommandTool({ workspace, identity: options.identity, env: { ...process.env, SystemRoot: binRoot }, spawnImpl: fakeSpawn }).execute({ command: 'escaped-child', timeoutMs: 120 }, { signal: new AbortController().signal })
  expect(result.errorCode).toBe('COMMAND_CLEANUP_UNCONFIRMED')
  expect(result.outcomeUnknown).toBe(true)
  expect(JSON.parse(result.content).status).toBe('cleanup-unconfirmed')
}, 25000)

it('prunes only old or excess owned private run directories before starting a new run', async () => {
  const retention = path.join(base, 'retention-output')
  const runs = path.join(retention, 'runs')
  const stale = path.join(runs, '00000000-0000-4000-8000-000000000001')
  await mkdir(stale, { recursive: true })
  await writeFile(path.join(stale, 'stdout.log'), 'stale raw output possibly secret')
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  await utimes(stale, old, old)
  await writeFile(path.join(runs, 'not-ours.txt'), 'keep')
  const receipt = await runManagedCommand({ command: 'echo retention-check' }, { ...options, outputDir: retention })
  expect(receipt.stdout).toContain('retention-check')
  expect((await readdir(runs)).includes('00000000-0000-4000-8000-000000000001')).toBe(false)
  expect((await readdir(runs)).includes('not-ours.txt')).toBe(true)
})

it('does not expose arbitrary OS error codes, raw paths or command text on a failed launch', async () => {
  const broken = { ...options, spawnImpl: () => { throw Object.assign(Error('sensitive path'), { code: 'PRIVATE_TOKEN' }) } }
  const receipt = await runManagedCommand({ command: 'unexecuted private command' }, broken)
  expect(receipt).toMatchObject({ status: 'spawn-failed', spawnErrorCode: 'UNKNOWN' })
  const { content: text } = await managedCommandTool(broken).execute({ command: 'unexecuted private command' })
  expect(JSON.parse(text)).toMatchObject({ status: 'spawn-failed', phase: 'spawn', spawnErrorCode: 'UNKNOWN' })
  expect(text).not.toMatch(/private|sensitive/i)
  expect(text).not.toContain(JSON.stringify(workspace))
})

it('continues supervising a launched process after an error until its actual close', async () => {
  const spawnImpl = () => {
    const child = Object.assign(new EventEmitter(), { pid: 1234 })
    queueMicrotask(() => {
      child.emit('error', Object.assign(Error('after launch'), { code: 'EPERM' }))
      setImmediate(() => { child.emit('exit', 7, null); child.emit('close', 7, null) })
    })
    return child
  }
  const result = await runManagedCommand({ command: 'fixture' }, { ...options, spawnImpl })
  expect(result).toMatchObject({ status: 'completed', exitCode: 7 })
  expect(result.spawnErrorCode).toBeUndefined()
})
