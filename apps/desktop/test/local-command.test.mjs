import { expect, it, onTestFinished, vi } from 'vitest'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, renameSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openLocalRunner } from '../src/local-command.mjs'

// Forward to the real OS shell except for the one failed-launch fixture.
vi.mock('node:child_process', async (original) => {
  const { spawn, execFile } = await original()
  return { spawn: vi.fn(spawn), execFile: vi.fn(execFile) }
})

const windows = process.platform === 'win32'
const allow = () => true
const write = windows ? "Set-Content -LiteralPath marker -Value 'hello world'" : "printf 'hello world' > marker"
const sleep = windows ? 'Start-Sleep -Seconds 10' : 'sleep 10'

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'neo-local-command-')))
  const controller = new AbortController()
  onTestFinished(async () => {
    controller.abort()
    spawn.mockClear()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const home = path.join(root, 'home')
  const workspace = path.join(root, 'work space')
  await mkdir(home)
  await mkdir(workspace)
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(name, home)
  if (windows) {
    vi.stubEnv('HOMEDRIVE', home.slice(0, 2))
    vi.stubEnv('HOMEPATH', home.slice(2))
  }
  vi.stubEnv('PATH', windows ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin')
  const info = await stat(workspace, { bigint: true })
  const directoryId = createHash('sha256').update(info.dev + ':' + info.ino).digest('hex')
  const runner = await openLocalRunner({ workspace, directoryId })
  return { root, workspace, directoryId, runner, controller, signal: controller.signal }
}

it('runs once in the bound workspace and returns the shell exit code and separate output', async () => {
  const { workspace, runner, signal } = await fixture()
  expect(Object.isFrozen(runner)).toBe(true)
  expect(runner.shell).toBe(windows ? 'powershell' : 'sh')
  const command = windows
    ? write + "\nGet-Content -LiteralPath marker\n[Console]::Error.WriteLine('提示 🌱')"
    : write + "\ncat marker\nprintf '提示 🌱' >&2"
  const validate = vi.fn(allow)
  const result = await runner.run({ command }, signal, validate)
  expect(validate).toHaveBeenCalledTimes(1)
  expect(spawn).toHaveBeenCalledTimes(1)
  const [, argv, options] = spawn.mock.calls[0]
  expect(argv.at(windows ? -2 : -1)).toBe(command)
  expect(options.cwd).toBe(workspace)
  expect(options.shell).toBe(false)
  expect(options.windowsHide).toBe(true)
  expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
  expect(result.errorCode).toBeUndefined()
  const output = JSON.parse(result.content)
  expect(output).toMatchObject({ exitCode: 0, truncated: false })
  expect(output.stdout.trim()).toBe('hello world')
  expect(output.stderr.trim()).toBe('提示 🌱')
  expect((await readFile(path.join(workspace, 'marker'), 'utf8')).trim()).toBe('hello world')
  const failed = await runner.run({ command: 'exit 7' }, signal, allow)
  expect(failed.errorCode).toBe('COMMAND_FAILED')
  expect(failed.outcomeUnknown).toBeUndefined()
  expect(JSON.parse(failed.content).exitCode).toBe(7)
})

it.skipIf(!windows)('reports the final PowerShell command status and preserves native failures', async () => {
  const { runner, signal } = await fixture()
  vi.stubEnv('PATH', path.dirname(process.execPath) + path.delimiter + process.env.PATH)
  for (const [command, expected] of [
    ['cmd /c exit 7', 7],
    ['node -e "process.exit(3)" # final call', 3],
    ["cmd /c exit 7; Write-Output '已處理 🌱'", 0],
    ["Write-Error 'cmdlet failed'", 1],
    ["throw 'terminating failure'", 1],
    ['cmd /c exit 7; exit 11', 11],
  ]) {
    const result = await runner.run({ command }, signal, allow)
    expect(result.errorCode, command).toBe(expected === 0 ? undefined : 'COMMAND_FAILED')
    const output = JSON.parse(result.content)
    expect(output.exitCode, command).toBe(expected)
    if (expected === 0) expect(output.stdout.trim()).toBe('已處理 🌱')
    if (expected === 1) expect(output.stderr).toContain('fail')
  }
}, 20000)

it('retains system paths, closes stdin and excludes even locale-prefixed auth variables', async () => {
  const { runner, signal } = await fixture()
  for (const name of ['NEO_FIXTURE_API_KEY', 'NEO_FIXTURE_AUTH_TOKEN', 'LC_FIXTURE_AUTH'])
    vi.stubEnv(name, 'synthetic-only')
  const command = windows
    ? `if ($env:NEO_FIXTURE_API_KEY -or $env:NEO_FIXTURE_AUTH_TOKEN -or $env:LC_FIXTURE_AUTH) { exit 3 }
       if (!$env:PATH -or $env:HOME -ne [IO.Path]::GetFullPath('../home')) { exit 4 }
       if ($null -ne [Console]::ReadLine()) { exit 5 }
       exit 0`
    : `test -z "$NEO_FIXTURE_API_KEY$NEO_FIXTURE_AUTH_TOKEN$LC_FIXTURE_AUTH" || exit 3
       test -n "$PATH" && test "$HOME" = "$(cd ../home && pwd)" || exit 4
       if read -r line; then exit 5; fi`
  const result = await runner.run({ command, timeoutMs: 4000 }, signal, allow)
  expect(result.errorCode).toBeUndefined()
  expect(JSON.parse(result.content)).toMatchObject({ exitCode: 0, stdout: '', stderr: '' })
})

it('drains both pipes while retaining only complete UTF-8 characters within each limit', async () => {
  const { runner, signal } = await fixture()
  const command = windows
    ? "[Console]::Write(('0' * 65535) + '🌱tail'); [Console]::Error.Write(('0' * 65534) + '界tail')"
    : "printf '%065535d🌱tail' 0; printf '%065534d界tail' 0 >&2"
  const result = await runner.run({ command }, signal, allow)
  expect(result.errorCode).toBeUndefined()
  const { stdout, stderr, truncated } = JSON.parse(result.content)
  expect(truncated).toBe(true)
  expect(stdout === '0'.repeat(65535)).toBe(true)
  expect(stderr === '0'.repeat(65534)).toBe(true)
})

it('rejects invalid requests and requires a synchronous true grant immediately before dispatch', async () => {
  const { runner, controller, signal, workspace } = await fixture()
  const request = { command: write }
  for (const override of [
    { command: '   ' },
    { command: 'x\0y' },
    { command: '界'.repeat(6000) },
    { timeoutMs: 0 },
    { timeoutMs: 600_001 },
    { timeoutMs: -1 },
    { timeoutMs: 1.5 },
    { timeoutMs: '1000' },
    { timeoutMs: null },
    { timeoutMs: 0, run_in_background: false },
    { timeoutMs: 0, run_in_background: 'yes' },
    { cwd: 'elsewhere' },
    { env: {} },
  ]) {
    const failure = await runner.run({ ...request, ...override }, signal, allow)
    expect(failure.errorCode).toBe('COMMAND_REQUEST_INVALID')
  }
  function brokenCheck() {
    throw Error('fixture')
  }
  for (const check of [() => false, () => 1, async () => true, brokenCheck]) {
    const failure = await runner.run(request, signal, check)
    expect(failure.errorCode).toBe('LOCAL_COMMAND_NOT_AUTHORIZED')
    expect(failure.outcomeUnknown).toBeUndefined()
    expect(failure.content).not.toContain('fixture')
  }
  const revoked = await runner.run(request, signal, () => {
    controller.abort()
    return true
  })
  expect(revoked.errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
  expect(revoked.outcomeUnknown).toBeUndefined()
  const check = vi.fn(allow)
  expect((await runner.run(request, signal, check)).errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
  expect(check).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
  await expect(stat(path.join(workspace, 'marker'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each([0, 600_001, -1, 1.5, 'soon', null])(
  'ignores timeoutMs %j in the background and rejects it in the foreground', async timeoutMs => {
    const { runner, signal } = await fixture()
    const handle = await runner.start({ command: write, run_in_background: true, timeoutMs }, signal, allow)
    const result = await handle.done
    expect(result.errorCode).toBeUndefined()
    expect(JSON.parse(result.content)).toMatchObject({ exitCode: 0 })
    const failure = await runner.run({ command: write, timeoutMs }, signal, allow)
    expect(failure.errorCode).toBe('COMMAND_REQUEST_INVALID')
  },
)

it('does not arm a 1ms foreground timer for a background run', async () => {
  const { runner, signal } = await fixture()
  const wait = windows ? 'Start-Sleep -Milliseconds 150' : 'sleep 0.15'
  const result = await runner.run({ command: wait, run_in_background: true, timeoutMs: 1 }, signal, allow)
  expect(result.errorCode).toBeUndefined()
  expect(JSON.parse(result.content)).toMatchObject({ exitCode: 0 })
})

it('handles a failed launch before any pipes exist without exposing the host error', async () => {
  const { runner, signal } = await fixture()
  spawn.mockImplementationOnce(() => {
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('error', Error('fixture failure')))
    return child
  })
  const result = await runner.run({ command: write }, signal, allow)
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(result.errorCode).toBe('COMMAND_START_FAILED')
  expect(result.outcomeUnknown).toBeUndefined()
  expect(result.content).not.toContain('fixture failure')
})

it('rejects aliases, relative paths and a directory swapped during the final check', async () => {
  const { root, runner, workspace, directoryId, signal } = await fixture()
  const alias = path.join(root, 'alias')
  await symlink(workspace, alias, windows ? 'junction' : 'dir')
  expect(await openLocalRunner({ workspace: alias, directoryId })).toBeUndefined()
  expect(await openLocalRunner({ workspace: '.', directoryId })).toBeUndefined()
  expect(await openLocalRunner({ workspace, directoryId: '0'.repeat(64) })).toBeUndefined()
  const result = await runner.run({ command: write }, signal, () => {
    renameSync(workspace, path.join(root, 'previous'))
    mkdirSync(workspace)
    return true
  })
  expect(result.errorCode).toBe('WORKSPACE_CHANGED')
  expect(result.outcomeUnknown).toBeUndefined()
  expect(spawn).not.toHaveBeenCalled()
  await expect(stat(path.join(workspace, 'marker'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('reports a confirmed cancellation after stopping an observed write', async () => {
  const { runner, controller, signal, workspace } = await fixture()
  const pending = runner.run({ command: write + '\n' + sleep }, signal, allow)
  try {
    await expect.poll(() => readFile(path.join(workspace, 'marker'), 'utf8').catch(() => ''), {
      timeout: 5000,
    }).toContain('hello world')
  } finally {
    controller.abort()
  }
  const result = await pending
  expect(result).toMatchObject({ errorCode: 'TOOL_CANCELLED' })
  expect(result.outcomeUnknown).toBeUndefined()
  expect(JSON.parse(result.content)).toMatchObject({ status: 'cancelled', cleanup: 'terminated' })
  expect(spawn).toHaveBeenCalledTimes(1)
  if (windows) expect(spawn.mock.results[0].value.exitCode).not.toBeNull()
}, 9000)

it('reports a confirmed timeout after stopping the shell once', async () => {
  const { runner, signal } = await fixture()
  const validate = vi.fn(allow)
  const result = await runner.run({ command: sleep, timeoutMs: 100 }, signal, validate)
  expect(validate).toHaveBeenCalledTimes(1)
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({ errorCode: 'TOOL_TIMEOUT' })
  expect(result.outcomeUnknown).toBeUndefined()
  expect(JSON.parse(result.content)).toMatchObject({ status: 'timed-out', cleanup: 'terminated' })
})

it.skipIf(!windows)(
  'returns a model-facing timeout even when the process tree kill is unconfirmed',
  async () => {
    const { runner, signal } = await fixture()
    execFile.mockImplementationOnce((...args) => {
      const callback = args.at(-1)
      queueMicrotask(() => callback(Error('fixture taskkill failure')))
    })
    const result = await runner.run({ command: sleep, timeoutMs: 100 }, signal, allow)
    expect(result).toMatchObject({ errorCode: 'TOOL_TIMEOUT' })
    expect(result.outcomeUnknown).toBeUndefined()
    const payload = JSON.parse(result.content)
    expect(payload).toMatchObject({ status: 'timed-out', cleanup: 'unconfirmed', timeoutMs: 100 })
    expect(payload.note).toMatch(/could not be confirmed/)
  },
  12000,
)

it('stops descendant processes when the timeout expires', async () => {
  const { workspace, runner, signal } = await fixture()
  await writeFile(
    path.join(workspace, 'child.mjs'),
    "setTimeout(() => require('node:fs').writeFileSync('child-marker.txt', 'late'), 1800)\n",
  )
  const executable = process.execPath.replaceAll("'", "''")
  const command = windows
    ? `Start-Process -FilePath '${executable}' -ArgumentList @('child.mjs') -WorkingDirectory (Get-Location).Path -WindowStyle Hidden; Start-Sleep -Seconds 30`
    : `'${process.execPath}' child.mjs & sleep 30`
  const result = await runner.run({ command, timeoutMs: 1000 }, signal, allow)
  expect(result).toMatchObject({ errorCode: 'TOOL_TIMEOUT' })
  expect(result.outcomeUnknown).toBeUndefined()
  await new Promise((resolve) => setTimeout(resolve, 2200))
  await expect(stat(path.join(workspace, 'child-marker.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
}, 12000)

it('exposes a start handle with live partial output, completion, and an explicit stop', async () => {
  const { runner, signal } = await fixture()
  const command = windows
    ? `[Console]::WriteLine('ready')\n${sleep}`
    : `printf 'ready\\n'\n${sleep}`
  const handle = await runner.start({ command }, signal, allow)
  try {
    expect(handle.finished()).toBe(false)
    await expect.poll(() => handle.partial().stdout, { timeout: 5000 }).toContain('ready')
    await handle.stop('stopped')
    const result = await handle.done
    expect(result).toMatchObject({ errorCode: 'COMMAND_STOPPED' })
    expect(handle.finished()).toBe(true)
    expect(JSON.parse(result.content)).toMatchObject({
      status: 'stopped',
      cleanup: 'terminated',
      stdout: expect.stringContaining('ready'),
    })
    expect(handle.partial().stdout).toContain('ready')
  } finally {
    await handle.stop('stopped')
  }
}, 12000)

function exitedShellFixture() {
  const child = new EventEmitter()
  const stream = () => {
    const value = new EventEmitter()
    value.destroy = vi.fn()
    return value
  }
  child.pid = 424242
  child.exitCode = null
  child.signalCode = null
  child.stdout = stream()
  child.stderr = stream()
  child.kill = vi.fn()
  child.unref = vi.fn()
  return child
}

it('drains an already exited shell to its natural result when stopped before close', async () => {
  const { runner, signal } = await fixture()
  const child = exitedShellFixture()
  const taskkillBefore = execFile.mock.calls.length
  spawn.mockImplementationOnce(() => child)
  const handle = await runner.start({ command: 'fixture' }, signal, allow)
  expect(handle.finished()).toBe(false)
  child.exitCode = 0
  child.emit('exit', 0, null)
  const stopping = handle.stop('stopped')
  await Promise.resolve()
  expect(handle.finished()).toBe(false)
  expect(child.kill).not.toHaveBeenCalled()
  expect(execFile.mock.calls.length).toBe(taskkillBefore)
  expect(child.stdout.destroy).not.toHaveBeenCalled()
  expect(child.stderr.destroy).not.toHaveBeenCalled()
  child.stdout.emit('data', Buffer.from('early '))
  child.stderr.emit('data', Buffer.from('warning'))
  child.stdout.emit('data', Buffer.from('late'))
  await Promise.resolve()
  expect(handle.finished()).toBe(false)
  expect(child.stdout.destroy).not.toHaveBeenCalled()
  child.emit('close', 0, null)
  await stopping
  const result = await handle.done
  expect(result).toEqual({ content: expect.any(String) })
  expect(result.errorCode).toBeUndefined()
  const output = JSON.parse(result.content)
  expect(output).toEqual({
    exitCode: 0,
    stdout: 'early late',
    stderr: 'warning',
    truncated: false,
  })
  expect(output).not.toHaveProperty('status')
  expect(output).not.toHaveProperty('cleanup')
  expect(output).not.toHaveProperty('note')
  expect(output).not.toHaveProperty('timeoutMs')
  expect(handle.finished()).toBe(true)
  expect(child.stdout.destroy).toHaveBeenCalledTimes(1)
  expect(child.stderr.destroy).toHaveBeenCalledTimes(1)
  expect(child.unref).toHaveBeenCalledTimes(1)
})

it('reports a natural nonzero exit after timeout is requested when the shell already exited', async () => {
  const { runner, signal } = await fixture()
  const child = exitedShellFixture()
  spawn.mockImplementationOnce(() => child)
  const handle = await runner.start({ command: 'fixture', timeoutMs: 25 }, signal, allow)
  child.exitCode = 7
  child.emit('exit', 7, null)
  const stopping = handle.stop('timeout', 25)
  await Promise.resolve()
  expect(handle.finished()).toBe(false)
  child.stdout.emit('data', Buffer.from('buffered after exit'))
  child.emit('close', 7, null)
  await stopping
  const result = await handle.done
  expect(result.errorCode).toBe('COMMAND_FAILED')
  const output = JSON.parse(result.content)
  expect(output).toEqual({
    exitCode: 7,
    stdout: 'buffered after exit',
    stderr: '',
    truncated: false,
  })
  expect(output).not.toHaveProperty('status')
  expect(output).not.toHaveProperty('cleanup')
  expect(output).not.toHaveProperty('timeoutMs')
  expect(child.kill).not.toHaveBeenCalled()
})

it('bounds the natural-close wait for inherited pipes that never close', async () => {
  const { runner, signal } = await fixture()
  const child = exitedShellFixture()
  spawn.mockImplementationOnce(() => child)
  const handle = await runner.start({ command: 'fixture' }, signal, allow)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    child.exitCode = 0
    child.emit('exit', 0, null)
    const stopping = handle.stop('timeout', 50)
    await vi.advanceTimersByTimeAsync(5_000)
    await stopping
    const result = await handle.done
    expect(result).toMatchObject({ errorCode: 'TOOL_TIMEOUT' })
    const output = JSON.parse(result.content)
    expect(output).toMatchObject({
      exitCode: 0,
      status: 'timed-out',
      cleanup: 'unconfirmed',
      timeoutMs: 50,
    })
    expect(output.note).toMatch(/output pipes did not close/)
    expect(output.note).not.toMatch(/termination could not be confirmed/i)
    expect(child.kill).not.toHaveBeenCalled()
    expect(handle.finished()).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('reports invalid start requests through a settled handle without spawning', async () => {
  const { runner, signal } = await fixture()
  const before = spawn.mock.calls.length
  const handle = await runner.start({ command: '   ' }, signal, allow)
  expect(handle.finished()).toBe(true)
  expect(await handle.done).toMatchObject({ errorCode: 'COMMAND_REQUEST_INVALID' })
  expect(handle.partial()).toMatchObject({ exitCode: null, stdout: '', stderr: '', truncated: false })
  expect(spawn.mock.calls.length).toBe(before)
})

it.each(['ENOENT', 'EPERM', 'EACCES', 'ENOMEM', 'E2BIG', 'PRIVATE_TOKEN'])('keeps only a safe pre-spawn code for %s', async code => {
  const { runner, signal } = await fixture()
  const error = Object.assign(new Error('secret/path'), { code, spawnargs: ['private-token'] })
  for (const asyncError of [false, true]) {
    spawn.mockImplementationOnce(() => {
      if (!asyncError) throw error
      const child = new EventEmitter()
      queueMicrotask(() => child.emit('error', error))
      return child
    })
    const admission = { refused: vi.fn(), observe: vi.fn(), windowsPrelude: '' }
    const handle = await runner.start({ command: 'not executed' }, signal, allow, admission)
    const response = await handle.done
    expect(response.errorCode).toBe('COMMAND_START_FAILED')
    expect(admission.refused).toHaveBeenCalledOnce()
    expect(admission.observe).not.toHaveBeenCalled()
    expect(JSON.parse(response.content)).toEqual({ status: 'not-started', phase: 'spawn',
      shell: windows ? 'powershell' : 'sh', spawnErrorCode: code === 'PRIVATE_TOKEN' ? 'UNKNOWN' : code })
  }
})
