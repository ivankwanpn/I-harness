import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  judgeVitestRun,
  NODE_SCRIPT_LIMITS,
  probeVitestRuntime,
  runNodeScript,
  runVitestVerification,
} from '@ih-neo/proposal-verifier'

import { mapVerificationPaths } from '../src/vitest-platform.mjs'

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  mapPath: vi.fn(),
  realpath: vi.fn(),
  stat: vi.fn(),
  read: vi.fn(),
}))
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util')
  const execFile = Object.assign(() => {}, { [promisify.custom]: mocks.mapPath })
  return { ...(await original()), spawn: mocks.spawn, execFile }
})
vi.mock('node:fs/promises', async (original) => ({
  ...(await original()),
  realpath: mocks.realpath,
  stat: mocks.stat,
}))
vi.mock('node:fs', async (original) => ({ ...(await original()), createReadStream: mocks.read }))

const hostPlatform = process.platform
const root = path.resolve('vitest-adapter-fixture')
const input = {
  operationId: 'commit-log:4',
  revision: 'a'.repeat(40),
  node: path.join(root, 'runtime', 'node'),
  workspace: path.join(root, 'project'),
  source: { file: path.join(root, 'source.tar'), sha256: 'b'.repeat(64), bytes: 1024 },
  dependencies: { file: path.join(root, 'deps.tar'), sha256: 'c'.repeat(64), bytes: 1024 },
  packageDir: 'packages/example',
  script: 'test:unit',
  entry: 'node_modules/vitest/vitest.mjs',
  vitestVersion: '3.2.7',
  config: 'packages/example/vitest.config.ts',
  projects: ['unit', 'shared'],
  filters: ['test/'],
}
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const profile = {
  runtimeSha256: sha('selected runtime'),
  platform: 'linux',
  arch: 'x64',
  version: '24.22.3',
  modules: '137',
  libc: 'glibc',
}
const stream = { eof: true, bytes: 24, sha256: 'f'.repeat(64) }
const deepDirectory = 'nested/'.repeat(70)
const summary = {
  success: true,
  version: input.vitestVersion,
  counts: { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 },
  registered: { files: 1, tests: 1, passed: 1 },
}
const done = {
  reason: 'natural-exit',
  exitCode: 0,
  treeDrained: true,
  streams: { stdout: stream, stderr: stream },
  reportStatus: 'valid',
  vitestVersion: input.vitestVersion,
  summary,
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.realpath.mockImplementation(async (file) => file)
  mocks.stat.mockImplementation(async (file) => ({
    isFile: () => file !== input.workspace,
    isDirectory: () => file === input.workspace,
    size: input.source.bytes,
  }))
  mocks.read.mockImplementation(() => Readable.from([Buffer.from('selected runtime')]))
  mocks.mapPath.mockImplementation((_program, args) => {
    const child = new EventEmitter()
    const stdout = '/mapped/' + path.basename(args.at(-1)) + '\r\n'
    queueMicrotask(() => child.emit('close', 0))
    return Object.assign(Promise.resolve({ stdout }), { child })
  })
})
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: hostPlatform })
})

function guest() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  })
  const connected = Promise.withResolvers()
  const commands = []
  let request, runtimeProfile
  child.stdin.setEncoding('utf8').on('data', (data) => {
    if (request) commands.push(data)
    else {
      request = JSON.parse(data)
      connected.resolve(request)
    }
  })
  mocks.spawn.mockReturnValueOnce(child)
  const send = (kind, info = {}) =>
    child.stdout.write(JSON.stringify({ kind, runId: request.runId, ...info }) + '\n')
  const terminal = (facts = {}) => {
    const { source, dependencies, runtime, ...identity } = request
    send('receipt', {
      ...done,
      ...identity,
      summary: { ...summary, version: identity.vitestVersion },
      sourceSha256: source.sha256,
      dependencySha256: dependencies.sha256,
      runtimeProfile,
      ...facts,
    })
  }
  return {
    connected: connected.promise,
    child,
    commands,
    send,
    terminal,
    probed(facts = {}) {
      const { recipe, runtimeSha256 } = request
      send('ready')
      send('receipt', { recipe, runtimeSha256, runtimeProfile: profile, treeDrained: true, ...facts })
    },
    started(exitCode = 0, libc = profile.libc) {
      runtimeProfile = { ...profile, runtimeSha256: request.runtimeSha256, libc }
      send('ready')
      send('launched', { runtimeProfile })
      send('output')
      send('exited', { exitCode })
    },
    async close(code = 0, signal = null) {
      const eofs = Promise.all([once(child.stdout, 'end'), once(child.stderr, 'end')])
      child.stdout.end()
      child.stderr.end()
      await eofs
      child.emit('close', code, signal)
    },
  }
}

const verify = (options, control = new AbortController(), onStage) =>
  runVitestVerification({ ...input, ...options }, control.signal, onStage)

const probe = (options, control = new AbortController()) =>
  probeVitestRuntime({ node: input.node, workspace: input.workspace, ...options }, control.signal)

it('binds only the runtime to a fresh scoped probe and waits for clean launcher close', async () => {
  const fake = guest()
  const pending = probe({
    ...input,
    expectedRuntimeSha256: profile.runtimeSha256,
    distribution: 'Ubuntu-Test',
  })
  const request = await fake.connected
  expect(request).toEqual({
    recipe: 'vitest:runtime-v1',
    runtimeSha256: profile.runtimeSha256,
    runtime: hostPlatform === 'win32' ? '/mapped/node' : input.node,
    runId: expect.stringMatching(/^[0-9a-f]{64}$/),
  })
  expect(mocks.realpath.mock.calls.map(([file]) => file)).toEqual([input.workspace, input.node])
  const [program, args, options] = mocks.spawn.mock.calls[0]
  expect(args).toContain('--unit=ih-neo-verify-' + request.runId + '.scope')
  expect(args).toContain('--scope')
  expect(args).not.toContain(request.runtime)
  expect(options.shell).toBeFalsy()
  if (hostPlatform === 'win32') {
    expect(program).toMatch(/wsl\.exe$/i)
    expect(args.slice(0, 4)).toEqual(['--distribution', 'Ubuntu-Test', '--exec', '/usr/bin/systemd-run'])
    expect(mocks.mapPath.mock.calls.map(([, argv]) => path.basename(argv.at(-1)))).toEqual([
      'vitest-guest.py',
      'node',
    ])
  } else {
    expect(program).toBe('/usr/bin/systemd-run')
    expect(mocks.mapPath).not.toHaveBeenCalled()
  }
  fake.probed()
  let settled = false
  pending.then(() => {
    settled = true
  })
  await Promise.resolve()
  expect(settled).toBe(false)
  await fake.close()
  expect(await pending).toEqual(profile)
  const next = guest()
  const again = probe()
  expect((await next.connected).runId).not.toBe(request.runId)
  next.probed({ runtimeProfile: { ...profile, libc: 'unknown' } })
  await next.close()
  expect(await again).toEqual({ ...profile, libc: 'unknown' })
})

it.each([
  { runId: '0'.repeat(64) },
  { recipe: 'vitest:run-v1' },
  { runtimeSha256: '0'.repeat(64) },
  { treeDrained: false },
  { summary },
  { runtimeProfile: undefined },
  ...[
    { runtimeSha256: '0'.repeat(64) },
    { platform: 'win32' },
    { arch: 'x86_64' },
    { version: 'v24.22.3' },
    { version: '24.22' },
    { modules: 137 },
    { modules: '01' },
    { libc: 'gnu' },
    { path: '/private' },
  ].map((change) => ({ runtimeProfile: { ...profile, ...change } })),
])('rejects malformed or unbound probe evidence (%j)', async (facts) => {
  const fake = guest()
  const pending = probe()
  await fake.connected
  fake.probed(facts)
  await fake.close()
  await expect(pending).rejects.toMatchObject({ code: 'VERIFY_PROTOCOL_INVALID' })
})

it('refuses test events on the probe channel and discards a receipt after native failure', async () => {
  const fake = guest()
  const pending = probe()
  await fake.connected
  fake.started()
  await fake.close()
  await expect(pending).rejects.toMatchObject({ code: 'VERIFY_PROTOCOL_INVALID' })
  const failed = guest()
  const next = probe()
  await failed.connected
  failed.probed()
  await failed.close(1)
  await expect(next).rejects.toMatchObject({ code: 'VERIFY_RECEIPT_MISSING' })
})

it.each([
  ['VERIFY_RUNTIME_FORMAT', 1, 'VERIFY_RUNTIME_FORMAT'],
  ['VERIFY_RUNTIME_PROBE_FAILED', 1, 'VERIFY_RUNTIME_PROBE_FAILED'],
  ['VERIFY_IMAGE_DIGEST_MISMATCH', 1, 'VERIFY_IMAGE_DIGEST_MISMATCH'],
  ['VERIFY_RUNTIME_LIBC_MISMATCH', 1, 'VERIFY_PROTOCOL_INVALID'],
  ['VERIFY_RUNTIME_PROBE_FAILED', 0, 'VERIFY_PROTOCOL_INVALID'],
])('checks the probe refusal %s against launcher exit %i', async (code, exit, expected) => {
  const fake = guest()
  const pending = probe()
  await fake.connected
  fake.send('ready')
  fake.send('error', { code, message: input.node })
  await fake.close(exit)
  await expect(pending).rejects.toMatchObject({
    code: expected,
    publicMessage: expect.not.stringContaining(input.node),
  })
})

it.each([true, false])('withdraws a probe and waits for drain (ready=%s)', async (ready) => {
  const control = new AbortController()
  const fake = guest()
  const pending = probe({}, control)
  await fake.connected
  if (ready) fake.send('ready')
  const reason = new Error('probe stopped')
  let settled = false
  pending.catch(() => {
    settled = true
  })
  control.abort(reason)
  expect(fake.commands).toEqual(ready ? ['stop\n'] : [])
  expect(fake.child.stdin.writableEnded).toBe(true)
  fake.send('error', { code: 'VERIFY_RUNTIME_PROBE_STOPPED' })
  await Promise.resolve()
  expect(settled).toBe(false)
  await fake.close(1)
  await expect(pending).rejects.toBe(reason)
})

it.runIf(hostPlatform === 'win32')(
  'waits for both aborted WSL mappers before rejecting a probe',
  async () => {
    const children = []
    const mapped = Promise.withResolvers()
    mocks.mapPath.mockImplementation((_program, _args, { signal }) => {
      const child = new EventEmitter()
      children.push(child)
      if (children.length === 2) mapped.resolve()
      const pending = new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      return Object.assign(pending, { child })
    })
    const control = new AbortController()
    const pending = probe({}, control)
    let settled = false
    pending.catch(() => {
      settled = true
    })
    await mapped.promise
    control.abort()
    children[0].emit('close', 1)
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    children[1].emit('close', 1)
    await expect(pending).rejects.toBe(control.signal.reason)
    expect(mocks.spawn).not.toHaveBeenCalled()
  },
)

it.each([
  [{ killed: true }, 'VERIFY_WSL_MAPPING_TIMEOUT'],
  [{ code: 1 }, 'VERIFY_WSL_MAPPING_EXIT'],
  [{ code: 'ENOENT' }, 'VERIFY_WSL_UNAVAILABLE'],
  [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }, 'VERIFY_WSL_MAPPING_OUTPUT'],
  ['relative', 'VERIFY_WSL_MAPPING_OUTPUT'],
  ['/ok\n/unexpected\n', 'VERIFY_WSL_MAPPING_OUTPUT'],
])('reports WSL mapper failure %j without exposing command data', async (result, code) => {
  mocks.mapPath.mockImplementationOnce(() => {
    const child = new EventEmitter()
    const pending =
      typeof result === 'string'
        ? Promise.resolve({ stdout: result })
        : Promise.reject(
            Object.assign(Error('private host path'), result, { stderr: 'private user profile' }),
          )
    queueMicrotask(() => child.emit('close', 1))
    return Object.assign(pending, { child })
  })
  const failure = await mapVerificationPaths(
    'wsl.exe',
    ['--distribution', 'Ubuntu', '--exec'],
    ['private file', 'binary'],
    new AbortController().signal,
  ).catch((e) => e)
  expect(failure).toMatchObject({ code, publicMessage: expect.any(String) })
  expect(failure.publicMessage).toBe(failure.message)
  expect(failure.message).not.toMatch(/private/)
  expect(mocks.mapPath).toHaveBeenCalledTimes(2)
  expect(mocks.spawn).not.toHaveBeenCalled()
})

it('rejects an altered pin or project binary before probing or mapping paths', async () => {
  await expect(probe({ expectedRuntimeSha256: '0'.repeat(64) })).rejects.toMatchObject({
    code: 'VERIFY_RUNTIME_CHANGED',
  })
  await expect(probe({ expectedRuntimeSha256: 'bad' })).rejects.toMatchObject({ code: 'VERIFY_PLAN_INVALID' })
  await expect(probe({ node: path.join(input.workspace, 'node') })).rejects.toMatchObject({
    code: 'VERIFY_RUNTIME_IN_WORKSPACE',
  })
  expect(mocks.mapPath).not.toHaveBeenCalled()
  expect(mocks.spawn).not.toHaveBeenCalled()
})

async function complete(options) {
  const fake = guest()
  const pending = verify(options)
  await fake.connected
  fake.started()
  fake.terminal()
  await fake.close()
  return pending
}

it('binds deterministic run identity to the operation, revision, runtime, archives and every plan field', async () => {
  const first = await complete()
  expect(first).toMatchObject({ verdict: 'passed', recipe: 'vitest:run-v1', operationId: input.operationId })
  expect(first.runId).toMatch(/^[0-9a-f]{64}$/)
  expect(JSON.parse(JSON.stringify(first))).toEqual(first)
  expect(first.runtimeProfile).toEqual(profile)
  expect(first).not.toHaveProperty('allowedLibc')
  expect(first.runId).toBe('3e7997e3cf022ef906d584a7dff5128a7fc7187b8ccf8b60a790d25aa9a4af7f')
  expect((await complete()).runId).toBe(first.runId)
  expect((await complete({ expectedRuntimeSha256: sha('selected runtime') })).runId).toBe(first.runId)
  for (const change of [
    { operationId: 'commit-log:5' },
    { revision: '1'.repeat(40) },
    { source: { ...input.source, sha256: 'd'.repeat(64) } },
    { dependencies: { ...input.dependencies, sha256: 'd'.repeat(64) } },
    { packageDir: '.' },
    { script: 'test:other' },
    { entry: 'node_modules/vitest/cli.mjs' },
    { vitestVersion: '4.0.0' },
    { config: undefined },
    { projects: ['shared', 'unit'] },
    { filters: [] },
    { timeoutMs: 180_000 },
    { allowedLibc: ['glibc'] },
  ]) {
    expect((await complete(change)).runId).not.toBe(first.runId)
  }
  mocks.read.mockImplementation(() => Readable.from([Buffer.from('another runtime')]))
  expect((await complete()).runId).not.toBe(first.runId)
})

it('snapshots libc constraints including an empty intersection and preserves unknown evidence', async () => {
  const fake = guest()
  const allowedLibc = []
  const pending = verify({ allowedLibc })
  allowedLibc.push('glibc')
  expect((await fake.connected).allowedLibc).toEqual([])
  fake.started(0, 'unknown')
  fake.terminal()
  await fake.close()
  expect(await pending).toMatchObject({
    verdict: 'passed',
    allowedLibc: [],
    runtimeProfile: { ...profile, libc: 'unknown' },
  })
  expect(mocks.spawn).toHaveBeenCalledTimes(1)
})

it.each(['VERIFY_RUNTIME_LIBC_MISMATCH', 'VERIFY_RUNTIME_PROBE_FAILED'])(
  'reports %s without a test launch, summary or test output',
  async (diagnostic) => {
    const fake = guest()
    const stage = vi.fn()
    const pending = verify({ allowedLibc: ['musl'] }, new AbortController(), stage)
    await fake.connected
    fake.send('ready')
    fake.send('error', { code: diagnostic })
    await fake.close(1)
    expect(await pending).toMatchObject({
      diagnostic,
      launched: false,
      summary: null,
      exitCode: null,
      streams: null,
      verdict: 'unconfirmed',
    })
    expect(await pending).not.toHaveProperty('runtimeProfile')
    expect(stage).not.toHaveBeenCalled()
  },
)

it.each([{}, { allowedLibc: ['musl', 'glibc'] }])(
  'rejects a libc refusal when no known libc is excluded (%j)',
  async (options) => {
    const fake = guest()
    const pending = verify(options)
    await fake.connected
    fake.send('ready')
    fake.send('error', { code: 'VERIFY_RUNTIME_LIBC_MISMATCH' })
    await fake.close(1)
    expect(await pending).toMatchObject({ diagnostic: 'VERIFY_PROTOCOL_INVALID', launched: false })
  },
)

it.each(['VERIFY_RUNTIME_LIBC_MISMATCH', 'VERIFY_RUNTIME_PROBE_FAILED'])(
  'rejects a late %s while preserving the observed launch and exit',
  async (code) => {
    const fake = guest()
    const pending = verify({ allowedLibc: ['glibc'] })
    await fake.connected
    fake.started(3)
    fake.send('error', { code })
    await fake.close(1)
    expect(await pending).toMatchObject({
      diagnostic: 'VERIFY_PROTOCOL_INVALID',
      launched: true,
      exitCode: 3,
      verdict: 'unconfirmed',
      summary: null,
      treeDrained: false,
    })
    expect(await pending).not.toHaveProperty('runtimeProfile')
  },
)

it.each([
  { runtimeProfile: undefined },
  { runtimeProfile: { ...profile, modules: '127' } },
  { runtimeProfile: { ...profile, version: '22.1.0' } },
  { runtimeProfile: { ...profile, arch: 'arm64' } },
  { runtimeProfile: { ...profile, libc: 'unknown' } },
  { allowedLibc: ['musl'] },
  { allowedLibc: undefined },
])('discards a changed runtime profile or libc constraint on a test receipt (%j)', async (change) => {
  const fake = guest()
  const pending = verify({ allowedLibc: ['glibc'] })
  await fake.connected
  fake.started()
  fake.terminal(change)
  await fake.close()
  expect(await pending).toMatchObject({ diagnostic: 'VERIFY_PROTOCOL_INVALID', summary: null })
  expect(await pending).not.toHaveProperty('runtimeProfile')
})

it('does not announce a test launch with contradictory libc evidence', async () => {
  const fake = guest()
  const stage = vi.fn()
  const pending = verify({ allowedLibc: [] }, new AbortController(), stage)
  await fake.connected
  fake.started()
  await fake.close()
  expect(await pending).toMatchObject({ diagnostic: 'VERIFY_PROTOCOL_INVALID', launched: false })
  expect(stage).not.toHaveBeenCalled()
})

it('accepts selected paths with more than 64 components', async () => {
  const paths = {
    packageDir: deepDirectory + 'package',
    config: deepDirectory + 'package/vitest.config.ts',
    entry: deepDirectory + 'package/node_modules/vitest/vitest.mjs',
    filters: [deepDirectory + 'tests/'],
  }
  expect(await complete(paths)).toMatchObject({ ...paths, verdict: 'passed' })
})

it('uses only the approved scoped launcher and keeps request paths out of the receipt and launcher arguments', async () => {
  const fake = guest()
  const pending = verify({ timeoutMs: 180_000, config: undefined })
  const request = await fake.connected
  const [program, args, options] = mocks.spawn.mock.calls[0]
  expect(args).toEqual(
    expect.arrayContaining([
      '--scope',
      '--property=MemoryMax=768M',
      '--property=MemorySwapMax=0',
      '--property=TasksMax=96',
      '--property=CPUQuota=150%',
      '--unit=ih-neo-verify-' + request.runId + '.scope',
    ]),
  )
  expect(args.some((arg) => arg.includes('RuntimeMaxSec'))).toBe(false)
  expect(options.detached).toBeUndefined()
  if (hostPlatform === 'win32') {
    expect(program).toMatch(/wsl\.exe$/i)
    expect(args).toContain('/mapped/vitest-guest.py')
    expect(mocks.mapPath.mock.calls.map(([, argv]) => path.basename(argv.at(-1))).sort()).toEqual([
      'deps.tar',
      'node',
      'source.tar',
      'vitest-guest.py',
    ])
    expect(request).toMatchObject({
      runtime: '/mapped/node',
      source: { file: '/mapped/source.tar' },
      dependencies: { file: '/mapped/deps.tar' },
    })
  } else {
    expect(program).toBe('/usr/bin/systemd-run')
    expect(request.runtime).toBe(input.node)
    expect(mocks.mapPath).not.toHaveBeenCalled()
  }
  expect(request).toMatchObject({ config: null, timeoutMs: 180_000 })
  expect(request).not.toHaveProperty('operationId')
  expect(args).not.toContain(request.source.file)
  expect(args).not.toContain(request.dependencies.file)
  expect(args).not.toContain(request.runtime)
  fake.child.stderr.write('native command diagnostics with private path ' + input.source.file)
  fake.started()
  fake.terminal()
  await fake.close()
  const result = await pending
  expect(result.verdict).toBe('passed')
  expect(JSON.stringify(result)).not.toContain('private path')
  expect(result).not.toHaveProperty('node')
})

it.each([
  ['recipe', 'node:test-v1'],
  ['revision', '0'.repeat(40)],
  ['runtimeSha256', '0'.repeat(64)],
  ['sourceSha256', '0'.repeat(64)],
  ['dependencySha256', '0'.repeat(64)],
  ['packageDir', '.'],
  ['script', 'test:other'],
  ['entry', 'node_modules/vitest/cli.mjs'],
  ['vitestVersion', '4.0.0'],
  ['config', null],
  ['projects', ['shared', 'unit']],
  ['filters', []],
  ['timeoutMs', 1],
])('rejects a terminal receipt with a different %s', async (key, value) => {
  const fake = guest()
  const pending = verify()
  await fake.connected
  fake.started()
  fake.terminal({ [key]: value })
  await fake.close()
  expect(await pending).toMatchObject({
    verdict: 'unconfirmed',
    launched: true,
    exitCode: 0,
    treeDrained: false,
    diagnostic: 'VERIFY_PROTOCOL_INVALID',
  })
})

it.each([
  ['discard when the launcher fails', 1, null],
  ['discard an unterminated trailing frame', 0, ' '],
  ['discard oversized supervisor protocol', 0, 'x'.repeat(128 * 1024)],
  ['discard protocol control after the terminal receipt', 0, '{}\n'],
])('%s', async (_name, nativeExit, extra) => {
  const fake = guest()
  const pending = verify()
  await fake.connected
  fake.started()
  fake.terminal()
  if (extra) fake.child.stdout.write(extra)
  await fake.close(nativeExit)
  expect(await pending).toMatchObject({
    verdict: 'unconfirmed',
    transportExit: { code: nativeExit },
    exitCode: 0,
    treeDrained: false,
  })
})

it('requires EOF on both launcher streams independently of receipt framing', async () => {
  const fake = guest()
  const pending = verify()
  await fake.connected
  fake.started()
  fake.terminal()
  const stdoutEof = once(fake.child.stdout, 'end')
  const stderrClose = once(fake.child.stderr, 'close')
  fake.child.stdout.end()
  fake.child.stderr.destroy()
  await Promise.all([stdoutEof, stderrClose])
  fake.child.emit('close', 0, null)
  expect(await pending).toMatchObject({
    verdict: 'unconfirmed',
    transportExit: { code: 0 },
    exitCode: 0,
    treeDrained: false,
  })
})

it.each([
  { treeDrained: false },
  { streams: { stdout: { ...stream, eof: false }, stderr: stream } },
  { streams: { stdout: stream, stderr: { ...stream, sha256: 'bad' } } },
])('withholds the profile on incomplete test drainage (%j)', async (change) => {
  const fake = guest()
  const pending = verify()
  await fake.connected
  fake.started(1)
  fake.terminal({ exitCode: 1, ...change })
  await fake.close()
  expect(await pending).toMatchObject({ launched: true, exitCode: 1, verdict: 'unconfirmed' })
  expect(await pending).not.toHaveProperty('runtimeProfile')
})

it('preserves exit and reason when a natural nonzero exit produced no usable framework report', async () => {
  const fake = guest()
  const pending = verify()
  await fake.connected
  fake.started(3)
  fake.terminal({ summary: null, reportStatus: 'missing', exitCode: 3 })
  await fake.close()
  expect(await pending).toMatchObject({
    verdict: 'failed',
    terminalReason: 'natural-exit',
    runtimeProfile: profile,
    launched: true,
    exitCode: 3,
    summary: null,
    treeDrained: true,
    reportStatus: 'missing',
  })
})

it('preserves framework failures with no location, a deep source path, or one-based coordinates', async () => {
  const fake = guest()
  const pending = verify()
  await fake.connected
  fake.started(1)
  const failures = [
    { name: 'no location', message: 'Could not load tests' },
    { name: 'deep test', message: 'Assertion failed', file: deepDirectory + 'example.test.ts' },
    { name: 'located test', message: 'Assertion failed', file: 'tests/example.test.ts', line: 1, column: 12 },
  ]
  fake.terminal({ exitCode: 1, failures })
  await fake.close()
  expect(await pending).toMatchObject({ verdict: 'failed', failures })
})

it.each([
  '/workspace/test.ts',
  'C:/work/test.ts',
  'test\\example.ts',
  'test/../example.ts',
  './test.ts',
  'test//example.ts',
  'test/',
  '.GIT/config',
  'test/Node_Modules/example.ts',
  'test/\u0000.ts',
  'test/' + 'é'.repeat(128) + '.ts',
  'test/' + ('é'.repeat(120) + '/').repeat(18) + 'example.ts',
])('omits invalid source locations while preserving framework failures (%s)', async (file) => {
  const fake = guest()
  const pending = verify()
  await fake.connected
  fake.started(1)
  const failure = { name: 'test', message: 'Assertion failed' }
  fake.terminal({ exitCode: 1, failures: [{ ...failure, file, line: 3, column: 4 }] })
  await fake.close()
  expect(await pending).toMatchObject({ verdict: 'failed', exitCode: 1, treeDrained: true })
  expect((await pending).failures).toEqual([failure])
})

it('omits invalid and unanchored coordinates while preserving a usable path and line', async () => {
  const fake = guest()
  const pending = verify()
  await fake.connected
  fake.started(1)
  const failure = { name: 'test', message: 'Assertion failed' }
  const located = { ...failure, file: 'test/example.ts' }
  fake.terminal({
    exitCode: 1,
    failures: [
      { ...failure, line: 1, column: 1 },
      { ...located, line: 0, column: 2 },
      { ...located, line: -1, column: 2 },
      { ...located, line: 1.5, column: 2 },
      { ...located, line: '3', column: 2 },
      { ...located, column: 2 },
      { ...located, line: 5, column: 2 ** 53 },
    ],
  })
  await fake.close()
  expect((await pending).failures).toEqual([
    failure,
    located,
    located,
    located,
    located,
    located,
    { ...located, line: 5 },
  ])
})

it('preserves bounded redacted head and tail previews for both streams', async () => {
  const fake = guest()
  const pending = verify()
  await fake.connected
  fake.started()
  const head = 'x'.repeat(2048) + '\n[redacted]'
  const tail = '[redacted]\n' + 'y'.repeat(2048)
  const outputPreview = [head, tail]
  const stderrPreview = head + '\n…\n' + tail
  fake.terminal({ outputPreview, stderrPreview })
  await fake.close()
  expect(await pending).toMatchObject({ verdict: 'passed', outputPreview, stderrPreview })
})

it('bounds malformed or oversized display data without discarding confirmed exit facts', async () => {
  const fake = guest()
  const pending = verify()
  await fake.connected
  fake.started(1)
  fake.terminal({
    exitCode: 1,
    outputPreview: ['good', 3, 'x'.repeat(8 * 1024)],
    stderrPreview: 'x'.repeat(8 * 1024 + 1),
  })
  await fake.close()
  expect(await pending).toMatchObject({
    verdict: 'failed',
    exitCode: 1,
    outputPreview: ['good'],
    stderrPreview: '',
  })
})

it('preserves a structured guest refusal and the observed test exit when drainage is unconfirmed', async () => {
  const fake = guest()
  const pending = verify()
  await fake.connected
  fake.started(1)
  fake.send('error', { code: 'VERIFY_TREE_NOT_QUIESCENT' })
  await fake.close(1)
  expect(await pending).toMatchObject({
    verdict: 'unconfirmed',
    exitCode: 1,
    transportExit: { code: 1 },
    diagnostic: 'VERIFY_TREE_NOT_QUIESCENT',
  })
})

it('uses native exit, complete streams and consistent Vitest counts to judge the run', () => {
  expect(judgeVitestRun(done, false)).toBe('passed')
  expect(judgeVitestRun({ ...done, summary: null }, false)).toBe('unconfirmed')
  expect(judgeVitestRun({ ...done, reportStatus: 'invalid' }, false)).toBe('unconfirmed')
  expect(judgeVitestRun({ ...done, summary: { ...summary, version: '4.0.0' } }, false)).toBe('unconfirmed')
  expect(
    judgeVitestRun(
      { ...done, summary: { ...summary, registered: { ...summary.registered, files: 0 } } },
      false,
    ),
  ).toBe('unconfirmed')
  expect(judgeVitestRun({ ...done, treeDrained: false }, false)).toBe('unconfirmed')
  expect(
    judgeVitestRun({ ...done, streams: { stdout: stream, stderr: { ...stream, eof: false } } }, false),
  ).toBe('unconfirmed')
  expect(judgeVitestRun({ ...done, reason: 'timeout', exitCode: -9 }, false)).toBe('incomplete')
  expect(judgeVitestRun({ ...done, reason: 'output-limit', exitCode: -9 }, false)).toBe('incomplete')
  expect(judgeVitestRun({ ...done, exitCode: 1 }, false)).toBe('failed')
  const reports = [
    ['no-tests', { tests: 0, passed: 0 }],
    ['no-tests', { passed: 0, skipped: 1 }],
    ['no-tests', { passed: 0, todo: 1 }],
    ['failed', { passed: 0, failed: 1 }],
    ['failed', { passed: 0, cancelled: 1 }],
    ['unconfirmed', { tests: 4 }],
  ]
  for (const [verdict, overrides] of reports) {
    const counts = { ...summary.counts, ...overrides }
    const tests = counts.passed + counts.failed
    const registered = { files: Number(tests > 0), tests, passed: counts.passed }
    expect(judgeVitestRun({ ...done, summary: { ...summary, counts, registered } }, false)).toBe(verdict)
  }
})

it.each(['launched', 'output', 'draining'])(
  'withdraws admission at %s and waits for complete guest shutdown',
  async (stage) => {
    const fake = guest()
    const control = new AbortController()
    const observed = []
    const pending = verify({}, control, (event, runId) => {
      observed.push({ stage: event, runId })
      if (event === stage) control.abort()
      throw Error('observer error')
    })
    const { runId } = await fake.connected
    fake.started()
    expect(fake.commands).toEqual(['stop\n'])
    expect(observed).toEqual(['launched', 'output', 'draining'].map((stage) => ({ stage, runId })))
    fake.terminal()
    let settled = false
    pending.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    await fake.close()
    expect(await pending).toMatchObject({
      verdict: 'stopped',
      stopRequested: true,
      exitCode: 0,
      treeDrained: true,
    })
  },
)

it('signals early withdrawal through EOF before the ready handshake', async () => {
  const fake = guest()
  const control = new AbortController()
  const pending = verify({}, control)
  await fake.connected
  control.abort()
  expect(fake.child.stdin.writableEnded).toBe(true)
  expect(fake.commands).toEqual([])
  fake.send('ready')
  fake.terminal({ reason: 'stopped-before-start', exitCode: null, streams: null, summary: null })
  await fake.close()
  expect(await pending).toMatchObject({
    verdict: 'stopped',
    launched: false,
    stopRequested: true,
    exitCode: null,
  })
})

it('accepts a timeout receipt during preparation with no test process to observe', async () => {
  const fake = guest()
  const pending = verify({ timeoutMs: 1 })
  await fake.connected
  fake.send('ready')
  fake.terminal({
    reason: 'timeout',
    exitCode: null,
    summary: null,
    reportStatus: 'not-collected',
    streams: { stdout: { ...stream, eof: false }, stderr: { ...stream, eof: false } },
  })
  await fake.close()
  expect(await pending).toMatchObject({
    verdict: 'incomplete',
    terminalReason: 'timeout',
    launched: false,
    exitCode: null,
    treeDrained: true,
  })
})

it('preserves a pre-launch abort and does not start a scoped guest', async () => {
  const control = new AbortController()
  const reason = new Error('owner aborted')
  control.abort(reason)
  await expect(verify({}, control)).rejects.toBe(reason)
  expect(mocks.spawn).not.toHaveBeenCalled()
})

it.each([
  [{ operationId: '' }, 'VERIFY_PLAN_INVALID'],
  [{ revision: 'main' }, 'VERIFY_PLAN_INVALID'],
  [{ packageDir: '../project' }, 'VERIFY_PLAN_INVALID'],
  [{ entry: 'node_modules/../bin' }, 'VERIFY_PLAN_INVALID'],
  [{ config: 'C:/private/config.ts' }, 'VERIFY_PLAN_INVALID'],
  [{ filters: ['--watch'] }, 'VERIFY_PLAN_INVALID'],
  [{ filters: ['../tests'] }, 'VERIFY_PLAN_INVALID'],
  [{ projects: ['--watch'] }, 'VERIFY_PLAN_INVALID'],
  [{ timeoutMs: 0 }, 'VERIFY_PLAN_INVALID'],
  [{ source: { ...input.source, bytes: 0 } }, 'VERIFY_PLAN_INVALID'],
  [{ node: 'node' }, 'VERIFY_RUNTIME_REQUIRED'],
  [{ workspace: 'project' }, 'VERIFY_WORKSPACE_INVALID'],
  [{ node: path.join(input.workspace, 'node') }, 'VERIFY_RUNTIME_IN_WORKSPACE'],
  [{ dependencies: { ...input.dependencies, bytes: 2048 } }, 'VERIFY_ARCHIVE_UNAVAILABLE'],
  [{ expectedRuntimeSha256: 'bad' }, 'VERIFY_PLAN_INVALID'],
  [{ allowedLibc: ['unknown'] }, 'VERIFY_PLAN_INVALID'],
  [{ allowedLibc: 'glibc' }, 'VERIFY_PLAN_INVALID'],
])('rejects invalid inputs before guest launch (%j)', async (change, code) => {
  await expect(verify(change)).rejects.toMatchObject({ code })
  expect(mocks.spawn).not.toHaveBeenCalled()
})

it('rejects an independently pinned runtime mismatch before mapping paths or launching the guest', async () => {
  await expect(verify({ expectedRuntimeSha256: '0'.repeat(64) })).rejects.toMatchObject({
    name: 'Error',
    code: 'VERIFY_RUNTIME_CHANGED',
    publicMessage: 'The selected Linux Node executable no longer matches its pinned SHA-256.',
  })
  expect(mocks.mapPath).not.toHaveBeenCalled()
  expect(mocks.spawn).not.toHaveBeenCalled()
})

it('rejects unsupported native hosts', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  await expect(verify()).rejects.toMatchObject({ code: 'VERIFY_PLATFORM_UNAVAILABLE' })
  expect(mocks.spawn).not.toHaveBeenCalled()
})

it.runIf(hostPlatform === 'win32')('rejects an invalid WSL name before invoking WSL', async () => {
  await expect(verify({ distribution: '--exec' })).rejects.toMatchObject({
    code: 'VERIFY_DISTRIBUTION_INVALID',
  })
  expect(mocks.mapPath).not.toHaveBeenCalled()
  expect(mocks.spawn).not.toHaveBeenCalled()
})

const scriptPlan = {
  operationId: input.operationId,
  revision: input.revision,
  entry: 'scripts/check-pinned-deps.mjs',
  node: input.node,
  workspace: input.workspace,
  source: input.source,
  expectedRuntimeSha256: profile.runtimeSha256,
}
function evidence(data) {
  const raw = Buffer.from(data)
  const prefix = raw.subarray(0, NODE_SCRIPT_LIMITS.streamBytes)
  return {
    eof: true,
    bytes: raw.length,
    sha256: sha(raw),
    retainedBytes: prefix.length,
    retainedSha256: sha(prefix),
    truncated: prefix.length !== raw.length,
  }
}
const emptyStream = evidence('')

async function scriptGuest(change = {}, control = new AbortController(), onEvent) {
  const fake = guest()
  const pending = runNodeScript({ ...scriptPlan, ...change }, control.signal, onEvent)
  const request = await fake.connected
  const { runtime, source, ...identity } = request
  let seq = 0
  return {
    ...fake,
    request,
    pending,
    launch() {
      fake.send('ready')
      fake.send('launched', { runtimeProfile: profile })
    },
    output(stream, bytes) {
      if (!seq) fake.send('output')
      fake.send('chunk', { stream, seq: ++seq, data: bytes.toString('base64') })
    },
    receipt(exitCode, facts = {}) {
      if (exitCode !== null) fake.send('exited', { exitCode })
      fake.send('receipt', {
        ...identity,
        sourceSha256: source.sha256,
        runtimeProfile: exitCode === null ? undefined : profile,
        exitCode,
        elapsedMs: 9,
        treeDrained: true,
        reason: 'natural-exit',
        streams: exitCode === null ? null : { stdout: emptyStream, stderr: emptyStream },
        ...facts,
      })
    },
  }
}

it('runs a pinned Node entry with one source image, bound limits and byte-exact ordered output', async () => {
  const events = []
  const fake = await scriptGuest({}, undefined, (event) => events.push(event))
  const { runId, limits } = fake.request
  expect(Object.isFrozen(NODE_SCRIPT_LIMITS)).toBe(true)
  expect(NODE_SCRIPT_LIMITS.defaultTimeoutMs).toBeNull()
  expect(limits).toEqual(NODE_SCRIPT_LIMITS)
  expect(limits).toMatchObject({
    workspace: 'read-only',
    network: 'isolated',
    stdin: 'closed',
    streamBytes: 1024 ** 2,
  })
  expect(fake.request).toEqual({
    runId,
    limits,
    recipe: 'node:script-v1',
    revision: scriptPlan.revision,
    entry: scriptPlan.entry,
    timeoutMs: null,
    sourceBytes: input.source.bytes,
    runtimeSha256: profile.runtimeSha256,
    runtime: hostPlatform === 'win32' ? '/mapped/node' : input.node,
    source: { ...input.source, file: hostPlatform === 'win32' ? '/mapped/source.tar' : input.source.file },
  })
  expect(mocks.realpath.mock.calls.map(([file]) => file)).toEqual([
    input.workspace,
    input.node,
    input.source.file,
  ])
  expect(mocks.spawn).toHaveBeenCalledTimes(1)
  const [, argv, options] = mocks.spawn.mock.calls[0]
  expect(options.shell).toBeFalsy()
  expect(argv).toContain('--unit=ih-neo-verify-' + runId + '.scope')
  expect(argv.some((arg) => arg.includes('RuntimeMaxSec'))).toBe(false)
  expect(argv).toEqual(
    expect.arrayContaining([
      '--property=MemoryMax=768M',
      '--property=MemorySwapMax=0',
      '--property=TasksMax=96',
      '--property=CPUQuota=150%',
    ]),
  )
  expect(argv).not.toContain(scriptPlan.entry)
  const out = Buffer.from('{"kind":"receipt","exitCode":0}\n\x1b[2J')
  const err = Buffer.from([0, 255, 10])
  const tail = Buffer.from('end')
  fake.launch()
  fake.output('stdout', out)
  fake.output('stderr', err)
  fake.output('stdout', tail)
  const streams = { stdout: evidence(Buffer.concat([out, tail])), stderr: evidence(err) }
  fake.receipt(1, { streams })
  await fake.close()
  const result = await fake.pending
  expect(events.map((e) => e.stage ?? e.stream)).toEqual([
    'launched',
    'output',
    'stdout',
    'stderr',
    'stdout',
    'draining',
  ])
  expect(events.every((e) => e.runId === runId)).toBe(true)
  const chunks = events.filter((e) => e.kind === 'output')
  expect(chunks.map((e) => e.seq)).toEqual([1, 2, 3])
  expect(chunks.map((e) => Buffer.from(e.bytes))).toEqual([out, err, tail])
  expect(result).toMatchObject({
    runId,
    limits,
    recipe: 'node:script-v1',
    revision: input.revision,
    entry: scriptPlan.entry,
    sourceSha256: input.source.sha256,
    runtimeProfile: profile,
    streams,
    verdict: 'failed',
    terminalReason: 'natural-exit',
    launched: true,
    treeDrained: true,
    exitCode: 1,
  })
  expect(JSON.stringify(result)).not.toContain(input.workspace)
  expect(result).not.toHaveProperty('summary')
  expect(result).not.toHaveProperty('outputPreview')
})

it('passes a quiet Node script and binds the script, operation, source and deadline to runId', async () => {
  async function completeScript(options) {
    const fake = await scriptGuest(options)
    expect(fake.request.timeoutMs).toBe(options?.timeoutMs ?? null)
    fake.launch()
    fake.receipt(0, { elapsedMs: options?.timeoutMs === undefined ? 120_000 : 9 })
    await fake.close()
    const result = await fake.pending
    expect(result.verdict).toBe('passed')
    expect(result.timeoutMs).toBe(options?.timeoutMs ?? null)
    return result.runId
  }
  const id = await completeScript()
  expect(await completeScript({ timeoutMs: undefined })).toBe(id)
  for (const option of [
    { timeoutMs: 60_000 },
    { timeoutMs: Number.MAX_SAFE_INTEGER },
    { timeoutMs: 1234 },
    { entry: 'other.mjs' },
    { revision: '1'.repeat(40) },
    { operationId: 'op-2' },
    { source: { ...input.source, sha256: '3'.repeat(64) } },
  ])
    expect(await completeScript(option)).not.toBe(id)
})

it.each([
  { expectedRuntimeSha256: undefined },
  { expectedRuntimeSha256: 'bad' },
  { entry: 'test.js' },
  { entry: '../test.mjs' },
  { entry: '/test.mjs' },
  { entry: '--eval.mjs' },
  { entry: '.git/test.mjs' },
  { entry: 'node_modules/pkg/test.mjs' },
  { entry: 'a\\test.mjs' },
  { revision: 'HEAD' },
  { operationId: '' },
  { timeoutMs: 0 },
  { timeoutMs: null },
  { source: { ...input.source, bytes: 1025 } },
  { source: { ...input.source, sha256: 'bad' } },
  { env: {} },
  { argv: ['--require'] },
  { shell: true },
  { dependencies: input.dependencies },
  { limits: { network: 'host' } },
])('rejects invalid or expanded Node script plans before binding %j', async (change) => {
  await expect(
    runNodeScript({ ...scriptPlan, ...change }, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'VERIFY_PLAN_INVALID' })
  expect(mocks.realpath).not.toHaveBeenCalled()
  expect(mocks.spawn).not.toHaveBeenCalled()
})

it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, true, '60000'])(
  'rejects invalid Node script timeout %s before binding',
  async (timeoutMs) => {
    await expect(
      runNodeScript({ ...scriptPlan, timeoutMs }, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'VERIFY_PLAN_INVALID' })
    expect(mocks.realpath).not.toHaveBeenCalled()
    expect(mocks.spawn).not.toHaveBeenCalled()
  },
)

it('checks the Node script pin before invoking a launcher or WSL', async () => {
  const changed = { ...scriptPlan, expectedRuntimeSha256: '0'.repeat(64) }
  await expect(runNodeScript(changed, new AbortController().signal)).rejects.toMatchObject({
    code: 'VERIFY_RUNTIME_CHANGED',
  })
  expect(mocks.mapPath).not.toHaveBeenCalled()
  expect(mocks.spawn).not.toHaveBeenCalled()
})

it.each([
  { limits: { ...NODE_SCRIPT_LIMITS, tasks: 999 } },
  { limits: undefined },
  { entry: 'another.mjs' },
  { sourceSha256: '1'.repeat(64) },
  { sourceBytes: 4096 },
  { timeoutMs: 2 },
  { runtimeProfile: { ...profile, arch: 'arm64' } },
  { treeDrained: false },
  { streams: { stdout: { ...emptyStream, eof: false }, stderr: emptyStream } },
  { streams: { stdout: { ...emptyStream, bytes: 1 }, stderr: emptyStream } },
  { streams: { stdout: { ...emptyStream, sha256: sha('changed') }, stderr: emptyStream } },
  { streams: { stdout: { ...emptyStream, retainedBytes: 1 }, stderr: emptyStream } },
  { streams: { stdout: { ...emptyStream, retainedSha256: undefined }, stderr: emptyStream } },
  { streams: { stdout: emptyStream, stderr: { ...emptyStream, truncated: true } } },
])('never passes a Node script with altered terminal evidence %j', async (facts) => {
  const fake = await scriptGuest()
  fake.launch()
  fake.receipt(0, facts)
  await fake.close()
  expect(await fake.pending).toMatchObject({
    diagnostic: 'VERIFY_PROTOCOL_INVALID',
    launched: true,
    exitCode: 0,
    verdict: 'unconfirmed',
    streams: null,
  })
})

it.each([{ seq: 2 }, { stream: 'owner' }, { data: 'AA' }, { data: '' }])(
  'rejects malformed, out-of-order or misdirected Node script data %j',
  async (facts) => {
    const events = []
    const fake = await scriptGuest({}, undefined, (event) => events.push(event))
    fake.launch()
    fake.send('output')
    fake.send('chunk', { stream: 'stdout', seq: 1, data: 'AA==', ...facts })
    fake.receipt(0)
    await fake.close()
    expect(events.filter((e) => e.kind === 'output')).toEqual([])
    expect(await fake.pending).toMatchObject({
      verdict: 'unconfirmed',
      diagnostic: 'VERIFY_PROTOCOL_INVALID',
    })
  },
)

it('accepts 64 KiB of alternating one-byte output even when JSON framing exceeds 8 MiB', async () => {
  let received = 0
  let mismatches = 0
  const fake = await scriptGuest({}, undefined, (event) => {
    if (event.kind !== 'output') return
    const stdout = ++received % 2 === 1
    if (
      event.seq !== received ||
      event.stream !== (stdout ? 'stdout' : 'stderr') ||
      event.bytes.length !== 1 ||
      event.bytes[0] !== (stdout ? 65 : 66)
    )
      mismatches++
  })
  fake.launch()
  fake.send('output')
  let wireBytes = 0
  let frames = ''
  for (let seq = 1; seq <= 65536; seq++) {
    const stdout = seq % 2 === 1
    frames +=
      JSON.stringify({
        kind: 'chunk',
        runId: fake.request.runId,
        stream: stdout ? 'stdout' : 'stderr',
        seq,
        data: stdout ? 'QQ==' : 'Qg==',
      }) + '\n'
    if (seq % 256 === 0) {
      wireBytes += Buffer.byteLength(frames)
      fake.child.stdout.write(frames)
      frames = ''
    }
  }
  const streams = { stdout: evidence(Buffer.alloc(32768, 65)), stderr: evidence(Buffer.alloc(32768, 66)) }
  fake.receipt(0, { streams })
  await fake.close()
  expect(wireBytes).toBeGreaterThan(8 * 1024 ** 2)
  expect(received).toBe(65536)
  expect(mismatches).toBe(0)
  expect(await fake.pending).toMatchObject({ verdict: 'passed', streams, treeDrained: true })
})

it('charges extra wire padding against the script protocol budget even on valid chunks', async () => {
  let delivered = 0
  const fake = await scriptGuest({}, undefined, (event) => {
    if (event.kind === 'output') delivered++
  })
  fake.launch()
  fake.send('output')
  const spaces = ' '.repeat(65536)
  for (let seq = 1; seq <= 128; seq++) {
    const chunk = { kind: 'chunk', runId: fake.request.runId, stream: 'stdout', seq, data: 'QQ==' }
    fake.child.stdout.write(JSON.stringify(chunk) + spaces + '\n')
  }
  expect(delivered).toBe(127)
  expect(fake.child.stdin.writableEnded).toBe(true)
  await fake.close()
  expect(await fake.pending).toMatchObject({ verdict: 'unconfirmed', diagnostic: 'VERIFY_PROTOCOL_INVALID' })
})

it('accepts exactly the per-stream Node script limit with both complete digests', async () => {
  const fake = await scriptGuest()
  fake.launch()
  const block = Buffer.alloc(65536, 1)
  for (let sent = 0; sent < NODE_SCRIPT_LIMITS.streamBytes; sent += block.length) {
    fake.output('stdout', block)
    fake.output('stderr', block)
  }
  const stream = evidence(Buffer.alloc(NODE_SCRIPT_LIMITS.streamBytes, 1))
  const streams = { stdout: stream, stderr: stream }
  fake.receipt(0, { streams })
  await fake.close()
  expect(await fake.pending).toMatchObject({ verdict: 'passed', terminalReason: 'natural-exit', streams })
})

function sendPrefix(fake, stream, byte) {
  const block = Buffer.alloc(65536, byte)
  for (let offset = 0; offset < NODE_SCRIPT_LIMITS.streamBytes; offset += block.length)
    fake.output(stream, block)
}

it.each([
  [0, 'passed'],
  [7, 'failed'],
])('judges a script with two truncated streams by natural exit %i', async (exitCode, verdict) => {
  const observed = { stdout: createHash('sha256'), stderr: createHash('sha256') }
  const counts = { stdout: 0, stderr: 0 }
  const fake = await scriptGuest({}, undefined, (event) => {
    if (event.kind !== 'output') return
    observed[event.stream].update(event.bytes)
    counts[event.stream] += event.bytes.byteLength
  })
  fake.launch()
  sendPrefix(fake, 'stdout', 65)
  sendPrefix(fake, 'stderr', 66)
  const streams = {
    stdout: evidence(Buffer.alloc(NODE_SCRIPT_LIMITS.streamBytes + 1234, 65)),
    stderr: evidence(Buffer.alloc(NODE_SCRIPT_LIMITS.streamBytes + 1, 66)),
  }
  fake.receipt(exitCode, { streams })
  await fake.close()
  expect(fake.commands).toEqual([])
  const result = await fake.pending
  expect(result).toMatchObject({
    verdict,
    exitCode,
    terminalReason: 'natural-exit',
    stopRequested: false,
    treeDrained: true,
    streams,
  })
  for (const name of ['stdout', 'stderr']) {
    const stream = result.streams[name]
    expect(counts[name]).toBe(1024 ** 2)
    expect(stream.retainedBytes).toBe(counts[name])
    expect(stream.retainedSha256).toBe(observed[name].digest('hex'))
    expect(stream.retainedSha256).not.toBe(stream.sha256)
    expect(stream.truncated).toBe(true)
  }
})

it.each([
  { retainedBytes: NODE_SCRIPT_LIMITS.streamBytes - 1 },
  { retainedSha256: sha('different prefix') },
  { truncated: false },
  { eof: false },
  { sha256: 'invalid' },
])('rejects altered evidence for a truncated script stream %j', async (change) => {
  const fake = await scriptGuest()
  fake.launch()
  sendPrefix(fake, 'stderr', 11)
  const stderr = evidence(Buffer.alloc(NODE_SCRIPT_LIMITS.streamBytes + 1, 11))
  fake.receipt(0, { streams: { stdout: emptyStream, stderr: { ...stderr, ...change } } })
  await fake.close()
  expect(await fake.pending).toMatchObject({
    verdict: 'unconfirmed',
    diagnostic: 'VERIFY_PROTOCOL_INVALID',
    streams: null,
  })
})

it.each([
  ['stopped', 'stopped'],
  ['timeout', 'incomplete'],
  ['unconfirmed', 'unconfirmed'],
])('preserves %s after reaching the script prefix limit', async (reason, verdict) => {
  const controller = new AbortController()
  const fake = await scriptGuest(reason === 'timeout' ? { timeoutMs: 500 } : {}, controller)
  fake.launch()
  sendPrefix(fake, 'stdout', 7)
  expect(fake.child.stdin.writableEnded).toBe(false)
  if (reason === 'stopped') controller.abort()
  expect(fake.commands).toEqual(reason === 'stopped' ? ['stop\n'] : [])
  const streams = {
    stdout: evidence(Buffer.alloc(NODE_SCRIPT_LIMITS.streamBytes + 1, 7)),
    stderr: emptyStream,
  }
  fake.receipt(reason === 'unconfirmed' ? 0 : -9, { streams, reason })
  await fake.close()
  expect(await fake.pending).toMatchObject({ verdict, terminalReason: reason, streams, treeDrained: true })
})

it('never promotes an explicit output-limit interruption to a natural exit', async () => {
  const counts = { stdout: 0, stderr: 0 }
  const fake = await scriptGuest({}, undefined, (event) => {
    if (event.kind === 'output') counts[event.stream] += event.bytes.byteLength
  })
  const block = Buffer.alloc(65536, 7)
  fake.launch()
  for (let i = 0; i < NODE_SCRIPT_LIMITS.streamBytes; i += block.length) {
    fake.output('stdout', block)
    fake.output('stderr', block)
  }
  const streams = {
    stdout: evidence(Buffer.alloc(NODE_SCRIPT_LIMITS.streamBytes + 1, 7)),
    stderr: evidence(Buffer.alloc(NODE_SCRIPT_LIMITS.streamBytes, 7)),
  }
  fake.receipt(-9, { streams, reason: 'output-limit' })
  await fake.close()
  expect(counts).toEqual({ stdout: 1024 ** 2, stderr: 1024 ** 2 })
  expect(await fake.pending).toMatchObject({ verdict: 'incomplete', terminalReason: 'output-limit', streams })
})

it.each(['before', 'launched', 'bytes', 'draining'])(
  'withdraws Node script ownership at %s and waits for close',
  async (when) => {
    const control = new AbortController()
    const fake = await scriptGuest({}, control, (event) => {
      if (when === (event.stage ?? 'bytes')) control.abort()
      throw Error('observer')
    })
    if (when === 'before') {
      control.abort()
      expect(fake.child.stdin.writableEnded).toBe(true)
      expect(fake.commands).toEqual([])
      fake.send('ready')
      fake.receipt(null, { reason: 'stopped-before-start' })
    } else {
      fake.launch()
      fake.output('stdout', Buffer.from('hi'))
      fake.receipt(0, { streams: { stdout: evidence('hi'), stderr: emptyStream } })
      expect(fake.commands).toEqual(['stop\n'])
    }
    let settled = false
    fake.pending.then(() => {
      settled = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    await fake.close()
    expect(await fake.pending).toMatchObject({
      verdict: 'stopped',
      treeDrained: true,
      stopRequested: true,
      launched: when !== 'before',
    })
  },
)

it('closes the owner pipe on transport failure even without a script deadline', async () => {
  const fake = await scriptGuest()
  fake.launch()
  expect(fake.child.stdin.writableEnded).toBe(false)
  fake.child.emit('error', new Error('lost supervisor'))
  expect(fake.child.stdin.writableEnded).toBe(true)
  fake.receipt(0)
  await fake.close()
  expect(await fake.pending).toMatchObject({
    timeoutMs: null,
    verdict: 'unconfirmed',
    treeDrained: false,
    diagnostic: 'VERIFY_RECEIPT_MISSING',
  })
})

it('rejects a spurious timeout when no script deadline was requested', async () => {
  const fake = await scriptGuest()
  fake.launch()
  fake.receipt(-9, { reason: 'timeout' })
  await fake.close()
  expect(await fake.pending).toMatchObject({
    timeoutMs: null,
    verdict: 'unconfirmed',
    diagnostic: 'VERIFY_PROTOCOL_INVALID',
  })
})

it('distinguishes entry refusal, preparation timeout and an interrupted script supervisor', async () => {
  const refused = await scriptGuest()
  refused.send('ready')
  refused.send('error', { code: 'VERIFY_SCRIPT_ENTRY_INVALID' })
  await refused.close(1)
  expect(await refused.pending).toMatchObject({
    launched: false,
    exitCode: null,
    verdict: 'unconfirmed',
    diagnostic: 'VERIFY_SCRIPT_ENTRY_INVALID',
  })
  const timeout = await scriptGuest({ timeoutMs: 1 })
  timeout.send('ready')
  timeout.receipt(null, { reason: 'timeout' })
  await timeout.close()
  expect(await timeout.pending).toMatchObject({
    verdict: 'incomplete',
    launched: false,
    exitCode: null,
    streams: null,
    timeoutMs: 1,
  })
  const interrupted = await scriptGuest()
  interrupted.launch()
  interrupted.receipt(0)
  await interrupted.close(null, 'SIGTERM')
  expect(await interrupted.pending).toMatchObject({
    verdict: 'unconfirmed',
    launched: true,
    exitCode: 0,
    treeDrained: false,
    diagnostic: 'VERIFY_RECEIPT_MISSING',
  })
  expect(await interrupted.pending).not.toHaveProperty('runtimeProfile')
})
