import { getEventListeners } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createWorkspaceCheckRunner } from '@ih-neo/workspace-checks'
import {
  TEAMMATE_TOOL_NAMES as PUBLIC_TOOL_NAMES,
  TEAMMATES_POLICY_PROMPT,
  normalizeTeammateMaxOutputTokens,
  createTeammatesService as publicCreateTeammatesService,
  createTeammatesTools,
  localWorkspace,
} from '@ih-neo/local-session'
import { createTeammatesService } from '../src/teammates-service.mjs'
import { TEAMMATE_TOOL_NAMES } from '../src/teammates-tools.mjs'
import {
  BIRTH,
  CONFIG,
  SESSION,
  teammatesConfig,
} from './teammates-fixture.mjs'

const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }
const actorConfig = teammatesConfig({
  limits: { ...CONFIG.limits, maxMessageChars: 2048, maxSummaryChars: 1024 },
})

async function waitFor(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`Timed out waiting for ${label}.`)
}

function createRootSink() {
  const rootInputs = []
  const rootTurns = []
  let held = null
  return {
    rootInputs,
    rootTurns,
    get held() {
      return held
    },
    holdNextDelivery() {
      let release
      const promise = new Promise((resolve) => {
        release = resolve
      })
      const hold = { started: false, released: false, promise }
      held = hold
      onTestFinished(() => {
        if (!hold.released) {
          hold.released = true
          release()
        }
      })
      return () => {
        if (hold.released) return
        hold.released = true
        release()
      }
    },
    async deliverMessage(effect) {
      if (held && !held.started) {
        const active = held
        active.started = true
        await active.promise
        if (held === active) held = null
      }
      const input = {
        inputId: `root-input-${rootInputs.length + 1}`,
        messageId: effect.messageId,
        deliveryKey: effect.deliveryKey,
        body: effect.body,
        from: effect.fromMemberId,
        committed: true,
      }
      rootInputs.push(input)
      return { inputId: input.inputId }
    },
    async startTurn(effect) {
      const turn = { turnId: `root-turn-${rootTurns.length + 1}`, memberId: effect.memberId }
      rootTurns.push(turn)
      return { turnId: turn.turnId }
    },
  }
}

async function setup({ config = actorConfig, workspaceChecks } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-c5-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const workspaceDir = path.join(directory, 'workspace')
  await mkdir(workspaceDir)
  await writeFile(path.join(workspaceDir, 'task.txt'), 'hello\n')
  const ws = await localWorkspace(workspaceDir, { home: path.join(directory, 'home') })
  onTestFinished(() => ws.close())
  const ledgerRoot = path.join(directory, 'teammates-ledger')
  const rootSink = createRootSink()
  const frames = []
  const approvals = []
  const generateCalls = []
  const promptsByInput = new Map()
  let slowStarted = 0
  let slowAborted = false
  const modelFactory = ({ name, role }) => {
    const steps = new Map()
    return {
      binding,
      async generate(request, emit) {
        generateCalls.push({ name, role, inputId: request.inputId })
        if (!steps.has(request.inputId)) {
          const last = request.messages.at(-1)
          promptsByInput.set(request.inputId, last?.role === 'user' && typeof last.content === 'string' ? last.content : '')
          steps.set(request.inputId, 0)
        }
        const step = steps.get(request.inputId) + 1
        steps.set(request.inputId, step)
        const prompt = promptsByInput.get(request.inputId) ?? ''
        const tools = (request.tools ?? []).map((tool) => tool.name)
        frames.push({ name, role, inputId: request.inputId, step, prompt, tools, sessionId: request.sessionId,
          prior: request.messages.slice(request.historyMessageOffset ?? 0, request.historyMessageCount).map(m => m.content) })
        request.onUsage?.({
          attempt: 1,
          usage: { inputTokens: 10, outputTokens: 2, inputTokenSemantics: 'includes-cache' },
        })
        if (name === 'slow') {
          if (step === 1) slowStarted++
          return new Promise((resolve, reject) => {
            const stop = () => {
              slowAborted = true
              reject(request.signal.reason ?? new Error('aborted'))
            }
            if (request.signal.aborted) stop()
            else request.signal.addEventListener('abort', stop, { once: true })
          })
        }
        if (name === 'truncated')
          throw Object.assign(new Error('output was truncated'), { code: 'MODEL_TRUNCATED' })
        if (role === 'implementer') {
          const edits = prompt.includes('Edit task.txt')
          if (edits && step === 1)
            return {
              type: 'tools',
              calls: [{ id: 'alpha-read', name: 'read_file', argumentsJson: JSON.stringify({ path: 'task.txt' }) }],
            }
          if (edits && step === 2) {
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
          emit(edits ? 'edited task.txt' : 'follow-up handled')
          return { type: 'end' }
        }
        if (role === 'reviewer') {
          const isReview = prompt.includes('Review the changed')
          if (isReview && step === 1)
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
          emit(isReview ? 'findings: task.txt is world and approved' : 'reviewer ready')
          return { type: 'end' }
        }
        emit('done')
        return { type: 'end' }
      },
    }
  }
  const makeService = () =>
    createTeammatesService({
      workspace: ws,
      root: { sessionId: SESSION, birth: BIRTH, memberId: SESSION },
      config,
      workspaceChecks: workspaceChecks?.(ws),
      ledgerRoot,
      modelFactory,
      rootSink,
      approveTool: async (call, ctx, effect, info) => {
        ctx.signal.throwIfAborted()
        approvals.push({ name: call.name, effect, role: info.role, canEdit: info.canEdit })
        if (effect === 'read') return 'allow'
        if (effect === 'write' && info.canEdit && ['create_workspace_file', 'edit_workspace_file'].includes(call.name))
          return 'allow'
        return 'deny'
      },
    })
  const service = await makeService()
  onTestFinished(() => service.close())
  const tools = createTeammatesTools(service, {
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
    pollMs: 5,
  })
  const byName = Object.fromEntries(tools.map((tool) => [tool.definition.name, tool]))
  const ctx = (callId) => ({
    sessionId: SESSION,
    inputId: 'root-turn-1',
    start: 1,
    request: 1,
    callId,
    signal: new AbortController().signal,
  })
  async function run(name, args, callId, selected = byName, id = { service }) {
    const result = await selected[name].execute(args, ctx(callId))
    let value
    try {
      value = JSON.parse(result.content)
    } catch {
      value = undefined
    }
    return { result, value, service: id.service }
  }
  return {
    directory,
    workspaceDir,
    ws,
    ledgerRoot,
    rootSink,
    frames,
    approvals,
    generateCalls,
    get slowStarted() {
      return slowStarted
    },
    get slowAborted() {
      return slowAborted
    },
    makeService,
    service,
    tools,
    byName,
    run,
    ctx,
  }
}

describe('C5a root-facing teammate service and model tools', () => {
  it.each(['tool', 'service'])('does not start an independent task via inherited %s fields', async mode => {
    const f = await setup()
    const target = 'peer'
    await f.service.spawn({ role: 'reviewer', name: target, description: 'review', prompt: 'remember', operationId: 'first' })
    const wait = () => f.service.waitAgent({ targets: [target], timeoutMs: 5000 })
    expect((await wait()).timedOut).toBe(false)
    const args = Object.assign(Object.create({ newTask: true }), { target, message: 'follow' })
    if (mode === 'tool') {
      const reply = await f.run('send_message', args, 'inherited')
      expect(reply.value).toMatchObject({ accepted: true })
      expect(reply.value).not.toHaveProperty('newTask')
    } else {
      await f.service.send(Object.assign(args, { messageId: 'inherited' }))
    }
    expect((await wait()).timedOut).toBe(false)
    expect(f.frames.at(-1).prior).toContain('remember')
  })

  it('isolates a new task on the same child, then continues it after cold restore without losing evidence', async () => {
    const f = await setup()
    const target = 'reader'
    const api = f.byName.send_message
    expect(api.definition.inputSchema.properties.newTask.type).toBe('boolean')
    const settle = async (service, n) => {
      const r = await service.waitAgent({ targets: [target], timeoutMs: 5000 })
      expect(r.timedOut).toBe(false)
      expect(r.agents[0].lastReceipt.status).toBe('completed')
      await waitFor(() => f.rootSink.rootInputs.length === n)
      return r.agents[0]
    }
    await f.service.spawn({ role: 'reviewer', name: target, description: 'review', prompt: 'OLD_ONLY', operationId: 'original' })
    const child = await settle(f.service, 1)
    const send = (message, callId, extra) => f.run('send_message', { target, message, ...extra }, callId)
    expect((await send('invalid', 'bad', { newTask: 'true' })).result.errorCode).toBe('INVALID_TEAMMATE_ARGUMENT')
    await send('newTask: true', 'plain', { newTask: false })
    await settle(f.service, 2)
    expect(f.frames.at(-1).prior).toContain('OLD_ONLY')
    const cut = await send('EXPLICIT_HANDOFF', 'reset', { newTask: true })
    expect(cut.value).toMatchObject({ accepted: true, newTask: true })
    expect((await settle(f.service, 3)).id).toBe(child.id)
    const isolated = f.frames.at(-1)
    expect(isolated.prior).toEqual([])
    expect(isolated.prompt).toBe('EXPLICIT_HANDOFF')
    expect(isolated.tools).not.toContain('edit_workspace_file')
    expect(isolated.tools).not.toContain('read_history')
    await send('same task', 'next')
    await settle(f.service, 4)
    expect(f.frames.at(-1).prior).toContain('EXPLICIT_HANDOFF')
    expect(f.frames.at(-1).prior).not.toContain('OLD_ONLY')
    await f.service.close()
    const cold = await f.makeService()
    onTestFinished(() => cold.close())
    const state = (await cold.inspect()).state
    expect(state.messages.find(m => m.id === cut.value.messageId).newTask).toBe(true)
    expect(state.messages.some(m => m.body === 'OLD_ONLY')).toBe(true)
    expect(state.receipts.filter(r => r.memberId === child.id)).toHaveLength(4)
    await cold.send({ target, message: 'after restart', messageId: 'cold' })
    expect((await settle(cold, 5)).id).toBe(child.id)
    expect(f.frames.at(-1).prior).toContain('EXPLICIT_HANDOFF')
    expect(f.frames.at(-1).prior).toContain('same task')
    expect(f.frames.at(-1).prior).not.toContain('OLD_ONLY')
    expect(new Set(f.frames.map(r => r.sessionId)).size).toBe(1)
    expect(f.frames).toHaveLength(5)
  })

  it('runs the integrated root tool workflow over real child sessions, then rehydrates without duplicate effects', async () => {
    expect(publicCreateTeammatesService).toBe(createTeammatesService)
    expect(PUBLIC_TOOL_NAMES).toBe(TEAMMATE_TOOL_NAMES)
    expect(TEAMMATE_TOOL_NAMES).toEqual(['subagent', 'list_agents', 'send_message', 'wait_agent', 'interrupt_agent'])
    const f = await setup()
    for (const name of TEAMMATE_TOOL_NAMES) expect(f.byName[name].definition.name).toBe(name)
    expect(f.byName.subagent.definition.inputSchema).toMatchObject({
      required: ['role', 'description', 'prompt'],
      additionalProperties: false,
    })
    expect(Object.keys(f.byName.subagent.definition.inputSchema.properties)).toEqual([
      'role',
      'description',
      'prompt',
      'name',
    ])
    expect(f.byName.send_message.definition.inputSchema.properties).not.toHaveProperty('actor')
    expect(f.byName.subagent.definition.description).toMatch(/acceptance only, not completion/i)

    // Model-supplied identity/grant/owner fields are rejected before any command is built.
    const spoof = await f.run(
      'subagent',
      { role: 'implementer', description: 'x', prompt: 'Edit task.txt', actor: { kind: 'member', id: 'forged' }, ownerId: 'forged', grants: ['edit'] },
      'call-spoof',
    )
    expect(spoof.result.errorCode).toBe('INVALID_TEAMMATE_ARGUMENT')
    const wrongSession = await f.byName.list_agents.execute({}, { ...f.ctx('wrong-session'), sessionId: 'someone-else' })
    expect(wrongSession.errorCode).toBe('TEAMMATE_SESSION_MISMATCH')
    expect((await f.service.listAgents()).agents).toHaveLength(1)

    // 1. subagent: durable acceptance, real implementer edit via localWorkspace.
    const spawned = await f.run(
      'subagent',
      { role: 'implementer', description: 'Implement the fixture edit', prompt: 'Edit task.txt by replacing hello with world.', name: 'alpha' },
      'call-subagent-alpha',
    )
    expect(spawned.result.errorCode).toBeUndefined()
    expect(spawned.value).toMatchObject({
      accepted: true,
      status: 'applied',
      member: { name: 'alpha', role: 'implementer', isRoot: false },
    })
    expect(spawned.value.note).toMatch(/not a completion claim/i)
    const waitedAlpha = await f.run('wait_agent', { targets: ['alpha'], timeoutMs: 1500 }, 'call-wait-alpha-initial')
    expect(waitedAlpha.result.errorCode).toBeUndefined()
    expect(waitedAlpha.value).toMatchObject({ timedOut: false, agents: [expect.objectContaining({ name: 'alpha', status: 'idle' })] })
    await waitFor(() => f.rootSink.rootInputs.length === 1, 'alpha initial root ack')
    expect(await readFile(path.join(f.workspaceDir, 'task.txt'), 'utf8')).toBe('world\n')
    expect(f.frames.find((frame) => frame.name === 'alpha')?.tools).toEqual(
      expect.arrayContaining(['read_file', 'edit_workspace_file', 'create_workspace_file']),
    )
    expect(f.approvals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'edit_workspace_file', effect: 'write', role: 'implementer', canEdit: true }),
      ]),
    )
    expect(f.rootSink.rootInputs).toHaveLength(1)
    expect(f.rootSink.rootInputs[0]).toMatchObject({ committed: true, inputId: 'root-input-1', from: expect.stringMatching(/^~tm-m-/) })
    expect(JSON.parse(f.rootSink.rootInputs[0].body)).toMatchObject({
      status: 'completed',
      answer: 'edited task.txt',
      usage: { knownInputTokens: 30, outputTokens: 6, totalTokens: 36 },
    })
    let inspected = await f.service.inspect()
    expect(inspected.state.messages.filter((message) => message.kind === 'completion' && message.from === spawned.value.member.id)).toEqual([
      expect.objectContaining({ status: 'acknowledged', delivery: { inputId: 'root-input-1', turnId: null } }),
    ])
    expect(inspected.state.receipts).toEqual([
      expect.objectContaining({ memberId: spawned.value.member.id, status: 'completed' }),
    ])

    // 2. list_agents: root plus idle child; read-only.
    const listed = await f.run('list_agents', {}, 'call-list-1')
    expect(listed.value).toMatchObject({
      root: { id: SESSION, name: 'lead', role: 'coordinator', status: 'running', isRoot: true },
      agents: expect.arrayContaining([expect.objectContaining({ name: 'alpha', role: 'implementer', status: 'idle' })]),
    })
    expect(listed.value.agents).toHaveLength(2)

    // 3. send_message to alpha and wait for the follow-up turn completion.
    const sentAlpha = await f.run(
      'send_message',
      { target: 'alpha', message: 'Follow up: confirm the task is complete.' },
      'call-send-alpha-followup',
    )
    expect(sentAlpha.value).toMatchObject({
      accepted: true,
      status: 'applied',
      messageId: expect.stringMatching(/^teammate-message-/),
      target: expect.objectContaining({ name: 'alpha' }),
    })
    expect(sentAlpha.value.note).toMatch(/does not claim/i)
    const waitedFollowup = await f.run('wait_agent', { targets: ['alpha'], timeoutMs: 1500 }, 'call-wait-alpha-followup')
    expect(waitedFollowup.value).toMatchObject({ timedOut: false, agents: [expect.objectContaining({ name: 'alpha', status: 'idle' })] })
    await waitFor(() => f.rootSink.rootInputs.length === 2, 'alpha follow-up root ack')
    expect(f.rootSink.rootInputs).toHaveLength(2)
    expect(JSON.parse(f.rootSink.rootInputs[1].body)).toMatchObject({ answer: 'follow-up handled' })
    expect(f.frames.some((frame) => frame.prompt.startsWith('Follow up:') && frame.step === 1)).toBe(true)

    // 4. Spawn reviewer, send the review task, observe findings and prove write tools were never offered.
    const spawnedBeta = await f.run(
      'subagent',
      { role: 'reviewer', description: 'Review the fixture change', prompt: 'Wait for the review task.', name: 'beta' },
      'call-subagent-beta',
    )
    expect(spawnedBeta.value).toMatchObject({ accepted: true, member: { name: 'beta', role: 'reviewer' } })
    const waitedBetaReady = await f.run('wait_agent', { targets: ['beta'], timeoutMs: 1500 }, 'call-wait-beta-ready')
    expect(waitedBetaReady.value).toMatchObject({ timedOut: false, agents: [expect.objectContaining({ name: 'beta', status: 'idle' })] })
    await waitFor(() => f.rootSink.rootInputs.length === 3, 'beta ready root ack')
    expect(f.rootSink.rootInputs).toHaveLength(3)
    const sentBeta = await f.run(
      'send_message',
      { target: 'beta', message: 'Review the changed task.txt and report findings.' },
      'call-send-beta-review',
    )
    expect(sentBeta.value).toMatchObject({ accepted: true, status: 'applied', target: expect.objectContaining({ name: 'beta' }) })
    const waitedBetaReview = await f.run('wait_agent', { targets: ['beta'], timeoutMs: 1500 }, 'call-wait-beta-review')
    expect(waitedBetaReview.value).toMatchObject({ timedOut: false, agents: [expect.objectContaining({ name: 'beta', status: 'idle' })] })
    await waitFor(() => f.rootSink.rootInputs.length === 4, 'beta review root ack')
    expect(f.rootSink.rootInputs).toHaveLength(4)
    expect(JSON.parse(f.rootSink.rootInputs[3].body)).toMatchObject({
      status: 'completed',
      answer: 'findings: task.txt is world and approved',
    })
    const reviewerFrames = f.frames.filter((frame) => frame.name === 'beta')
    expect(reviewerFrames.length).toBeGreaterThanOrEqual(3)
    for (const frame of reviewerFrames) {
      expect(frame.tools).not.toContain('edit_workspace_file')
      expect(frame.tools).not.toContain('create_workspace_file')
    }
    expect(reviewerFrames.some((frame) => frame.prompt.includes('Review the changed') && frame.step === 1)).toBe(true)
    expect(f.approvals.some((entry) => entry.role === 'reviewer' && entry.effect === 'write')).toBe(false)
    expect(await readFile(path.join(f.workspaceDir, 'task.txt'), 'utf8')).toBe('world\n')

    // 5. interrupt_agent through the root tool invokes real session.cancel and produces no duplicate facts.
    const spawnedSlow = await f.run(
      'subagent',
      { role: 'architect', description: 'Slow child', prompt: 'Hold until interrupted.', name: 'slow' },
      'call-subagent-slow',
    )
    expect(spawnedSlow.value.accepted).toBe(true)
    await waitFor(() => f.slowStarted === 1, 'slow child model request')
    const interrupted = await f.run('interrupt_agent', { target: 'slow' }, 'call-interrupt-slow')
    expect(interrupted.result.errorCode).toBeUndefined()
    expect(interrupted.value).toMatchObject({
      accepted: true,
      status: 'applied',
      requestId: expect.stringMatching(/^teammate-interrupt-/),
      target: expect.objectContaining({ name: 'slow', status: 'idle' }),
      interrupt: expect.objectContaining({ status: 'interrupted' }),
    })
    expect(f.slowAborted).toBe(true)
    expect(f.slowStarted).toBe(1)
    expect(f.rootSink.rootInputs).toHaveLength(5)
    inspected = await f.service.inspect()
    const slow = inspected.state.members.find((member) => member.name === 'slow')
    expect(inspected.state.receipts.filter((receipt) => receipt.memberId === slow.id)).toEqual([
      expect.objectContaining({ status: 'interrupted', summary: 'Cancelled child actor turn.' }),
    ])
    expect(inspected.state.messages.filter((message) => message.kind === 'completion' && message.from === slow.id)).toHaveLength(1)
    expect(inspected.dispatches.filter((entry) => entry.effectType === 'interrupt-turn')).toHaveLength(1)
    expect(inspected.effects).toEqual([])
    expect(inspected.unresolved).toEqual([])
    expect(inspected.errors ?? []).toEqual([])

    // 6. Restart/rehydration: rebuild from durable ledger and actor bindings without duplicate effects/dispatch.
    const beforeRestart = await f.service.inspect()
    const rootInputsBefore = f.rootSink.rootInputs.length
    const rootTurnsBefore = f.rootSink.rootTurns.length
    const generateBefore = f.generateCalls.length
    const completionCountBefore = beforeRestart.state.messages.filter((message) => message.kind === 'completion').length
    await f.service.close()
    const service2 = await f.makeService()
    onTestFinished(() => service2.close())
    const tools2 = createTeammatesTools(service2, {
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
      pollMs: 5,
    })
    const byName2 = Object.fromEntries(tools2.map((tool) => [tool.definition.name, tool]))
    const run2 = (name, args, callId) => f.run(name, args, callId, byName2, { service: service2 })
    // The durable members are still discoverable. No idle child holds a writer or model.
    expect(service2.restored).toEqual([])
    const afterRestart = await service2.inspect()
    expect(afterRestart.revision).toBe(beforeRestart.revision)
    expect(afterRestart.dispatches).toHaveLength(beforeRestart.dispatches.length)
    expect(afterRestart.state.receipts).toEqual(beforeRestart.state.receipts)
    expect(afterRestart.state.messages.filter((message) => message.kind === 'completion')).toHaveLength(completionCountBefore)
    expect(afterRestart.effects).toEqual([])
    expect(afterRestart.unresolved).toEqual([])
    expect(afterRestart.agents.map((agent) => [agent.name, agent.role, agent.status])).toEqual(
      beforeRestart.agents.map((agent) => [agent.name, agent.role, agent.status]),
    )
    expect(afterRestart.root).toEqual(beforeRestart.root)
    expect(f.rootSink.rootInputs).toHaveLength(rootInputsBefore)
    expect(f.rootSink.rootTurns).toHaveLength(rootTurnsBefore)
    expect(f.generateCalls).toHaveLength(generateBefore)
    const listedAfterRestart = await run2('list_agents', {}, 'call-list-after-restart')
    expect(listedAfterRestart.value).toMatchObject({
      root: beforeRestart.root,
      agents: expect.arrayContaining([
        expect.objectContaining({ name: 'alpha', status: 'idle' }),
        expect.objectContaining({ name: 'beta', status: 'idle' }),
        expect.objectContaining({ name: 'slow', status: 'idle' }),
      ]),
    })

    // Resumed actor still handles a new host-origin turn on the same durable child session.
    const sentAfterRestart = await run2(
      'send_message',
      { target: 'alpha', message: 'Follow up after restart.' },
      'call-send-alpha-after-restart',
    )
    expect(sentAfterRestart.value).toMatchObject({ accepted: true, status: 'applied' })
    const waitedAfterRestart = await run2(
      'wait_agent',
      { targets: ['alpha'], timeoutMs: 1500 },
      'call-wait-alpha-after-restart',
    )
    expect(waitedAfterRestart.value).toMatchObject({
      timedOut: false,
      agents: [expect.objectContaining({ name: 'alpha', status: 'idle' })],
    })
    await waitFor(() => f.rootSink.rootInputs.length === rootInputsBefore + 1, 'post-restart root ack')
    expect(f.rootSink.rootInputs).toHaveLength(rootInputsBefore + 1)
    expect(f.frames.some((frame) => frame.prompt === 'Follow up after restart.' && frame.name === 'alpha')).toBe(true)
    expect(await readFile(path.join(f.workspaceDir, 'task.txt'), 'utf8')).toBe('world\n')
    const final = await service2.inspect()
    expect(final.revision).toBeGreaterThan(afterRestart.revision)
    expect(final.effects).toEqual([])
    expect(final.unresolved).toEqual([])
    expect(final.state.receipts.at(-1)).toMatchObject({
      memberId: spawned.value.member.id,
      status: 'completed',
    })
  }, 15_000)

  it('wait_agent returns timedOut and observes pending root mail without consuming it until the sink commits the ack', async () => {
    const f = await setup()
    const immediate = await f.run('wait_agent', { timeoutMs: 0 }, 'call-wait-empty')
    expect(immediate.result.errorCode).toBeUndefined()
    expect(immediate.value).toMatchObject({ timedOut: true, messages: [] })

    const release = f.rootSink.holdNextDelivery()
    const spawned = await f.run(
      'subagent',
      { role: 'implementer', description: 'Implement before ack', prompt: 'Edit task.txt by replacing hello with world.', name: 'alpha' },
      'call-subagent-held',
    )
    expect(spawned.value.accepted).toBe(true)
    await waitFor(() => f.rootSink.held?.started === true, 'held root delivery')
    // The completion fact and pending root message are durable, while the root sink has not yet committed its ack.
    const first = await f.service.waitAgent({ timeoutMs: 0 })
    expect(first.timedOut).toBe(false)
    expect(first.messages).toHaveLength(1)
    expect(first.messages[0]).toMatchObject({ kind: 'completion', to: SESSION, status: 'pending', delivery: null })
    expect(first.agents).toEqual([expect.objectContaining({ name: 'alpha', status: 'idle' })])
    const summary = first.agents[0].lastReceipt.summary
    expect(first.messages[0]).toMatchObject({ body: summary, completion: { outcome: 'completed', summary } })

    const compact = await f.run('wait_agent', { targets: ['alpha'], timeoutMs: 0 }, 'wait-compact')
    expect(compact.value.agents).toEqual(first.agents)
    expect(JSON.parse(compact.value.agents[0].lastReceipt.summary).answer).toBe('edited task.txt')
    expect(compact.result.content.match(/edited task\.txt/g)).toHaveLength(1)
    const ref = 'agents[0].lastReceipt.summary'
    expect(compact.value.messages[0]).toMatchObject({
      id: first.messages[0].id, from: spawned.value.member.id, kind: 'completion', to: SESSION,
      status: 'pending', delivery: null, bodyRef: ref, completion: { outcome: 'completed', summaryRef: ref },
    })
    expect(compact.value.messages[0]).not.toHaveProperty('body')
    expect(compact.value.messages[0].completion).not.toHaveProperty('summary')
    const full = await f.run('wait_agent', { timeoutMs: 0, fullDetails: true }, 'wait-full')
    expect(full.value).toEqual(first)
    expect(compact.result.content.length).toBeLessThan(full.result.content.length)

    const second = await f.service.waitAgent({ timeoutMs: 0 })
    expect(second.messages).toEqual(first.messages)
    expect(second.revision).toBe(first.revision)
    expect(f.rootSink.rootInputs).toHaveLength(0)

    release()
    await waitFor(() => f.rootSink.rootInputs.length === 1, 'committed root ack')
    await waitFor(async () => {
      const state = (await f.service.listAgents()).revision
      return state >= first.revision && (await f.service.waitAgent({ timeoutMs: 0 })).messages.length === 0
    }, 'supervisor message-acked')
    const afterAck = await f.service.inspect()
    const completion = afterAck.state.messages.find((message) => message.kind === 'completion')
    expect(completion).toMatchObject({
      status: 'acknowledged',
      delivery: { inputId: 'root-input-1', turnId: null },
    })
    expect(afterAck.state.receipts).toHaveLength(1)
    expect(afterAck.effects).toEqual([])
    expect(afterAck.unresolved).toEqual([])
  })

  it('wait_agent preserves progress, earlier mail and failure metadata, referencing only exact text', async () => {
    const summary = JSON.stringify({ status: 'failed', code: 'MODEL_TRUNCATED' })
    const earlier = summary.replace(',', ', ')
    const receipt = { turnId: 'latest', status: 'failed', failureCode: 'MODEL_TRUNCATED', summary }
    const blocked = { id: 'beta', blocked: true, lastReceipt: receipt }
    const brief = { id: 'alpha', lastReceipt: { turnId: 'old', status: 'failed', summaryOmitted: true } }
    const progress = { kind: 'message', from: 'beta', body: '{"kind":"progress","message":"Checking"}', completion: null }
    const completion = (from, body) => ({ kind: 'completion', from, body, completion: { outcome: 'failed', summary: body } })
    const noSummary = { kind: 'completion', from: 'beta', body: 'failed', completion: { outcome: 'failed', summary: null } }
    const raw = {
      timedOut: false, revision: 12, blocked: true, blockedAgents: [blocked],
      agents: [{ id: 'alpha', lastReceipt: { turnId: 'old', status: 'failed', summary: 'Earlier error' } }, blocked],
      messages: [progress, completion('alpha', 'Earlier error'), completion('beta', earlier), noSummary, completion('beta', summary)],
    }
    const calls = []
    const wait = createTeammatesTools({
      root: { sessionId: SESSION }, spawn() {}, send() {}, interrupt() {}, listAgents() {},
      waitAgent(input, { compact }) {
        calls.push({ input, compact })
        return compact ? { ...raw, agents: [brief, blocked] } : raw
      },
    }).find(tool => tool.definition.name === 'wait_agent')
    const run = fullDetails => wait.execute({ timeoutMs: 0, fullDetails }, { sessionId: SESSION })
    expect(wait.definition.inputSchema.properties.fullDetails.type).toBe('boolean')
    for (const invalid of [null, 'true', 1])
      expect((await run(invalid)).errorCode).toBe('INVALID_TEAMMATE_ARGUMENT')
    expect(calls).toEqual([])

    const value = JSON.parse((await run(false)).content)
    const ref = 'agents[1].lastReceipt.summary'
    expect(value).toMatchObject({ timedOut: false, revision: 12, blocked: true })
    expect(value.agents).toEqual([brief, blocked])
    expect(value.messages).toEqual([
      progress,
      { kind: 'completion', from: 'alpha', body: 'Earlier error', completion: { outcome: 'failed', summaryRef: 'messages[1].body' } },
      { kind: 'completion', from: 'beta', body: earlier, completion: { outcome: 'failed', summaryRef: 'messages[2].body' } },
      noSummary,
      { kind: 'completion', from: 'beta', bodyRef: ref, completion: { outcome: 'failed', summaryRef: ref } },
    ])
    expect(value.blockedAgents).toEqual([{
      id: 'beta', blocked: true,
      lastReceipt: { turnId: 'latest', status: 'failed', failureCode: 'MODEL_TRUNCATED', summaryRef: ref },
    }])
    expect(JSON.parse((await run(true)).content)).toEqual(raw)
    expect(calls).toEqual([{ input: { timeoutMs: 0 }, compact: true }, { input: { timeoutMs: 0 }, compact: false }])
  })

  it('tracks truthful root turn lifecycle receipts with idempotent stale retries and no fabricated terminal on shutdown', async () => {
    const f = await setup()
    const service = f.service
    const rootMember = async () =>
      (await service.inspect()).state.members.find((member) => member.id === SESSION)

    const started = await service.rootTurnStarted('human-root-1')
    expect(started.status).toBe('applied')
    let inspected = await service.inspect()
    expect(inspected.state.members.find((member) => member.id === SESSION)).toMatchObject({
      status: 'running',
      activeTurnId: 'human-root-1',
    })
    expect(inspected.state.receipts).toEqual([])

    const revision = inspected.revision
    expect((await service.rootTurnStarted('human-root-1')).status).toBe('duplicate')
    expect((await service.inspect()).revision).toBe(revision)
    const conflict = await service.rootTurnStarted('human-root-other')
    expect(conflict).toMatchObject({ status: 'rejected', code: 'turn-already-active' })
    expect(await rootMember()).toMatchObject({ status: 'running', activeTurnId: 'human-root-1' })

    const usage = { knownInputTokens: 12, outputTokens: 5, totalTokens: 17 }
    const finished = await service.rootTurnFinished({
      turnId: 'human-root-1',
      status: 'completed',
      answer: 'root answer',
      usage,
    })
    expect(finished.status).toBe('applied')
    inspected = await service.inspect()
    expect(inspected.state.members.find((member) => member.id === SESSION)).toMatchObject({
      status: 'idle',
      activeTurnId: null,
    })
    expect(inspected.state.receipts).toEqual([
      expect.objectContaining({ memberId: SESSION, turnId: 'human-root-1', status: 'completed' }),
    ])
    expect(JSON.parse(inspected.state.receipts[0].summary)).toEqual({
      status: 'completed',
      answer: 'root answer',
      usage,
    })
    // Root has no parent: terminal settlement creates no completion message.
    expect(inspected.state.messages.filter((message) => message.kind === 'completion')).toEqual([])
    expect(
      inspected.events
        .map((event) => event.command)
        .filter((command) => command.memberId === SESSION)
        .map((command) => command.type),
    ).toEqual(['turn-started', 'turn-completed'])

    const finishedRevision = inspected.revision
    expect(
      (
        await service.rootTurnFinished({
          turnId: 'human-root-1',
          status: 'completed',
          answer: 'root answer',
          usage,
        })
      ).status,
    ).toBe('duplicate')
    expect((await service.inspect()).revision).toBe(finishedRevision)
    const conflictingFinish = await service.rootTurnFinished({
      turnId: 'human-root-1',
      status: 'failed',
      usage,
    })
    expect(conflictingFinish).toMatchObject({ status: 'rejected', code: 'duplicate-turn' })
    expect((await service.inspect()).revision).toBe(finishedRevision)

    // Concurrent duplicate reports of the same actual turn settle once.
    const starts = await Promise.all([
      service.rootTurnStarted('human-root-race'),
      service.rootTurnStarted('human-root-race'),
    ])
    expect(starts.map((result) => result.status).sort()).toEqual(['applied', 'duplicate'])
    const finishes = await Promise.all([
      service.rootTurnFinished({ turnId: 'human-root-race', status: 'failed', usage: null }),
      service.rootTurnFinished({ turnId: 'human-root-race', status: 'failed', usage: null }),
    ])
    expect(finishes.map((result) => result.status).sort()).toEqual(['applied', 'duplicate'])
    inspected = await service.inspect()
    expect(inspected.state.receipts.filter((receipt) => receipt.memberId === SESSION)).toHaveLength(2)
    expect(JSON.parse(inspected.state.receipts[1].summary)).toEqual({
      status: 'failed',
      answer: null,
      usage: { knownInputTokens: null, outputTokens: null, totalTokens: null },
    })
    expect(await rootMember()).toMatchObject({ status: 'idle', activeTurnId: null })

    // A lazily observed actual terminal outcome records the matching start only
    // as durable history for that real turn, then settles it; retries never append again.
    const late = await service.rootTurnFinished({ turnId: 'human-root-late', status: 'stopped', usage: null })
    expect(late.status).toBe('applied')
    inspected = await service.inspect()
    expect(inspected.state.receipts.filter((receipt) => receipt.memberId === SESSION)).toHaveLength(3)
    expect(
      inspected.events
        .map((event) => event.command)
        .filter((command) => command.memberId === SESSION && command.turnId === 'human-root-late')
        .map((command) => command.type),
    ).toEqual(['turn-started', 'turn-stopped'])
    const lateRevision = inspected.revision
    expect(
      (await service.rootTurnFinished({ turnId: 'human-root-late', status: 'stopped', usage: null })).status,
    ).toBe('duplicate')
    expect((await service.inspect()).revision).toBe(lateRevision)

    // Shutdown does not invent a terminal for a still-active root turn.
    await service.rootTurnStarted('human-root-shutdown')
    await service.shutdown({ deadlineMs: 0 })
    inspected = await service.inspect()
    expect(inspected.state.members.find((member) => member.id === SESSION)).toMatchObject({
      status: 'running',
      activeTurnId: 'human-root-shutdown',
    })
    expect(inspected.state.receipts.some((receipt) => receipt.turnId === 'human-root-shutdown')).toBe(false)
    // If the actual actor later reaches its real terminal, that observed fact can still settle it.
    const actualEnd = await service.rootTurnFinished({
      turnId: 'human-root-shutdown',
      status: 'interrupted',
      usage,
    })
    expect(actualEnd.status).toBe('applied')
    expect(await rootMember()).toMatchObject({ status: 'idle', activeTurnId: null })
  })

  it('advertises the actual intersection of check roles and grants without exposing commands', async () => {
    const f = await setup({
      config: { ...actorConfig, rootAuthorizedCapabilities: ['read', 'search', 'testExecute'] },
      workspaceChecks: ws => ({
        roles: ['implementer', 'diagnostician', 'reviewer'],
        runner: createWorkspaceCheckRunner({
          workspace: ws.workspace,
          checks: [{
            id: 'unit-tests', title: 'Unit tests', description: 'Run local tests.',
            argv: ['node', 'private-test-script.mjs'], timeoutMs: 5000,
          }],
          approve: async () => false,
        }),
      }),
    })
    const { description } = f.byName.subagent.definition
    expect(description).toContain('No child can edit files')
    expect(description).toContain('Each run requires approval')
    expect(description).toContain('implementer {"workspace":["unit-tests"]}')
    expect(description).toContain('diagnostician {"workspace":["unit-tests"]}')
    expect(description).not.toMatch(/test_engineer \{|reviewer \{|Snapshot runs|private-test-script|No child checks/)
    const { value } = await f.run('list_agents', { includeCapabilities: true }, 'inspect-roles')
    expect(value.roles.implementer).toMatchObject({ edit: false, checks: { workspace: ['unit-tests'] } })
    expect(value.roles.diagnostician.checks).toEqual({ workspace: ['unit-tests'] })
    for (const role of ['architect', 'reviewer', 'test_engineer']) expect(value.roles[role].checks).toEqual({})
    expect(f.generateCalls).toEqual([])
  })

  it('separates static review from lead verification when no child checks are available', async () => {
    const f = await setup()

    expect(TEAMMATES_POLICY_PROMPT).toMatch(/reviewer does static review and cannot run commands or tests/)
    expect(TEAMMATES_POLICY_PROMPT).toContain('only to a role offering the required check ID')
    expect(TEAMMATES_POLICY_PROMPT).toContain('run it as lead only within your own permissions and approvals')
    expect(TEAMMATES_POLICY_PROMPT).toContain('Respect any denial')
    expect(TEAMMATES_POLICY_PROMPT).toContain('mark any unrun checks with the reason')
    expect(TEAMMATES_POLICY_PROMPT).toMatch(/prefer an implementer for actual workspace edits/i)
    expect(TEAMMATES_POLICY_PROMPT).toMatch(/Never ask a teammate to bypass approvals or grants/)
    expect(TEAMMATES_POLICY_PROMPT).toMatch(/bounded static review and return a direct verdict/)
    expect(TEAMMATES_POLICY_PROMPT).toMatch(/inconclusive or failed/)
    expect(TEAMMATES_POLICY_PROMPT).toMatch(/MODEL_TRUNCATED is a truthful terminal result, not a missing result or a hang/)
    expect(TEAMMATES_POLICY_PROMPT).toMatch(/do not retry a deterministic failed reviewer indefinitely/)
    expect(TEAMMATES_POLICY_PROMPT).toMatch(/Multiple teammates may share a role/)
    expect(TEAMMATES_POLICY_PROMPT).toMatch(/list_agents shows the active child limit/)
    expect(TEAMMATES_POLICY_PROMPT).not.toMatch(/full-access|bypass approvals\./i)
    const subagent = createTeammatesTools(f.service).find((tool) => tool.definition.name === 'subagent')
    expect(subagent.definition.description).toMatch(/durable acceptance only, not completion/i)
    expect(subagent.definition.description).toMatch(/reviewer cannot run commands or tests/)
    expect(subagent.definition.description).toContain('No child checks are available')
    expect(subagent.definition.description).toContain('As lead, run needed verification yourself within your own permissions and approvals')
    expect(subagent.definition.description).toContain('mark remaining checks unrun')
    expect(subagent.definition.description).toContain('Use implementer for focused file and test edits')
    expect(subagent.definition.description).not.toMatch(/test them|use test_engineer for executable verification/i)
    expect(subagent.definition.description).toMatch(/bounded static review/)
    expect(subagent.definition.description).toMatch(/MODEL_TRUNCATED is a truthful terminal failure/)
    expect(subagent.definition.description).toMatch(/avoid duplicate reviewers/)
    expect(subagent.definition.inputSchema.properties.role.description).toContain('reviewer for static review')
    expect(subagent.definition.inputSchema.properties.role.description).toContain('Only assign edits or check IDs offered to that role')
    expect(subagent.definition.inputSchema.properties.role.description).not.toMatch(/full access|bypass/i)
  })

  it('distinguishes snapshot IDs from workspace checks and keeps large catalogs out of ordinary prompts', async () => {
    const f = await setup()
    const tools = checks => Object.fromEntries(createTeammatesTools({
      ...f.service,
      roleCapabilities(role) {
        const caps = f.service.roleCapabilities(role)
        return role === 'test_engineer' ? { ...caps, checks } : caps
      },
    }).map(tool => [tool.definition.name, tool]))
    const small = tools({ snapshot: ['committed-tests'], snapshotCommands: ['committed-lint'] })
    const { description } = small.subagent.definition
    expect(description).toContain('Snapshot runs exclude uncommitted changes')
    expect(description).toContain('test_engineer {"snapshot":["committed-tests"],"snapshotCommands":["committed-lint"]}')
    const snapshot = Array.from({ length: 100 }, (_, i) => 'committed-' + i)
    const large = tools({ snapshot })
    expect(large.subagent.definition.description).toContain('list_agents({includeCapabilities:true})')
    expect(large.subagent.definition.description).not.toContain('committed-0')
    const { value } = await f.run('list_agents', { includeCapabilities: true }, 'snapshot-catalog', large)
    expect(value.roles.test_engineer.checks).toEqual({ snapshot })
  })

  it('preserves the optional child output token limit and reports typed failure receipts', async () => {
    const f = await setup()
    // Host-owned child output token option validates before effects, preserves
    // undefined when omitted, and carries into child model context/request.
    expect(f.service.maxOutputTokens).toBeUndefined()
    expect(normalizeTeammateMaxOutputTokens(undefined)).toBeUndefined()
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null]) {
      expect(() => normalizeTeammateMaxOutputTokens(invalid)).toThrow(/maxOutputTokens/)
      await expect(createTeammatesService({ maxOutputTokens: invalid })).rejects.toThrow(/maxOutputTokens/)
    }
    const absentOutput = path.join(f.directory, 'invalid-output-ledger')
    await expect(
      createTeammatesService({
        workspace: f.ws,
        root: { sessionId: SESSION, birth: BIRTH, memberId: SESSION },
        config: actorConfig,
        ledgerRoot: absentOutput,
        modelFactory: () => {
          throw new Error('modelFactory must not be opened for invalid maxOutputTokens')
        },
        rootSink: f.rootSink,
        maxOutputTokens: 0,
      }),
    ).rejects.toThrow(/maxOutputTokens/)
    await expect(stat(absentOutput)).rejects.toMatchObject({ code: 'ENOENT' })

    // A failed child such as MODEL_TRUNCATED stays visibly failed in root-facing
    // wait_agent/list_agents views even after its completion mail was acknowledged.
    const spawned = await f.service.spawn({
      role: 'reviewer',
      description: 'Return a truncated report',
      prompt: 'Produce a review that is truncated.',
      name: 'truncated',
      operationId: 'spawn-truncated-1',
    })
    expect(spawned.status).toBe('applied')
    const waited = await f.service.waitAgent({ targets: ['truncated'], timeoutMs: 3000 })
    expect(waited.timedOut).toBe(false)
    expect(waited.agents[0]).toMatchObject({
      name: 'truncated',
      status: 'idle',
      failureCode: 'MODEL_TRUNCATED',
      lastReceipt: {
        status: 'failed',
        failureCode: 'MODEL_TRUNCATED',
      },
    })
    expect(JSON.parse(waited.agents[0].lastReceipt.summary)).toMatchObject({
      status: 'failed',
      answer: null,
      code: 'MODEL_TRUNCATED',
    })
    const listed = await f.service.listAgents()
    expect(listed.agents.find((agent) => agent.name === 'truncated')).toMatchObject({
      status: 'idle',
      failureCode: 'MODEL_TRUNCATED',
      lastReceipt: { status: 'failed', failureCode: 'MODEL_TRUNCATED' },
    })
    const waitTool = createTeammatesTools(f.service).find((tool) => tool.definition.name === 'wait_agent')
    expect(waitTool.definition.description).toMatch(/lastReceipt/)
    expect(waitTool.definition.description).toMatch(/failureCode/)
    const listTool = createTeammatesTools(f.service).find((tool) => tool.definition.name === 'list_agents')
    expect(listTool.definition.description).toMatch(/MODEL_TRUNCATED/)
  })
})

// A blocked clock removes polling from these scenarios. Only a committed
// transition, cancellation or service shutdown can release a parked waiter.
function parkedWait() {
  const gate = Promise.withResolvers()
  const calls = []
  return {
    calls,
    timing: { sleep(ms) { calls.push(ms); return gate.promise } },
    release: () => gate.resolve(),
  }
}

async function observeWait(pending) {
  let timer
  try {
    return await Promise.race([
      pending,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Wait did not wake')), 2000) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

describe('Team wait lifecycle', () => {
  it('returns the original cancellation without waiting for the deadline or interrupting the selected child', async () => {
    const f = await setup()
    const gate = parkedWait()
    const stop = new AbortController()
    const tools = createTeammatesTools(f.service, gate.timing)
    const wait = tools.find((tool) => tool.definition.name === 'wait_agent')
    try {
      const started = await f.run('subagent', {
        role: 'architect', name: 'slow', description: 'Slow review', prompt: 'Hold until interrupted.',
      }, 'spawn-slow')
      expect(started.value.accepted).toBe(true)
      await waitFor(() => f.slowStarted === 1)
      const pending = wait.execute({ targets: ['slow'] }, { ...f.ctx('cancel-wait'), signal: stop.signal })
      await waitFor(() => gate.calls.length > 0)
      stop.abort()
      expect(await observeWait(pending)).toMatchObject({ errorCode: 'TEAMMATE_ABORTED' })
      expect(gate.calls).toHaveLength(1)
      expect(gate.calls[0]).toBeGreaterThanOrEqual(1000)
      expect(f.slowAborted).toBe(false)
      expect(f.rootSink.rootInputs).toHaveLength(0)
      expect((await f.service.listAgents()).agents.find((a) => a.name === 'slow').status).toBe('running')
      expect(getEventListeners(stop.signal, 'abort')).toHaveLength(0)
    } finally {
      gate.release()
      await f.service.shutdown({ deadlineMs: 4000 })
    }
  })

  it('wakes concurrent waits before root delivery returns and leaves the report pending until acknowledged', async () => {
    const f = await setup()
    const gate = parkedWait()
    const deliver = f.rootSink.holdNextDelivery()
    const control = new AbortController()
    try {
      const wait = () => f.service.waitAgent({ timeoutMs: 30000 }, { ...gate.timing, signal: control.signal })
      const first = wait(), second = wait()
      await waitFor(() => gate.calls.length === 2)
      const started = await f.run('subagent', {
        role: 'reviewer', name: 'alpha', description: 'Check', prompt: 'Review the file.',
      }, 'review')
      expect(started.value.accepted).toBe(true)
      await waitFor(() => f.rootSink.held?.started, 'held completion')
      const results = await observeWait(Promise.all([first, second]))
      for (const result of results) {
        expect(result.timedOut).toBe(false)
        expect(result.messages).toMatchObject([{ to: SESSION, kind: 'completion', status: 'pending' }])
      }
      expect(results[0].revision).toBe(results[1].revision)
      expect(f.rootSink.rootInputs).toHaveLength(0)
      expect(getEventListeners(control.signal, 'abort')).toHaveLength(0)
    } finally {
      deliver()
      gate.release()
    }
    await waitFor(() => f.rootSink.rootInputs.length === 1)
    expect((await f.service.inspect()).state.messages.filter((m) => m.kind === 'completion')).toHaveLength(1)
  })

  it.each(['shutdown', 'close'])('releases parked waits on %s without fabricating a timeout', async (method) => {
    const f = await setup()
    const gate = parkedWait()
    try {
      const pending = f.service.waitAgent({ timeoutMs: 30000 }, gate.timing).catch((error) => error.code)
      await waitFor(() => gate.calls.length === 1)
      await f.service[method]()
      expect(await observeWait(pending)).toBe('TEAMMATE_SERVICE_SHUTTING_DOWN')
      await expect(f.service.waitAgent({ timeoutMs: 0 })).rejects.toMatchObject({ code: 'TEAMMATE_SERVICE_SHUTTING_DOWN' })
    } finally {
      gate.release()
    }
  })
})
