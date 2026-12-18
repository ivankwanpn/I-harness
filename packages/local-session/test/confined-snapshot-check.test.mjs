import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONFINED_SNAPSHOT_CHECK_KIND,
  CONFINED_SNAPSHOT_CHECK_POLICY,
  runConfinedSnapshotCheck,
} from '@ih-neo/local-session'

const repoRoot = path.resolve(import.meta.dirname, '../../..')
const fixtureRoot = path.join(repoRoot, '.tmp')
const trustedNode = process.env.IH_NEO_TRUSTED_LINUX_NODE
const pinnedRuntimeSha256 = 'a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01'
const distribution = process.platform === 'win32' ? process.env.IH_NEO_TRUSTED_LINUX_DISTRO : undefined
const realEnvironment = Boolean(trustedNode) && (process.platform !== 'win32' || Boolean(distribution))
const revision = 'd'.repeat(40)
const scratch = []

afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

function blobOid(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

/** A host-captured immutable TestSource, equivalent to Git Workspace contentSource(revision). */
function capturedSource(files, sourceRevision = revision) {
  const entries = new Map(
    Object.entries(files).map(([name, text]) => {
      const bytes = Buffer.from(text, 'utf8')
      return [name, { bytes, oid: blobOid(bytes) }]
    }),
  )
  return {
    revision: sourceRevision,
    files: new Set(entries.keys()),
    unsupported: new Set(),
    metadata: (name) => {
      const entry = entries.get(name)
      return entry && { oid: entry.oid, size: entry.bytes.length, mode: '100644' }
    },
    async visit(paths, sink, signal) {
      for (const name of paths) {
        signal.throwIfAborted()
        const entry = entries.get(name)
        if (!entry) throw Error('Missing fixture blob: ' + name)
        sink.begin(name, entry.oid, entry.bytes.length)
        sink.data(entry.bytes)
        sink.end()
      }
    },
  }
}

async function fixture() {
  await mkdir(fixtureRoot, { recursive: true })
  const root = await mkdtemp(path.join(fixtureRoot, 'r1-confined-snapshot-'))
  scratch.push(root)
  const workspace = path.join(root, 'host-workspace')
  const archiveDirectory = path.join(root, 'archives')
  await mkdir(workspace)
  await mkdir(archiveDirectory)
  return { root, workspace, archiveDirectory }
}

function toGuestPath(hostPath) {
  if (process.platform !== 'win32') return hostPath
  const result = spawnSync(
    path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'wsl.exe'),
    ['--distribution', distribution, '--exec', '/usr/bin/wslpath', '-a', hostPath],
    { encoding: 'utf8', windowsHide: true, timeout: 12000 },
  )
  if (result.status !== 0 || !result.stdout.trim()) throw Error('Explicit distribution wslpath failed.')
  return result.stdout.trim()
}

function realCheck(options) {
  if (!realEnvironment) return { ...options, distribution: undefined }
  return {
    ...options,
    workspace: options.workspace,
    node: trustedNode,
    expectedRuntimeSha256: pinnedRuntimeSha256,
    distribution,
  }
}

const ownMarker = 'R1_OWN_MARKER_' + randomBytes(8).toString('hex')
const tmpName = 'r1-private-' + randomBytes(6).toString('hex') + '.txt'
const allowedScript = [
  "import { readFileSync, writeFileSync } from 'node:fs'",
  "const own = readFileSync('fixtures/own.txt', 'utf8').trim()",
  "console.log('OWN:' + own)",
  'let blocked = 0',
  "for (const [file, data] of [['/workspace/forbidden-write.txt', 'x'], ['/workspace/fixtures/own.txt', 'changed']]) {",
  '  try { writeFileSync(file, data) } catch (error) { if (error.code === "EROFS" || error.code === "EACCES" || error.code === "EPERM") blocked++ }',
  '}',
  "console.log('WORKSPACE_WRITES_BLOCKED:' + blocked)",
  `writeFileSync('/tmp/${tmpName}', 'private-tmp-ok')`,
  `console.log('TMP:' + readFileSync('/tmp/${tmpName}', 'utf8'))`,
  `if (own !== ${JSON.stringify(ownMarker)}) process.exit(3)`,
  'if (blocked !== 2) process.exit(4)',
  '',
].join('\n')

const secretMarker = 'R1_DUMMY_HOST_SECRET_' + randomBytes(8).toString('hex')

const networkProbe = [
  "import net from 'node:net'",
  'const result = await new Promise((resolve) => {',
  "  const socket = net.connect({ host: '192.0.2.1', port: 81 })",
  "  const timer = setTimeout(() => { socket.destroy(); resolve('timeout') }, 1500)",
  "  socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve('connected') })",
  "  socket.once('error', (error) => { clearTimeout(timer); resolve(error.code || 'error') })",
  '})',
  "if (result === 'connected') { console.log('NETWORK_REACHED'); process.exit(10) }",
  "console.log('NETWORK_BLOCKED:' + result)",
  '',
].join('\n')

const maliciousScript = (paths) =>
  [
    "import { readFileSync } from 'node:fs'",
    `const secret = ${JSON.stringify(secretMarker)}`,
    'let leaked = false',
    `for (const candidate of ${JSON.stringify(paths)}) {`,
    "  try { if (readFileSync(candidate, 'utf8').includes(secret)) leaked = true } catch {}",
    '}',
    "if (leaked) { console.log('HOST_SECRET_LEAKED'); process.exit(9) }",
    "console.log('HOST_SECRET_BLOCKED')",
    "if (process.env.IH_NEO_TEST_HOST_SECRET !== undefined) { console.log('ENV_LEAKED'); process.exit(11) }",
    "console.log('ENV_BLOCKED')",
    networkProbe,
    '',
  ].join('\n')

const hangScript = "console.log('HANG_STARTED'); setInterval(() => {}, 1000)\n"
const cancelScript = "console.log('CANCEL_READY'); setInterval(() => {}, 1000)\n"

describe('confined snapshot check adapter (policy and pre-launch truthfulness)', () => {
  it('keeps a distinct explicit read-only snapshot policy and refuses without launching on pre-abort', async () => {
    const { workspace, archiveDirectory } = await fixture()
    expect(CONFINED_SNAPSHOT_CHECK_KIND).toBe('confined-snapshot-check-receipt')
    expect(CONFINED_SNAPSHOT_CHECK_POLICY).toEqual({
      snapshotSource: 'committed-snapshot-tar',
      workspace: 'read-only',
      hostWorkspaceMounted: false,
      tmp: 'private-writable',
      network: 'isolated',
      stdin: 'closed',
    })
    expect(Object.isFrozen(CONFINED_SNAPSHOT_CHECK_POLICY)).toBe(true)
    const control = new AbortController()
    control.abort()
    const source = capturedSource({ 'checks/allowed.mjs': allowedScript })
    const receipt = await runConfinedSnapshotCheck(
      {
        operationId: 'op-pre-abort',
        revision,
        entry: 'checks/allowed.mjs',
        source,
        archiveDirectory,
        workspace,
        node: process.execPath,
        expectedRuntimeSha256: '0'.repeat(64),
      },
      control.signal,
    )
    expect(receipt).toMatchObject({
      kind: CONFINED_SNAPSHOT_CHECK_KIND,
      confinement: CONFINED_SNAPSHOT_CHECK_POLICY,
      verdict: 'stopped',
      terminalReason: 'stopped-before-start',
      stopRequested: true,
      launched: false,
      treeDrained: false,
      exitCode: null,
      streams: null,
    })
    expect(existsSync(archiveDirectory)).toBe(true)
    expect(existsSync(path.join(archiveDirectory, source.metadata('checks/allowed.mjs').oid + '.tar'))).toBe(false)
  })

  it('rejects a source snapshot from another revision before export or launch', async () => {
    const { workspace, archiveDirectory } = await fixture()
    const receipt = await runConfinedSnapshotCheck({
      operationId: 'op-wrong-revision',
      revision,
      entry: 'checks/allowed.mjs',
      source: capturedSource({ 'checks/allowed.mjs': allowedScript }, 'e'.repeat(40)),
      archiveDirectory,
      workspace,
      node: process.execPath,
      expectedRuntimeSha256: '0'.repeat(64),
    })
    expect(receipt).toMatchObject({
      kind: CONFINED_SNAPSHOT_CHECK_KIND,
      verdict: 'unconfirmed',
      terminalReason: 'not-launched',
      launched: false,
      stopRequested: false,
      treeDrained: false,
      diagnostic: 'CONFINED_SNAPSHOT_SOURCE_MISMATCH',
    })
  })

  it('maps a pinned runtime digest mismatch to an unconfirmed non-launched receipt', async () => {
    const { workspace, archiveDirectory } = await fixture()
    const source = capturedSource({ 'checks/allowed.mjs': allowedScript })
    const receipt = await runConfinedSnapshotCheck({
      operationId: 'op-runtime-mismatch',
      revision,
      entry: 'checks/allowed.mjs',
      source,
      archiveDirectory,
      workspace,
      node: process.execPath,
      expectedRuntimeSha256: '0'.repeat(64),
    })
    expect(receipt).toMatchObject({
      kind: CONFINED_SNAPSHOT_CHECK_KIND,
      verdict: 'unconfirmed',
      terminalReason: 'not-launched',
      launched: false,
      stopRequested: false,
      treeDrained: false,
      exitCode: null,
      streams: null,
      diagnostic: 'VERIFY_RUNTIME_CHANGED',
    })
    expect(typeof receipt.sourceSha256).toBe('string')
    expect(receipt.sourceBytes).toBeGreaterThan(0)
    expect(receipt.diagnosticMessage).toBe(
      'The selected Linux Node executable no longer matches its pinned SHA-256.',
    )
    expect(JSON.stringify(receipt)).not.toContain(workspace)
  })
})

describe('confined snapshot check adapter (real WSL2/Linux guest, environment-gated)', () => {
  it.runIf(realEnvironment)(
    'runs the allowed script from the exported snapshot only, reads its own file, keeps /workspace read-only and has private writable tmp',
    async () => {
      const { workspace, archiveDirectory } = await fixture()
      const source = capturedSource({
        'checks/allowed.mjs': allowedScript,
        'fixtures/own.txt': ownMarker + '\n',
      })
      const stdoutChunks = []
      const receipt = await runConfinedSnapshotCheck(
        realCheck({
          operationId: 'op-allowed',
          revision,
          entry: 'checks/allowed.mjs',
          source,
          archiveDirectory,
          workspace,
        }),
        undefined,
        (event) => {
          if (event.kind === 'output' && event.stream === 'stdout') stdoutChunks.push(Buffer.from(event.bytes))
        },
      )
      console.log('R1_ALLOWED_RECEIPT', JSON.stringify(receipt))
      expect(receipt.kind).toBe(CONFINED_SNAPSHOT_CHECK_KIND)
      expect(receipt.confinement).toEqual(CONFINED_SNAPSHOT_CHECK_POLICY)
      expect(receipt.recipe).toBe('node:script-v1')
      expect(receipt.verdict).toBe('passed')
      expect(receipt.terminalReason).toBe('natural-exit')
      expect(receipt.launched).toBe(true)
      expect(receipt.exitCode).toBe(0)
      expect(receipt.treeDrained).toBe(true)
      expect(receipt.limits).toMatchObject({ workspace: 'read-only', network: 'isolated', stdin: 'closed' })
      expect(receipt.runtimeSha256).toBe(pinnedRuntimeSha256)
      expect(receipt.runtimeProfile).toMatchObject({ runtimeSha256: pinnedRuntimeSha256, platform: 'linux', version: '24.22.3' })
      expect(receipt.streams.stdout.eof).toBe(true)
      expect(receipt.streams.stderr.eof).toBe(true)
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const delivered = Buffer.concat(stdoutChunks)
      expect(delivered.length).toBe(receipt.streams.stdout.retainedBytes)
      expect(createHash('sha256').update(delivered).digest('hex')).toBe(receipt.streams.stdout.retainedSha256)
      expect(receipt.streams.stdout.truncated).toBe(false)
      expect(receipt.streams.stdout.sha256).toBe(receipt.streams.stdout.retainedSha256)
      expect(stdout).toContain('OWN:' + ownMarker)
      expect(stdout).toContain('WORKSPACE_WRITES_BLOCKED:2')
      expect(stdout).toContain('TMP:private-tmp-ok')
      const tar = readFileSync(
        path.join(archiveDirectory, receipt.sourceSha256 + '.tar'),
      )
      expect(createHash('sha256').update(tar).digest('hex')).toBe(receipt.sourceSha256)
      expect(tar.length).toBe(receipt.sourceBytes)
      expect(existsSync(path.join(workspace, 'forbidden-write.txt'))).toBe(false)
    },
    120_000,
  )

  it.runIf(realEnvironment)(
    'blocks host secret file probes, inherited env, workspace writes and external network; private tmp is writable',
    async () => {
      const { root, workspace, archiveDirectory } = await fixture()
      const secretPath = path.join(workspace, 'host-secret.txt')
      await writeFile(secretPath, secretMarker + '\n')
      const hostCandidates = [
        '../host-secret.txt',
        '/host-secret.txt',
        '/workspace/../host-secret.txt',
        '/mnt/c/Windows/win.ini',
        toGuestPath(secretPath),
      ]
      const malicious = maliciousScript(hostCandidates)
      const source = capturedSource({
        'checks/malicious.mjs': malicious,
        'fixtures/present.txt': 'snapshot present\n',
      })
      const stdoutChunks = []
      const previous = process.env.IH_NEO_TEST_HOST_SECRET
      process.env.IH_NEO_TEST_HOST_SECRET = secretMarker
      let receipt
      try {
        receipt = await runConfinedSnapshotCheck(
          realCheck({
            operationId: 'op-malicious',
            revision,
            entry: 'checks/malicious.mjs',
            source,
            archiveDirectory,
            workspace,
          }),
          undefined,
          (event) => {
            if (event.kind === 'output' && event.stream === 'stdout') stdoutChunks.push(Buffer.from(event.bytes))
          },
        )
      } finally {
        if (previous === undefined) delete process.env.IH_NEO_TEST_HOST_SECRET
        else process.env.IH_NEO_TEST_HOST_SECRET = previous
      }
      console.log('R1_MALICIOUS_RECEIPT', JSON.stringify(receipt))
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      expect(receipt.verdict).toBe('passed')
      expect(receipt.launched).toBe(true)
      expect(receipt.treeDrained).toBe(true)
      expect(receipt.exitCode).toBe(0)
      expect(stdout).toContain('HOST_SECRET_BLOCKED')
      expect(stdout).toContain('ENV_BLOCKED')
      expect(stdout).toMatch(/NETWORK_BLOCKED:/)
      expect(stdout).not.toContain('HOST_SECRET_LEAKED')
      expect(stdout).not.toContain('ENV_LEAKED')
      expect(stdout).not.toContain('NETWORK_REACHED')
      expect(stdout).not.toContain(secretMarker)
      expect(readFileSync(secretPath, 'utf8')).toBe(secretMarker + '\n')
      expect(existsSync(path.join(root, 'tmp'))).toBe(false)
    },
    120_000,
  )

  it.runIf(realEnvironment)(
    'reports timeout as incomplete with a drained tree, never passed',
    async () => {
      const { workspace, archiveDirectory } = await fixture()
      const source = capturedSource({ 'checks/hang.mjs': hangScript })
      const stdoutChunks = []
      const started = Date.now()
      const receipt = await runConfinedSnapshotCheck(
        realCheck({
          operationId: 'op-timeout',
          revision,
          entry: 'checks/hang.mjs',
          source,
          archiveDirectory,
          workspace,
          timeoutMs: 5000,
        }),
        undefined,
        (event) => {
          if (event.kind === 'output' && event.stream === 'stdout') stdoutChunks.push(Buffer.from(event.bytes))
        },
      )
      console.log('R1_TIMEOUT_RECEIPT', JSON.stringify(receipt))
      expect(receipt.verdict).toBe('incomplete')
      expect(receipt.terminalReason).toBe('timeout')
      expect(receipt.stopRequested).toBe(false)
      expect(receipt.treeDrained).toBe(true)
      expect(receipt.launched).toBe(true)
      expect(receipt.exitCode).toBe(-9)
      expect(receipt.verdict).not.toBe('passed')
      expect(receipt.diagnostic).toBeUndefined()
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      expect(stdout).toContain('HANG_STARTED')
      expect(Date.now() - started).toBeLessThan(60_000)
    },
    120_000,
  )

  it.runIf(realEnvironment)(
    'reports caller cancellation as stopped with treeDrained true, never passed',
    async () => {
      const { workspace, archiveDirectory } = await fixture()
      const source = capturedSource({ 'checks/cancel.mjs': cancelScript })
      const control = new AbortController()
      const output = []
      let requested = false
      const pending = runConfinedSnapshotCheck(
        realCheck({
          operationId: 'op-cancel',
          revision,
          entry: 'checks/cancel.mjs',
          source,
          archiveDirectory,
          workspace,
        }),
        control.signal,
        (event) => {
          if (event.kind === 'output' && event.stream === 'stdout') {
            output.push(Buffer.from(event.bytes))
            if (!requested && Buffer.concat(output).toString('utf8').includes('CANCEL_READY')) {
              requested = true
              control.abort()
            }
          }
        },
      )
      const receipt = await pending
      console.log('R1_CANCEL_RECEIPT', JSON.stringify(receipt))
      expect(requested).toBe(true)
      expect(receipt.verdict).toBe('stopped')
      expect(receipt.stopRequested).toBe(true)
      expect(receipt.treeDrained).toBe(true)
      expect(receipt.launched).toBe(true)
      expect(receipt.verdict).not.toBe('passed')
      expect(receipt.verdict).not.toBe('failed')
      expect(Buffer.concat(output).toString('utf8')).toContain('CANCEL_READY')
    },
    120_000,
  )
})
