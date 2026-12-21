import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  createTeammateActorHost as publicCreateTeammateActorHost,
  createTeamBoardService,
  createTeammatesSupervisor,
  TEAMMATE_DEFAULT_MAX_TOOL_CALLS,
  localWorkspace,
  normalizeTeammateMaxToolCalls,
  withResource,
} from '@ih-neo/local-session'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { createTeammateActorHost } from '../src/teammates-actor-host.mjs'
import {
  BIRTH,
  CONFIG,
  ROOT_ACTOR,
  SESSION,
  spawnCommand,
  teammatesConfig,
} from './teammates-fixture.mjs'

const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }
const actorConfig = teammatesConfig({
  limits: { ...CONFIG.limits, maxMessageChars: 1024, maxSummaryChars: 1024 },
})

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for child actor turn.')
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

describe('C4 real child actor host', () => {
  it('runs real localWorkspace child sessions with role-scoped tools, host-origin input, approval, edit and usage facts', async () => {
    expect(publicCreateTeammateActorHost).toBe(createTeammateActorHost)
    const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-c4-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const workspaceDir = path.join(directory, 'workspace')
    await mkdir(workspaceDir)
    await writeFile(path.join(workspaceDir, 'task.txt'), 'hello\n')
    const ws = await localWorkspace(workspaceDir, { home: path.join(directory, 'home') })
    onTestFinished(() => ws.close())

    const ledgerRoot = path.join(directory, 'teammates-ledger')
    const sink = rootSink()
    const alphaFrames = []
    const betaFrames = []
    const approvals = []
    let alphaStep = 0
    let betaStep = 0
    let actorHost
    let supervisor
    const modelFactory = ({ name, role }) => {
      if (name === 'alpha') {
        return {
          binding,
          async generate(request, emit) {
            alphaFrames.push({
              role,
              tools: (request.tools ?? []).map((tool) => tool.name),
              messages: request.messages.length,
            })
            request.onUsage?.({
              attempt: 1,
              usage: { inputTokens: 10, outputTokens: 2, inputTokenSemantics: 'includes-cache' },
            })
            alphaStep++
            if (alphaStep === 1)
              return {
                type: 'tools',
                calls: [
                  {
                    id: 'alpha-read',
                    name: 'read_file',
                    argumentsJson: JSON.stringify({ path: 'task.txt' }),
                  },
                ],
              }
            if (alphaStep === 2) {
              const read = JSON.parse(request.messages.at(-1).content)
              return {
                type: 'tools',
                calls: [
                  {
                    id: 'alpha-edit',
                    name: 'edit_workspace_file',
                    argumentsJson: JSON.stringify({
                      path: 'task.txt',
                      version: read.version,
                      oldText: 'hello',
                      newText: 'world',
                    }),
                  },
                ],
              }
            }
            emit('edited task.txt')
            return { type: 'end' }
          },
        }
      }
      if (name === 'beta') {
        return {
          binding,
          async generate(request, emit) {
            betaFrames.push({
              role,
              tools: (request.tools ?? []).map((tool) => tool.name),
              messages: request.messages.length,
            })
            request.onUsage?.({
              attempt: 1,
              usage: { inputTokens: 10, outputTokens: 2, inputTokenSemantics: 'includes-cache' },
            })
            betaStep++
            if (betaStep === 1)
              return {
                type: 'tools',
                calls: [
                  {
                    id: 'beta-forbidden-edit',
                    name: 'edit_workspace_file',
                    argumentsJson: JSON.stringify({
                      path: 'task.txt',
                      version: 'forged',
                      oldText: 'world',
                      newText: 'hacked',
                    }),
                  },
                ],
              }
            emit('review complete')
            return { type: 'end' }
          },
        }
      }
      throw new Error(`Unexpected child ${name}`)
    }
    const reportFact = async (fact) => {
      const revision = (await supervisor.replay()).revision
      return supervisor.report({ ...fact, expectedRevision: revision })
    }
    const makeActorHost = () =>
      createTeammateActorHost({
        workspace: ws,
        root: { sessionId: SESSION, birth: BIRTH },
        config: actorConfig,
        modelFactory,
        reportFact,
        approveTool: async (call, ctx, effect, info) => {
          ctx.signal.throwIfAborted()
          approvals.push({ name: call.name, effect, role: info.role, canEdit: info.canEdit, roleCaps: [...info.capabilities] })
          if (effect === 'read') return 'allow'
          if (effect === 'write' && info.canEdit && ['create_workspace_file', 'edit_workspace_file'].includes(call.name))
            return 'allow'
          return 'deny'
        },
      })
    actorHost = makeActorHost()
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
      root: ledgerRoot,
      sessionId: SESSION,
      birth: BIRTH,
      config: actorConfig,
      host,
    })
    onTestFinished(() => actorHost.close())

    // Implementer child: real model loop reads a real workspace file, asks for the real edit tool,
    // receives role-scoped approval, changes the workspace file, and reports completion + known usage.
    const spawned = await supervisor.dispatch(ROOT_ACTOR, spawnCommand())
    expect(spawned.status).toBe('applied')
    const alpha = spawned.state.members.find((member) => member.name === 'alpha')
    await waitFor(() => alphaFrames.length >= 1)
    const firstAlphaTurn = await actorHost.waitForTurns(alpha.id)
    expect(firstAlphaTurn.errors).toEqual([])
    expect(actorHost.errors()).toEqual([])
    expect(firstAlphaTurn.terminalRecords).toHaveLength(1)
    const alphaTerminal = firstAlphaTurn.terminalRecords[0]
    expect(alphaTerminal).toMatchObject({
      memberId: alpha.id,
      role: 'implementer',
      status: 'completed',
      answer: 'edited task.txt',
      origin: { kind: 'host', purpose: 'teammate' },
      usage: { knownInputTokens: 30, outputTokens: 6, totalTokens: 36, steps: 3 },
      fact: { type: 'turn-completed', memberId: alpha.id },
    })
    expect(alphaFrames).toHaveLength(3)
    expect(alphaFrames[0].tools).toEqual(expect.arrayContaining(['read_file', 'edit_workspace_file', 'create_workspace_file']))
    expect(alphaFrames[0].tools).not.toContain('run_command')
    expect(await readFile(path.join(workspaceDir, 'task.txt'), 'utf8')).toBe('world\n')
    expect(approvals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'read_file', effect: 'read', role: 'implementer', canEdit: true }),
        expect.objectContaining({ name: 'edit_workspace_file', effect: 'write', role: 'implementer', canEdit: true }),
      ]),
    )
    expect(approvals.find((item) => item.name === 'edit_workspace_file').roleCaps).toContain('edit')

    const afterAlpha = await supervisor.inspect()
    expect(afterAlpha.state.members.find((member) => member.id === alpha.id)).toMatchObject({
      status: 'idle',
      activeTurnId: null,
      sessionId: alphaTerminal.fact.memberId ? expect.stringMatching(/^teammates-/) : expect.anything(),
    })
    expect(afterAlpha.state.receipts).toHaveLength(1)
    expect(JSON.parse(afterAlpha.state.receipts[0].summary)).toMatchObject({
      status: 'completed',
      answer: 'edited task.txt',
      usage: { knownInputTokens: 30, outputTokens: 6, totalTokens: 36 },
    })
    expect(sink.deliveries).toHaveLength(1)
    expect(sink.turns).toHaveLength(1)
    const alphaSessionId = actorHost.sessionIdFor(alpha.id)
    expect(alphaSessionId).toMatch(/^teammates-/)
    expect(sink.deliveries[0].body).toContain('edited task.txt')
    expect(afterAlpha.state.messages.filter((message) => message.kind === 'completion')).toHaveLength(1)

    // Resuming the same durable binding reopens the same child session; it does not create a second one.
    await actorHost.close()
    actorHost = makeActorHost()
    const resumed = await actorHost.ports.launchMember({
      type: 'launch-member',
      operationId: 'spawn-alpha-1',
      memberId: alpha.id,
      name: 'alpha',
      role: 'implementer',
      description: 'Implement slice A',
      brief: 'Read the design and implement slice A.',
      kind: 'fresh',
    })
    expect(resumed).toEqual({ sessionId: alphaSessionId })
    expect(actorHost.sessionIdFor(alpha.id)).toBe(alphaSessionId)
    const alphaHeader = await ws.location(alphaSessionId).read()
    expect(alphaHeader.header()).toMatchObject({ workspaceEdits: true, schema: 4 })
    await alphaHeader.close()

    // Reviewer child: workspaceEdits is absent, the request tool list has no write tools, and a
    // model attempt to call edit_workspace_file is unavailable without changing the workspace.
    const beforeBeta = (await supervisor.inspect()).revision
    const betaSpawn = await supervisor.dispatch(
      ROOT_ACTOR,
      spawnCommand({
        expectedRevision: beforeBeta,
        operationId: 'spawn-beta-1',
        name: 'beta',
        role: 'reviewer',
        description: 'Review task.txt',
        brief: 'Review the change.',
      }),
    )
    expect(betaSpawn.status).toBe('applied')
    const beta = betaSpawn.state.members.find((member) => member.name === 'beta')
    await waitFor(() => betaFrames.length >= 1)
    const firstBetaTurn = await actorHost.waitForTurns(beta.id)
    expect(firstBetaTurn.errors).toEqual([])
    expect(firstBetaTurn.terminalRecords).toHaveLength(1)
    expect(firstBetaTurn.terminalRecords[0]).toMatchObject({
      role: 'reviewer',
      status: 'completed',
      answer: 'review complete',
      origin: { kind: 'host', purpose: 'teammate' },
      usage: { knownInputTokens: 20, outputTokens: 4, totalTokens: 24, steps: 2 },
    })
    expect(betaFrames).toHaveLength(2)
    expect(betaFrames[0].tools).toEqual(expect.arrayContaining(['read_file', 'find_files', 'search_text']))
    expect(betaFrames[0].tools).not.toContain('edit_workspace_file')
    expect(betaFrames[0].tools).not.toContain('create_workspace_file')
    expect(betaFrames[1].tools).not.toContain('edit_workspace_file')
    expect(approvals.some((item) => item.role === 'reviewer' && item.effect === 'write')).toBe(false)
    expect(await readFile(path.join(workspaceDir, 'task.txt'), 'utf8')).toBe('world\n')
    const betaSessionId = actorHost.sessionIdFor(beta.id)
    const betaHeader = await ws.location(betaSessionId).read()
    expect(betaHeader.header().workspaceEdits).toBeUndefined()
    await betaHeader.close()

    // Both completion facts reached the supervisor and generated root-only completion effects via the test sink.
    const final = await supervisor.inspect()
    expect(final.state.receipts).toHaveLength(2)
    expect(final.state.receipts.every((receipt) => receipt.status === 'completed')).toBe(true)
    expect(sink.deliveries).toHaveLength(2)
    // Root was already running after alpha's completion, so beta's completion is queued without a new root turn.
    expect(sink.turns).toHaveLength(1)
    expect(actorHost.errors()).toEqual([])

    // A new task for the same bound member gets just this turn's costs.
    const follow = await supervisor.dispatch(ROOT_ACTOR, {
      type: 'send',
      expectedRevision: final.revision,
      messageId: 'verify-follow-up',
      target: { kind: 'name', name: 'alpha' },
      body: 'Report the final result without another tool call.',
    })
    expect(follow.status).toBe('applied')
    const reply = await actorHost.waitForTurns(alpha.id)
    expect(reply.errors).toEqual([])
    expect(alphaFrames).toHaveLength(4)
    expect(reply.terminalRecords.at(-1).usage).toMatchObject({
      knownInputTokens: 10, outputTokens: 2, totalTokens: 12, steps: 1,
    })
    const tail = (await supervisor.inspect()).state.receipts.at(-1)
    expect(JSON.parse(tail.summary).usage).toMatchObject({
      knownInputTokens: 10, outputTokens: 2, totalTokens: 12,
    })
  })

  it('maps supervisor interrupt-turn to real child session.cancel and aborts the active model turn', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-c4-cancel-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const workspaceDir = path.join(directory, 'workspace')
    await mkdir(workspaceDir)
    await writeFile(path.join(workspaceDir, 'task.txt'), 'hello\n')
    const ws = await localWorkspace(workspaceDir, { home: path.join(directory, 'home') })
    onTestFinished(() => ws.close())

    const ledgerRoot = path.join(directory, 'teammates-ledger')
    const sink = rootSink()
    let supervisor
    let modelStarted = 0
    let aborted = false
    let actorHost
    const reportFact = async (fact) => {
      const revision = (await supervisor.replay()).revision
      return supervisor.report({ ...fact, expectedRevision: revision })
    }
    actorHost = createTeammateActorHost({
      workspace: ws,
      root: { sessionId: SESSION, birth: BIRTH },
      config: actorConfig,
      modelFactory: () => ({
        binding,
        generate(request) {
          modelStarted++
          request.onUsage?.({
            attempt: 1,
            usage: { inputTokens: 5, outputTokens: 1, inputTokenSemantics: 'includes-cache' },
          })
          return new Promise((resolve, reject) => {
            const stop = () => {
              aborted = true
              reject(request.signal.reason ?? new Error('aborted'))
            }
            if (request.signal.aborted) stop()
            else request.signal.addEventListener('abort', stop, { once: true })
          })
        },
      }),
      reportFact,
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
      root: ledgerRoot,
      sessionId: SESSION,
      birth: BIRTH,
      config: actorConfig,
      host,
    })

    const spawned = await supervisor.dispatch(ROOT_ACTOR, spawnCommand())
    expect(spawned.status).toBe('applied')
    const alpha = spawned.state.members.find((member) => member.name === 'alpha')
    await waitFor(() => modelStarted === 1)
    expect(aborted).toBe(false)

    const interrupted = await supervisor.dispatch(ROOT_ACTOR, {
      type: 'interrupt',
      expectedRevision: 4,
      requestId: 'req-c4',
      target: { kind: 'name', name: 'alpha' },
    })
    expect(interrupted.status).toBe('applied')
    expect(aborted).toBe(true)
    expect(modelStarted).toBe(1)
    expect(actorHost.errors()).toEqual([])
    expect(interrupted.state.interrupts).toEqual([
      {
        requestId: 'req-c4',
        requestedBy: SESSION,
        targetId: alpha.id,
        turnId: spawned.state.messages.find((message) => message.kind === 'initial').id,
        status: 'interrupted',
      },
    ])
    expect(interrupted.state.receipts).toHaveLength(1)
    expect(interrupted.state.receipts[0]).toMatchObject({
      memberId: alpha.id,
      status: 'interrupted',
      summary: 'Cancelled child actor turn.',
    })
    expect(interrupted.state.members.find((member) => member.id === alpha.id)).toMatchObject({
      status: 'idle',
      activeTurnId: null,
    })
    expect(interrupted.state.messages.filter((message) => message.kind === 'completion')).toHaveLength(1)
    expect(sink.deliveries).toHaveLength(1)
    expect(sink.turns).toHaveLength(1)
    expect(actorHost.terminalFacts()).toEqual([])
    const remaining = await actorHost.waitForTurns(alpha.id)
    expect(remaining.errors).toEqual([])
  })

  it('maps child model tools strictly from effective read/search/edit capabilities and keeps test/diagnostic roles read-only', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-c6c-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const workspaceDir = path.join(directory, 'workspace')
    await mkdir(workspaceDir)
    await writeFile(path.join(workspaceDir, 'task.txt'), 'hello\n')
    const ws = await localWorkspace(workspaceDir, { home: path.join(directory, 'home') })
    onTestFinished(() => ws.close())
    const board = createTeamBoardService(ws.storage, path.join(directory, 'board'), {
      sessionId: SESSION,
      birth: BIRTH,
      config: { rootId: SESSION, rootName: 'lead', maxTasks: 2 },
      authorize: ws.assertWorkspace,
    })
    const frames = new Map()
    const teToolResults = []
    const modelFactory = ({ name, role, capabilities }) => {
      let step = 0
      return {
        binding,
        async generate(request, emit) {
          const tools = (request.tools ?? []).map((tool) => tool.name)
          frames.get(name).push({ role, capabilities: [...capabilities], tools })
          if (name === 'te' && step++ === 0) {
            return {
              type: 'tools',
              calls: [
                {
                  id: 'te-forbidden-edit',
                  name: 'edit_workspace_file',
                  argumentsJson: JSON.stringify({
                    path: 'task.txt',
                    version: 'forged',
                    oldText: 'hello',
                    newText: 'hacked',
                  }),
                },
              ],
            }
          }
          const last = request.messages.at(-1)
          if (name === 'te' && last?.role === 'tool') teToolResults.push(last.content)
          emit(name + ' done')
          return { type: 'end' }
        },
      }
    }
    let actorHost
    const sink = rootSink()
    let supervisor
    const reportFact = async (fact) => {
      const revision = (await supervisor.replay()).revision
      return supervisor.report({ ...fact, expectedRevision: revision })
    }
    const capabilityConfig = teammatesConfig({
      limits: { ...CONFIG.limits, maxMembers: 10, maxMessageChars: 1024, maxSummaryChars: 1024 },
      // Even if a host advertises every abstract capability, the actor host
      // only records and maps what it can actually enforce.
      rootAuthorizedCapabilities: [...CONFIG.rootAuthorizedCapabilities],
      availableCapabilities: [...CONFIG.availableCapabilities],
    })
    actorHost = createTeammateActorHost({
      workspace: ws,
      root: { sessionId: SESSION, birth: BIRTH },
      config: capabilityConfig,
      modelFactory,
      reportFact,
      taskBoard: board,
    })
    const host = {
      launchMember: (effect) => actorHost.ports.launchMember(effect),
      deliverMessage: (effect) =>
        effect.sessionId === SESSION ? sink.deliverMessage(effect) : actorHost.ports.deliverMessage(effect),
      startTurn: (effect) => (effect.sessionId === SESSION ? sink.startTurn(effect) : actorHost.ports.startTurn(effect)),
      interruptTurn: (effect) => actorHost.ports.interruptTurn(effect),
    }
    supervisor = createTeammatesSupervisor({
      storage: ws.storage,
      root: path.join(directory, 'ledger'),
      sessionId: SESSION,
      birth: BIRTH,
      config: capabilityConfig,
      host,
    })
    onTestFinished(() => actorHost.close())
    const roles = [
      ['te', 'test_engineer'],
      ['diag', 'diagnostician'],
      ['arch', 'architect'],
      ['imp', 'implementer'],
    ]
    for (const [name, role] of roles) {
      frames.set(name, [])
      const spawned = await supervisor.dispatch(
        ROOT_ACTOR,
        spawnCommand({
          expectedRevision: (await supervisor.replay()).revision,
          operationId: `spawn-${name}-1`,
          name,
          role,
          description: `${role} fixture`,
          brief: `Act as ${role}.`,
        }),
      )
      expect(spawned.status).toBe('applied')
      const member = spawned.state.members.find((item) => item.name === name)
      await waitFor(() => frames.get(name).length >= 1)
      const turn = await actorHost.waitForTurns(member.id)
      expect(turn.errors).toEqual([])
    }
    const boardNames = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']
    const readOnly = [...boardNames, 'find_files', 'read_file', 'read_git_changes', 'search_text'].sort()
    for (const name of ['te', 'diag', 'arch']) {
      const frame = frames.get(name)[0]
      expect(frame.capabilities).toEqual(['read', 'search'])
      expect(frame.tools.sort()).toEqual(readOnly)
      expect(frame.tools).not.toContain('edit_workspace_file')
      expect(frame.tools).not.toContain('create_workspace_file')
      expect(frame.tools.some((tool) => /test|typecheck|command/.test(tool))).toBe(false)
    }
    const implementer = frames.get('imp')[0]
    expect(implementer.capabilities).toEqual(['read', 'search', 'edit'])
    expect(implementer.tools.sort()).toEqual(
      [...readOnly, 'create_workspace_file', 'edit_workspace_file'].sort(),
    )
    expect(teToolResults).toHaveLength(1)
    expect(teToolResults[0]).toMatch(/not available/i)
    expect(await readFile(path.join(workspaceDir, 'task.txt'), 'utf8')).toBe('hello\n')
    const teMember = (await supervisor.inspect()).state.members.find((member) => member.name === 'te')
    const teSession = await ws.location(actorHost.sessionIdFor(teMember.id)).read()
    expect(teSession.header().workspaceEdits).toBeUndefined()
    await teSession.close()
    const impMember = (await supervisor.inspect()).state.members.find((member) => member.name === 'imp')
    const impSession = await ws.location(actorHost.sessionIdFor(impMember.id)).read()
    expect(impSession.header().workspaceEdits).toBe(true)
    await impSession.close()
  })

  it('enforces a host-owned maxToolCalls budget on a real child turn and fails truthfully with TOOL_CALL_LIMIT', async () => {
    expect(TEAMMATE_DEFAULT_MAX_TOOL_CALLS).toBe(40)
    expect(normalizeTeammateMaxToolCalls(undefined)).toBe(40)
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
      expect(() => normalizeTeammateMaxToolCalls(invalid)).toThrow(/maxToolCalls/)
      expect(() => createTeammateActorHost({ maxToolCalls: invalid })).toThrow(/maxToolCalls/)
    }
    const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-budget-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const workspaceDir = path.join(directory, 'workspace')
    await mkdir(workspaceDir)
    await writeFile(path.join(workspaceDir, 'task.txt'), 'hello\n')
    const ws = await localWorkspace(workspaceDir, { home: path.join(directory, 'home') })
    onTestFinished(() => ws.close())
    const requests = []
    const modelFactory = () => ({
      binding,
      async generate(request) {
        const tools = (request.tools ?? []).map((tool) => tool.name)
        requests.push({ tools })
        request.onUsage?.({
          attempt: 1,
          usage: { inputTokens: 4, outputTokens: 1, inputTokenSemantics: 'includes-cache' },
        })
        return {
          type: 'tools',
          calls: [
            {
              id: `loop-read-${requests.length}`,
              name: 'read_file',
              argumentsJson: JSON.stringify({ path: 'task.txt' }),
            },
          ],
        }
      },
    })
    const sink = rootSink()
    let supervisor
    let actorHost
    const reportFact = async (fact) => {
      const revision = (await supervisor.replay()).revision
      return supervisor.report({ ...fact, expectedRevision: revision })
    }
    actorHost = createTeammateActorHost({
      workspace: ws,
      root: { sessionId: SESSION, birth: BIRTH },
      config: actorConfig,
      modelFactory,
      reportFact,
      maxToolCalls: 2,
    })
    expect(actorHost.maxToolCalls).toBe(2)
    onTestFinished(() => actorHost.close())
    const host = {
      launchMember: (effect) => actorHost.ports.launchMember(effect),
      deliverMessage: (effect) =>
        effect.sessionId === SESSION ? sink.deliverMessage(effect) : actorHost.ports.deliverMessage(effect),
      startTurn: (effect) => (effect.sessionId === SESSION ? sink.startTurn(effect) : actorHost.ports.startTurn(effect)),
      interruptTurn: (effect) => actorHost.ports.interruptTurn(effect),
    }
    supervisor = createTeammatesSupervisor({
      storage: ws.storage,
      root: path.join(directory, 'ledger'),
      sessionId: SESSION,
      birth: BIRTH,
      config: actorConfig,
      host,
    })
    const spawned = await supervisor.dispatch(
      ROOT_ACTOR,
      spawnCommand({
        expectedRevision: 0,
        operationId: 'spawn-looper-1',
        name: 'looper',
        role: 'implementer',
        description: 'Loop reads until the host budget stops it',
        brief: 'Keep calling read_file forever.',
      }),
    )
    expect(spawned.status).toBe('applied')
    const alpha = spawned.state.members.find((member) => member.name === 'looper')
    await actorHost.waitForTurns(alpha.id)
    await waitFor(async () => (await supervisor.inspect()).state.receipts.length === 1)
    const inspected = await supervisor.inspect()
    expect(inspected.state.receipts[0]).toMatchObject({
      memberId: alpha.id,
      turnId: alpha.activeTurnId ?? expect.anything(),
      status: 'failed',
    })
    expect(JSON.parse(inspected.state.receipts[0].summary)).toMatchObject({
      status: 'failed',
      answer: null,
      code: 'TOOL_CALL_LIMIT',
    })
    expect(inspected.state.members.find((member) => member.id === SESSION)).toMatchObject({
      status: 'running',
      activeTurnId: 'root-turn-1',
    })
    expect(inspected.state.receipts.filter((receipt) => receipt.memberId === SESSION)).toEqual([])
    expect(requests.length).toBe(3)
    expect(requests[0].tools).toContain('read_file')
    expect(requests[1].tools).toContain('read_file')
    expect(requests[2].tools).toEqual([])
    const reader = await ws.location(actorHost.sessionIdFor(alpha.id)).read()
    const history = await withResource(reader, (log) => openTextEventHistory(log))
    expect(history.inputs).toHaveLength(1)
    expect(history.inputs[0]).toMatchObject({ status: 'failed', code: 'TOOL_CALL_LIMIT' })
    expect(actorHost.errors()).toEqual([])
  })

  it('propagates optional host-owned maxOutputTokens to child model context/binding/request and preserves omission', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-output-limit-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const workspaceDir = path.join(directory, 'workspace')
    await mkdir(workspaceDir)
    await writeFile(path.join(workspaceDir, 'task.txt'), 'hello\n')
    const ws = await localWorkspace(workspaceDir, { home: path.join(directory, 'home') })
    onTestFinished(() => ws.close())
    const runChild = async (label, maxOutputTokens) => {
      const seen = []
      let actorHost
      let supervisor
      const sink = rootSink()
      const reportFact = async (fact) => {
        const revision = (await supervisor.replay()).revision
        return supervisor.report({ ...fact, expectedRevision: revision })
      }
      actorHost = createTeammateActorHost({
        workspace: ws,
        root: { sessionId: SESSION, birth: BIRTH },
        config: actorConfig,
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        modelFactory: (context) => ({
          binding,
          async generate(request, emit) {
            seen.push({
              context: context.maxOutputTokens,
              request: request.maxOutputTokens,
            })
            emit('done')
            return { type: 'end' }
          },
        }),
        reportFact,
      })
      onTestFinished(() => actorHost.close())
      const host = {
        launchMember: (effect) => actorHost.ports.launchMember(effect),
        deliverMessage: (effect) =>
          effect.sessionId === SESSION ? sink.deliverMessage(effect) : actorHost.ports.deliverMessage(effect),
        startTurn: (effect) => (effect.sessionId === SESSION ? sink.startTurn(effect) : actorHost.ports.startTurn(effect)),
        interruptTurn: (effect) => actorHost.ports.interruptTurn(effect),
      }
      supervisor = createTeammatesSupervisor({
        storage: ws.storage,
        root: path.join(directory, label),
        sessionId: SESSION,
        birth: BIRTH,
        config: actorConfig,
        host,
      })
      const spawned = await supervisor.dispatch(
        ROOT_ACTOR,
        spawnCommand({
          expectedRevision: 0,
          operationId: `spawn-${label}-1`,
          name: `worker-${label}`,
          role: 'implementer',
          description: 'Output token limit fixture',
          brief: 'Reply concisely.',
        }),
      )
      expect(spawned.status).toBe('applied')
      const member = spawned.state.members.find((item) => item.name === `worker-${label}`)
      await actorHost.waitForTurns(member.id)
      return { actorHost, seen }
    }
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
      expect(() => createTeammateActorHost({ maxOutputTokens: invalid })).toThrow(/maxOutputTokens/)
    }
    const configured = await runChild('configured', 123)
    expect(configured.actorHost.maxOutputTokens).toBe(123)
    expect(configured.seen[0]).toEqual({ context: 123, request: 123 })
    const omitted = await runChild('omitted', undefined)
    expect(omitted.actorHost.maxOutputTokens).toBeUndefined()
    expect(omitted.seen[0]).toEqual({ context: undefined, request: undefined })
  })
})
