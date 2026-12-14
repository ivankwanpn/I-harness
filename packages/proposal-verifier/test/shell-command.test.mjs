import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { runInNewContext } from 'node:vm'
import { beforeEach, expect, it, vi } from 'vitest'
import { runShellCommand, SHELL_COMMAND_LIMITS } from '@ih-neo/proposal-verifier'

const launch = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util')
  const execFile = Object.assign(() => {}, {
    [promisify.custom]: (_program, args) => {
      const child = new EventEmitter()
      queueMicrotask(() => child.emit('close', 0))
      return Object.assign(Promise.resolve({ stdout: '/mapped/' + path.basename(args.at(-1)) }), { child })
    },
  })
  return { ...(await original()), spawn: launch, execFile }
})
vi.mock('node:fs/promises', async (original) => ({
  ...(await original()),
  realpath: async (file) => file,
  stat: async (file) => ({
    size: 1024,
    isFile: () => file !== plan.workspace,
    isDirectory: () => file === plan.workspace,
  }),
}))
vi.mock('node:fs', async (original) => ({
  ...(await original()),
  createReadStream: () => [Buffer.from('selected node')],
}))

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const linux = { platform: 'linux' }
const wsl = { platform: 'wsl2', distribution: 'Ubuntu' }
const selected = process.platform === 'win32' ? wsl : linux
const plan = {
  target: selected,
  operationId: 'approved-op',
  revision: '1'.repeat(40),
  command: "  printf '%s' 'explicit text 原文'\n",
  workspace: path.resolve('workspace'),
  source: { file: path.resolve('source.tar'), sha256: '2'.repeat(64), bytes: 1024 },
  node: path.resolve('external', 'node'),
  expectedRuntimeSha256: sha('selected node'),
  policyDigest: '3'.repeat(64),
}
const profile = {
  runtimeSha256: plan.expectedRuntimeSha256,
  platform: 'linux',
  arch: 'x64',
  version: '24.22.3',
  modules: '137',
  libc: 'glibc',
}
const interpreter = { name: 'sh', path: '/bin/sh', bytes: 120000, sha256: '4'.repeat(64) }
const isolation = {
  uid: 1000,
  memoryBytes: 768 * 1024 ** 2,
  swapBytes: 0,
  tasks: 96,
  cpuQuotaMicros: 150000,
  cpuPeriodMicros: 100000,
}
const launcher = {
  uid: 1000,
  cwd: '/workspace',
  stdin: 'pipe',
  workspaceReadOnly: true,
  tmpBytes: 64 * 1024 ** 2,
  networkNamespaceIsolated: true,
  loopbackOnly: true,
  capabilitiesDropped: true,
}
const stream = (bytes) => ({
  eof: true,
  bytes: bytes.length,
  sha256: sha(bytes),
  retainedBytes: bytes.length,
  retainedSha256: sha(bytes),
  truncated: false,
})

beforeEach(() => {
  launch.mockReset()
})

async function supervisor(change = {}, observe, observedTarget = selected) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  })
  const connected = Promise.withResolvers()
  const frames = []
  const events = []
  let request
  child.stdin.setEncoding('utf8').on('data', (line) => {
    if (request) frames.push(line === 'stop\n' ? 'stop' : JSON.parse(line))
    else {
      request = JSON.parse(line)
      connected.resolve(request)
    }
  })
  launch.mockReturnValueOnce(child)
  const owner = new AbortController()
  const pending = runShellCommand({ ...plan, ...change }, owner.signal, (event) => {
    events.push(event)
    observe?.(event, owner)
  })
  await Promise.race([connected.promise, pending])
  const { runtime, source, commandBase64, target, ...identity } = request
  const facts = {
    observedTarget,
    runtimeProfile: profile,
    interpreter,
    isolation,
    launcher: { ...launcher, stdin: request.interactive ? 'pipe' : 'closed' },
  }
  const send = (kind, fields) =>
    child.stdout.write(JSON.stringify({ kind, runId: request.runId, ...fields }) + '\n')
  return {
    owner,
    request,
    pending,
    child,
    frames,
    events,
    send,
    start(overrides) {
      send('ready')
      send('launched', { ...facts, ...overrides })
      return events.find((event) => event.kind === 'input')
    },
    ack({ requestId, text, eof }, overrides) {
      send('inputAck', { requestId, bytes: Buffer.byteLength(text), sha256: sha(text), eof, ...overrides })
    },
    finish(exitCode = 0, overrides = {}) {
      send('exited', { exitCode })
      send('receipt', {
        ...identity,
        ...facts,
        sourceSha256: source.sha256,
        exitCode,
        elapsedMs: 8,
        reason: 'natural-exit',
        treeDrained: true,
        streams: { stdout: stream(''), stderr: stream('') },
        ...overrides,
      })
    },
    async close(code = 0) {
      const eofs = Promise.all([once(child.stdout, 'end'), once(child.stderr, 'end')])
      child.stdout.end()
      child.stderr.end()
      await eofs
      child.emit('close', code, null)
      return pending
    },
  }
}

const signal = () => new AbortController().signal
const input = { requestId: 'req-1', text: '資料\n', eof: false }
const end = { requestId: 'req-2', text: '', eof: true }

it('sends the exact approved command only in the guest packet and keeps stdin closed by default', async () => {
  const fake = await supervisor()
  const { request } = fake
  expect(launch).toHaveBeenCalledTimes(1)
  const [program, args, options] = launch.mock.calls[0]
  expect(program).toMatch(process.platform === 'win32' ? /wsl\.exe$/i : /\/systemd-run$/)
  expect(args.at(-1)).toMatch(/shell-guest\.py$/)
  expect(args).toContain('--unit=ih-neo-verify-' + request.runId + '.scope')
  expect(options.shell).toBeFalsy()
  expect(JSON.stringify([program, args, options])).not.toContain('explicit text')
  expect(request).not.toHaveProperty('command')
  expect(request.target).toEqual(selected)
  expect(request).not.toHaveProperty('observedTarget')
  expect(Buffer.from(request.commandBase64, 'base64').toString()).toBe(plan.command)
  expect(request).toMatchObject({
    recipe: 'shell:command-v1',
    commandSha256: sha(plan.command),
    policyDigest: plan.policyDigest,
    interactive: false,
    timeoutMs: null,
    limits: { stdin: 'closed', inputBytes: 4096, workspace: 'read-only' },
  })
  expect(fake.start()).toBeUndefined()
  fake.finish(7)
  const receipt = await fake.close()
  expect(receipt).toMatchObject({
    verdict: 'failed',
    observedTarget: selected,
    exitCode: 7,
    launched: true,
    treeDrained: true,
    commandSha256: sha(plan.command),
    policyDigest: plan.policyDigest,
    runtimeProfile: profile,
    interpreter,
    isolation,
    launcher: { ...launcher, stdin: 'closed' },
  })
  expect(JSON.stringify(receipt)).not.toContain('explicit text')
  expect(JSON.stringify(receipt)).not.toContain(request.commandBase64)
  expect(receipt).not.toHaveProperty('entry')
  expect(receipt).not.toHaveProperty('target')
})

it('uses the pinned distribution for routing and keeps the observation separate from the selection', async () => {
  const target = { ...wsl, distribution: 'Ubuntu-24.04' }
  const observed = { ...target }
  const promise = supervisor({ target }, undefined, observed)
  target.distribution = 'changed'
  const fake = await promise
  expect(fake.request.target).toEqual(observed)
  const [, args] = launch.mock.calls[0]
  if (process.platform === 'win32')
    expect(args.slice(0, 3)).toEqual(['--distribution', observed.distribution, '--exec'])
  else expect(args).not.toContain('--distribution')
  fake.start()
  fake.finish()
  const result = await fake.close()
  expect(result).toMatchObject({ launched: true, verdict: 'passed', observedTarget: observed })
  expect(result.observedTarget).not.toBe(target)
})

it('a Linux Node host can run locally inside WSL2 only with matching distro evidence', async () => {
  const host = process.platform
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    for (const target of [linux, wsl]) {
      const fake = await supervisor({ target }, undefined, { ...target })
      expect(launch.mock.calls.at(-1)[0]).toBe('/usr/bin/systemd-run')
      fake.start()
      fake.finish()
      expect(await fake.close()).toMatchObject({ observedTarget: target, verdict: 'passed' })
    }
    const mismatch = await supervisor({ target: linux, interactive: true }, undefined, wsl)
    expect(mismatch.start()).toBeUndefined()
    expect(await mismatch.close()).toMatchObject({ launched: false, diagnostic: 'VERIFY_PROTOCOL_INVALID' })
  } finally {
    Object.defineProperty(process, 'platform', { value: host })
  }
})

it('a Windows host cannot select direct native Linux', async () => {
  const host = process.platform
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    await expect(runShellCommand({ ...plan, target: linux }, signal())).rejects.toMatchObject({
      code: 'VERIFY_PLAN_INVALID',
    })
    expect(launch).not.toHaveBeenCalled()
  } finally {
    Object.defineProperty(process, 'platform', { value: host })
  }
})

it('keeps the verified launch target on supervisor loss without inventing a full receipt', async () => {
  const fake = await supervisor()
  fake.start()
  const result = await fake.close(1)
  expect(result).toMatchObject({ launched: true, verdict: 'unconfirmed', observedTarget: selected })
  expect(result).not.toHaveProperty('isolation')
})

it.each([
  'VERIFY_SHELL_DISTRIBUTION_UNCONFIRMED',
  'VERIFY_SHELL_TARGET_MISMATCH',
  'VERIFY_SHELL_TARGET_UNCONFIRMED',
])('preserves a supervisor target refusal before launch (%s)', async (code) => {
  const fake = await supervisor({ interactive: true })
  fake.send('error', { code })
  const result = await fake.close(1)
  expect(result).toMatchObject({ launched: false, verdict: 'unconfirmed', diagnostic: code })
  expect(result).not.toHaveProperty('observedTarget')
  expect(fake.events).toEqual([])
})

it.each([
  { target: undefined },
  { target: null },
  { target: { platform: 'wsl2' } },
  { target: { platform: 'wsl2', distribution: '--exec' } },
  { target: { platform: 'wsl' } },
  { target: { platform: 'linux', distribution: 'Ubuntu' } },
  { target: wsl, distribution: 'Debian' },
  { target: linux, distribution: 'Ubuntu' },
  { observedTarget: selected },
  { command: '' },
  { command: 'a\0b' },
  { command: '\ud800' },
  { command: '€'.repeat(5462) },
  { interactive: 1 },
  { policyDigest: undefined },
  { policyDigest: 'x'.repeat(64) },
  { expectedRuntimeSha256: undefined },
  { entry: 'a.mjs' },
  { argv: [] },
  { env: {} },
  { cwd: '/' },
])('rejects unbound shell policy or invalid command fields before spawn %#', async (change) => {
  await expect(runShellCommand({ ...plan, ...change }, signal())).rejects.toMatchObject({
    code: 'VERIFY_PLAN_INVALID',
  })
  expect(launch).not.toHaveBeenCalled()
})

it('does not attempt a shell when the operator pin no longer matches', async () => {
  await expect(
    runShellCommand({ ...plan, expectedRuntimeSha256: '0'.repeat(64) }, signal()),
  ).rejects.toMatchObject({ code: 'VERIFY_RUNTIME_CHANGED' })
  expect(launch).not.toHaveBeenCalled()
})

it('binds each port to one launch and confirms UTF-8 byte counts and EOF independently', async () => {
  const fake = await supervisor({ interactive: true, command: 'x'.repeat(16384) })
  expect(SHELL_COMMAND_LIMITS.commandBytes).toBe(16384)
  expect(fake.events).toEqual([])
  const port = fake.start()
  expect(fake.events.map((e) => e.stage ?? e.kind)).toEqual(['launched', 'input'])
  expect(port.runId).toBe(fake.request.runId)
  expect(fake.request.limits.stdin).toBe('pipe')
  let settled = false
  const ack = port.send(input, signal())
  ack.then(() => {
    settled = true
  })
  expect(fake.frames).toEqual([
    {
      kind: 'input',
      runId: port.runId,
      requestId: input.requestId,
      data: Buffer.from(input.text).toString('base64'),
      eof: false,
    },
  ])
  await expect(port.send(end, signal())).rejects.toMatchObject({ code: 'VERIFY_INPUT_BUSY' })
  const forged = Buffer.from('{"kind":"inputAck","requestId":"req-1"}\n')
  fake.send('output')
  fake.send('chunk', { stream: 'stdout', seq: 1, data: forged.toString('base64') })
  await new Promise((resolve) => setImmediate(resolve))
  expect(settled).toBe(false)
  expect(Buffer.from(fake.events.at(-1).bytes)).toEqual(forged)
  fake.ack(input)
  await expect(ack).resolves.toEqual({ requestId: 'req-1', bytes: 7, eof: false })
  await expect(port.send(input, signal())).rejects.toMatchObject({ code: 'VERIFY_INPUT_DUPLICATE' })
  const closed = port.send(end, signal())
  fake.ack(end)
  await expect(closed).resolves.toEqual({ requestId: 'req-2', bytes: 0, eof: true })
  await expect(port.send(input, signal())).rejects.toMatchObject({ code: 'VERIFY_INPUT_CLOSED' })
  fake.finish(0, { streams: { stdout: stream(forged), stderr: stream('') } })
  expect(await fake.close()).toMatchObject({ verdict: 'passed', interactive: true, launcher })
})

it('checks the 4096-byte limit and never writes a rejected request', async () => {
  const fake = await supervisor({ interactive: true })
  const port = fake.start()
  for (const change of [
    { text: '€'.repeat(1366) },
    { text: '\ud800' },
    { text: '' },
    { requestId: '' },
    { eof: 'true' },
  ]) {
    await expect(port.send({ ...input, ...change }, signal())).rejects.toMatchObject({
      code: 'VERIFY_INPUT_INVALID',
    })
  }
  expect(fake.frames).toEqual([])
  const full = { ...input, text: '😀'.repeat(1024), eof: true }
  const ack = port.send(full, signal())
  fake.ack(full)
  await expect(ack).resolves.toEqual({ requestId: input.requestId, bytes: 4096, eof: true })
  fake.finish()
  await fake.close()
})

it('cancels a blocked write without retrying it or closing the entire job', async () => {
  const fake = await supervisor({ interactive: true })
  const port = fake.start()
  const controller = new AbortController()
  const ack = port.send(input, controller.signal)
  controller.abort()
  await expect(ack).rejects.toMatchObject({ code: 'VERIFY_INPUT_UNCONFIRMED' })
  expect(fake.frames[1]).toEqual({ kind: 'cancelInput', requestId: input.requestId, runId: port.runId })
  fake.send('inputRejected', { requestId: input.requestId, closed: false })
  await expect(port.send(input, signal())).rejects.toMatchObject({ code: 'VERIFY_INPUT_DUPLICATE' })
  expect(fake.frames).toHaveLength(2)
  expect(fake.child.stdin.writableEnded).toBe(false)
  const eof = port.send(end, signal())
  fake.ack(end)
  await expect(eof).resolves.toMatchObject({ eof: true })
  fake.finish()
  expect((await fake.close()).verdict).toBe('passed')
})

it.each(['exit', 'withdrawal', 'broken-pipe', 'launcher-loss'])(
  'revokes the live capability and rejects in-flight delivery on %s',
  async (reason) => {
    const fake = await supervisor({ interactive: true })
    const port = fake.start()
    const ack = port.send(input, signal())
    if (reason === 'withdrawal') fake.owner.abort()
    if (reason === 'broken-pipe') fake.send('inputRejected', { requestId: input.requestId, closed: true })
    if (reason === 'launcher-loss') fake.child.emit('error', new Error('supervisor gone'))
    if (reason === 'exit') fake.finish()
    await expect(ack).rejects.toMatchObject({ code: 'VERIFY_INPUT_UNCONFIRMED' })
    await expect(port.send(end, signal())).rejects.toMatchObject({ code: 'VERIFY_INPUT_CLOSED' })
    if (reason !== 'exit' && reason !== 'launcher-loss') fake.finish()
    const receipt = await fake.close(reason === 'launcher-loss' ? 1 : 0)
    if (reason === 'withdrawal') {
      expect(fake.frames.at(-1)).toBe('stop')
      expect(receipt.verdict).toBe('stopped')
    }
    if (reason === 'launcher-loss') expect(receipt.verdict).toBe('unconfirmed')
    expect(JSON.stringify(receipt)).not.toContain('資料')
  },
)

it('cannot retarget a retired port to an identical operation or publish one after launch cancellation', async () => {
  const first = await supervisor({ interactive: true })
  const stale = first.start()
  first.finish()
  await first.close()
  const next = await supervisor({ interactive: true })
  const current = next.start()
  expect(current.runId).not.toBe(stale.runId)
  await expect(stale.send(input, signal())).rejects.toMatchObject({ code: 'VERIFY_INPUT_CLOSED' })
  expect(next.frames).toEqual([])
  next.finish()
  await next.close()
  const cancelled = await supervisor({ interactive: true }, (event, controller) => {
    if (event.stage === 'launched') controller.abort()
  })
  expect(cancelled.start()).toBeUndefined()
  cancelled.finish()
  expect((await cancelled.close()).verdict).toBe('stopped')
})

it.each([
  { requestId: 'other' },
  { runId: '0'.repeat(64) },
  { bytes: 6 },
  { eof: true },
  { sha256: sha('') },
])('does not confirm a mismatched input acknowledgement %#', async (change) => {
  const fake = await supervisor({ interactive: true })
  const port = fake.start()
  const ack = port.send(input, signal())
  fake.ack(input, change)
  await expect(ack).rejects.toMatchObject({ code: 'VERIFY_INPUT_UNCONFIRMED' })
  expect(fake.child.stdin.writableEnded).toBe(true)
  expect(await fake.close()).toMatchObject({ diagnostic: 'VERIFY_PROTOCOL_INVALID', verdict: 'unconfirmed' })
})

it.each([
  { target: selected },
  { observedTarget: undefined },
  { observedTarget: selected.platform === 'linux' ? wsl : linux },
  { observedTarget: { platform: 'wsl2', distribution: 'Debian' } },
  { observedTarget: { ...selected, extra: true } },
  { launcher: { ...launcher, cwd: '/' } },
  { launcher: { ...launcher, workspaceReadOnly: false } },
  { launcher: { ...launcher, networkNamespaceIsolated: false } },
  { launcher: { ...launcher, loopbackOnly: false } },
  { launcher: { ...launcher, capabilitiesDropped: false } },
  { launcher: { ...launcher, stdin: 'closed' } },
  { launcher: { ...launcher, tmpBytes: 0 } },
  { launcher: { ...launcher, uid: 0 }, isolation: { ...isolation, uid: 0 } },
  { isolation: { ...isolation, memoryBytes: isolation.memoryBytes + 1 } },
  { isolation: { ...isolation, cpuQuotaMicros: 200000 } },
  { interpreter: { ...interpreter, sha256: 'invalid' } },
  { runtimeProfile: undefined },
])('does not expose a port when native evidence fails validation %#', async (change) => {
  const fake = await supervisor({ interactive: true })
  expect(fake.start(change)).toBeUndefined()
  expect(fake.events).toEqual([])
  expect(await fake.close()).toMatchObject({ launched: false, diagnostic: 'VERIFY_PROTOCOL_INVALID' })
})

it.each([
  { target: selected },
  { observedTarget: undefined },
  { observedTarget: selected.platform === 'linux' ? wsl : linux },
  { observedTarget: { platform: 'wsl2', distribution: 'Debian' } },
  { commandSha256: sha('other') },
  { policyDigest: sha('different policy') },
  { interactive: false },
  { launcher: { ...launcher, uid: 123 } },
  { interpreter: { ...interpreter, sha256: sha('other sh') } },
  { isolation: { ...isolation, tasks: 64 } },
  { runtimeProfile: { ...profile, version: '22.7.0' } },
])('rejects changed terminal identity or observations %#', async (change) => {
  const fake = await supervisor({ interactive: true })
  fake.start()
  fake.finish(0, change)
  const result = await fake.close()
  expect(result).toMatchObject({ diagnostic: 'VERIFY_PROTOCOL_INVALID', verdict: 'unconfirmed' })
  expect(result.observedTarget).toEqual(selected)
  expect(result).not.toHaveProperty('launcher')
  expect(result).not.toHaveProperty('isolation')
  expect(result).not.toHaveProperty('interpreter')
})

it('checks per-request cancellation before dispatch and detaches it synchronously at acknowledgement', async () => {
  const fake = await supervisor({ interactive: true })
  const port = fake.start()
  const cancelled = new AbortController()
  cancelled.abort()
  await expect(port.send(input, cancelled.signal)).rejects.toBe(cancelled.signal.reason)
  await expect(port.send({ ...input, runId: 'other' }, signal())).rejects.toMatchObject({
    code: 'VERIFY_INPUT_INVALID',
  })
  expect(fake.frames).toEqual([])
  const controller = new AbortController()
  const sent = port.send(input, controller.signal)
  fake.ack(input)
  controller.abort()
  await expect(sent).resolves.toEqual({ requestId: input.requestId, bytes: 7, eof: false })
  expect(fake.frames).toHaveLength(1)
  fake.finish()
  await fake.close()
})

it('never upgrades an interrupted send when an acknowledgement was already travelling', async () => {
  const fake = await supervisor({ interactive: true })
  const port = fake.start()
  const sent = port.send(input, signal())
  fake.owner.abort()
  fake.ack(input)
  await expect(sent).rejects.toMatchObject({ code: 'VERIFY_INPUT_UNCONFIRMED' })
  fake.finish(-9, { reason: 'stopped' })
  expect(await fake.close()).toMatchObject({ verdict: 'stopped', stopRequested: true, treeDrained: true })
})

it('revokes a manual port on control-pipe closure before the native launcher close', async () => {
  const fake = await supervisor({ interactive: true })
  const port = fake.start()
  const sent = port.send(input, signal())
  fake.child.stdin.destroy()
  await expect(sent).rejects.toMatchObject({ code: 'VERIFY_INPUT_UNCONFIRMED' })
  await expect(port.send(end, signal())).rejects.toMatchObject({ code: 'VERIFY_INPUT_CLOSED' })
  expect((await fake.close(1)).verdict).toBe('unconfirmed')
})

it.each([true, false])(
  'reads the real launcher observation expression with synthetic Linux records (pipe=%s)',
  (pipe) => {
    const source = readFileSync(new URL('../src/shell-guest.py', import.meta.url), 'utf8')
    const observer = /OBSERVER = r"""\r?\n([\s\S]+?)\r?\n"""/.exec(source)[1]
    const records = {
      '/proc/self/mountinfo':
        '20 10 0:11 / / rw - tmpfs tmpfs rw\n21 20 0:12 /staged /workspace ro,nosuid - ext4 dev rw\n',
      '/proc/net/dev': 'Inter-| Receive | Transmit\n face |bytes|bytes\n   lo: 0 0\n',
      '/proc/self/status': 'Name:\tnode\nCapEff:\t0000000000000000\n',
    }
    const fs = {
      readFileSync: (name) => records[name],
      statfsSync: () => ({ type: 0x01021994, blocks: 16384, bsize: 4096 }),
      statSync: () => ({ rdev: 259 }),
      fstatSync: () => ({ isCharacterDevice: () => !pipe, isFIFO: () => pipe, rdev: 259 }),
      readlinkSync: () => 'net:[2]',
      openSync: () => 7,
      readSync: (fd, bytes) => {
        bytes[0] = 1
        return 1
      },
      writeSync: vi.fn(),
      closeSync: vi.fn(),
    }
    const proc = {
      getuid: () => 1000,
      geteuid: () => 1000,
      cwd: () => '/workspace',
      argv: ['/tools/node', '/bin/.observe.cjs', 'net:[1]'],
      exit: vi.fn(),
    }
    const observe = () => {
      runInNewContext(observer, { Buffer, process: proc, require: (name) => name === 'node:fs' && fs })
      return JSON.parse(fs.writeSync.mock.calls.at(-1)[1])
    }
    expect(observe()).toEqual({ ...launcher, stdin: pipe ? 'pipe' : 'closed' })
    expect(proc.exit).not.toHaveBeenCalled()
    records['/proc/self/mountinfo'] = records['/proc/self/mountinfo'].replace('ro,nosuid', 'rw,nosuid')
    records['/proc/net/dev'] += '  eth0: 0 0\n'
    records['/proc/self/status'] = 'CapEff:\t0000000000000001\n'
    proc.argv[2] = 'net:[2]'
    expect(observe()).toMatchObject({
      workspaceReadOnly: false,
      networkNamespaceIsolated: false,
      loopbackOnly: false,
      capabilitiesDropped: false,
    })
  },
)
