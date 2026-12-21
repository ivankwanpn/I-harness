import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  createTeammateActorHost,
  createTeammatesSupervisor,
  localWorkspace,
} from '@ih-neo/local-session'
import {
  WORKSPACE_CHECK_TOOL_NAME,
  WORKSPACE_CHECK_UNCONFINED_WARNING,
  createWorkspaceCheckRunner,
} from '@ih-neo/workspace-checks'
import { BIRTH, CONFIG, ROOT_ACTOR, SESSION, spawnCommand, teammatesConfig } from './teammates-fixture.mjs'

const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }
const actorConfig = teammatesConfig({
  limits: { ...CONFIG.limits, maxMembers: 10, maxMessageChars: 2048, maxSummaryChars: 2048 },
})

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for child actor turn or fixture.')
}

function rootSink() {
  const deliveries = []
  const turns = []
  return {
    deliveries,
    turns,
    async deliverMessage(effect) {
      const inputId = `root-input-${deliveries.length + 1}`
      deliveries.push({ inputId, body: effect.body, messageId: effect.messageId })
      return { inputId }
    },
    async startTurn(effect) {
      const turnId = `root-turn-${turns.length + 1}`
      turns.push({ turnId, memberId: effect.memberId })
      return { turnId }
    },
    async interruptTurn() {
      return { outcome: 'not-interrupted' }
    },
  }
}

const workerFixture = [
  "import { appendFileSync } from 'node:fs'",
  'appendFileSync(process.argv[2], "checked\\n")',
  'console.log("CHECK_RESULT passed=3 failed=0")',
  'console.error("fixture diagnostic")',
  'process.exit(0)',
  '',
].join('\n')

async function makeHarness({ modelFactory, workspaceChecks, approveTool, config = actorConfig }) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-workspace-checks-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const workspaceDir = path.join(directory, 'workspace')
  await mkdir(workspaceDir)
  await writeFile(path.join(workspaceDir, 'check-fixture.mjs'), workerFixture)
  const marker = path.join(directory, 'check-marker.txt')
  const ws = await localWorkspace(workspaceDir, { home: path.join(directory, 'home') })
  onTestFinished(() => ws.close())
  const resolvedChecks =
    typeof workspaceChecks === 'function' ? workspaceChecks({ directory, workspaceDir, marker, ws }) : workspaceChecks
  const sink = rootSink()
  let actorHost
  let supervisor
  const reportFact = async (fact) => {
    const revision = (await supervisor.replay()).revision
    return supervisor.report({ ...fact, expectedRevision: revision })
  }
  actorHost = createTeammateActorHost({
    workspace: ws,
    root: { sessionId: SESSION, birth: BIRTH },
    config,
    modelFactory,
    reportFact,
    ...(resolvedChecks !== undefined ? { workspaceChecks: resolvedChecks } : {}),
    ...(approveTool !== undefined ? { approveTool } : {}),
  })
  onTestFinished(() => actorHost.close())
  const host = {
    launchMember: (effect) => actorHost.ports.launchMember(effect),
    deliverMessage: (effect) =>
      effect.sessionId === SESSION ? sink.deliverMessage(effect) : actorHost.ports.deliverMessage(effect),
    startTurn: (effect) =>
      effect.sessionId === SESSION ? sink.startTurn(effect) : actorHost.ports.startTurn(effect),
    interruptTurn: (effect) =>
      effect.sessionId === SESSION ? sink.interruptTurn(effect) : actorHost.ports.interruptTurn(effect),
  }
  supervisor = createTeammatesSupervisor({
    storage: ws.storage,
    root: path.join(directory, 'ledger'),
    sessionId: SESSION,
    birth: BIRTH,
    config,
    host,
  })
  return { directory, workspaceDir, marker, ws, sink, actorHost, supervisor }
}

function fixtureRunner(ws, marker, approvals, decision = true) {
  return createWorkspaceCheckRunner({
    workspace: ws.workspace,
    checks: [
      {
        id: 'fixture-check',
        title: 'Fixture workspace checks',
        description: 'Runs the fixed local fixture.',
        argv: ['node', 'check-fixture.mjs', marker],
        timeoutMs: 5000,
      },
    ],
    approve: async (request) => {
      approvals.push(request)
      return typeof decision === 'function' ? decision(request) : decision
    },
    limits: { maxOutputBytes: 4096 },
  })
}

describe('E1 gated ordinary-workspace check pilot in the real child actor host', () => {

  it('preserves a failed check in the only completion notice if the lead interrupts the tester before its answer', async () => {
    let measured
    const approvals = []
    const h = await makeHarness({
      workspaceChecks: ({ ws, marker }) => ({
        runner: fixtureRunner(ws, marker, approvals), roles: ['test_engineer'], approve: () => true,
      }),
      modelFactory: () => ({
        binding,
        async generate(request) {
          const last = request.messages.at(-1)
          if (last.role !== 'tool') return {
            type: 'tools',
            calls: [{ name: WORKSPACE_CHECK_TOOL_NAME, id: 'before-stop',
              argumentsJson: JSON.stringify({ checkId: 'fixture-check' }) }],
          }
          measured = JSON.parse(last.content)
          return new Promise((resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
          })
        },
      }),
    })
    await writeFile(path.join(h.workspaceDir, 'check-fixture.mjs'), 'console.error("private diagnostic");process.exit(1)')
    const spawned = await h.supervisor.dispatch(ROOT_ACTOR, spawnCommand({ name: 'checker', role: 'test_engineer' }))
    expect(spawned.status).toBe('applied')
    await waitFor(() => measured)
    expect(measured).toMatchObject({ status: 'failed', exitCode: 1 })
    const result = await h.supervisor.dispatch(ROOT_ACTOR, {
      type: 'interrupt', expectedRevision: spawned.state.revision, requestId: 'stop-checker',
      target: { kind: 'name', name: 'checker' },
    })
    expect(result.status).toBe('applied')
    expect(result.state.receipts).toHaveLength(1)
    expect(result.state.receipts[0].status).toBe('interrupted')
    const summary = result.state.receipts[0].summary
    expect(summary).not.toContain('private diagnostic')
    expect(JSON.parse(summary)).toMatchObject({
      status: 'interrupted', answer: null,
      verification: { scope: 'turn', checks: [
        { tool: WORKSPACE_CHECK_TOOL_NAME, id: 'fixture-check', status: 'failed', exitCode: 1 },
      ], omitted: 0 },
    })
    expect(h.sink.deliveries).toHaveLength(1)
    expect(h.sink.deliveries[0].body).toBe(summary)
    expect(approvals).toHaveLength(1)
    expect(h.actorHost.errors()).toEqual([])
  }, 20000)

  it('advertises run_workspace_check only to the host-authorized test_engineer, executes the fixed command, and rejects invented arguments without execution', async () => {
    const frames = []
    const toolMessages = []
    let step = 0
    const runnerApprovals = []
    const toolApprovals = []
    let runner
    const modelFactory = ({ name, role, capabilities }) => {
      if (name === 'imp') {
        return {
          binding,
          async generate(request, emit) {
            frames.push({
              name,
              role,
              capabilities: [...capabilities],
              tools: (request.tools ?? []).map((tool) => tool.name),
            })
            request.onUsage?.({ attempt: 1, usage: { inputTokens: 2, outputTokens: 1, inputTokenSemantics: 'includes-cache' } })
            emit('implementer done')
            return { type: 'end' }
          },
        }
      }
      return {
        binding,
        async generate(request, emit) {
          const tools = request.tools ?? []
          frames.push({
            name,
            role,
            capabilities: [...capabilities],
            tools: tools.map((tool) => tool.name),
            checkTool: tools.find((tool) => tool.name === WORKSPACE_CHECK_TOOL_NAME),
          })
          request.onUsage?.({ attempt: 1, usage: { inputTokens: 10, outputTokens: 2, inputTokenSemantics: 'includes-cache' } })
          const last = request.messages.at(-1)
          if (last?.role === 'tool') toolMessages.push(last.content)
          if (step === 0) {
            step++
            return {
              type: 'tools',
              calls: [{ id: 'check-1', name: WORKSPACE_CHECK_TOOL_NAME, argumentsJson: JSON.stringify({ checkId: 'fixture-check' }) }],
            }
          }
          if (step === 1) {
            step++
            // A hostile/buggy model tries to smuggle command/args/cwd/env. Only checkId is accepted.
            return {
              type: 'tools',
              calls: [
                {
                  id: 'check-2',
                  name: WORKSPACE_CHECK_TOOL_NAME,
                  argumentsJson: JSON.stringify({
                    checkId: 'fixture-check',
                    command: 'node',
                    args: ['evil.mjs'],
                    cwd: '..',
                    env: { AWS_SECRET_ACCESS_KEY: 'leak' },
                    timeoutMs: 999999,
                    shell: true,
                  }),
                },
              ],
            }
          }
          emit('checker done')
          return { type: 'end' }
        },
      }
    }
    const harness = await makeHarness({
      modelFactory,
      workspaceChecks: ({ ws, marker }) => {
        runner = fixtureRunner(ws, marker, runnerApprovals, true)
        return { runner, catalog: runner.catalog(), roles: ['test_engineer'] }
      },
      approveTool: async (call, context, effect, info) => {
        context.signal.throwIfAborted()
        toolApprovals.push({
          name: call.name,
          effect,
          role: info.role,
          capabilities: [...info.capabilities],
          workspaceCheck: info.workspaceCheck ?? null,
        })
        if (
          effect === 'execute' &&
          call.name === WORKSPACE_CHECK_TOOL_NAME &&
          info.role === 'test_engineer' &&
          info.capabilities.includes('testExecute') &&
          info.workspaceCheck
        )
          return 'allow'
        return 'deny'
      },
    })
    const spawned = await harness.supervisor.dispatch(ROOT_ACTOR, spawnCommand({
      operationId: 'spawn-checker-1',
      name: 'checker',
      role: 'test_engineer',
      description: 'Run the fixed fixture check.',
      brief: 'Run the catalog check and report its receipt.',
    }))
    expect(spawned.status).toBe('applied')
    const checker = spawned.state.members.find((member) => member.name === 'checker')
    await waitFor(() => frames.length >= 1)
    const finished = await harness.actorHost.waitForTurns(checker.id)
    expect(finished.errors).toEqual([])
    expect(harness.actorHost.errors()).toEqual([])
    expect(finished.terminalRecords).toHaveLength(1)

    const checkerFrames = frames.filter((frame) => frame.name === 'checker')
    expect(checkerFrames).toHaveLength(3)
    expect(checkerFrames[0].role).toBe('test_engineer')
    expect(checkerFrames[0].capabilities).toEqual(['read', 'search', 'testExecute'])
    expect(checkerFrames[0].tools).toContain(WORKSPACE_CHECK_TOOL_NAME)
    expect(checkerFrames[0].tools).not.toContain('edit_workspace_file')
    expect(checkerFrames[0].tools).not.toContain('create_workspace_file')
    const checkTool = checkerFrames[0].checkTool
    expect(checkTool).toBeTruthy()
    expect(checkTool.description).toContain(WORKSPACE_CHECK_UNCONFINED_WARNING)
    const schema = checkTool.inputSchema ?? checkTool.parameters ?? checkTool.input_schema
    expect(schema).toMatchObject({
      type: 'object',
      properties: { checkId: { type: 'string', enum: ['fixture-check'] } },
      required: ['checkId'],
      additionalProperties: false,
    })
    expect(Object.keys(schema.properties)).toEqual(['checkId'])

    // Fresh human approval at the actor's normal requestApproval/approveTool gate sees the exact command.
    expect(toolApprovals).toHaveLength(1)
    expect(toolApprovals[0]).toMatchObject({
      name: WORKSPACE_CHECK_TOOL_NAME,
      effect: 'execute',
      role: 'test_engineer',
      capabilities: ['read', 'search', 'testExecute'],
      workspaceCheck: {
        checkId: 'fixture-check',
        title: 'Fixture workspace checks',
        description: 'Runs the fixed local fixture.',
        argv: [process.execPath, 'check-fixture.mjs', harness.marker],
        cwd: harness.ws.workspace,
        unconfined: true,
        warning: WORKSPACE_CHECK_UNCONFINED_WARNING,
      },
    })
    // The runner's own per-invocation human approval callback also saw the exact command once.
    expect(runnerApprovals).toHaveLength(1)
    expect(runnerApprovals[0]).toMatchObject({
      checkId: 'fixture-check',
      argv: [process.execPath, 'check-fixture.mjs', harness.marker],
      cwd: harness.ws.workspace,
      warning: WORKSPACE_CHECK_UNCONFINED_WARNING,
    })

    // The first call really executed the fixed fixture once and returned a truthful receipt.
    expect(await readFile(harness.marker, 'utf8')).toBe('checked\n')
    expect(toolMessages).toHaveLength(2)
    const receipt = JSON.parse(toolMessages[0])
    expect(receipt).toMatchObject({
      kind: 'workspace-check-receipt',
      unconfined: true,
      checkId: 'fixture-check',
      title: 'Fixture workspace checks',
      status: 'passed',
      exitCode: 0,
      signal: null,
      stdout: 'CHECK_RESULT passed=3 failed=0\n',
      stderr: 'fixture diagnostic\n',
      stdoutTruncated: false,
      stderrTruncated: false,
      truncated: false,
      closeObserved: true,
      cwd: harness.ws.workspace,
    })
    expect(JSON.parse(toolMessages[0]).argv).toEqual([process.execPath, 'check-fixture.mjs', harness.marker])
    expect(receipt.commandDigest).toMatch(/^[a-f0-9]{64}$/)

    // The second call invented command/args/cwd/env/timeout/shell: denied before approval, no spawn.
    expect(toolMessages[1]).not.toContain('workspace-check-receipt')
    expect(toolMessages[1]).toMatch(/declined|denied|deny|unavailable|not approved/i)
    expect(toolApprovals).toHaveLength(1)
    expect(runnerApprovals).toHaveLength(1)
    expect(await readFile(harness.marker, 'utf8')).toBe('checked\n')

    // Nested/real usage remains reported for the 3-step test_engineer turn (including the denied call).
    expect(finished.terminalRecords[0]).toMatchObject({
      memberId: checker.id,
      role: 'test_engineer',
      status: 'completed',
      answer: 'checker done',
      origin: { kind: 'host', purpose: 'teammate' },
      usage: { knownInputTokens: 30, outputTokens: 6, totalTokens: 36, steps: 3 },
      fact: { type: 'turn-completed', memberId: checker.id },
    })

    // Even with testExecute effective, an implementer not listed in workspaceChecks.roles gets no tool.
    const current = await harness.supervisor.inspect()
    const impSpawn = await harness.supervisor.dispatch(ROOT_ACTOR, spawnCommand({
      expectedRevision: current.revision,
      operationId: 'spawn-implementer-1',
      name: 'imp',
      role: 'implementer',
      description: 'Implement without workspace check tool.',
      brief: 'Do not run checks.',
    }))
    expect(impSpawn.status).toBe('applied')
    const imp = impSpawn.state.members.find((member) => member.name === 'imp')
    await waitFor(() => frames.some((frame) => frame.name === 'imp'))
    const impFinished = await harness.actorHost.waitForTurns(imp.id)
    expect(impFinished.errors).toEqual([])
    const impFrame = frames.find((frame) => frame.name === 'imp')
    expect(impFrame.capabilities).toContain('testExecute')
    expect(impFrame.tools).not.toContain(WORKSPACE_CHECK_TOOL_NAME)
    expect(await readFile(harness.marker, 'utf8')).toBe('checked\n')
    expect(harness.actorHost.errors()).toEqual([])
  })

  it('default child approval DENIES the workspace check with no runner invocation, no process and no marker', async () => {
    const frames = []
    const toolMessages = []
    const runnerApprovals = []
    let step = 0
    let runner
    const modelFactory = ({ role, capabilities }) => ({
      binding,
      async generate(request, emit) {
        frames.push({ role, capabilities: [...capabilities], tools: (request.tools ?? []).map((tool) => tool.name) })
        request.onUsage?.({ attempt: 1, usage: { inputTokens: 10, outputTokens: 2, inputTokenSemantics: 'includes-cache' } })
        const last = request.messages.at(-1)
        if (last?.role === 'tool') toolMessages.push(last.content)
        if (step++ === 0)
          return {
            type: 'tools',
            calls: [{ id: 'check-denied', name: WORKSPACE_CHECK_TOOL_NAME, argumentsJson: JSON.stringify({ checkId: 'fixture-check' }) }],
          }
        emit('checker denied done')
        return { type: 'end' }
      },
    })
    const harness = await makeHarness({
      modelFactory,
      workspaceChecks: ({ ws, marker }) => {
        // Runner approval would say yes, but the actor host's default approval must still deny.
        runner = fixtureRunner(ws, marker, runnerApprovals, true)
        return { runner, catalog: runner.catalog(), roles: ['test_engineer'] }
      },
      // No approveTool and no workspaceChecks.approve: defaultApprove must fail closed.
    })
    const spawned = await harness.supervisor.dispatch(ROOT_ACTOR, spawnCommand({
      operationId: 'spawn-checker-denied-1',
      name: 'checker',
      role: 'test_engineer',
      description: 'Attempt a workspace check without human approval callback.',
      brief: 'Try the check.',
    }))
    expect(spawned.status).toBe('applied')
    const checker = spawned.state.members.find((member) => member.name === 'checker')
    await waitFor(() => frames.length >= 1)
    const finished = await harness.actorHost.waitForTurns(checker.id)
    expect(finished.errors).toEqual([])
    expect(harness.actorHost.errors()).toEqual([])
    expect(frames[0].tools).toContain(WORKSPACE_CHECK_TOOL_NAME)
    expect(frames[0].capabilities).toEqual(['read', 'search', 'testExecute'])
    expect(frames).toHaveLength(2)
    expect(runnerApprovals).toHaveLength(0)
    expect(toolMessages).toHaveLength(1)
    expect(toolMessages[0]).not.toContain('workspace-check-receipt')
    expect(toolMessages[0]).toMatch(/declined|denied|deny|unavailable|not approved/i)
    await expect(readFile(harness.marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(finished.terminalRecords[0]).toMatchObject({
      status: 'completed',
      answer: 'checker denied done',
      usage: { knownInputTokens: 20, outputTokens: 4, totalTokens: 24, steps: 2 },
    })
  })

  it('does not advertise testExecute or run_workspace_check when the effective capabilities lack testExecute', async () => {
    const frames = []
    let runner
    const restrictedConfig = teammatesConfig({
      limits: { ...CONFIG.limits, maxMembers: 10, maxMessageChars: 2048, maxSummaryChars: 2048 },
      rootAuthorizedCapabilities: [...CONFIG.rootAuthorizedCapabilities],
      availableCapabilities: CONFIG.availableCapabilities.filter((capability) => capability !== 'testExecute'),
    })
    const modelFactory = ({ role, capabilities }) => ({
      binding,
      async generate(request, emit) {
        frames.push({ role, capabilities: [...capabilities], tools: (request.tools ?? []).map((tool) => tool.name) })
        request.onUsage?.({ attempt: 1, usage: { inputTokens: 5, outputTokens: 1, inputTokenSemantics: 'includes-cache' } })
        emit('restricted done')
        return { type: 'end' }
      },
    })
    const harness = await makeHarness({
      modelFactory,
      config: restrictedConfig,
      workspaceChecks: ({ ws, marker }) => {
        runner = fixtureRunner(ws, marker, [], true)
        return { runner, catalog: runner.catalog(), roles: ['test_engineer'] }
      },
    })
    const spawned = await harness.supervisor.dispatch(ROOT_ACTOR, spawnCommand({
      operationId: 'spawn-checker-restricted-1',
      name: 'checker',
      role: 'test_engineer',
      description: 'No testExecute in effective capabilities.',
      brief: 'Only inspect.',
    }))
    expect(spawned.status).toBe('applied')
    const checker = spawned.state.members.find((member) => member.name === 'checker')
    await waitFor(() => frames.length >= 1)
    const finished = await harness.actorHost.waitForTurns(checker.id)
    expect(finished.errors).toEqual([])
    expect(harness.actorHost.errors()).toEqual([])
    expect(frames[0].role).toBe('test_engineer')
    expect(frames[0].capabilities).toEqual(['read', 'search'])
    expect(frames[0].tools).not.toContain(WORKSPACE_CHECK_TOOL_NAME)
    expect(frames[0].tools.some((tool) => /check|test|command/.test(tool))).toBe(false)
    await expect(readFile(harness.marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
