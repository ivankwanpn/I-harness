import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { createDesktopHost } from '../src/host.mjs'

const leader = { profile: 'local', model: 'coordinator' }
const original = { profile: 'local', model: 'reader' }
const selection = { profile: 'local', model: 'replacement' }
const task = { id: 'count', role: 'packer', brief: 'Read the item count.', files: ['box.txt'], dependsOn: [] }
const sibling = { ...task, id: 'weight', brief: 'Read the box weight.' }
const target = { id: 'packing', role: task.role, selection }
const tool = 'decide_role_model'

it.each([null, 'ledger'])(
  'accepts the same launch-only model for picker and roles on profile %s',
  async (profile) => {
    const root = await mkdtempDisposable(join(tmpdir(), 'neo-role-launch-'))
    onTestFinished(() => root.remove())
    const config = join(root.path, 'config')
    const workspace = join(root.path, 'work')
    await mkdir(config)
    await mkdir(workspace)
    const local = await startLocalModels()
    onTestFinished(() => local.close())
    onTestFinished(() => vi.unstubAllEnvs())
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_BASE_URL', profile ? '' : local.baseUrl)
    vi.stubEnv('IH_NEO_API_KEY', profile ? '' : 'fixture')
    vi.stubEnv('NEO_ROLE_MODEL_FIXTURE', 'synthetic')
    vi.stubEnv('IH_NEO_MODEL', '')
    vi.stubEnv('IH_CONFIG_DIR', config)
    const providers = profile
      ? {
          [profile]: {
            displayName: 'Launch',
            protocol: 'openai-completions',
            baseURL: local.baseUrl,
            apiKeyEnv: 'NEO_ROLE_MODEL_FIXTURE',
            models: [{ id: 'catalogued', name: 'Other' }],
          },
        }
      : {}
    await writeFile(join(config, 'settings.json'), JSON.stringify({ llm: { providers } }))
    const model = 'launch-only'
    const host = await createDesktopHost(
      {
        workspace,
        runtime: process.env.IH_AUDIT_GATEWAY,
        home: join(root.path, 'state'),
        model,
        ...(profile && { profile }),
      },
      () => {},
    )
    onTestFinished(() => host.close())
    const choice = (await host.request('models')).choices.find((m) => m.model === model)
    const pin = { profile, model, protocol: 'openai-compatible' }
    expect(choice).toMatchObject(pin)
    const stored = await host.request('settings/save-role-model', {
      revision: 0,
      role: 'architect',
      selection: pin,
    })
    expect(stored).toMatchObject({ byRole: { architect: pin }, revision: 1 })
    const level = await host.request('settings/save-role-model', {
      revision: 1,
      role: 'architect',
      effortOnly: true,
      selection: { ...pin, reasoningEffort: 'high' },
    })
    expect(level.byRole.architect).toEqual({ ...pin, reasoningEffort: 'high' })
  },
  15000,
)
const wait = { timeout: 8000, interval: 20 }

function messageText({ content }) {
  return typeof content === 'string' ? content : content.map((block) => block.text).join('')
}

async function fixture() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-role-model-'))
  onTestFinished(() => root.remove())
  const workspace = join(root.path, 'workspace')
  const config = join(root.path, 'settings')
  const home = join(root.path, 'state')
  await mkdir(workspace)
  await mkdir(config)
  await writeFile(join(workspace, 'box.txt'), 'Contents: 8 items. Weight: 4 kg.')

  // Each HTTP request waits for its own reply, including concurrent jobs on the same model.
  const main = []
  const workers = []
  const peer = await startLocalModels({
    handleTool({ body, offered, result }) {
      const gate = Promise.withResolvers()
      const text = messageText(body.messages.findLast((m) => m.role === 'user'))
      const packet = { model: body.model, text, offered, result, reply: gate.resolve }
      if (body.model === leader.model) {
        const dialogue = body.messages.filter(
          (m) => m.content && (m.role === 'user' || m.role === 'assistant'),
        )
        main.push({ ...packet, history: dialogue.map(messageText) })
      } else workers.push(packet)
      return gate.promise
    },
  })
  onTestFinished(() => peer.close())
  const local = {
    displayName: 'Loopback',
    protocol: 'openai-completions',
    baseURL: peer.baseUrl,
    apiKeyEnv: 'NEO_ROLE_MODEL_FIXTURE',
    models: [leader, original, selection].map(({ model }) => ({ id: model, name: model })),
  }
  await writeFile(join(config, 'settings.json'), JSON.stringify({ llm: { providers: { local } } }))
  onTestFinished(() => vi.unstubAllEnvs())
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_API_KEY', '')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('NEO_ROLE_MODEL_FIXTURE', 'synthetic')

  const notices = []
  const host = await createDesktopHost({ workspace, home, runtime: process.env.IH_AUDIT_GATEWAY }, (e) =>
    notices.push(e),
  )
  onTestFinished(async () => {
    for (const packet of [...main, ...workers]) packet.reply({ text: 'Finished.' })
    await host.close()
  })
  const { sessionId } = await host.request('create', { mode: 'read' })
  const request = (kind, params) => host.request(kind, { sessionId, ...params })
  await request('open')
  const team = async () => (await request('team/list')).find((t) => t.id === target.id)
  const job = (t) => request('job', { id: t.jobId })
  const records = (type) =>
    notices
      .filter((e) => e.sessionId === sessionId && e.type === 'committed' && e.record.fact.type === type)
      .map((e) => e.record)
  const facts = (type) => records(type).map((r) => r.fact)
  let index = 0
  function nextMain() {
    const next = index++
    return vi.waitUntil(() => main[next], wait)
  }
  async function answer(packet, inputId, text) {
    packet.reply({ text })
    await vi.waitFor(() => {
      expect(facts('turn/end').find((f) => f.inputId === inputId)?.answer).toBe(text)
    }, wait)
  }
  async function finishWork() {
    for (const packet of workers) packet.reply({ text: 'Box inspected by ' + packet.model })
    await vi.waitUntil(
      () => notices.some((e) => e.type === 'team/changed' && e.id === target.id && !e.running),
      wait,
    )
    const state = await team()
    expect(state.phase).toBe('completed')
    return state.tasks
  }
  return { request, team, job, records, facts, nextMain, workers, notices, answer, finishWork }
}

async function requestReview({ active = false, tasks = [task], approval = 'scoped' } = {}) {
  const f = await fixture()
  const { request, nextMain, answer, workers, facts, records, team, job } = f
  const seed = { inputId: 'main', text: 'Check the packing list.', selection: leader, approval: 'scoped' }
  await request('submit', seed)
  const first = await nextMain()
  expect(first.text).toContain(seed.text)
  const prior = 'I will check the packing list.'
  if (!active) await answer(first, seed.inputId, prior)

  const definition = {
    id: target.id,
    leader,
    roles: { packer: { description: 'Read the box label.' } },
    overrides: { packer: original },
    policy: { concurrency: tasks.length },
    tasks,
  }
  const plan = await request('team/preview', { definition })
  await request('team/start', { definition, digest: plan.digest })
  await vi.waitFor(() => expect(workers).toHaveLength(tasks.length), wait)
  const running = (await team()).tasks
  expect(running).toMatchObject(
    tasks.map((t) => ({ id: t.id, status: 'claimed', attempt: 1, selection: original })),
  )
  const preview = await request('team/preview-model', target)
  expect(preview).toMatchObject({
    ...target,
    tasks: running.map(({ id, operationId }) => ({ id, operationId, status: 'claimed', from: original })),
  })
  const review = await request('team/change-model', {
    ...target,
    digest: preview.digest,
    leader,
    approval,
  })
  expect(review).toEqual({ changed: 0, review: 'requested' })

  const controls = active ? facts('steer/admitted') : facts('input/admitted').slice(1)
  expect(controls).toHaveLength(1)
  const [{ inputId, start, steerId, text }] = controls
  if (active) {
    expect(inputId).toBe(seed.inputId)
    expect(start).toBe(records('turn/start')[0].revision)
    expect(await request('controlReceipt', { kind: 'steer', id: steerId })).toMatchObject({
      inputId,
      start,
      status: 'pending',
    })
    first.reply({ text: prior })
  } else {
    expect(inputId).not.toBe(seed.inputId)
    expect(facts('steer/admitted')).toEqual([])
  }

  const handoff = await nextMain()
  expect(handoff.history).toContain(seed.text)
  expect(handoff.history).toContain(prior)
  expect(handoff.text).toContain(text)
  expect(handoff.text).toContain(tool)
  const data = JSON.parse(handoff.text.trimEnd().split('\n').at(-1))
  expect(data).toMatchObject({
    teamId: target.id,
    assignments: running.map((t) => ({
      requestId: expect.stringMatching(/\S/),
      task: t.id,
      jobId: t.jobId,
      role: t.role,
      brief: t.brief,
      files: t.files,
      current: original,
      requested: selection,
      status: 'running',
      requestSent: true,
    })),
  })
  expect(new Set(data.assignments.map((a) => a.requestId)).size).toBe(tasks.length)
  const pending = await team()
  expect(pending.tasks).toEqual(running)
  expect(pending.changes).toMatchObject(
    running.map(({ operationId }) => ({ operationId, requested: selection, decided: false })),
  )
  for (const t of running) {
    const current = await job(t)
    expect(current).toMatchObject({ status: 'running', binding: original })
    expect(current.stopRequested).not.toBe(true)
  }
  expect(workers.map((p) => p.model)).toEqual(tasks.map(() => original.model))

  async function decide(decision, extra = {}) {
    expect(handoff.offered).toContain('tool_search')
    expect(handoff.offered).not.toContain(tool)
    handoff.reply({ tool: 'tool_search', id: 'discover', args: { names: [tool] } })
    const found = await nextMain()
    expect(found.result.id).toBe('discover')
    expect(JSON.parse(found.result.content).items).toMatchObject([{ name: tool }])
    expect(found.offered).toContain(tool)
    const { requestId } = data.assignments.find((a) => a.task === task.id)
    const reason =
      decision === 'keep' ? 'The label is nearly checked.' : 'The new reader supports this label.'
    found.reply({
      tool,
      id: 'decision',
      args: { teamId: data.teamId, requestId, decision, reason, ...extra },
    })
    const followup = await nextMain()
    expect(followup.result.id).toBe('decision')
    await answer(followup, inputId, 'Review finished.')
    expect(facts('tool/result')).toMatchObject([
      { inputId, callId: 'discover' },
      { inputId, callId: 'decision' },
    ])
    return followup.result.content
  }
  return { ...f, running, handoff, inputId, start, steerId, decide }
}

async function expectContinued(f) {
  const [before] = f.running
  expect(await f.team()).toMatchObject({ changes: [], tasks: f.running })
  const current = await f.job(before)
  expect(current.status).toBe('running')
  expect(current.stopRequested).not.toBe(true)
  const [done] = await f.finishWork()
  expect(done).toMatchObject({
    jobId: before.jobId,
    operationId: before.operationId,
    attempt: 1,
    selection: original,
    status: 'completed',
  })
  expect(await f.job(before)).toMatchObject({
    status: 'completed',
    result: { text: 'Box inspected by reader' },
  })
  expect(f.workers.map((p) => p.model)).toEqual([original.model])
}

it('keeps an idle role review restricted when the composer is in full access mode', async () => {
  const f = await requestReview({ approval: 'full-access' })
  expect(f.handoff.offered).not.toContain('run_local_command')
  expect(f.facts('input/admitted').at(-1).approval ?? 'scoped').toBe('scoped')
  expect(JSON.parse(await f.decide('keep'))).toEqual({ task: task.id, status: 'continuing' })
  await expectContinued(f)
}, 30000)

it.each(['no decision', 'keep'])(
  'keeps the original job when the idle leader gives %s',
  async (action) => {
    const f = await requestReview()
    if (action === 'no decision') {
      await f.answer(f.handoff, f.inputId, 'I have no recommendation.')
      expect(f.facts('tool/request')).toEqual([])
    } else {
      expect(JSON.parse(await f.decide('keep'))).toEqual({ task: task.id, status: 'continuing' })
    }
    expect(f.facts('turn/start').map((t) => t.inputId)).toEqual(['main', f.inputId])
    await expectContinued(f)
  },
  30000,
)

it('stops only the reviewed job and dispatches its replacement on the operator-selected model', async () => {
  // Pick the second ticket. Both jobs have the same role, model and files.
  const f = await requestReview({ tasks: [sibling, task] })
  const [other, before] = f.running
  expect(JSON.parse(await f.decide('reassign'))).toEqual({ task: task.id, status: 'awaiting-stop' })
  await vi.waitFor(
    () => expect(f.workers.map((p) => p.model)).toEqual(['reader', 'reader', 'replacement']),
    wait,
  )
  expect(JSON.parse(f.workers[2].text)).toMatchObject({ brief: task.brief, files: [{ path: task.files[0] }] })
  const stopped = await f.job(before)
  expect(stopped).toMatchObject({
    status: 'stopped',
    stopRequested: true,
    receipt: { sha256: expect.any(String) },
  })
  const [untouched, replacement] = (await f.team()).tasks
  expect(untouched).toEqual(other)
  expect((await f.job(other)).status).toBe('running')
  expect(replacement).toMatchObject({
    ...task,
    status: 'claimed',
    attempt: 2,
    selection,
    selectionSource: 'change',
  })
  expect(replacement.operationId).not.toBe(before.operationId)
  expect(replacement.jobId).not.toBe(before.jobId)
  const jobs = f.notices.filter((e) => e.type === 'job').map((e) => e.job)
  const settled = jobs.findIndex((j) => j.id === before.jobId && j.status === 'stopped')
  expect(settled).toBeGreaterThanOrEqual(0)
  expect(jobs.findIndex((j) => j.id === replacement.jobId)).toBeGreaterThan(settled)

  expect(await f.finishWork()).toMatchObject([
    { jobId: other.jobId, status: 'completed', attempt: 1, selection: original },
    { jobId: replacement.jobId, status: 'completed', attempt: 2, selection },
  ])
  expect(await f.job(replacement)).toMatchObject({
    binding: selection,
    result: { text: 'Box inspected by replacement' },
  })
  expect((await f.job(other)).stopRequested).not.toBe(true)
  expect(f.workers).toHaveLength(3)
}, 30000)

it('rejects a leader-supplied destination and leaves the original job running', async () => {
  const f = await requestReview()
  expect(await f.decide('reassign', { selection: leader })).toContain('TEAM_DECISION_INVALID')
  expect(f.facts('tool/result').at(-1).errorCode).toBe('TEAM_DECISION_INVALID')
  await expectContinued(f)
}, 30000)

it('rejects a late reassignment when the original job completed during review', async () => {
  const f = await requestReview()
  const [finished] = await f.finishWork()
  expect(finished.jobId).toBe(f.running[0].jobId)
  expect(await f.decide('reassign')).toContain('TEAM_DECISION_EXPIRED')
  expect(f.facts('tool/result').at(-1).errorCode).toBe('TEAM_DECISION_EXPIRED')
  expect((await f.team()).tasks).toEqual([finished])
  expect((await f.job(finished)).stopRequested).not.toBe(true)
  expect(f.workers).toHaveLength(1)
}, 30000)

it('steers the active main turn and resolves its decision without starting another input', async () => {
  const f = await requestReview({ active: true })
  expect(JSON.parse(await f.decide('keep'))).toEqual({ task: task.id, status: 'continuing' })
  for (const type of ['input/admitted', 'turn/start', 'turn/end'])
    expect(f.facts(type).map((t) => t.inputId)).toEqual(['main'])
  expect(f.facts('steer/applied')).toMatchObject([{ inputId: 'main', start: f.start, steerIds: [f.steerId] }])
  expect(await f.request('controlReceipt', { kind: 'steer', id: f.steerId })).toMatchObject({
    inputId: 'main',
    start: f.start,
    status: 'applied',
  })
  await expectContinued(f)
}, 30000)
