import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  CONFINED_SNAPSHOT_CHECK_KIND,
  CONFINED_SNAPSHOT_CHECK_POLICY,
  CONFINED_SNAPSHOT_CHECK_TOOL_NAME,
} from '@ih-neo/local-session'
import { WORKSPACE_CHECK_TOOL_NAME } from '@ih-neo/workspace-checks'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '@ih-neo/test-support'
import { checkUsage, expectCheckerReport, waitedReport } from './fixtures/team-check-report.mjs'

const require = createRequire(import.meta.url)
const { desktopRequestKinds } = require('../src/desktop-requests.cjs')

afterEach(() => vi.unstubAllEnvs())
const offeredBy = (offered) => new Set(offered)
const runtimeDigest = 'a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01'
const trustedNode = process.env.IH_NEO_TRUSTED_LINUX_NODE
const distribution = process.platform === 'win32' ? process.env.IH_NEO_TRUSTED_LINUX_DISTRO : undefined
const realEnvironment = Boolean(trustedNode) && (process.platform !== 'win32' || Boolean(distribution))
const snapshotWaitMs = 30_000
const reportWaitMs = 15_000
const ENV_FILE = 'IH_NEO_DESKTOP_CONFINED_SNAPSHOT_CHECKS_FILE'
const checks = [{ id: 'confined-fixture', title: 'Confined snapshot fixture', entry: 'checks/confined-fixture.mjs' }]
const fixtureScript = [
  "import { readFileSync } from 'node:fs'",
  "console.log('CONFINED_FIXTURE_OK:' + readFileSync('fixture.txt', 'utf8').trim())",
  '',
].join('\n')

function lastUserText(body) {
  const messages = body?.messages ?? body?.input ?? []
  const user = [...messages].reverse().find((m) => m.role === 'user' || m.type === 'user')
  const content = user?.content
  return typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block) => (typeof block === 'string' ? block : block?.text ?? '')).join('\n')
      : ''
}

async function gitFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-confined-desktop-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  await mkdir(path.join(workspace, 'checks'), { recursive: true })
  await writeFile(path.join(workspace, 'checks/confined-fixture.mjs'), fixtureScript)
  await writeFile(path.join(workspace, 'fixture.txt'), 'committed-snapshot\n')
  for (const args of [
    ['init', '-q'],
    ['config', 'user.email', 'fixture@example.invalid'],
    ['config', 'user.name', 'Fixture'],
    ['add', '.'],
    ['commit', '-q', '-m', 'fixture snapshot'],
  ]) {
    const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8' })
    if (result.status !== 0) throw new Error('git fixture failed: ' + result.stderr)
  }
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).stdout.trim()
  // Mutable workspace drift must never be what the confined check runs.
  await writeFile(path.join(workspace, 'fixture.txt'), 'MUTABLE_DRIFT\n')
  await writeFile(path.join(workspace, 'checks/confined-fixture.mjs'), "console.log('MUTABLE_SCRIPT')\n")
  return { root, workspace, home: path.join(root, 'state'), revision }
}

async function fixture({ envFile, extraConfig = {}, team = true }) {
  const f = await gitFixture()
  const archiveDirectory = path.join(f.root, 'archives')
  const configFile = path.join(f.root, 'operator-confined.json')
  const operator = {
    version: 1,
    runtime: { node: trustedNode, sha256: runtimeDigest, ...(distribution && { distribution }) },
    source: { kind: 'git-committed-revision', revision: f.revision },
    checks,
    archiveDirectory,
    roles: ['test_engineer'],
  }
  await writeFile(configFile, JSON.stringify(operator))
  const packets = []
  const childPackets = []
  let rootSpawned = false
  const peer = await startLocalModels({
    usage: () => checkUsage,
    async handleTool(packet) {
      const { offered, result, body } = packet
      const names = offeredBy(offered)
      const user = lastUserText(body)
      packets.push({ offered, result, user, model: body?.model })
      if (names.has('subagent')) {
        if (!result && rootSpawned) return { text: 'Unexpected extra lead turn.' }
        if (!result)
          return {
            tool: 'subagent',
            args: {
              role: 'test_engineer',
              name: 'checker',
              description: 'Run the fixed confined snapshot check',
              prompt: 'Run the fixed confined snapshot check and report.',
            },
            id: 'root-spawn',
          }
        if (result.id === 'root-spawn') {
          rootSpawned = true
          // Keep the lead in this turn throughout the two existing assertions.
          // Ending it while the snapshot is still running triggers a late notice.
          const timeoutMs = envFile === 'configFile' ? snapshotWaitMs + reportWaitMs : reportWaitMs
          return { tool: 'wait_agent', args: { targets: ['checker'], timeoutMs }, id: 'root-wait' }
        }
        if (result.id === 'root-wait') {
          const report = waitedReport(result)
          return { text: report?.answer ?? 'No check report received.' }
        }
        return { text: 'Root acknowledged.' }
      }
      childPackets.push({ offered, result, user })
      if (!names.has(CONFINED_SNAPSHOT_CHECK_TOOL_NAME))
        return { text: 'confined check tool unavailable; confined check completed' }
      if (!result)
        return {
          tool: CONFINED_SNAPSHOT_CHECK_TOOL_NAME,
          args: { checkId: 'confined-fixture' },
          id: 'child-confined-1',
        }
      if (result.id === 'child-confined-1') return { text: 'confined check completed' }
      return { text: 'confined check completed' }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  vi.stubEnv(ENV_FILE, envFile === undefined ? undefined : envFile === 'configFile' ? configFile : envFile)
  const errors = []
  const open = () =>
    createDesktopHost(
      {
        workspace: f.workspace,
        home: f.home,
        openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
        ...extraConfig,
      },
      () => {},
    )
  let host
  try {
    host = await open()
  } catch (cause) {
    await peer.close().catch(() => {})
    throw cause
  }
  onTestFinished(async () => {
    await host.close().catch(() => {})
    await peer.close()
  })
  return {
    ...f,
    archiveDirectory,
    configFile,
    operator,
    peer,
    packets,
    childPackets,
    errors,
    host,
    rootSpawned: () => rootSpawned,
  }
}

async function runTeam(f, inputId = 'human-confined-1') {
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  const full = await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  expect(full).toMatchObject({ policy: 'full-access' })
  await rpc('teammates/mode', { enabled: true })
  await rpc('submit', {
    inputId,
    text: 'Run the fixed confined snapshot check through the test_engineer teammate.',
    mode: 'workspace',
    approval: 'full-access',
  })
  await vi.waitFor(() => expect(f.rootSpawned()).toBe(true), { timeout: 15000 })
}

it('unset operator env exposes no confined tool, and forged renderer/model config fields cannot enable it', async () => {
  expect(desktopRequestKinds.some((kind) => /confined/i.test(kind))).toBe(false)
  const forgedFile = path.join(tmpdir(), 'forged-confined.json')
  const f = await fixture({
    envFile: undefined,
    extraConfig: {
      // Neither a renderer-supplied object nor a config-file path is consulted by the host.
      confinedSnapshotChecks: { roles: ['test_engineer'] },
      confinedSnapshotChecksFile: forgedFile,
      confinedSnapshotCheckRuntime: { enabled: true, roles: ['test_engineer'] },
    },
  })
  await runTeam(f)
  await vi.waitFor(() => expect(f.childPackets.length).toBeGreaterThan(0), { timeout: 15000 })
  expect(f.childPackets[0].offered).not.toContain(CONFINED_SNAPSHOT_CHECK_TOOL_NAME)
  expect(f.childPackets[0].offered).not.toContain(WORKSPACE_CHECK_TOOL_NAME)
  expect(f.childPackets[0].offered).toEqual(expect.arrayContaining(['read_file', 'find_files', 'search_text']))
  await vi.waitFor(() => {
    expectCheckerReport(f.packets, 'confined check tool unavailable; confined check completed', 1)
  }, { timeout: 15000 })
}, 40000)

it('fails Desktop host startup with a clear error when operator config is relative, missing or malformed', async () => {
  const f = await gitFixture()
  const open = (file) => {
    vi.stubEnv(ENV_FILE, file)
    return createDesktopHost(
      { workspace: f.workspace, home: f.home, openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }) },
      () => {},
    )
  }
  await expect(open('relative-confined.json')).rejects.toThrow(/IH_NEO_DESKTOP_CONFINED_SNAPSHOT_CHECKS_FILE must be an absolute/)
  await expect(open(path.join(f.root, 'missing.json'))).rejects.toThrow(
    /Confined snapshot checks startup config is invalid \(IH_NEO_DESKTOP_CONFINED_SNAPSHOT_CHECKS_FILE\)/,
  )
  const malformed = path.join(f.root, 'malformed.json')
  await writeFile(malformed, JSON.stringify({ version: 1, roles: ['test_engineer'], argv: ['evil'] }))
  await expect(open(malformed)).rejects.toThrow(/Confined snapshot checks startup config is invalid/)
  vi.stubEnv(ENV_FILE, undefined)
})

it.runIf(realEnvironment)(
  'Desktop host loads the operator file from env, offers only the confined tool to test_engineer frames, and executes the real pinned snapshot check',
  async () => {
    const f = await fixture({ envFile: 'configFile' })
    await runTeam(f)
    await vi.waitFor(() => expect(f.childPackets.some((p) => p.result?.id === 'child-confined-1')).toBe(true), {
      timeout: snapshotWaitMs,
    })
    const firstChildFrame = f.childPackets.find((p) => !p.result)
    expect(firstChildFrame.offered).toContain(CONFINED_SNAPSHOT_CHECK_TOOL_NAME)
    expect(firstChildFrame.offered).not.toContain(WORKSPACE_CHECK_TOOL_NAME)
    expect(firstChildFrame.offered).not.toContain('edit_workspace_file')
    expect(f.childPackets.every((p) => !p.offered.includes(WORKSPACE_CHECK_TOOL_NAME))).toBe(true)
    const resultPacket = f.childPackets.find((p) => p.result?.id === 'child-confined-1')
    const receipt = JSON.parse(resultPacket.result.content)
    expect(receipt).toMatchObject({
      kind: CONFINED_SNAPSHOT_CHECK_KIND,
      checkId: 'confined-fixture',
      title: 'Confined snapshot fixture',
      unconfined: false,
      revision: f.revision,
      entry: 'checks/confined-fixture.mjs',
      launched: true,
      verdict: 'passed',
      exitCode: 0,
      terminalReason: 'natural-exit',
      treeDrained: true,
      confinement: CONFINED_SNAPSHOT_CHECK_POLICY,
      runtimeSha256: runtimeDigest,
    })
    expect(receipt.runtimeProfile).toMatchObject({ platform: 'linux', version: '24.22.3' })
    const committedOutput = 'CONFINED_FIXTURE_OK:committed-snapshot\n'
    expect(receipt.streams.stdout).toMatchObject({
      eof: true,
      bytes: Buffer.byteLength(committedOutput),
      sha256: createHash('sha256').update(committedOutput).digest('hex'),
      truncated: false,
    })
    expect(JSON.stringify(receipt)).not.toContain('MUTABLE')
    expect(existsSync(path.join(f.archiveDirectory, receipt.sourceSha256 + '.tar'))).toBe(true)
    expect(await readFile(path.join(f.workspace, 'fixture.txt'), 'utf8')).toBe('MUTABLE_DRIFT\n')
    await vi.waitFor(() => {
      expectCheckerReport(f.packets, 'confined check completed', 2, [
        { tool: CONFINED_SNAPSHOT_CHECK_TOOL_NAME, id: 'confined-fixture', status: 'passed', exitCode: 0 },
      ])
    }, { timeout: reportWaitMs })
  },
  120000,
)
