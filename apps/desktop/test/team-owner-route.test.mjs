import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { createDesktopHost } from '../src/host.mjs'

const owner = { profile: 'main', model: 'leader-a' }
const other = { profile: 'main', model: 'leader-b' }
const reader = { profile: 'workers', model: 'reader' }
const replacement = { profile: 'workers', model: 'replacement' }
const task = { id: 'count', role: 'packer', brief: 'Count the cartons.', files: ['shelf.txt'], dependsOn: [] }
const definition = {
  id: 'inventory',
  leader: owner,
  roles: { packer: { description: 'Read the shelf label.' } },
  overrides: { packer: reader },
  tasks: [task],
}
const target = { id: definition.id, role: task.role, selection: replacement }
const seed = { inputId: 'main', text: 'Check synthetic shipment R17.', selection: owner, approval: 'scoped' }
const prior = 'I will check shipment R17.'
const source = 'Shelf holds 17 cartons.'
const tool = 'decide_role_model'
const wait = { timeout: 8000, interval: 20 }

function messageText({ content }) {
  return typeof content === 'string' ? content : content.map((block) => block.text).join('')
}

async function fixture() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-team-owner-'))
  onTestFinished(() => root.remove())
  const workspace = join(root.path, 'workspace')
  const config = join(root.path, 'config')
  const home = join(root.path, 'state')
  const file = join(workspace, task.files[0])
  await mkdir(workspace)
  await mkdir(config)
  await writeFile(file, source)

  const packets = []
  async function peer(endpoint) {
    const server = await startLocalModels({
      handleTool({ body, offered, result }) {
        const gate = Promise.withResolvers()
        const history = body.messages
          .filter((m) => m.content && (m.role === 'user' || m.role === 'assistant'))
          .map(messageText)
        packets.push({ endpoint, model: body.model, history, offered, result, reply: gate.resolve })
        return gate.promise
      },
    })
    onTestFinished(() => server.close())
    return server.baseUrl
  }
  const initial = await peer('original')
  const provider = (baseURL, choices) => ({
    displayName: 'Loopback',
    protocol: 'openai-completions',
    baseURL,
    apiKeyEnv: 'NEO_TEAM_OWNER_FIXTURE',
    models: choices.map(({ model }) => ({ id: model, name: model })),
  })
  // Moving the main endpoint must leave both worker routes unchanged.
  async function configure(baseURL) {
    const providers = {
      main: provider(baseURL, [owner, other]),
      workers: provider(initial, [reader, replacement]),
    }
    await writeFile(join(config, 'settings.json'), JSON.stringify({ llm: { providers } }))
  }
  await configure(initial)
  onTestFinished(() => vi.unstubAllEnvs())
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_API_KEY', '')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('NEO_TEAM_OWNER_FIXTURE', 'synthetic')

  const notices = []
  const host = await createDesktopHost(
    { workspace, home, runtime: process.env.IH_AUDIT_GATEWAY },
    (event) => notices.push(event),
  )
  onTestFinished(async () => {
    for (const packet of packets) packet.reply({ text: 'Finished.' })
    await host.close()
  })
  const { sessionId } = await host.request('create', { mode: 'read' })
  const request = (kind, params) => host.request(kind, { sessionId, ...params })
  const team = async () => (await request('team/list')).find((t) => t.id === definition.id)
  const job = (t) => request('job', { id: t.jobId })
  const facts = (type) => notices
    .filter((e) => e.sessionId === sessionId && e.type === 'committed' && e.record.fact.type === type)
    .map((e) => e.record.fact)
  const packet = (index) => vi.waitUntil(() => packets[index], wait)
  async function answer(p, inputId, text) {
    p.reply({ text })
    await vi.waitFor(() => expect(facts('turn/end').find((f) => f.inputId === inputId)?.answer).toBe(text), wait)
  }
  async function finish(worker) {
    worker.reply({ text: 'Counted 17 cartons.' })
    await vi.waitUntil(
      () => notices.some((e) =>
        e.type === 'team/changed' && e.sessionId === sessionId && e.id === definition.id && !e.running,
      ),
      wait,
    )
    const done = await team()
    expect(done.phase).toBe('completed')
    return done.tasks[0]
  }
  async function moveEndpoint() {
    const moved = await peer('moved')
    await configure(moved)
    const { rows } = await request('settings/providers')
    expect(rows.find((r) => r.id === owner.profile)?.url).toBe(new URL(moved).href)
    expect(rows.find((r) => r.id === reader.profile)?.url).toBe(new URL(initial).href)
  }

  await request('open')
  await request('submit', seed)
  const first = await packet(0)
  expect(first).toMatchObject({ endpoint: 'original', model: owner.model })
  expect(first.history).toContain(seed.text)
  expect(facts('input/admitted')).toMatchObject([
    { inputId: seed.inputId, binding: { ...owner, fingerprint: expect.stringMatching(/\S/) } },
  ])
  const endMain = () => answer(first, seed.inputId, prior)
  return { request, team, job, packets, packet, facts, answer, endMain, finish, moveEndpoint, file }
}

async function claimedTask() {
  const f = await fixture()
  const { request, facts, team, job } = f
  const plan = await request('team/preview', { definition })
  await request('team/start', { definition, digest: plan.digest })
  const worker = await f.packet(1)
  expect(worker).toMatchObject({ endpoint: 'original', model: reader.model })
  expect(JSON.parse(worker.history.at(-1))).toMatchObject({
    brief: task.brief, files: [{ path: task.files[0], content: source }],
  })
  const [before] = (await team()).tasks
  expect(before).toMatchObject({ id: task.id, status: 'claimed', attempt: 1, selection: reader })
  expect(facts('turn/end')).toEqual([])
  await f.endMain()
  const preview = await request('team/preview-model', target)
  expect(preview).toMatchObject({
    ...target,
    tasks: [{ id: task.id, status: 'claimed', operationId: before.operationId, from: reader }],
  })
  expect(await job(before)).toMatchObject({ status: 'running', binding: reader })
  const change = (leader) => request('team/change-model', {
    ...target, digest: preview.digest, leader, approval: 'scoped',
  })
  async function expectContinued() {
    const current = await job(before)
    expect(current.stopRequested).not.toBe(true)
    expect(current).toMatchObject({ status: 'running', binding: reader })
    expect(await team()).toMatchObject({ changes: [], tasks: [before] })
    expect(await f.finish(worker)).toMatchObject({
      jobId: before.jobId, operationId: before.operationId, attempt: 1, status: 'completed', selection: reader,
    })
    const done = await job(before)
    expect(done.stopRequested).not.toBe(true)
    expect(done).toMatchObject({ status: 'completed', result: { text: 'Counted 17 cartons.' } })
    expect(f.packets.filter((p) => p.model === reader.model || p.model === replacement.model)).toEqual([worker])
  }
  return { ...f, before, change, expectContinued }
}

it.each(['composer model', 'endpoint'])('rejects a changed %s after the owning turn ends', async (change) => {
  const f = await claimedTask()
  if (change === 'endpoint') await f.moveEndpoint()
  // The composer supplies leader on change-model. Selecting B does not submit a user turn to B.
  await f.change(change === 'composer model' ? other : owner).then(
    (result) => expect.soft(result).toEqual({ changed: 0, review: 'unavailable' }),
    (error) => expect.soft(['TEAM_CHANGED', 'TEAM_DECISION_EXPIRED']).toContain(error.code),
  )

  // Admission precedes HTTP dispatch. Drain an incorrectly admitted review so a late leak is observable.
  const admitted = f.facts('input/admitted')
  if (admitted.length > 1) await f.answer(await f.packet(2), admitted[1].inputId, 'No decision.')
  await f.expectContinued()
  expect.soft(f.facts('input/admitted').map((input) => input.inputId)).toEqual([seed.inputId])
  expect.soft(f.facts('steer/admitted')).toEqual([])
  expect(f.packets.map(({ endpoint, model }) => [endpoint, model])).toEqual([
    ['original', owner.model], ['original', reader.model],
  ])
}, 30000)

async function requestReassignment(f, { changeSource = false } = {}) {
  expect(await f.change(owner)).toEqual({ changed: 0, review: 'requested' })
  const handoff = await f.packet(2)
  expect(handoff).toMatchObject({ endpoint: 'original', model: owner.model })
  expect(handoff.history).toContain(seed.text)
  expect(handoff.history).toContain(prior)
  const [main, review] = f.facts('input/admitted')
  expect(review.inputId).not.toBe(main.inputId)
  expect(review.binding).toEqual(main.binding)
  const data = JSON.parse(handoff.history.at(-1).trimEnd().split('\n').at(-1))
  expect(data).toMatchObject({
    teamId: definition.id,
    assignments: [{
      task: task.id, jobId: f.before.jobId, requestId: expect.stringMatching(/\S/),
      status: 'running', current: reader, requested: replacement,
    }],
  })
  expect(handoff.offered).toContain('tool_search')
  handoff.reply({ tool: 'tool_search', id: 'discover', args: { names: [tool] } })
  const found = await f.packet(3)
  expect(found).toMatchObject({ endpoint: 'original', model: owner.model, result: { id: 'discover' } })
  expect(found.offered).toContain(tool)
  expect((await f.job(f.before)).status).toBe('running')
  // Keep path and byte count identical. Only the contents change, after review delivery.
  if (changeSource) await writeFile(f.file, 'Shelf holds 18 cartons.')
  found.reply({
    tool, id: 'decide',
    args: {
      teamId: data.teamId, requestId: data.assignments[0].requestId,
      decision: 'reassign', reason: 'Use the selected carton reader.',
    },
  })
  const reply = await vi.waitUntil(() => f.packets.find((p) => p.result?.id === 'decide'), wait)
  expect(reply).toMatchObject({ endpoint: 'original', model: owner.model })
  await f.answer(reply, review.inputId, 'Review finished.')
  expect(f.facts('tool/result')).toMatchObject([
    { inputId: review.inputId, callId: 'discover' },
    { inputId: review.inputId, callId: 'decide' },
  ])
  return reply.result.content
}

it('allows A to reassign the claimed job when its source still matches', async () => {
  const f = await claimedTask()
  const result = await requestReassignment(f)
  expect(JSON.parse(result)).toEqual({ task: task.id, status: 'awaiting-stop' })
  const next = await vi.waitUntil(() => f.packets.find((p) => p.model === replacement.model), wait)
  expect(await f.job(f.before)).toMatchObject({ status: 'stopped', stopRequested: true })
  expect(JSON.parse(next.history.at(-1)).files).toMatchObject([{ path: task.files[0], content: source }])
  const done = await f.finish(next)
  expect(done).toMatchObject({ status: 'completed', attempt: 2, selection: replacement })
  expect(done.jobId).not.toBe(f.before.jobId)
  expect(done.operationId).not.toBe(f.before.operationId)
}, 30000)

it('expires the reassignment and keeps the worker running if the file changed during review', async () => {
  const f = await claimedTask()
  const result = await requestReassignment(f, { changeSource: true })
  expect.soft(result).toContain('TEAM_DECISION_EXPIRED')
  expect.soft(f.facts('tool/result').at(-1).errorCode).toBe('TEAM_DECISION_EXPIRED')
  await f.expectContinued()
}, 30000)

it('binds the preview digest to the leader even when every role has an explicit override', async () => {
  const f = await fixture()
  await f.endMain()
  const plan = {
    ...definition,
    roles: { ...definition.roles, checker: { description: 'Check the count.' } },
    overrides: { ...definition.overrides, checker: replacement },
    tasks: [task, { id: 'verify', role: 'checker', brief: 'Verify the count.', files: [], dependsOn: [task.id] }],
  }
  const changed = { ...plan, leader: other }
  const preview = (definition) => f.request('team/preview', { definition })
  const a = await preview(plan)
  const b = await preview(changed)
  expect(a.roles).toMatchObject({
    packer: { selectionSource: 'override', inherited: false, selection: reader },
    checker: { selectionSource: 'override', inherited: false, selection: replacement },
  })
  expect(b.roles).toEqual(a.roles)
  expect(b.tasks).toEqual(a.tasks)
  expect(a.digest).toMatch(/\S/)
  expect(b.digest).toMatch(/\S/)
  expect((await preview(plan)).digest).toBe(a.digest)
  expect((await preview(changed)).digest).toBe(b.digest)
  expect.soft(b.digest).not.toBe(a.digest)
  await expect(f.request('team/start', { definition: changed, digest: a.digest }))
    .rejects.toMatchObject({ code: 'TEAM_CHANGED' })
  expect(await f.request('team/list')).toEqual([])
  expect(f.packets).toHaveLength(1)
}, 30000)
