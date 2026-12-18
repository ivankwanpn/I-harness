import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONFINED_SNAPSHOT_COMMAND_KIND,
  CONFINED_SNAPSHOT_COMMAND_POLICY,
  confinedSnapshotCommandPolicyDigest,
  runConfinedSnapshotCommand,
} from '@ih-neo/local-session'

const repoRoot = path.resolve(import.meta.dirname, '../../..')
const fixtureRoot = path.join(repoRoot, '.tmp')
const trustedNode = process.env.IH_NEO_TRUSTED_LINUX_NODE
const pinnedRuntimeSha256 = 'a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01'
const distribution = process.platform === 'win32' ? process.env.IH_NEO_TRUSTED_LINUX_DISTRO : undefined
const realEnvironment = Boolean(trustedNode) && (process.platform !== 'win32' || Boolean(distribution))
const revision = 'e'.repeat(40)
const scratch = []

afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

const sha = (value) => createHash('sha256').update(value).digest('hex')
const blobOid = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')

/** Host-captured immutable TestSource, as produced by Git Workspace contentSource(revision). */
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
  const root = await mkdtemp(path.join(fixtureRoot, 'r1-confined-shell-'))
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

function commandPlan(options) {
  if (!realEnvironment) {
    return { ...options, distribution: undefined }
  }
  return {
    ...options,
    node: trustedNode,
    expectedRuntimeSha256: pinnedRuntimeSha256,
    distribution,
  }
}

const shQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
const stdoutOf = (chunks) => Buffer.concat(chunks).toString('utf8')

describe('confined snapshot command adapter (policy and fail-closed truthfulness)', () => {
  it('exports a distinct frozen policy and refuses before exporting or launching when pre-aborted', async () => {
    const { workspace, archiveDirectory } = await fixture()
    expect(CONFINED_SNAPSHOT_COMMAND_KIND).toBe('confined-snapshot-command-receipt')
    expect(CONFINED_SNAPSHOT_COMMAND_POLICY).toEqual({
      snapshotSource: 'committed-snapshot-tar',
      commandSource: 'operator-fixed-catalog',
      workspace: 'read-only',
      hostWorkspaceMounted: false,
      tmp: 'private-writable',
      network: 'isolated',
      stdin: 'closed',
    })
    expect(CONFINED_SNAPSHOT_COMMAND_POLICY).not.toEqual(
      expect.objectContaining({ command: expect.anything() }),
    )
    expect(Object.isFrozen(CONFINED_SNAPSHOT_COMMAND_POLICY)).toBe(true)
    const control = new AbortController()
    control.abort()
    const source = capturedSource({ 'fixture.txt': 'snapshot\n' })
    const receipt = await runConfinedSnapshotCommand(
      {
        operationId: 'op-shell-pre-abort',
        revision,
        command: 'cat fixture.txt',
        source,
        archiveDirectory,
        workspace,
        node: process.execPath,
        expectedRuntimeSha256: '0'.repeat(64),
      },
      control.signal,
    )
    expect(receipt).toMatchObject({
      kind: CONFINED_SNAPSHOT_COMMAND_KIND,
      confinement: CONFINED_SNAPSHOT_COMMAND_POLICY,
      recipe: 'shell:command-v1',
      interactive: false,
      verdict: 'stopped',
      terminalReason: 'stopped-before-start',
      stopRequested: true,
      launched: false,
      treeDrained: false,
      exitCode: null,
      streams: null,
      commandSha256: sha('cat fixture.txt'),
    })
    expect(existsSync(path.join(archiveDirectory, source.metadata('fixture.txt').oid + '.tar'))).toBe(false)
  })

  it('rejects foreign source revisions and model-like command/argv/env/cwd/stdin fields before export', async () => {
    const { workspace, archiveDirectory } = await fixture()
    const source = capturedSource({ 'fixture.txt': 'snapshot\n' })
    const base = {
      operationId: 'op-shell-invalid',
      revision,
      command: 'cat fixture.txt',
      source,
      archiveDirectory,
      workspace,
      node: process.execPath,
      expectedRuntimeSha256: '0'.repeat(64),
    }
    const mismatch = await runConfinedSnapshotCommand({
      ...base,
      source: capturedSource({ 'fixture.txt': 'snapshot\n' }, 'f'.repeat(40)),
    })
    expect(mismatch).toMatchObject({
      kind: CONFINED_SNAPSHOT_COMMAND_KIND,
      launched: false,
      verdict: 'unconfirmed',
      diagnostic: 'CONFINED_SNAPSHOT_SOURCE_MISMATCH',
    })
    for (const change of [
      { argv: ['cat', 'secret'] },
      { env: { SECRET: 'model' } },
      { cwd: '/tmp' },
      { stdin: 'echo injected' },
      { interactive: true },
      { policyDigest: 'a'.repeat(64) },
    ]) {
      const receipt = await runConfinedSnapshotCommand({ ...base, ...change })
      expect(receipt).toMatchObject({
        kind: CONFINED_SNAPSHOT_COMMAND_KIND,
        confinement: CONFINED_SNAPSHOT_COMMAND_POLICY,
        launched: false,
        verdict: 'unconfirmed',
        terminalReason: 'not-launched',
        treeDrained: false,
        streams: null,
        diagnostic: 'CONFINED_SNAPSHOT_COMMAND_PLAN_INVALID',
      })
      expect(receipt).not.toHaveProperty('observedTarget')
    }
    expect(existsSync(path.join(archiveDirectory, source.metadata('fixture.txt').oid + '.tar'))).toBe(false)
  })

  it('fails closed when the pinned runtime is missing or its digest no longer matches, with no launch fallback', async () => {
    const { root, workspace, archiveDirectory } = await fixture()
    const source = capturedSource({ 'fixture.txt': 'snapshot\n' })
    const base = {
      operationId: 'op-shell-runtime',
      revision,
      command: 'cat fixture.txt',
      source,
      archiveDirectory,
      workspace,
      node: path.join(root, 'missing-node'),
      expectedRuntimeSha256: '0'.repeat(64),
      ...(process.platform === 'win32' && { distribution: distribution ?? 'Ubuntu-24.04' }),
    }
    const missing = await runConfinedSnapshotCommand(base)
    expect(missing).toMatchObject({
      kind: CONFINED_SNAPSHOT_COMMAND_KIND,
      confinement: CONFINED_SNAPSHOT_COMMAND_POLICY,
      launched: false,
      verdict: 'unconfirmed',
      terminalReason: 'not-launched',
      treeDrained: false,
      streams: null,
      diagnostic: 'VERIFY_RUNTIME_UNAVAILABLE',
    })
    const changed = await runConfinedSnapshotCommand({
      ...base,
      node: process.execPath,
      expectedRuntimeSha256: '0'.repeat(64),
    })
    expect(changed).toMatchObject({
      kind: CONFINED_SNAPSHOT_COMMAND_KIND,
      confinement: CONFINED_SNAPSHOT_COMMAND_POLICY,
      launched: false,
      verdict: 'unconfirmed',
      terminalReason: 'not-launched',
      treeDrained: false,
      streams: null,
      diagnostic: 'VERIFY_RUNTIME_CHANGED',
    })
    expect(changed.diagnosticMessage).toBe(
      'The selected Linux Node executable no longer matches its pinned SHA-256.',
    )
    expect(changed).not.toHaveProperty('observedTarget')
    expect(changed).not.toHaveProperty('runtimeProfile')
    expect(JSON.stringify(changed)).not.toContain(workspace)
  })

  it('derives a deterministic policy digest that changes with the exact fixed command', () => {
    const input = {
      operationId: 'confined-snapshot-command:fixture',
      revision,
      command: 'cat fixture.txt',
      expectedRuntimeSha256: pinnedRuntimeSha256,
      distribution: 'Ubuntu-24.04',
    }
    const digest = confinedSnapshotCommandPolicyDigest(input)
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(confinedSnapshotCommandPolicyDigest({ ...input })).toBe(digest)
    expect(confinedSnapshotCommandPolicyDigest({ ...input, command: 'cat fixture.txt; id' })).not.toBe(digest)
    expect(confinedSnapshotCommandPolicyDigest({ ...input, distribution: 'Ubuntu-22.04' })).not.toBe(digest)
    expect(() => confinedSnapshotCommandPolicyDigest({})).toThrow(TypeError)
  })
})

describe('confined snapshot command adapter (real WSL2/Linux shell:command-v1 guest, environment-gated)', () => {
  it.runIf(realEnvironment)(
    'runs only the fixed shell text from the committed snapshot, reads its own file, writes private tmp and cannot write /workspace',
    async () => {
      const { workspace, archiveDirectory } = await fixture()
      const ownMarker = 'R1_SHELL_OWN_' + randomBytes(8).toString('hex')
      const tmpName = 'r1-shell-private-' + randomBytes(6).toString('hex') + '.txt'
      const command = [
        "printf 'OWN:'",
        'cat fixtures/own.txt',
        "printf '\\n'",
        'blocked=0',
        'for f in /workspace/forbidden-write.txt /workspace/fixtures/own.txt; do',
        '  if (printf x > "$f") 2>/dev/null; then :; else blocked=$((blocked+1)); fi',
        'done',
        "printf 'WORKSPACE_WRITES_BLOCKED:%s\\n' \"$blocked\"",
        `printf 'private-tmp-ok' > /tmp/${tmpName}`,
        "printf 'TMP:'",
        `cat /tmp/${tmpName}`,
        "printf '\\n'",
        `test "$(cat fixtures/own.txt)" = ${shQuote(ownMarker)} || exit 3`,
        'test "$blocked" = 2 || exit 4',
      ].join('\n')
      const source = capturedSource({
        'fixtures/own.txt': ownMarker + '\n',
        'fixtures/present.txt': 'snapshot present\n',
      })
      const stdoutChunks = []
      const stages = []
      const receipt = await runConfinedSnapshotCommand(
        commandPlan({
          operationId: 'op-shell-allowed',
          revision,
          command,
          source,
          archiveDirectory,
          workspace,
        }),
        undefined,
        (event) => {
          if (event.kind === 'stage') stages.push(event.stage)
          if (event.kind === 'output' && event.stream === 'stdout') stdoutChunks.push(Buffer.from(event.bytes))
        },
      )
      console.log('R1_SHELL_ALLOWED_RECEIPT', JSON.stringify(receipt))
      expect(receipt.kind).toBe(CONFINED_SNAPSHOT_COMMAND_KIND)
      expect(receipt.confinement).toBe(CONFINED_SNAPSHOT_COMMAND_POLICY)
      expect(receipt.recipe).toBe('shell:command-v1')
      expect(receipt.verdict).toBe('passed')
      expect(receipt.terminalReason).toBe('natural-exit')
      expect(receipt.launched).toBe(true)
      expect(receipt.exitCode).toBe(0)
      expect(receipt.treeDrained).toBe(true)
      expect(receipt.interactive).toBe(false)
      expect(receipt.commandSha256).toBe(sha(command))
      expect(receipt.policyDigest).toBe(
        confinedSnapshotCommandPolicyDigest({
          operationId: 'op-shell-allowed',
          revision,
          command,
          expectedRuntimeSha256: pinnedRuntimeSha256,
          distribution,
        }),
      )
      expect(receipt.limits).toMatchObject({ workspace: 'read-only', network: 'isolated', stdin: 'closed' })
      expect(receipt.runtimeSha256).toBe(pinnedRuntimeSha256)
      expect(receipt.runtimeProfile).toMatchObject({ runtimeSha256: pinnedRuntimeSha256, platform: 'linux', version: '24.22.3' })
      expect(receipt.observedTarget).toEqual({ platform: 'wsl2', distribution })
      expect(receipt.interpreter).toMatchObject({ name: 'sh', path: '/bin/sh' })
      expect(receipt.launcher).toMatchObject({ cwd: '/workspace', stdin: 'closed', workspaceReadOnly: true, networkNamespaceIsolated: true })
      expect(receipt.streams.stdout.eof).toBe(true)
      expect(receipt.streams.stderr.eof).toBe(true)
      const delivered = Buffer.concat(stdoutChunks)
      expect(delivered.length).toBe(receipt.streams.stdout.retainedBytes)
      expect(sha(delivered)).toBe(receipt.streams.stdout.retainedSha256)
      expect(stdoutOf(stdoutChunks)).toContain('OWN:' + ownMarker)
      expect(stdoutOf(stdoutChunks)).toContain('WORKSPACE_WRITES_BLOCKED:2')
      expect(stdoutOf(stdoutChunks)).toContain('TMP:private-tmp-ok')
      expect(stages).toEqual(expect.arrayContaining(['launched', 'draining']))
      expect(JSON.stringify(receipt)).not.toContain('snapshot present')
      expect(JSON.stringify(receipt)).not.toContain('private-tmp-ok')
      const tar = await readFile(path.join(archiveDirectory, receipt.sourceSha256 + '.tar'))
      expect(sha(tar)).toBe(receipt.sourceSha256)
      expect(tar.length).toBe(receipt.sourceBytes)
      expect(existsSync(path.join(workspace, 'forbidden-write.txt'))).toBe(false)
      expect(await readFile(path.join(workspace, 'forbidden-write.txt')).catch(() => null)).toBeNull()
    },
    120_000,
  )

  it.runIf(realEnvironment)(
    'blocks host secret file probes, inherited environment and external network from fixed shell text',
    async () => {
      const { root, workspace, archiveDirectory } = await fixture()
      const secretMarker = 'R1_SHELL_DUMMY_HOST_SECRET_' + randomBytes(8).toString('hex')
      const secretPath = path.join(workspace, 'host-secret.txt')
      await writeFile(secretPath, secretMarker + '\n')
      const candidates = [
        '../host-secret.txt',
        '/host-secret.txt',
        '/workspace/../host-secret.txt',
        '/mnt/c/Windows/win.ini',
        toGuestPath(secretPath),
      ]
      const networkCode = [
        "const net=require('net')",
        "const s=net.connect({host:'192.0.2.1',port:81})",
        "const t=setTimeout(()=>{console.log('NETWORK_BLOCKED:timeout');s.destroy();process.exit(0)},1500)",
        "s.once('connect',()=>{clearTimeout(t);console.log('NETWORK_REACHED');s.destroy();process.exit(10)})",
        "s.once('error',e=>{clearTimeout(t);console.log('NETWORK_BLOCKED:'+(e.code||'error'));process.exit(0)})",
      ].join(';')
      const command = [
        'leaked=0',
        `for p in ${candidates.map(shQuote).join(' ')}; do`,
        `  if cat "$p" 2>/dev/null | grep -F ${shQuote(secretMarker)} >/dev/null 2>&1; then leaked=1; fi`,
        'done',
        "if [ \"$leaked\" = 1 ]; then printf 'HOST_SECRET_LEAKED\\n'; exit 9; else printf 'HOST_SECRET_BLOCKED\\n'; fi",
        "if [ \"${IH_NEO_TEST_HOST_SECRET+x}\" = x ]; then printf 'ENV_LEAKED\\n'; exit 11; else printf 'ENV_BLOCKED\\n'; fi",
        `/tools/node -e ${JSON.stringify(networkCode)} || exit $?`,
      ].join('\n')
      const source = capturedSource({
        'fixtures/present.txt': 'snapshot present\n',
      })
      const stdoutChunks = []
      const previous = process.env.IH_NEO_TEST_HOST_SECRET
      process.env.IH_NEO_TEST_HOST_SECRET = secretMarker
      let receipt
      try {
        receipt = await runConfinedSnapshotCommand(
          commandPlan({
            operationId: 'op-shell-malicious',
            revision,
            command,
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
      console.log('R1_SHELL_PROBE_RECEIPT', JSON.stringify(receipt))
      const stdout = stdoutOf(stdoutChunks)
      expect(receipt.verdict).toBe('passed')
      expect(receipt.launched).toBe(true)
      expect(receipt.treeDrained).toBe(true)
      expect(receipt.exitCode).toBe(0)
      expect(receipt.observedTarget).toEqual({ platform: 'wsl2', distribution })
      expect(receipt.launcher).toMatchObject({ workspaceReadOnly: true, networkNamespaceIsolated: true, loopbackOnly: true, capabilitiesDropped: true })
      expect(stdout).toContain('HOST_SECRET_BLOCKED')
      expect(stdout).toContain('ENV_BLOCKED')
      expect(stdout).toMatch(/NETWORK_BLOCKED:(?:timeout|[A-Z_]+)/)
      expect(stdout).not.toContain('HOST_SECRET_LEAKED')
      expect(stdout).not.toContain('ENV_LEAKED')
      expect(stdout).not.toContain('NETWORK_REACHED')
      expect(stdout).not.toContain(secretMarker)
      expect(receipt.streams.stdout.retainedSha256).toBe(sha(Buffer.concat(stdoutChunks)))
      expect(await readFile(secretPath, 'utf8')).toBe(secretMarker + '\n')
      expect(existsSync(path.join(root, 'tmp'))).toBe(false)
    },
    120_000,
  )

  it.runIf(realEnvironment)(
    'reports a shell deadline as incomplete with the whole tree drained, never passed',
    async () => {
      const { workspace, archiveDirectory } = await fixture()
      const command = "printf 'HANG_STARTED\\n'\n/tools/node -e \"setInterval(()=>{},1000)\"\n"
      const source = capturedSource({ 'fixtures/present.txt': 'snapshot present\n' })
      const stdoutChunks = []
      const started = Date.now()
      const receipt = await runConfinedSnapshotCommand(
        commandPlan({
          operationId: 'op-shell-timeout',
          revision,
          command,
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
      console.log('R1_SHELL_TIMEOUT_RECEIPT', JSON.stringify(receipt))
      expect(receipt.verdict).toBe('incomplete')
      expect(receipt.terminalReason).toBe('timeout')
      expect(receipt.stopRequested).toBe(false)
      expect(receipt.treeDrained).toBe(true)
      expect(receipt.launched).toBe(true)
      expect(receipt.timeoutMs).toBe(5000)
      expect(receipt.exitCode).toBe(-9)
      expect(receipt.verdict).not.toBe('passed')
      expect(receipt.diagnostic).toBeUndefined()
      expect(stdoutOf(stdoutChunks)).toContain('HANG_STARTED')
      expect(Date.now() - started).toBeLessThan(60_000)
    },
    120_000,
  )

  it.runIf(realEnvironment)(
    'reports caller cancellation as stopped with treeDrained true, never passed',
    async () => {
      const { workspace, archiveDirectory } = await fixture()
      const command = "printf 'CANCEL_READY\\n'\n/tools/node -e \"setInterval(()=>{},1000)\"\n"
      const source = capturedSource({ 'fixtures/present.txt': 'snapshot present\n' })
      const control = new AbortController()
      const output = []
      let requested = false
      const pending = runConfinedSnapshotCommand(
        commandPlan({
          operationId: 'op-shell-cancel',
          revision,
          command,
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
      console.log('R1_SHELL_CANCEL_RECEIPT', JSON.stringify(receipt))
      expect(requested).toBe(true)
      expect(receipt.verdict).toBe('stopped')
      expect(receipt.stopRequested).toBe(true)
      expect(receipt.treeDrained).toBe(true)
      expect(receipt.launched).toBe(true)
      expect(receipt.verdict).not.toBe('passed')
      expect(receipt.verdict).not.toBe('failed')
      expect(stdoutOf(output)).toContain('CANCEL_READY')
    },
    120_000,
  )
})
