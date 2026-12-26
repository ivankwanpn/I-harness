import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openLocalRunner } from '../src/local-command.mjs'
import { windowApprovals } from '../src/window-approvals.mjs'
import { createLocalBackground } from '../src/local-background.mjs'

const windows = process.platform === 'win32'
const supported = windows || process.platform === 'linux'
const sessionId = 'accounting'
const birth = 'a'.repeat(64)
const owner = { sessionId, birth }

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'neo-command-journal-')))
  const workspace = path.join(root, 'workspace')
  const stateRoot = path.join(root, 'state')
  await mkdir(workspace)
  await mkdir(stateRoot)
  const { dev, ino } = await stat(workspace, { bigint: true })
  const directoryId = createHash('sha256').update(dev + ':' + ino).digest('hex')
  const runner = await openLocalRunner({ workspace, directoryId })
  const hosts = []
  const reopen = (extra = {}) => {
    const policies = windowApprovals({
      stateRoot, directoryId, scope: 'workspace-fixture', lifetime: new AbortController().signal,
      runner: { ...runner, ...extra },
    })
    hosts.push(policies)
    const tools = Object.fromEntries(policies.localTools(sessionId, birth).map(t => [t.definition.name, t]))
    policies.select(sessionId, { policy: 'full-access', birth })
    async function invoke(name, args, callId = name) {
      const ctx = { sessionId, inputId: 'a', start: 2, request: 3, callId, signal: new AbortController().signal }
      const decision = await policies.decide({
        call: { name, id: callId, argumentsJson: JSON.stringify(args) },
        ctx, original: ctx, effect: name === 'check_local_command' ? 'read' : 'execute',
        source: { birth, proposalRef: null, policy: 'full-access' }, grant: policies.current(sessionId, birth),
        audit: async () => {},
      })
      expect(decision).toBe('allow')
      return tools[name].execute(args, ctx)
    }
    return { policies, invoke, activity: () => policies.localActivity(sessionId, birth) }
  }
  async function evidence(suffix) {
    const names = await readdir(stateRoot, { recursive: true })
    return path.join(stateRoot, names.find(name => name.endsWith(suffix)))
  }
  onTestFinished(async () => {
    await Promise.allSettled(hosts.map(host => host.close()))
    if (!path.basename(root).startsWith('neo-command-journal-') || path.dirname(root) !== await realpath(tmpdir()))
      throw Error('Unexpected fixture directory')
    await rm(root, { recursive: true, maxRetries: 3 })
  })
  return { workspace, stateRoot, directoryId, runner, reopen, evidence }
}

it.skipIf(!supported)('recovers a pre-spawn refusal after worker interruption without listing or reissuing the command', async () => {
  const f = await fixture()
  const key = { inputId: 'a', start: 2, request: 3, callId: 'run_local_command' }
  const request = {
    command: windows ? "[IO.File]::AppendAllText('counter','1')" : 'printf 1 >> counter',
    run_in_background: true,
  }
  const options = { workspace: f.workspace, stateRoot: f.stateRoot, directoryId: f.directoryId, scope: 'workspace-fixture' }
  // Run the actual shell admission in a disposable host. A valid command
  // loses its grant at the runner's final check, after reserving an ID.
  const worker = spawn(process.execPath, ['--input-type=module', '-e', [
    "import cp from 'node:child_process'",
    "import { syncBuiltinESMExports } from 'node:module'",
    'let starts = 0',
    'const original = cp.spawn',
    'cp.spawn = (...args) => { starts++; return original(...args) }',
    'syncBuiltinESMExports()',
    'const { openLocalRunner } = await import(' + JSON.stringify(new URL('../src/local-command.mjs', import.meta.url).href) + ')',
    'const { localCommandJournal } = await import(' + JSON.stringify(new URL('../src/local-command-journal.mjs', import.meta.url).href) + ')',
    'const [options, owner, key, request] = ' + JSON.stringify([options, owner, key, request]),
    'const runner = await openLocalRunner(options)',
    'const admission = localCommandJournal(options).claim(owner, key, request)',
    'const handle = await runner.start(request, new AbortController().signal, () => false, admission)',
    'const { errorCode } = await handle.done',
    'process.send({ id: admission.id, starts, errorCode })',
    'setInterval(() => {}, 1000)',
  ].join('\n')], { cwd: f.workspace, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(worker, 'exit')
  let observed
  try {
    const [message] = await Promise.race([
      once(worker, 'message'),
      exited.then(() => { throw Error('Worker exited before recording the refusal') }),
    ])
    observed = message
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill()
    await exited
  }
  expect(observed).toMatchObject({ starts: 0, errorCode: 'LOCAL_COMMAND_NOT_AUTHORIZED' })
  const start = vi.fn(f.runner.start)
  const cold = f.reopen({ start })
  const receipt = () => cold.policies.localReceipt(sessionId, birth, key)
  expect(await receipt()).toEqual({ id: observed.id, status: 'not-started' })
  expect(await cold.activity()).toEqual([])
  expect(JSON.parse((await cold.invoke('check_local_command', {})).content).commands).toEqual([])
  expect(await cold.policies.localReceipt(sessionId, birth, { ...key, callId: 'other' })).toBeUndefined()
  expect((await cold.invoke('run_local_command', request)).errorCode).toBe('LOCAL_COMMAND_ALREADY_ACCEPTED')
  expect(start).not.toHaveBeenCalled()
  expect(await readdir(f.workspace)).toEqual([])
  const terminal = await f.evidence('.end')
  const pid = terminal.slice(0, -4) + '.pid'
  await writeFile(pid, 'conflicting start marker')
  expect(await receipt()).toEqual({ id: observed.id, status: 'unconfirmed' })
  await rm(pid)
  await writeFile(terminal, JSON.stringify({ notStarted: true, proof: 'different' }))
  expect(await receipt()).toEqual({ id: observed.id, status: 'unconfirmed' })
  await rm(terminal)
  expect(await receipt()).toEqual({ id: observed.id, status: 'unconfirmed' })
}, 12000)

it.skipIf(!supported)('preserves a verified nonzero exit before attachment without retaining shell text or output', async () => {
  const f = await fixture()
  const done = Promise.withResolvers()
  const release = Promise.withResolvers()
  const first = f.reopen({ start: async (...args) => {
    const handle = await f.runner.start(...args)
    await handle.done
    done.resolve()
    await release.promise
    return handle
  } })
  const request = {
    command: windows
      ? "[IO.File]::AppendAllText('counter','1'); Write-Output 'private-marker'; exit 7"
      : "printf 1 >> counter; echo private-marker; exit 7",
    run_in_background: true,
  }
  const pending = first.invoke('run_local_command', request)
  try {
    await done.promise
    const cold = f.reopen()
    const [row] = await cold.activity()
    expect(row).toMatchObject({ status: 'failed', exitCode: 7, recovered: true })
    const original = { inputId: 'a', start: 2, request: 3, callId: 'run_local_command' }
    expect(await cold.policies.localReceipt(sessionId, birth, original))
      .toEqual({ id: row.id, status: 'failed', exitCode: 7 })
    expect(await cold.policies.localReceipt(sessionId, birth, { ...original, outerCallId: 'other' })).toBeUndefined()
    expect(await cold.policies.localActivity('other', birth)).toEqual([])
    expect(await cold.policies.localActivity(sessionId, 'b'.repeat(64))).toEqual([])
    const result = JSON.parse((await cold.invoke('check_local_command', { id: row.id })).content)
    expect(result).toMatchObject({ id: row.id, status: 'failed', running: false, exitCode: 7, outputAvailable: false })
    const duplicate = await cold.invoke('run_local_command', request)
    expect(duplicate.errorCode).toBe('LOCAL_COMMAND_ALREADY_ACCEPTED')
    expect(duplicate.outcomeUnknown).toBeUndefined()
    expect(JSON.parse(duplicate.content)).toMatchObject({ id: row.id, status: 'failed', exitCode: 7, replayed: true })
    expect((await cold.invoke('run_local_command', { ...request, command: 'exit 0' })).errorCode)
      .toBe('LOCAL_COMMAND_ID_CONFLICT')
    expect(await readFile(path.join(f.workspace, 'counter'), 'utf8')).toBe('1')
    for (const suffix of ['.json', '.pid', '.end']) {
      expect(await readFile(await f.evidence(suffix), 'utf8')).not.toContain('private-marker')
    }
    const terminal = await f.evidence('.end')
    const receipt = JSON.parse(await readFile(terminal, 'utf8'))
    await writeFile(terminal, JSON.stringify({ ...receipt, pid: receipt.pid + 1 }))
    expect(await cold.activity()).toMatchObject([{ status: 'unconfirmed' }])
    await rm(await f.evidence('.json'))
    expect(await cold.activity()).toMatchObject([{ id: row.id, status: 'unconfirmed' }])
    expect(await cold.policies.localReceipt(sessionId, birth, original)).toBeUndefined()
    expect((await cold.invoke('run_local_command', request)).errorCode).toBe('LOCAL_COMMAND_ID_CONFLICT')
    expect(await readFile(path.join(f.workspace, 'counter'), 'utf8')).toBe('1')
  } finally {
    release.resolve()
    await pending
  }
}, 20000)

it.skipIf(!supported)('projects only the exact foreground receipt without listing or sending an activity notice', async () => {
  const f = await fixture()
  const first = f.reopen()
  const callId = 'foreground'
  const command = windows ? "Write-Output 'private-marker'; exit 8" : 'echo private-marker; exit 8'
  expect((await first.invoke('run_local_command', { command }, callId)).errorCode).toBe('COMMAND_FAILED')
  const callback = vi.fn()
  const cold = windowApprovals({
    stateRoot: f.stateRoot, directoryId: f.directoryId, scope: 'workspace-fixture',
    lifetime: new AbortController().signal, runner: f.runner, onLocalCommands: callback,
  })
  const key = { inputId: 'a', start: 2, request: 3, callId }
  try {
    expect(await cold.localActivity(sessionId, birth)).toEqual([])
    expect(await cold.localReceipt(sessionId, birth, key)).toEqual({
      id: expect.stringMatching(/^[a-f0-9]{32}$/), status: 'failed', exitCode: 8,
    })
    for (const change of [{ request: 5 }, { start: 3 }, { inputId: 'b' }, { callId: 'x' }, { outerCallId: 'x' }])
      expect(await cold.localReceipt(sessionId, birth, { ...key, ...change })).toBeUndefined()
    expect(await cold.localReceipt('other', birth, key)).toBeUndefined()
    expect(await cold.localReceipt(sessionId, 'b'.repeat(64), key)).toBeUndefined()
    expect(await cold.localActivity(sessionId, birth)).toEqual([])
    expect(callback).not.toHaveBeenCalled()
  } finally { await cold.close() }
}, 12000)

it.skipIf(!supported)('recognizes a promoted shell by start identity and never signals a recovered PID', async () => {
  const f = await fixture()
  const first = f.reopen()
  const command = windows
    ? "[IO.File]::WriteAllText('ready','1'); while(-not [IO.File]::Exists('finish')) { Start-Sleep -Milliseconds 50 }; [IO.File]::WriteAllText('finished','1')"
    : 'echo 1 > ready; while [ ! -f finish ]; do sleep 0.05; done; printf 1 > finished'
  const result = JSON.parse((await first.invoke('run_local_command', { command, timeoutMs: 10 })).content)
  try {
    expect(result.status).toBe('running')
    await expect.poll(() => readFile(path.join(f.workspace, 'ready'), 'utf8').catch(() => ''), { timeout: 6000 }).toContain('1')
    const cold = f.reopen()
    expect(await cold.activity()).toMatchObject([{ id: result.jobId, status: 'running', recovered: true }])
    expect(await cold.policies.localDetails(sessionId, birth, '')).toBeNull()
    expect((await cold.invoke('stop_local_command', { id: result.jobId })).errorCode).toBe('LOCAL_COMMAND_NOT_OWNED')
    const identity = await f.evidence('.pid')
    const actual = await readFile(identity, 'utf8')
    await writeFile(identity, actual.replace(/\d+$/, ticks => String(BigInt(ticks) + 1n)))
    expect(await cold.activity()).toMatchObject([{ id: result.jobId, status: 'unconfirmed' }])
    expect((await cold.invoke('stop_local_command', { id: result.jobId })).errorCode).toBe('LOCAL_COMMAND_NOT_OWNED')
    await writeFile(identity, 'incomplete')
    const unknown = await cold.policies.localDetails(sessionId, birth, result.jobId)
    expect(unknown).toMatchObject({ status: 'unconfirmed', running: null, outputAvailable: false })
    await writeFile(identity, actual)
    await writeFile(path.join(f.workspace, 'finish'), '1')
    await expect.poll(async () => (await first.activity())[0]?.status, { timeout: 5000 }).toBe('completed')
    expect(await readFile(path.join(f.workspace, 'finished'), 'utf8')).toBe('1')
    expect(await cold.activity()).toMatchObject([{ id: result.jobId, status: 'completed', exitCode: 0 }])
  } finally {
    await writeFile(path.join(f.workspace, 'finish'), '1')
    await first.policies.close()
  }
}, 25000)

it.skipIf(!supported)('keeps three explicitly backgrounded commands live and records each native exit once', async () => {
  const f = await fixture()
  const host = f.reopen()
  const jobs = []
  const release = path.join(f.workspace, 'release')
  try {
    for (const code of [3, 7, 0]) {
      const command = windows
        ? `[IO.File]::WriteAllText('ready-${code}','1'); while(-not [IO.File]::Exists('release')) { Start-Sleep -Milliseconds 40 }; cmd /c exit ${code}`
        : `printf 1 > ready-${code}; while [ ! -f release ]; do sleep 0.05; done; exit ${code}`
      const args = { command, run_in_background: true }
      const callId = 'shell-' + code
      const result = JSON.parse((await host.invoke('run_local_command', args, callId)).content)
      expect(result.status).toBe('running')
      jobs.push({ code, callId, id: result.jobId })
    }
    expect(new Set(jobs.map(job => job.id)).size).toBe(3)
    await expect.poll(() => readdir(f.workspace), { timeout: 10000 })
      .toEqual(expect.arrayContaining(['ready-3', 'ready-7', 'ready-0']))
    for (const { id } of jobs)
      expect(JSON.parse((await host.invoke('check_local_command', { id })).content)).toMatchObject({ id, running: true })
  } finally {
    await writeFile(release, '1')
  }
  await expect.poll(async () => (await host.activity()).filter(row => row.status === 'running'), { timeout: 8000 })
    .toEqual([])
  const cold = f.reopen()
  for (const { code, callId, id } of jobs) {
    const status = code ? 'failed' : 'completed'
    const key = { inputId: 'a', start: 2, request: 3, callId }
    expect(await cold.policies.localReceipt(sessionId, birth, key)).toEqual({ id, status, exitCode: code })
    expect(JSON.parse((await host.invoke('check_local_command', { id })).content))
      .toMatchObject({ id, status, exitCode: code, running: false })
  }
}, 30000)

it('refuses a second dispatch when admission exists and the launch result is unknown', async () => {
  const f = await fixture()
  const start = vi.fn(async () => { throw Error('lost handle') })
  const request = { command: 'fixture', run_in_background: true }
  const first = f.reopen({ start })
  expect(await first.invoke('run_local_command', request)).toMatchObject({ outcomeUnknown: true })
  const cold = f.reopen({ start })
  expect(await cold.activity()).toMatchObject([{ status: 'unconfirmed', recovered: true }])
  expect(await cold.invoke('run_local_command', request)).toMatchObject({ errorCode: 'LOCAL_COMMAND_ALREADY_ACCEPTED' })
  expect(start).toHaveBeenCalledTimes(1)
})

it('does not infer a terminal status from a malformed or unknown runner result', async () => {
  const background = createLocalBackground()
  for (const result of [
    { content: 'bad' },
    { content: JSON.stringify({ status: 'completed', exitCode: 7 }) },
    { content: JSON.stringify({ exitCode: 0 }), outcomeUnknown: true },
    { content: JSON.stringify({ status: 'stopped', cleanup: 'unconfirmed' }) },
  ]) {
    const job = background.start({ ...owner, command: 'fixture', handle: { done: Promise.resolve(result) } })
    await job.settled
    expect(background.summary(job)).toMatchObject({ status: 'unconfirmed', running: null })
  }
  await background.close()
})
