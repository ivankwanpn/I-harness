import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  CONFINED_SNAPSHOT_CHECK_KIND,
  CONFINED_SNAPSHOT_CHECK_POLICY,
  CONFINED_SNAPSHOT_CHECK_TOOL_NAME,
  CONFINED_SNAPSHOT_CHECK_CONFIG_ENV,
  createConfinedSnapshotCheckRuntime,
  createConfinedTeammateActorHost,
  createTeammateActorHost,
  createTeammatesSupervisor,
  localWorkspace,
  loadConfinedSnapshotCheckOperatorConfig,
} from '@ih-neo/local-session'
import { WORKSPACE_CHECK_TOOL_NAME } from '@ih-neo/workspace-checks'
import { BIRTH, CONFIG, ROOT_ACTOR, SESSION, spawnCommand, teammatesConfig } from './teammates-fixture.mjs'

const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }
const actorConfig = teammatesConfig({ limits: { ...CONFIG.limits, maxMembers: 10, maxMessageChars: 2048, maxSummaryChars: 2048 } })
const trustedNode = process.env.IH_NEO_TRUSTED_LINUX_NODE
const distribution = process.platform === 'win32' ? process.env.IH_NEO_TRUSTED_LINUX_DISTRO : undefined
const realEnvironment = Boolean(trustedNode) && (process.platform !== 'win32' || Boolean(distribution))
const runtimeDigest = 'a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01'
const script = "import { readFileSync } from 'node:fs'\nconsole.log('CONFINED_FIXTURE_OK:' + readFileSync('fixture.txt', 'utf8').trim())\n"

async function gitFixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-confined-actor-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const workspaceDir = path.join(directory, 'workspace')
  await mkdir(path.join(workspaceDir, 'checks'), { recursive: true })
  await writeFile(path.join(workspaceDir, 'checks/confined-fixture.mjs'), script)
  await writeFile(path.join(workspaceDir, 'fixture.txt'), 'committed-snapshot\n')
  for (const args of [['init', '-q'], ['config', 'user.email', 'fixture@example.invalid'], ['config', 'user.name', 'Fixture'], ['add', '.'], ['commit', '-q', '-m', 'fixture snapshot']]) {
    const result = spawnSync('git', args, { cwd: workspaceDir, encoding: 'utf8' })
    if (result.status !== 0) throw new Error('git fixture failed: ' + result.stderr)
  }
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: workspaceDir, encoding: 'utf8' }).stdout.trim()
  // Mutable workspace drift must never reach the captured committed snapshot.
  await writeFile(path.join(workspaceDir, 'fixture.txt'), 'MUTABLE_DRIFT\n')
  await writeFile(path.join(workspaceDir, 'checks/confined-fixture.mjs'), "console.log('MUTABLE_SCRIPT')\n")
  return { directory, workspaceDir, revision, archiveDirectory: path.join(directory, 'archives') }
}

const checks = [{ id: 'confined-fixture', title: 'Confined snapshot fixture', entry: 'checks/confined-fixture.mjs' }]
const runtimeOptions = (fixture, overrides = {}) => ({
  workspace: fixture.workspaceDir,
  archiveDirectory: fixture.archiveDirectory,
  // Only used with an injected runner. The real WSL check below requires operator settings.
  runtime: {
    node: '/nonexistent/node',
    sha256: runtimeDigest,
    ...(process.platform === 'win32' && { distribution: 'Ubuntu-Test' }),
  },
  source: { kind: 'git-committed-revision', revision: fixture.revision },
  checks,
  ...overrides,
})

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for fixture.')
}

function sink() {
  const deliveries = []
  const turns = []
  return {
    deliveries,
    async deliverMessage(effect) {
      const inputId = `root-input-${deliveries.length + 1}`
      deliveries.push(inputId)
      return { inputId }
    },
    async startTurn(effect) {
      const turnId = `root-turn-${turns.length + 1}`
      turns.push(turnId)
      return { turnId }
    },
    async interruptTurn() { return { outcome: 'not-interrupted' } },
  }
}

function fakeRuntime(ws, calls) {
  return {
    kind: 'confined-snapshot-check-runtime', enabled: true, workspace: ws.workspace,
    catalog: () => [{ ...checks[0], sourceKind: 'git-committed-revision', revision: 'a'.repeat(40) }],
    approvalRequestFor: (id) => id === checks[0].id ? { checkId: id, title: checks[0].title, entry: checks[0].entry, sourceKind: 'git-committed-revision', revision: 'a'.repeat(40), confinement: CONFINED_SNAPSHOT_CHECK_POLICY, unconfined: false, warning: 'CONFINED' } : null,
    async run(id) {
      calls.push(id)
      return { kind: CONFINED_SNAPSHOT_CHECK_KIND, confinement: CONFINED_SNAPSHOT_CHECK_POLICY, checkId: id, unconfined: false, verdict: 'passed', launched: true }
    },
  }
}

describe('confined snapshot check operator catalog and captured source', () => {
  it('disables on absent env, rejects malformed/unknown operator config, and captures committed bytes not mutable host files', async () => {
    expect(loadConfinedSnapshotCheckOperatorConfig({ env: {}, readFile: () => { throw new Error('must not read') } })).toBeUndefined()
    expect(() => loadConfinedSnapshotCheckOperatorConfig({ env: { [CONFINED_SNAPSHOT_CHECK_CONFIG_ENV]: 'relative.json' } })).toThrow()
    expect(() => loadConfinedSnapshotCheckOperatorConfig({ env: { [CONFINED_SNAPSHOT_CHECK_CONFIG_ENV]: '/x.json' }, readFile: () => '{bad' })).toThrow(/unreadable|JSON/)
    const fixture = await gitFixture()
    const plans = []
    const runtime = await createConfinedSnapshotCheckRuntime(runtimeOptions(fixture, { runSnapshotCheck: async (plan) => { plans.push(plan); return { verdict: 'passed' } } }))
    expect(runtime.approvalRequestFor('confined-fixture')).toMatchObject({ checkId: 'confined-fixture', revision: fixture.revision, entry: 'checks/confined-fixture.mjs', unconfined: false, confinement: { hostWorkspaceMounted: false, network: 'isolated' } })
    expect(runtime.approvalRequestFor('confined-fixture')).not.toHaveProperty('argv')
    expect(runtime.approvalRequestFor('other')).toBeNull()
    await runtime.run('confined-fixture')
    expect(plans).toHaveLength(1)
    expect(plans[0].distribution).toBe(process.platform === 'win32' ? 'Ubuntu-Test' : undefined)
    expect(plans[0].source.revision).toBe(fixture.revision)
    expect([...plans[0].source.files]).toContain('checks/confined-fixture.mjs')
    expect([...plans[0].source.files]).toContain('fixture.txt')
    const chunks = []
    await plans[0].source.visit(['fixture.txt'], { done: () => false, begin() {}, data(bytes) { chunks.push(Buffer.from(bytes)) }, end() {} }, new AbortController().signal)
    expect(Buffer.concat(chunks).toString('utf8')).toBe('committed-snapshot\n')
    expect(JSON.stringify(plans[0])).not.toContain('MUTABLE_DRIFT')
  })

  it('rejects model-controlled fields in operator entries and pins the runtime/source kinds', async () => {
    const fixture = await gitFixture()
    const base = runtimeOptions(fixture, { runSnapshotCheck: async () => ({ verdict: 'passed' }) })
    if (process.platform === 'win32') {
      const runtime = { node: base.runtime.node, sha256: runtimeDigest }
      await expect(createConfinedSnapshotCheckRuntime({ ...base, runtime })).rejects.toThrow(/distribution is required/)
    }
    for (const node of ['node', 'D:node', '../bin/node']) {
      await expect(createConfinedSnapshotCheckRuntime({ ...base, runtime: { ...base.runtime, node } }))
        .rejects.toThrow(/absolute path/)
    }
    await expect(createConfinedSnapshotCheckRuntime({ ...base, checks: [{ ...checks[0], argv: ['node', 'evil.mjs'] }] })).rejects.toThrow(/unsupported field "argv"/)
    await expect(createConfinedSnapshotCheckRuntime({ ...base, runtime: { ...base.runtime, sha256: 'abc' } })).rejects.toThrow(/sha256/)
    await expect(createConfinedSnapshotCheckRuntime({ ...base, source: { kind: 'mutable-workspace', revision: fixture.revision } })).rejects.toThrow(/git-committed-revision/)
    await expect(createConfinedSnapshotCheckRuntime({ ...base, checks: [{ ...checks[0], entry: '../escape.mjs' }] })).rejects.toThrow(/entry/)
  })
})

describe('confined snapshot check model-facing actor pathway', () => {
  it('advertises distinct run_confined_snapshot_check only for approved role, executes exact checkId, and rejects extra args without runner call', async () => {
    const frames = []
    const toolMessages = []
    const calls = []
    const approvals = []
    let step = 0
    const modelFactory = ({ role, capabilities }) => ({
      binding,
      async generate(request, emit) {
        const tools = request.tools ?? []
        frames.push({ role, capabilities: [...capabilities], tools: tools.map((tool) => tool.name), tool: tools.find((tool) => tool.name === CONFINED_SNAPSHOT_CHECK_TOOL_NAME) })
        request.onUsage?.({ attempt: 1, usage: { inputTokens: 5, outputTokens: 1, inputTokenSemantics: 'includes-cache' } })
        const last = request.messages.at(-1)
        if (last?.role === 'tool') toolMessages.push(last.content)
        if (step++ === 0) return { type: 'tools', calls: [{ id: 'c1', name: CONFINED_SNAPSHOT_CHECK_TOOL_NAME, argumentsJson: JSON.stringify({ checkId: 'confined-fixture' }) }] }
        if (step === 2) return { type: 'tools', calls: [{ id: 'c2', name: CONFINED_SNAPSHOT_CHECK_TOOL_NAME, argumentsJson: JSON.stringify({ checkId: 'confined-fixture', command: 'node', argv: ['evil.mjs'], env: { X: '1' }, cwd: '..', path: '/workspace' }) }] }
        emit('done')
        return { type: 'end' }
      },
    })
    const dir = await gitFixture()
    const ws = await localWorkspace(dir.workspaceDir, { home: path.join(dir.directory, 'home') })
    onTestFinished(() => ws.close())
    const fakeForWs = fakeRuntime(ws, calls)
    const target = sink()
    let actorHost
    let supervisor
    const reportFact = async (fact) => supervisor.report({ ...fact, expectedRevision: (await supervisor.replay()).revision })
    actorHost = createTeammateActorHost({
      workspace: ws, root: { sessionId: SESSION, birth: BIRTH }, config: actorConfig, modelFactory, reportFact,
      confinedSnapshotChecks: { runner: fakeForWs, roles: ['test_engineer'] },
      approveTool: async (call, context, effect, info) => {
        approvals.push({ name: call.name, effect, role: info.role, request: info.confinedSnapshotCheck ?? null })
        return call.name === CONFINED_SNAPSHOT_CHECK_TOOL_NAME && info.role === 'test_engineer' && info.confinedSnapshotCheck ? 'allow' : 'deny'
      },
    })
    onTestFinished(() => actorHost.close())
    const host = {
      launchMember: (effect) => actorHost.ports.launchMember(effect),
      deliverMessage: (effect) => effect.sessionId === SESSION ? target.deliverMessage(effect) : actorHost.ports.deliverMessage(effect),
      startTurn: (effect) => effect.sessionId === SESSION ? target.startTurn(effect) : actorHost.ports.startTurn(effect),
      interruptTurn: (effect) => effect.sessionId === SESSION ? target.interruptTurn(effect) : actorHost.ports.interruptTurn(effect),
    }
    supervisor = createTeammatesSupervisor({ storage: ws.storage, root: path.join(dir.directory, 'ledger'), sessionId: SESSION, birth: BIRTH, config: actorConfig, host })
    const spawned = await supervisor.dispatch(ROOT_ACTOR, spawnCommand({ operationId: 'spawn-confined-1', name: 'checker', role: 'test_engineer', description: 'Run confined check.', brief: 'Run the fixed confined check.' }))
    expect(spawned.status).toBe('applied')
    const checker = spawned.state.members.find((member) => member.name === 'checker')
    await waitFor(() => frames.length >= 1)
    const finished = await actorHost.waitForTurns(checker.id)
    expect(finished.errors).toEqual([])
    expect(finished.terminalRecords[0].status).toBe('completed')
    expect(frames[0].tools).toContain(CONFINED_SNAPSHOT_CHECK_TOOL_NAME)
    expect(frames[0].tools).not.toContain(WORKSPACE_CHECK_TOOL_NAME)
    const tool = frames[0].tool
    expect(tool.description).toContain('CONFINED:')
    const schema = tool.inputSchema ?? tool.parameters ?? tool.input_schema
    expect(schema).toMatchObject({ type: 'object', properties: { checkId: { enum: ['confined-fixture'] } }, required: ['checkId'], additionalProperties: false })
    expect(Object.keys(schema.properties)).toEqual(['checkId'])
    expect(calls).toEqual(['confined-fixture'])
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({ name: CONFINED_SNAPSHOT_CHECK_TOOL_NAME, effect: 'execute', role: 'test_engineer', request: { checkId: 'confined-fixture', unconfined: false } })
    expect(toolMessages).toHaveLength(2)
    expect(JSON.parse(toolMessages[0])).toMatchObject({ kind: CONFINED_SNAPSHOT_CHECK_KIND, checkId: 'confined-fixture', verdict: 'passed', unconfined: false })
    expect(toolMessages[1]).not.toContain(CONFINED_SNAPSHOT_CHECK_KIND)
    expect(toolMessages[1]).toMatch(/accepts exactly|deny|declined|not approved/i)

    const current = await supervisor.inspect()
    const impSpawn = await supervisor.dispatch(ROOT_ACTOR, spawnCommand({ expectedRevision: current.revision, operationId: 'spawn-confined-imp', name: 'imp', role: 'implementer', description: 'No confined tool.', brief: 'Inspect only.' }))
    expect(impSpawn.status).toBe('applied')
    const imp = impSpawn.state.members.find((member) => member.name === 'imp')
    await waitFor(() => frames.some((frame) => frame.role === 'implementer'))
    await actorHost.waitForTurns(imp.id)
    const impFrame = frames.find((frame) => frame.role === 'implementer')
    expect(impFrame.tools).not.toContain(CONFINED_SNAPSHOT_CHECK_TOOL_NAME)
    expect(impFrame.tools).not.toContain(WORKSPACE_CHECK_TOOL_NAME)
  })

  it.runIf(realEnvironment)('wrapper reads operator file and the real model tool call returns a real WSL confined snapshot receipt', async () => {
    const fixture = await gitFixture()
    const configFile = path.join(fixture.directory, 'operator-confined.json')
    const config = { version: 1, runtime: { node: trustedNode, sha256: runtimeDigest, ...(distribution && { distribution }) }, source: { kind: 'git-committed-revision', revision: fixture.revision }, checks, archiveDirectory: fixture.archiveDirectory, roles: ['test_engineer'] }
    await writeFile(configFile, JSON.stringify(config))
    const frames = []
    const toolMessages = []
    const approvals = []
    let step = 0
    const modelFactory = ({ role, capabilities }) => ({
      binding,
      async generate(request, emit) {
        const tools = request.tools ?? []
        frames.push({ role, tools: tools.map((tool) => tool.name) })
        request.onUsage?.({ attempt: 1, usage: { inputTokens: 5, outputTokens: 1, inputTokenSemantics: 'includes-cache' } })
        const last = request.messages.at(-1)
        if (last?.role === 'tool') toolMessages.push(last.content)
        if (step++ === 0) return { type: 'tools', calls: [{ id: 'real-c1', name: CONFINED_SNAPSHOT_CHECK_TOOL_NAME, argumentsJson: JSON.stringify({ checkId: 'confined-fixture' }) }] }
        emit('real done')
        return { type: 'end' }
      },
    })
    // Build supervisor around wrapper using the same workspace fixture.
    const ws = await localWorkspace(fixture.workspaceDir, { home: path.join(fixture.directory, 'home') })
    onTestFinished(() => ws.close())
    const target = sink()
    let actorHost
    let supervisor
    const reportFact = async (fact) => supervisor.report({ ...fact, expectedRevision: (await supervisor.replay()).revision })
    actorHost = await createConfinedTeammateActorHost({
      workspace: ws, root: { sessionId: SESSION, birth: BIRTH }, config: actorConfig, modelFactory, reportFact,
      confinedSnapshotEnvironment: { [CONFINED_SNAPSHOT_CHECK_CONFIG_ENV]: configFile },
      confinedSnapshotApproval: async (request, { signal }) => { signal.throwIfAborted(); approvals.push(request); return true },
    })
    onTestFinished(() => actorHost.close())
    const host = {
      launchMember: (effect) => actorHost.ports.launchMember(effect),
      deliverMessage: (effect) => effect.sessionId === SESSION ? target.deliverMessage(effect) : actorHost.ports.deliverMessage(effect),
      startTurn: (effect) => effect.sessionId === SESSION ? target.startTurn(effect) : actorHost.ports.startTurn(effect),
      interruptTurn: (effect) => effect.sessionId === SESSION ? target.interruptTurn(effect) : actorHost.ports.interruptTurn(effect),
    }
    supervisor = createTeammatesSupervisor({ storage: ws.storage, root: path.join(fixture.directory, 'ledger'), sessionId: SESSION, birth: BIRTH, config: actorConfig, host })
    const spawned = await supervisor.dispatch(ROOT_ACTOR, spawnCommand({ operationId: 'spawn-confined-real-1', name: 'checker', role: 'test_engineer', description: 'Real confined check.', brief: 'Run real confined check.' }))
    expect(spawned.status).toBe('applied')
    const checker = spawned.state.members.find((member) => member.name === 'checker')
    await waitFor(() => frames.length >= 1)
    const finished = await actorHost.waitForTurns(checker.id)
    expect(finished.errors).toEqual([])
    expect(frames[0].tools).toContain(CONFINED_SNAPSHOT_CHECK_TOOL_NAME)
    expect(frames[0].tools).not.toContain(WORKSPACE_CHECK_TOOL_NAME)
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({ checkId: 'confined-fixture', entry: 'checks/confined-fixture.mjs', revision: fixture.revision, unconfined: false, sourceKind: 'git-committed-revision' })
    expect(approvals[0].confinement).toEqual(CONFINED_SNAPSHOT_CHECK_POLICY)
    expect(toolMessages).toHaveLength(1)
    const receipt = JSON.parse(toolMessages[0])
    expect(receipt).toMatchObject({ kind: CONFINED_SNAPSHOT_CHECK_KIND, checkId: 'confined-fixture', title: 'Confined snapshot fixture', unconfined: false, revision: fixture.revision, entry: 'checks/confined-fixture.mjs', launched: true, verdict: 'passed', exitCode: 0, terminalReason: 'natural-exit', treeDrained: true, confinement: CONFINED_SNAPSHOT_CHECK_POLICY })
    expect(receipt.runtimeSha256).toBe(runtimeDigest)
    expect(receipt.runtimeProfile).toMatchObject({ platform: 'linux', version: '24.22.3' })
    const tar = await readFile(path.join(fixture.archiveDirectory, receipt.sourceSha256 + '.tar'))
    expect(tar.length).toBe(receipt.sourceBytes)
    expect(await readFile(path.join(fixture.workspaceDir, 'fixture.txt'), 'utf8')).toBe('MUTABLE_DRIFT\n')
  }, 120000)

  it.runIf(realEnvironment)('pinned runtime digest mismatch fails closed with non-launched receipt and no unconfined fallback', async () => {
    const fixture = await gitFixture()
    const runtime = await createConfinedSnapshotCheckRuntime(runtimeOptions(fixture, { runtime: { node: trustedNode, sha256: '0'.repeat(64), ...(distribution && { distribution }) } }))
    const receipt = await runtime.run('confined-fixture')
    expect(receipt).toMatchObject({ kind: CONFINED_SNAPSHOT_CHECK_KIND, checkId: 'confined-fixture', unconfined: false, launched: false, verdict: 'unconfirmed', terminalReason: 'not-launched', exitCode: null, streams: null, diagnostic: 'VERIFY_RUNTIME_CHANGED' })
    expect(receipt.confinement).toEqual(CONFINED_SNAPSHOT_CHECK_POLICY)
  }, 120000)
})
