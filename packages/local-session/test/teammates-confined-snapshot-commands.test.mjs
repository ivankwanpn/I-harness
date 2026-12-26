import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  CONFINED_SNAPSHOT_COMMAND_KIND,
  CONFINED_SNAPSHOT_COMMAND_POLICY,
  CONFINED_SNAPSHOT_COMMAND_TOOL_NAME,
  CONFINED_SNAPSHOT_CHECK_CONFIG_ENV,
  CONFINED_SNAPSHOT_CHECK_TOOL_NAME,
  confinedSnapshotCommandPolicyDigest,
  createConfinedSnapshotCheckRuntimeFromEnv,
  createConfinedTeammateActorHost,
  createTeammateActorHost,
  createTeammatesSupervisor,
  localWorkspace,
  normalizeConfinedSnapshotCheckConfig,
} from '@ih-neo/local-session'
import { WORKSPACE_CHECK_TOOL_NAME } from '@ih-neo/workspace-checks'
import { BIRTH, CONFIG, ROOT_ACTOR, SESSION, spawnCommand, teammatesConfig } from './teammates-fixture.mjs'

const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }
const actorConfig = teammatesConfig({ limits: { ...CONFIG.limits, maxMembers: 10, maxMessageChars: 2048, maxSummaryChars: 2048 } })
const distribution = process.platform === 'win32' ? process.env.IH_NEO_TRUSTED_LINUX_DISTRO : undefined
const runtimeDigest = 'a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01'
const command = 'printf "CONFINED_SHELL_OK:"; cat fixture.txt'
const commands = [{ id: 'confined-shell-fixture', title: 'Confined snapshot shell fixture', command, timeoutMs: 30000 }]

async function gitFixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-confined-shell-actor-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const workspaceDir = path.join(directory, 'workspace')
  await mkdir(path.join(workspaceDir, 'checks'), { recursive: true })
  await writeFile(path.join(workspaceDir, 'fixture.txt'), 'committed-snapshot\n')
  for (const args of [['init', '-q'], ['config', 'user.email', 'fixture@example.invalid'], ['config', 'user.name', 'Fixture'], ['add', '.'], ['commit', '-q', '-m', 'fixture snapshot']]) {
    const result = spawnSync('git', args, { cwd: workspaceDir, encoding: 'utf8' })
    if (result.status !== 0) throw new Error('git fixture failed: ' + result.stderr)
  }
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: workspaceDir, encoding: 'utf8' }).stdout.trim()
  // Mutable workspace drift must never reach the captured committed snapshot.
  await writeFile(path.join(workspaceDir, 'fixture.txt'), 'MUTABLE_DRIFT\n')
  return { directory, workspaceDir, revision, archiveDirectory: path.join(directory, 'archives') }
}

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
    async deliverMessage() {
      const inputId = `root-input-${deliveries.length + 1}`
      deliveries.push(inputId)
      return { inputId }
    },
    async startTurn() {
      const turnId = `root-turn-${turns.length + 1}`
      turns.push(turnId)
      return { turnId }
    },
    async interruptTurn() { return { outcome: 'not-interrupted' } },
  }
}

function validRawConfig(revision, archiveDirectory) {
  return {
    version: 1,
    runtime: {
      node: '/opt/operator-pinned/node',
      sha256: runtimeDigest,
      ...(process.platform === 'win32' && { distribution: distribution ?? 'Ubuntu-24.04' }),
    },
    source: { kind: 'git-committed-revision', revision },
    commands,
    archiveDirectory,
    roles: ['test_engineer'],
  }
}

describe('operator-fixed confined snapshot shell command catalog', () => {
  it('accepts commands as a distinct fixed catalog and rejects every model-controlled command field', () => {
    const revision = 'a'.repeat(40)
    const raw = validRawConfig(revision, '/tmp/confined-shell-archives')
    const normalized = normalizeConfinedSnapshotCheckConfig(raw)
    expect(normalized.catalog).toEqual([])
    expect(normalized.commands).toEqual(commands)
    expect(Object.isFrozen(normalized.commands)).toBe(true)
    expect(Object.isFrozen(normalized.commands[0])).toBe(true)
    for (const change of [
      { argv: ['cat', 'secret'] },
      { env: { SECRET: 'model' } },
      { cwd: '/tmp' },
      { stdin: 'echo injected' },
      { entry: 'checks/evil.mjs' },
    ])
      expect(() => normalizeConfinedSnapshotCheckConfig({ ...raw, commands: [{ ...commands[0], ...change }] })).toThrow(/unsupported field/)
    for (const bad of [
      { ...commands[0], command: '' },
      { ...commands[0], command: ' \n\t' },
      { ...commands[0], command: 'a\0b' },
      { ...commands[0], command: '\ud800' },
      { ...commands[0], command: '€'.repeat(5462) },
      { ...commands[0], id: '../escape' },
      { ...commands[0], title: ' ' },
      { ...commands[0], timeoutMs: 0 },
      { ...commands[0], timeoutMs: 600001 },
      { ...commands[0], timeoutMs: 1.5 },
    ])
      expect(() => normalizeConfinedSnapshotCheckConfig({ ...raw, commands: [bad] })).toThrow(TypeError)
    expect(() => normalizeConfinedSnapshotCheckConfig({ ...raw, commands: [commands[0], { ...commands[0] }] })).toThrow(/unique/)
    expect(() => normalizeConfinedSnapshotCheckConfig({ ...raw, commands: [] })).toThrow(/commands/)
    expect(() => normalizeConfinedSnapshotCheckConfig({ ...raw, argv: ['evil'] })).toThrow(/unsupported field "argv"/)
    expect(() => normalizeConfinedSnapshotCheckConfig({
      ...raw,
      checks: [{ id: 'same-id', title: 'Same id', entry: 'checks/x.mjs' }],
      commands: [{ ...commands[0], id: 'same-id' }],
    })).toThrow(/collide/)
  })

  it('reads the operator env file, pins the captured revision, and passes only the exact catalog command to the adapter', async () => {
    const fixture = await gitFixture()
    const configFile = path.join(fixture.directory, 'operator-confined.json')
    await writeFile(configFile, JSON.stringify(validRawConfig(fixture.revision, fixture.archiveDirectory)))
    const plans = []
    const loaded = await createConfinedSnapshotCheckRuntimeFromEnv({
      env: { [CONFINED_SNAPSHOT_CHECK_CONFIG_ENV]: configFile },
      workspace: fixture.workspaceDir,
      async runSnapshotCommand(plan) {
        plans.push(plan)
        return { kind: CONFINED_SNAPSHOT_COMMAND_KIND, recipe: 'shell:command-v1', verdict: 'passed', launched: true }
      },
    })
    expect(loaded.roles).toEqual(['test_engineer'])
    expect(loaded.runtime.commandCatalog()).toEqual(commands)
    expect(loaded.runtime.catalog()).toEqual([])
    const approval = loaded.runtime.commandApprovalRequestFor(commands[0].id)
    expect(approval).toMatchObject({
      commandId: commands[0].id,
      title: commands[0].title,
      command,
      sourceKind: 'git-committed-revision',
      revision: fixture.revision,
      interactive: false,
      timeoutMs: 30000,
      unconfined: false,
      confinement: CONFINED_SNAPSHOT_COMMAND_POLICY,
      target: process.platform === 'win32'
        ? { platform: 'wsl2', distribution: distribution ?? 'Ubuntu-24.04' }
        : { platform: 'linux' },
      runtime: loaded.runtime.commandApprovalRequestFor(commands[0].id).runtime,
    })
    expect(approval.policyDigest).toBe(confinedSnapshotCommandPolicyDigest({
      operationId: `confined-snapshot-command:${commands[0].id}`,
      revision: fixture.revision,
      command,
      expectedRuntimeSha256: runtimeDigest,
      ...(process.platform === 'win32' && { distribution: distribution ?? 'Ubuntu-24.04' }),
    }))
    expect(loaded.runtime.commandApprovalRequestFor('missing')).toBeNull()
    const receipt = await loaded.runtime.runCommand(commands[0].id)
    expect(receipt).toMatchObject({
      kind: CONFINED_SNAPSHOT_COMMAND_KIND,
      commandId: commands[0].id,
      title: commands[0].title,
      unconfined: false,
      verdict: 'passed',
      launched: true,
    })
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({
      operationId: `confined-snapshot-command:${commands[0].id}`,
      revision: fixture.revision,
      command,
      timeoutMs: 30000,
      archiveDirectory: fixture.archiveDirectory,
      node: approval.runtime.node,
      expectedRuntimeSha256: runtimeDigest,
    })
    expect(plans[0]).not.toHaveProperty('argv')
    expect(plans[0]).not.toHaveProperty('env')
    expect(plans[0]).not.toHaveProperty('cwd')
    expect(plans[0]).not.toHaveProperty('stdin')
    expect(plans[0].source.revision).toBe(fixture.revision)
    expect([...plans[0].source.files]).toContain('fixture.txt')
    await expect(loaded.runtime.runCommand('missing')).rejects.toMatchObject({ code: 'INVALID_CONFINED_SNAPSHOT_COMMAND_ARGUMENT' })
  })
})

describe('confined snapshot shell command model-facing actor pathway', () => {
  it('advertises only the distinct commandId tool for approved roles, confirms each call freshly, and rejects injected command fields before runner/approval', async () => {
    const fixture = await gitFixture()
    const configFile = path.join(fixture.directory, 'operator-confined.json')
    await writeFile(configFile, JSON.stringify(validRawConfig(fixture.revision, fixture.archiveDirectory)))
    const plans = []
    const loaded = await createConfinedSnapshotCheckRuntimeFromEnv({
      env: { [CONFINED_SNAPSHOT_CHECK_CONFIG_ENV]: configFile },
      workspace: fixture.workspaceDir,
      async runSnapshotCommand(plan) {
        plans.push(plan)
        return {
          kind: CONFINED_SNAPSHOT_COMMAND_KIND,
          confinement: CONFINED_SNAPSHOT_COMMAND_POLICY,
          recipe: 'shell:command-v1',
          interactive: false,
          verdict: 'passed',
          launched: true,
          policyDigest: confinedSnapshotCommandPolicyDigest(plan),
        }
      },
    })
    const frames = []
    const toolMessages = []
    const approvals = []
    let delivered = 0
    const modelFactory = ({ role, capabilities }) => ({
      binding,
      async generate(request, emit) {
        const tools = request.tools ?? []
        frames.push({ role, capabilities: [...capabilities], tools: tools.map((tool) => tool.name), tool: tools.find((tool) => tool.name === CONFINED_SNAPSHOT_COMMAND_TOOL_NAME) })
        request.onUsage?.({ attempt: 1, usage: { inputTokens: 5, outputTokens: 1, inputTokenSemantics: 'includes-cache' } })
        const last = request.messages.at(-1)
        if (role !== 'test_engineer') {
          emit('done')
          return { type: 'end' }
        }
        if (last?.role === 'tool') {
          toolMessages.push(last.content)
          delivered++
        }
        if (delivered === 0) return { type: 'tools', calls: [{ id: 'c1', name: CONFINED_SNAPSHOT_COMMAND_TOOL_NAME, argumentsJson: JSON.stringify({ commandId: commands[0].id }) }] }
        if (delivered === 1) return { type: 'tools', calls: [{ id: 'c2', name: CONFINED_SNAPSHOT_COMMAND_TOOL_NAME, argumentsJson: JSON.stringify({ commandId: commands[0].id }) }] }
        if (delivered === 2) return { type: 'tools', calls: [{ id: 'c3', name: CONFINED_SNAPSHOT_COMMAND_TOOL_NAME, argumentsJson: JSON.stringify({ commandId: commands[0].id, command: 'cat /etc/passwd', argv: ['sh', '-c', 'id'], env: { X: '1' }, cwd: '/', stdin: 'echo x' }) }] }
        emit('done')
        return { type: 'end' }
      },
    })
    const ws = await localWorkspace(fixture.workspaceDir, { home: path.join(fixture.directory, 'home') })
    onTestFinished(() => ws.close())
    const target = sink()
    let actorHost
    let supervisor
    const reportFact = async (fact) => supervisor.report({ ...fact, expectedRevision: (await supervisor.replay()).revision })
    actorHost = createTeammateActorHost({
      workspace: ws, root: { sessionId: SESSION, birth: BIRTH }, config: actorConfig, modelFactory, reportFact,
      confinedSnapshotChecks: { runner: loaded.runtime, roles: [...loaded.roles] },
      approveTool: async (call, context, effect, info) => {
        context.signal.throwIfAborted()
        approvals.push({ name: call.name, effect, role: info.role, request: info.confinedSnapshotCommand ?? null })
        return call.name === CONFINED_SNAPSHOT_COMMAND_TOOL_NAME && effect === 'execute' && info.role === 'test_engineer' && info.confinedSnapshotCommand ? 'allow' : 'deny'
      },
    })
    onTestFinished(() => actorHost.close())
    const host = {
      launchMember: (effect) => actorHost.ports.launchMember(effect),
      deliverMessage: (effect) => effect.sessionId === SESSION ? target.deliverMessage(effect) : actorHost.ports.deliverMessage(effect),
      startTurn: (effect) => effect.sessionId === SESSION ? target.startTurn(effect) : actorHost.ports.startTurn(effect),
      interruptTurn: (effect) => effect.sessionId === SESSION ? target.interruptTurn(effect) : actorHost.ports.interruptTurn(effect),
    }
    supervisor = createTeammatesSupervisor({ storage: ws.storage, root: path.join(fixture.directory, 'ledger'), sessionId: SESSION, birth: BIRTH, config: actorConfig, host })
    const spawned = await supervisor.dispatch(ROOT_ACTOR, spawnCommand({ operationId: 'spawn-confined-shell-1', name: 'checker', role: 'test_engineer', description: 'Run confined shell.', brief: 'Run the fixed confined shell command.' }))
    expect(spawned.status).toBe('applied')
    const checker = spawned.state.members.find((member) => member.name === 'checker')
    await waitFor(() => frames.length >= 1)
    const finished = await actorHost.waitForTurns(checker.id)
    expect(finished.errors).toEqual([])
    expect(finished.terminalRecords[0].status).toBe('completed')
    expect(frames[0].tools).toContain(CONFINED_SNAPSHOT_COMMAND_TOOL_NAME)
    expect(frames[0].tools).not.toContain(CONFINED_SNAPSHOT_CHECK_TOOL_NAME)
    expect(frames[0].tools).not.toContain(WORKSPACE_CHECK_TOOL_NAME)
    expect(frames[0].tools).not.toContain('run_workspace_command')
    const tool = frames[0].tool
    expect(tool.description).toContain('CONFINED:')
    const schema = tool.inputSchema ?? tool.parameters ?? tool.input_schema
    expect(schema).toMatchObject({ type: 'object', properties: { commandId: { enum: [commands[0].id] } }, required: ['commandId'], additionalProperties: false })
    expect(Object.keys(schema.properties)).toEqual(['commandId'])
    expect(plans).toHaveLength(2)
    expect(plans.every((plan) => plan.command === command)).toBe(true)
    expect(approvals).toHaveLength(2)
    for (const approval of approvals) {
      expect(approval).toMatchObject({
        name: CONFINED_SNAPSHOT_COMMAND_TOOL_NAME,
        effect: 'execute',
        role: 'test_engineer',
        request: {
          commandId: commands[0].id,
          command,
          interactive: false,
          timeoutMs: 30000,
          unconfined: false,
          confinement: CONFINED_SNAPSHOT_COMMAND_POLICY,
          revision: fixture.revision,
        },
      })
      expect(approval.request.policyDigest).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(approvals[0].request).not.toBe(approvals[1].request)
    expect(toolMessages).toHaveLength(3)
    for (const message of toolMessages.slice(0, 2)) {
      const receipt = JSON.parse(message)
      expect(receipt).toMatchObject({
        kind: CONFINED_SNAPSHOT_COMMAND_KIND,
        confinement: CONFINED_SNAPSHOT_COMMAND_POLICY,
        commandId: commands[0].id,
        title: commands[0].title,
        unconfined: false,
        verdict: 'passed',
        launched: true,
      })
      expect(receipt.policyDigest).toBe(approvals[0].request.policyDigest)
    }
    expect(toolMessages[2]).not.toContain(CONFINED_SNAPSHOT_COMMAND_KIND)
    expect(toolMessages[2]).toMatch(/accepts exactly|declined|denied|not approved/i)

    const current = await supervisor.inspect()
    const impSpawn = await supervisor.dispatch(ROOT_ACTOR, spawnCommand({ expectedRevision: current.revision, operationId: 'spawn-confined-shell-imp', name: 'imp', role: 'implementer', description: 'No confined shell tool.', brief: 'Inspect only.' }))
    expect(impSpawn.status).toBe('applied')
    const imp = impSpawn.state.members.find((member) => member.name === 'imp')
    await waitFor(() => frames.some((frame) => frame.role === 'implementer'))
    await actorHost.waitForTurns(imp.id)
    const impFrame = frames.find((frame) => frame.role === 'implementer')
    expect(impFrame.tools).not.toContain(CONFINED_SNAPSHOT_COMMAND_TOOL_NAME)
    expect(impFrame.tools).not.toContain(CONFINED_SNAPSHOT_CHECK_TOOL_NAME)
    expect(impFrame.tools).not.toContain(WORKSPACE_CHECK_TOOL_NAME)
  })
})
