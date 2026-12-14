import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'

const sessionId = 'switch-reopen'
const teamId = 'inventory'
const inputId = 'parent-review'
const original = { profile: 'west', model: 'pine', reasoningEffort: 'high' }
const replacement = { profile: 'east', model: 'ash', reasoningEffort: 'low' }
const count = { id: 'count', role: 'reader', brief: 'Count the two red tags.', files: [], dependsOn: [] }
const originalPacket = { protocol: 'chat', model: original.model, reasoningEffort: original.reasoningEffort }
const replacementPacket = {
  protocol: 'responses',
  model: replacement.model,
  reasoningEffort: replacement.reasoningEffort,
}

// Interrupt only the next team append at the chosen boundary. The Job host
// always writes its own stop request, usage and final receipt normally.
function observeStorage(storage, writes, cut) {
  return {
    ...storage,
    async openCommitLog(options, mode, ...args) {
      const log = await storage.openCommitLog(options, mode, ...args)
      if (mode !== 'write' || log.header().kind !== 'ih-neo/agent-team') return log
      return {
        header: () => log.header(),
        records: () => log.records(),
        close: () => log.close(),
        append: (build) =>
          log.append((context) => {
            const entry = build(context)
            const { event } = entry.ops[0].patch.value
            const command = event?.command
            if (cut && command?.type === cut.before) {
              cut.command = command
              throw cut.error
            }
            writes.push(command ?? { type: 'handoff' })
            return entry
          }),
      }
    },
  }
}

async function fixture(tasks = [count]) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-team-switch-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  const config = join(root.path, 'config')
  const home = join(root.path, 'state')
  await mkdir(project)
  await mkdir(config)
  const release = Promise.withResolvers()
  const packets = []
  const replacementBriefs = []
  const peer = await startLocalModels({
    usage: (protocol) =>
      protocol === 'chat'
        ? { prompt_tokens: 8, completion_tokens: 2 }
        : { input_tokens: 9, output_tokens: 3 },
    async handleTool({ protocol, body }) {
      const reasoningEffort = protocol === 'chat' ? body.reasoning_effort : body.reasoning?.effort
      packets.push({ protocol, model: body.model, reasoningEffort })
      if (protocol === 'responses') {
        const { content } = body.input.findLast((m) => m.role === 'user')
        const text = typeof content === 'string' ? content : content.map((b) => b.text).join('')
        replacementBriefs.push(JSON.parse(text).brief)
      }
      if (packets.length <= tasks.length) await release.promise
      return { text: 'Two tags.' }
    },
  })
  onTestFinished(() => peer.close())
  onTestFinished(() => release.resolve())
  const provider = (name, protocol, baseURL = peer.baseUrl) => ({
    displayName: name,
    protocol,
    baseURL,
    apiKeyEnv: 'SWITCH_FIXTURE',
    models: [{ id: name, name }],
  })
  async function configure(baseURL) {
    const providers = {
      west: provider(original.model, 'openai-completions'),
      east: provider(replacement.model, 'openai-responses', baseURL),
    }
    await writeFile(join(config, 'settings.json'), JSON.stringify({ llm: { providers } }))
  }
  await configure()
  await writeFile(join(config, 'credentials.json'), JSON.stringify({ refs: { SWITCH_FIXTURE: 'synthetic' } }))
  onTestFinished(() => vi.unstubAllEnvs())
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_API_KEY', '')

  const plan = {
    id: teamId,
    leader: original,
    tasks,
    roles: Object.fromEntries(tasks.map(({ role, brief }) => [role, { description: brief }])),
  }
  const load = await openRuntime(process.env.IH_AUDIT_GATEWAY)
  onTestFinished(() => load.close())
  const storage = await load('session-commit-log')
  async function open(run, cut) {
    const writes = []
    const runtime = {
      load: (name) => (name === 'session-commit-log' ? observeStorage(storage, writes, cut) : load(name)),
    }
    const ws = await localWorkspace(project, { home, runtime })
    return withResource(ws, () => {
      const jobs = ws.backgroundJobs((job) => {
        // Capture the real nonterminal observation, including its commit digest.
        if (cut && job.status === 'running' && job.stopRequested)
          cut.stopping ??= jobs.lookup(sessionId, job.birth, job.operationId)
      })
      return withResource(jobs, () => run({ ws, jobs, writes, packets }))
    })
  }
  async function start(ws, jobs) {
    const writer = await ws.location(sessionId).writer(false)
    await writer.close()
    const { digest } = await ws.teams.preview(sessionId, plan, ws.load.signal)
    await ws.teams.start(sessionId, plan, digest, jobs, ws.load.signal)
    await vi.waitFor(() => expect(packets).toEqual(tasks.map(() => originalPacket)), { timeout: 10000 })
    const state = await ws.teams.status(sessionId, teamId, jobs)
    expect(state.tasks).toMatchObject(tasks.map((t) => ({ ...t, status: 'claimed', selection: original })))
    return state
  }
  return { open, start, release: release.resolve, configure, replacementBriefs }
}

async function request(ws, jobs, ...tasks) {
  const target = { role: tasks[0].role, selection: replacement }
  const preview = await ws.teams.previewModel(sessionId, teamId, target, jobs, ws.load.signal)
  const change = await ws.teams.changeModel(sessionId, teamId, preview, jobs, ws.load.signal)
  expect(change).toMatchObject({
    changed: 0,
    decisions: tasks.map(({ id, operationId }) => ({ taskId: id, operationId, ticket: expect.any(String) })),
  })
  return change.decisions
}

function decide(ws, requestId, decision) {
  return ws.teams.modelDecision(
    teamId,
    { requestId, decision, reason: 'Use the confirmed assignment.' },
    {
      sessionId,
      inputId,
      signal: ws.load.signal,
    },
  )
}

async function interrupt(f, before) {
  const cut = { before, error: new Error('Interrupted before ' + before) }
  return f.open(async ({ ws, jobs, packets }) => {
    const {
      tasks: [task],
      revision,
    } = await f.start(ws, jobs)
    const decisions = await request(ws, jobs, task)
    const leader = await ws.teams.leaderForReview(sessionId, teamId, ws.load.signal)
    expect(leader.selection).toEqual(original)
    const message = await ws.teams.bindModelReview(sessionId, teamId, decisions, inputId)
    const { assignments } = JSON.parse(message.trimEnd().split('\n').at(-1))
    const requestId = decisions[0].ticket
    expect(assignments).toMatchObject([
      {
        task: task.id,
        requestId,
        jobId: task.jobId,
        current: original,
        requested: replacement,
        requestSent: true,
      },
    ])
    const done = ws.teams.join(sessionId, teamId, jobs)
    expect(await decide(ws, requestId, 'reassign')).toMatchObject({ task: task.id, status: 'awaiting-stop' })
    await ws.teams.endModelReview(sessionId, inputId)
    await expect(done).rejects.toBe(cut.error)
    expect(cut.command).toMatchObject(
      before === 'receipt'
        ? { type: 'receipt', operationId: task.operationId, status: 'stopped' }
        : { type: 'retarget', operationIds: [task.operationId] },
    )
    const job = await jobs.get(sessionId, task.jobId, true)
    expect(job).toMatchObject({
      binding: original,
      status: 'stopped',
      stopRequested: true,
      receipt: { sha256: expect.any(String) },
    })
    const running = await cut.stopping
    expect(running).toMatchObject({
      id: task.jobId,
      status: 'running',
      stopRequested: true,
      receipt: { sha256: expect.any(String) },
    })
    expect(running.receipt.sha256).not.toBe(job.receipt.sha256)
    expect(packets).toEqual([originalPacket])
    return { before, task, revision, job, running }
  }, cut)
}

async function passive({ ws, jobs, writes, packets }, prior) {
  const { task, revision, job, before } = prior
  const stopped = before === 'retarget'
  const read = () => ws.teams.status(sessionId, teamId, jobs)
  const state = await read()
  expect(state).toMatchObject({
    running: false,
    phase: stopped ? 'blocked' : 'active',
    revision: revision + Number(stopped),
    tasks: [
      {
        id: task.id,
        operationId: task.operationId,
        jobId: task.jobId,
        attempt: 1,
        selection: original,
        pendingModel: replacement,
        status: stopped ? 'stopped' : 'claimed',
        receipt: stopped ? { operationId: task.operationId, status: 'stopped' } : null,
      },
    ],
  })
  expect(await ws.teams.list(sessionId, jobs)).toEqual([state])
  expect(await ws.teams.join(sessionId, teamId, jobs)).toEqual(state)
  expect(await read()).toEqual(state)
  expect(await jobs.get(sessionId, task.jobId, true)).toEqual(job)
  expect(await jobs.list(sessionId)).toHaveLength(1)
  expect(writes).toEqual([])
  expect(packets).toEqual([originalPacket])
  return state
}

function resume({ ws, jobs }, command) {
  return ws.teams.resume(sessionId, teamId, command, jobs, ws.load.signal)
}

async function expectReplacement(host, prior, command) {
  const { ws, jobs, packets, writes } = host
  await resume(host, command)
  const done = await ws.teams.join(sessionId, teamId, jobs)
  expect(done).toMatchObject({
    phase: 'completed',
    running: false,
    tasks: [
      {
        ...count,
        selection: replacement,
        selectionSource: 'change',
        protocol: 'openai-responses',
        status: 'completed',
        attempt: 2,
        receipt: { status: 'completed' },
      },
    ],
  })
  const [next] = done.tasks
  expect(next).not.toHaveProperty('pendingModel')
  expect(next.operationId).not.toBe(prior.task.operationId)
  expect(next.jobId).not.toBe(prior.task.jobId)
  const operationId = prior.task.operationId
  expect(writes).toMatchObject([
    ...(prior.before === 'receipt' ? [{ type: 'receipt', operationId, status: 'stopped' }] : []),
    { type: 'retarget', operationIds: [operationId] },
    { type: 'claim', operationId: next.operationId },
    { type: 'receipt', operationId: next.operationId, status: 'completed' },
  ])
  expect(await jobs.get(sessionId, prior.task.jobId, true)).toEqual(prior.job)
  expect(await jobs.get(sessionId, next.jobId, true)).toMatchObject({
    binding: replacement,
    protocol: 'openai-responses',
    status: 'completed',
  })
  expect(await jobs.list(sessionId)).toHaveLength(2)
  expect(packets).toEqual([originalPacket, replacementPacket])
  return done
}

it.each(['receipt', 'retarget'])(
  'resumes only the approved model after power loss before %s',
  async (before) => {
    const f = await fixture()
    const prior = await interrupt(f, before)
    const done = await f.open(async (host) => {
      const { revision } = await passive(host, prior)
      await expect(resume(host, { revision: revision - 1 })).rejects.toMatchObject({ code: 'TEAM_CHANGED' })
      expect(host.writes).toEqual([])
      // A retry targeting the stopped operation must consume the same pending change.
      const command = before === 'receipt' ? { revision } : { revision, operationId: prior.task.operationId }
      return expectReplacement(host, prior, command)
    })
    await f.open(async (host) => {
      const { ws, jobs, writes, packets } = host
      expect(await ws.teams.status(sessionId, teamId, jobs)).toEqual(done)
      expect(await resume(host, { revision: done.revision })).toEqual(done)
      expect(writes).toEqual([])
      expect(await jobs.list(sessionId)).toHaveLength(2)
      expect(packets).toEqual([originalPacket, replacementPacket])
    })
  },
  30000,
)

async function interruptBoth(f) {
  const cut = { before: 'receipt', error: new Error('Interrupted before recording the stops') }
  return f.open(async ({ ws, jobs, packets }) => {
    const { tasks } = await f.start(ws, jobs)
    const decisions = await request(ws, jobs, ...tasks)
    await ws.teams.bindModelReview(sessionId, teamId, decisions, inputId)
    const done = ws.teams.join(sessionId, teamId, jobs)
    // Queue both decisions before either stop receipt can return to the team.
    const stops = await Promise.all(decisions.map(({ ticket }) => decide(ws, ticket, 'reassign')))
    expect(stops).toEqual(tasks.map(({ id }) => ({ task: id, status: 'awaiting-stop' })))
    await ws.teams.endModelReview(sessionId, inputId)
    await expect(done).rejects.toBe(cut.error)
    for (const task of tasks) {
      expect(await jobs.get(sessionId, task.jobId, true)).toMatchObject({
        status: 'stopped',
        stopRequested: true,
        binding: original,
        receipt: { sha256: expect.any(String) },
      })
    }
    expect(packets).toEqual([originalPacket, originalPacket])
    return tasks
  }, cut)
}

it.each(['red', 'blue'])(
  'retries only %s after both stopped replacements were blocked on reopen',
  async (id) => {
    const red = { ...count, id: 'red' }
    const blue = { ...count, id: 'blue', brief: 'Count the two blue tags.' }
    const f = await fixture([red, blue])
    const originalTasks = await interruptBoth(f)

    const moved = await startLocalModels()
    onTestFinished(() => moved.close())
    await f.configure(moved.baseUrl)
    const blocked = await f.open(async (host) => {
      const { ws, jobs, writes, packets } = host
      const { revision } = await ws.teams.status(sessionId, teamId, jobs)
      await expect(resume(host, { revision })).rejects.toMatchObject({ code: 'TEAM_CHANGED' })
      const state = await ws.teams.status(sessionId, teamId, jobs)
      expect(state).toMatchObject({
        phase: 'blocked',
        running: false,
        tasks: originalTasks.map(({ id, operationId, jobId }) => ({
          id,
          operationId,
          jobId,
          status: 'stopped',
          attempt: 1,
          selection: original,
          pendingModel: replacement,
          receipt: { operationId, status: 'stopped' },
        })),
      })
      expect(writes).toMatchObject(
        originalTasks.map(({ operationId }) => ({ type: 'receipt', operationId, status: 'stopped' })),
      )
      expect(packets).toEqual([originalPacket, originalPacket])
      expect(moved.calls).toEqual([])
      return state
    })

    await f.configure()
    await f.open(async (host) => {
      const { ws, jobs, writes, packets } = host
      const target = blocked.tasks.find((t) => t.id === id)
      const sibling = blocked.tasks.find((t) => t.id !== id)
      await resume(host, { revision: blocked.revision, operationId: target.operationId })
      const done = await ws.teams.join(sessionId, teamId, jobs)
      expect(f.replacementBriefs).toEqual([target.brief])
      expect(moved.calls).toEqual([])
      expect(packets).toEqual([originalPacket, originalPacket, replacementPacket])
      expect(done).toMatchObject({ phase: 'blocked', running: false })
      expect(done.tasks.find((t) => t.id === sibling.id)).toEqual(sibling)
      const next = done.tasks.find((t) => t.id === id)
      expect(next).toMatchObject({ status: 'completed', attempt: 2, selection: replacement })
      expect(next.operationId).not.toBe(target.operationId)
      expect(next.jobId).not.toBe(target.jobId)
      expect(next).not.toHaveProperty('pendingModel')
      expect(writes).toMatchObject([
        { type: 'retarget', operationIds: [target.operationId] },
        { type: 'claim', operationId: next.operationId },
        { type: 'receipt', operationId: next.operationId, status: 'completed' },
      ])
      expect(await jobs.list(sessionId)).toHaveLength(3)
    })
  },
  30000,
)

it('keeps an unknown attempt blocked until the original stop receipt is available', async () => {
  const f = await fixture()
  const prior = await interrupt(f, 'receipt')
  const { running } = prior
  const blocked = await f.open(async (host) => {
    const { jobs, writes, packets } = host
    const { revision } = await passive(host, prior)
    const lookup = vi.spyOn(jobs, 'lookup').mockResolvedValue(running)
    const state = await resume(host, { revision })
    expect(state).toMatchObject({
      phase: 'blocked',
      running: false,
      tasks: [
        {
          operationId: prior.task.operationId,
          jobId: prior.task.jobId,
          selection: original,
          pendingModel: replacement,
          attempt: 1,
          status: 'unknown',
          code: 'TEAM_JOB_UNCONFIRMED',
          receipt: { status: 'unknown' },
        },
      ],
    })
    lookup.mockResolvedValue({
      ...running,
      owned: false,
      status: 'unconfirmed',
      lastObservedStatus: 'running',
    })
    expect(await resume(host, { revision: state.revision })).toEqual(state)
    lookup.mockRestore()
    expect(writes).toMatchObject([
      { type: 'receipt', operationId: prior.task.operationId, status: 'unknown' },
    ])
    expect(await jobs.list(sessionId)).toHaveLength(1)
    expect(packets).toEqual([originalPacket])
    return state
  })
  await f.open(async (host) => {
    const { ws, jobs, writes, packets } = host
    expect(await ws.teams.status(sessionId, teamId, jobs)).toEqual(blocked)
    expect(writes).toEqual([])
    expect(packets).toEqual([originalPacket])
    await expectReplacement(host, prior, { revision: blocked.revision })
  })
}, 30000)

it('rechecks the Job receipt even for a targeted retry of a stopped team task', async () => {
  const f = await fixture()
  const prior = await interrupt(f, 'retarget')
  await f.open(async (host) => {
    const { ws, jobs, writes, packets } = host
    const state = await passive(host, prior)
    const command = { revision: state.revision, operationId: prior.task.operationId }
    const lookup = vi.spyOn(jobs, 'lookup')
    for (const incomplete of [prior.running, { ...prior.job, receipt: undefined }]) {
      lookup.mockResolvedValue(incomplete)
      await expect(resume(host, command)).rejects.toMatchObject({ code: 'TEAM_NOT_ATTACHED' })
      expect(await ws.teams.status(sessionId, teamId, jobs)).toEqual(state)
      expect(writes).toEqual([])
      expect(packets).toEqual([originalPacket])
    }
    lookup.mockRestore()
    await expectReplacement(host, prior, { revision: state.revision })
  })
}, 30000)

it('abandons only the failed binding when two model reviews share a parent input', async () => {
  const second = { ...count, id: 'blue', role: 'counter', brief: 'Count the two blue tags.' }
  const f = await fixture([count, second])
  await f.open(async ({ ws, jobs, packets }) => {
    const {
      tasks: [a, b],
    } = await f.start(ws, jobs)
    const first = await request(ws, jobs, a)
    await ws.teams.bindModelReview(sessionId, teamId, first, inputId)
    const other = await request(ws, jobs, b)
    const lookup = vi.spyOn(jobs, 'lookup').mockResolvedValueOnce(undefined)
    await expect(ws.teams.bindModelReview(sessionId, teamId, other, inputId)).rejects.toMatchObject({
      code: 'TEAM_DECISION_EXPIRED',
    })
    lookup.mockRestore()
    await ws.teams.abandonModelReview(sessionId, teamId, other)
    expect(await ws.teams.status(sessionId, teamId, jobs)).toMatchObject({
      changes: [{ operationId: a.operationId, requested: replacement, decided: false }],
    })
    await expect(decide(ws, other[0].ticket, 'reassign')).rejects.toMatchObject({
      code: 'TEAM_DECISION_EXPIRED',
    })
    expect(await decide(ws, first[0].ticket, 'keep')).toMatchObject({ task: a.id, status: 'continuing' })
    f.release()
    const done = await ws.teams.join(sessionId, teamId, jobs)
    expect(done.tasks).toMatchObject([a, b].map(({ jobId }) => ({ jobId, status: 'completed', attempt: 1 })))
    expect(packets).toEqual([originalPacket, originalPacket])
  })
}, 30000)
