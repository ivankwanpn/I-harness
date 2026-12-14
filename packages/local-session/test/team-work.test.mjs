import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const sessionId = 'batch'
const files = { 'units.md': 'Carton A contains 8 units.', 'rate.md': 'Each unit costs 3 credits.' }
const count = { id: 'units', role: 'counter', brief: 'Count the items.', files: ['units.md'], dependsOn: [] }
const price = { id: 'rate', role: 'pricer', brief: 'Find the unit price.', files: ['rate.md'], dependsOn: [] }
const check = {
  id: 'total',
  role: 'auditor',
  brief: 'Verify the invoice total of 24 credits.',
  files: [],
  dependsOn: ['units', 'rate'],
}
const answers = {
  units: 'COUNT-81 found 8 units.\nQuoted label "A".',
  rate: 'RATE-37 found 3 credits per unit.',
}
const leader = { profile: 'west', model: 'cedar', reasoningEffort: 'high' }
const pricer = { profile: 'east', model: 'cedar' }
const auditor = { profile: 'east', model: 'birch', reasoningEffort: 'low' }
const roles = {
  counter: { name: 'Carton reader', description: 'Inspect the packing list.' },
  pricer: { description: 'Read the tariff.', handoff: 'Give the rate in credits.' },
  auditor: { description: 'Independently check the invoice.', handoff: 'Cite both source receipts.' },
}
const definition = {
  id: 'invoice',
  leader,
  roles,
  accessByRole: { pricer: 'read', auditor: 'review' },
  overrides: { pricer, auditor },
  policy: { concurrency: 2 },
  tasks: [count, price, check],
}

function reviewReply(mode, dependencies) {
  if (mode === 'prose') return 'I approve this invoice.'
  const evidence = dependencies.map((d) => d.evidence)
  if (mode === 'missing') evidence.pop()
  if (mode === 'duplicate') evidence[1] = evidence[0]
  return JSON.stringify({
    verdict: mode === 'reject' ? 'reject' : 'approve',
    summary: mode === 'reject' ? 'The carton label is ambiguous.' : 'Eight times three is 24.',
    evidence: evidence.reverse(),
  })
}

function messageText(content) {
  return typeof content === 'string' ? content : content.map((block) => block.text).join('')
}

function modelPeer(profile, packets, mode) {
  return startLocalModels({
    usage: (protocol) =>
      protocol === 'chat' ? { prompt_tokens: 11, completion_tokens: 2 } : { input_tokens: 23, output_tokens: 5 },
    handleTool({ body, protocol, offered }) {
      const messages = body.messages ?? body.input
      const user = messages.findLast((m) => m.role === 'user')
      const data = JSON.parse(messageText(user.content))
      const instructions = messages.filter((m) => m.role === 'system' || m.role === 'developer')
      const system = [body.instructions, ...instructions.map((m) => messageText(m.content))].join('\n')
      const effort = protocol === 'chat' ? body.reasoning_effort : body.reasoning?.effort
      packets.push({ profile, protocol, model: body.model, effort, system, data, offered })
      if (data.brief === check.brief) return { text: reviewReply(mode, data.handoff.dependencies) }
      return { text: data.brief === count.brief ? answers.units : answers.rate }
    },
  })
}

async function fixture(mode = 'approve') {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-team-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  const config = join(root.path, 'config')
  await mkdir(project)
  await mkdir(config)
  for (const [name, content] of Object.entries(files)) await writeFile(join(project, name), content)

  const packets = []
  const west = await modelPeer('west', packets, mode)
  onTestFinished(() => west.close())
  const east = await modelPeer('east', packets, mode)
  onTestFinished(() => east.close())
  const providers = {
    west: {
      displayName: 'West',
      protocol: 'openai-completions',
      baseURL: west.baseUrl,
      apiKeyEnv: 'FIXTURE_WEST',
      models: [{ id: 'cedar', name: 'Cedar' }],
    },
    east: {
      displayName: 'East',
      protocol: 'openai-responses',
      baseURL: east.baseUrl,
      apiKeyEnv: 'FIXTURE_EAST',
      models: [{ id: 'cedar', name: 'Cedar' }, { id: 'birch', name: 'Birch' }],
    },
  }
  await writeFile(join(config, 'settings.json'), JSON.stringify({ llm: { providers } }))
  const refs = { FIXTURE_WEST: 'synthetic-west', FIXTURE_EAST: 'synthetic-east' }
  await writeFile(join(config, 'credentials.json'), JSON.stringify({ refs }))
  onTestFinished(() => vi.unstubAllEnvs())
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_API_KEY', '')

  const options = { home: join(root.path, 'state'), runtime: process.env.IH_AUDIT_GATEWAY }
  async function open(run) {
    return withResource(await localWorkspace(project, options), (ws) =>
      withResource(ws.backgroundJobs(), (jobs) => run(ws, jobs)),
    )
  }
  return { open, west, east, packets }
}

async function previewInNewSession(ws, plan) {
  const writer = await ws.location(sessionId).writer(false)
  await writer.close()
  return ws.teams.preview(sessionId, plan, ws.load.signal)
}

const start = (ws, jobs, plan, digest) => ws.teams.start(sessionId, plan, digest, jobs, ws.load.signal)

function hold(peer) {
  const gate = peer.holdNextEnd(15000)
  onTestFinished(() => gate.release())
  return () => {
    expect(gate.expired()).toBe(false)
    gate.release()
  }
}

function expectPackets({ packets, west, east }, tasks) {
  expect(west.calls).toEqual(['chat'])
  expect(east.calls).toEqual(['responses', 'responses'])
  expect(packets).toHaveLength(3)
  const [units, rate, audit] = definition.tasks.map((t) => packets.find((p) => p.data.brief === t.brief))
  expect(units).toMatchObject({ profile: 'west', model: 'cedar', protocol: 'chat', effort: 'high' })
  expect(rate).toMatchObject({ profile: 'east', model: 'cedar', protocol: 'responses' })
  expect(rate.effort).toBeUndefined()
  expect(packets[2]).toBe(audit)
  expect(audit).toMatchObject({ profile: 'east', model: 'birch', protocol: 'responses', effort: 'low' })
  for (const [task, packet] of [[count, units], [price, rate], [check, audit]]) {
    expect(packet.offered).toEqual([])
    expect(packet.data.files).toMatchObject(task.files.map((path) => ({ path, content: files[path] })))
    for (const [key, role] of Object.entries(roles)) {
      if (key === task.role) {
        if (role.name) expect(packet.system).toContain(role.name)
        expect(packet.system).toContain(role.description)
        if (role.handoff) expect(packet.system).toContain(role.handoff)
      } else expect(packet.system).not.toContain(role.description)
    }
  }
  expect(units.data.handoff.dependencies).toEqual([])
  expect(rate.data.handoff.dependencies).toEqual([])
  const dependencies = tasks.slice(0, 2).map(({ id, receipt }) => ({
    id, evidence: receipt.evidence, text: answers[id],
  }))
  expect(dependencies[0].evidence).not.toBe(dependencies[1].evidence)
  expect(audit.data.handoff.dependencies).toEqual(dependencies)
  for (const { evidence, text } of dependencies) {
    expect(evidence).toMatch(/\S/)
    expect(audit.system).not.toContain(evidence)
    expect(audit.system).not.toContain(text.split('\n')[0])
  }
}

async function expectReceipts(ws, jobs, tasks) {
  const page = await ws.usageRequests(sessionId)
  expect(page).toMatchObject({ totalRequests: 3, unconfirmedJobs: 0 })
  expect(page.rows).toHaveLength(3)
  expect(await jobs.list(sessionId)).toHaveLength(3)
  expect(new Set(tasks.map((t) => t.jobId)).size).toBe(3)
  for (const [task, binding, protocol, input, output] of [
    [tasks[0], leader, 'openai-compatible', 11, 2],
    [tasks[1], pricer, 'openai-responses', 23, 5],
    [tasks[2], auditor, 'openai-responses', 23, 5],
  ]) {
    const job = await jobs.get(sessionId, task.jobId, true)
    expect(job).toMatchObject({
      status: 'completed', binding, protocol, receipt: { sha256: expect.any(String) },
    })
    if (task.permission === 'read') expect(job.result.text).toBe(answers[task.id])
    expect(page.rows.find((row) => row.inputId === task.jobId)).toMatchObject({
      profile: binding.profile,
      model: binding.model,
      protocol,
      purpose: 'review',
      outcome: 'end',
      attempts: [{ attempt: 1, input, output }],
    })
  }
}

it('binds a preview to the selected profile before starting any work', async () => {
  const { open, west, east } = await fixture()
  await open(async (ws, jobs) => {
    const plan = await previewInNewSession(ws, definition)
    expect(plan).toMatchObject({
      id: definition.id,
      birth: (await ws.modelWork.context(sessionId)).birth,
      revision: null,
      roles: {
        counter: { selection: leader, protocol: 'openai-compatible', access: 'read-only' },
        pricer: { selection: pricer, protocol: 'openai-responses', access: 'read-only' },
        auditor: { selection: auditor, protocol: 'openai-responses', access: 'read-only' },
      },
      tasks: [
        { ...count, permission: 'read' },
        { ...price, permission: 'read' },
        { ...check, permission: 'review' },
      ],
    })
    expect(plan.digest).toMatch(/\S/)
    const changed = { ...definition, overrides: { pricer: { ...pricer, profile: 'west' }, auditor } }
    const next = await ws.teams.preview(sessionId, changed, ws.load.signal)
    expect(next.digest).not.toBe(plan.digest)
    await expect(start(ws, jobs, changed, plan.digest)).rejects.toMatchObject({ code: 'TEAM_CHANGED' })
    expect(await jobs.list(sessionId)).toEqual([])
    expect(await ws.usageRequests(sessionId)).toMatchObject({ totalRequests: 0, unconfirmedJobs: 0, rows: [] })
  })
  expect(west.calls).toEqual([])
  expect(east.calls).toEqual([])
}, 20000)

it('overlaps same-name models, joins both receipts before review and reopens without redispatch', async () => {
  const f = await fixture()
  const finishCount = hold(f.west)
  const finishPrice = hold(f.east)
  const { id } = definition
  const completed = await f.open(async (ws, jobs) => {
    const { digest } = await previewInNewSession(ws, definition)
    const submit = () => start(ws, jobs, definition, digest)
    const attempts = await Promise.allSettled([submit(), submit()])
    expect(attempts.map((a) => a.status).sort()).toEqual(['fulfilled', 'rejected'])
    const accepted = attempts.find((a) => a.status === 'fulfilled').value
    expect(accepted).toMatchObject({ id, phase: 'active', revision: expect.any(Number) })
    const operations = accepted.tasks.map((t) => t.operationId)
    expect(new Set(operations).size).toBe(3)
    // Both peers must be waiting for release at once. A sequential scheduler cannot get here.
    await vi.waitFor(() => expect(f.packets).toHaveLength(2), { timeout: 5000 })
    expect(f.west.calls).toEqual(['chat'])
    expect(f.east.calls).toEqual(['responses'])
    await expect(submit()).rejects.toMatchObject({ code: 'TEAM_EXISTS' })

    finishCount()
    const pending = await vi.waitUntil(async () => {
      const state = await ws.teams.status(sessionId, id, jobs)
      return state.tasks[0].status === 'completed' && state
    }, { timeout: 5000 })
    expect(pending.tasks.map((t) => t.status)).toEqual(['completed', 'claimed', 'pending'])
    // A newly opened reader must leave the outstanding claim and the waiting review alone.
    await f.open(async (reader, otherJobs) => {
      expect(await reader.teams.status(sessionId, id, otherJobs)).toMatchObject({
        id, phase: 'active', revision: pending.revision, tasks: pending.tasks,
      })
      expect(await otherJobs.list(sessionId)).toHaveLength(2)
    })
    expect(f.packets).toHaveLength(2)
    finishPrice()
    const result = await ws.teams.join(sessionId, id, jobs)
    expect(result).toMatchObject({ id, phase: 'completed' })
    expect(result.revision).toBeGreaterThan(accepted.revision)
    expect(result.tasks).toHaveLength(3)
    for (const [index, { id, role, files, dependsOn }] of definition.tasks.entries()) {
      const operationId = operations[index]
      expect(operationId).toMatch(/\S/)
      expect(result.tasks[index]).toMatchObject({
        id, role, files, dependsOn, operationId,
        permission: index === 2 ? 'review' : 'read',
        status: 'completed',
        attempt: 1,
        needsDiagnosis: false,
        receipt: { operationId, status: 'completed', evidence: expect.any(String) },
      })
    }
    expect(result.tasks[2].receipt.approved).toBe(true)
    expectPackets(f, result.tasks)
    await expectReceipts(ws, jobs, result.tasks)
    return { digest, revision: result.revision, tasks: result.tasks }
  })

  await f.open(async (ws, jobs) => {
    const { digest, revision, tasks } = completed
    expect(await ws.teams.status(sessionId, id, jobs)).toMatchObject({ id, phase: 'completed', revision, tasks })
    await expect(start(ws, jobs, definition, digest)).rejects.toMatchObject({ code: 'TEAM_EXISTS' })
    await expectReceipts(ws, jobs, tasks)
  })
  expectPackets(f, completed.tasks)
}, 30000)

it.each([
  ['reject', 'rejected'],
  ['missing', 'failed'],
  ['duplicate', 'failed'],
  ['prose', 'failed'],
])('blocks the next task when the reviewer returns %s', async (mode, status) => {
  const f = await fixture(mode)
  const followup = { ...count, id: 'report', brief: 'Report the approved total.', dependsOn: [check.id] }
  const plan = { ...definition, tasks: [...definition.tasks, followup] }
  await f.open(async (ws, jobs) => {
    const { digest } = await previewInNewSession(ws, plan)
    await start(ws, jobs, plan, digest)
    const result = await ws.teams.join(sessionId, plan.id, jobs)
    expect(result.phase).toBe('blocked')
    expect(result.tasks.map((t) => t.status)).toEqual(['completed', 'completed', status, 'pending'])
    const review = result.tasks[2]
    expect(review.receipt).toMatchObject({ operationId: review.operationId, status })
    expect(review.receipt).not.toHaveProperty('approved')
    if (mode === 'reject') expect(review.receipt.evidence).toMatch(/\S/)
    expect(result.tasks[3]).not.toHaveProperty('jobId')
    expectPackets(f, result.tasks)
    // A complete, billable model reply can still fail the team's review contract.
    await expectReceipts(ws, jobs, result.tasks.slice(0, 3))
  })
}, 20000)

it('cancels only the selected team while its sibling runs the same task in the same session', async () => {
  const f = await fixture()
  const releaseCancelled = hold(f.west)
  const finishSibling = hold(f.east)
  const team = {
    id: 'one',
    leader,
    roles: { counter: roles.counter },
    policy: { concurrency: 1 },
    tasks: [count, { ...count, id: 'again', brief: 'Recount the items.', dependsOn: [count.id] }],
  }
  const sibling = { ...team, id: 'two', leader: pricer, tasks: [count] }
  await f.open(async (ws, jobs) => {
    const one = await previewInNewSession(ws, team)
    const two = await ws.teams.preview(sessionId, sibling, ws.load.signal)
    await start(ws, jobs, team, one.digest)
    await start(ws, jobs, sibling, two.digest)
    await vi.waitFor(() => expect(f.packets).toHaveLength(2), { timeout: 5000 })
    await ws.teams.cancel(sessionId, team.id, jobs)
    const cancelled = await ws.teams.join(sessionId, team.id, jobs)
    expect(cancelled.phase).toBe('cancelled')
    expect(cancelled.tasks.map((t) => t.status)).toEqual(['cancelled', 'cancelled'])
    expect(cancelled.tasks[1]).not.toHaveProperty('jobId')
    const stopped = await jobs.join(sessionId, cancelled.tasks[0].jobId)
    expect(stopped).toMatchObject({ status: 'stopped', stopRequested: true })
    releaseCancelled()
    const other = await ws.teams.status(sessionId, sibling.id, jobs)
    expect(other).toMatchObject({ phase: 'active', tasks: [{ status: 'claimed' }] })
    expect(other.tasks[0].operationId).not.toBe(cancelled.tasks[0].operationId)
    finishSibling()
    const done = await ws.teams.join(sessionId, sibling.id, jobs)
    expect(done).toMatchObject({ phase: 'completed', tasks: [{ status: 'completed' }] })
    expect(await jobs.get(sessionId, done.tasks[0].jobId, true)).toMatchObject({
      status: 'completed', binding: pricer, result: { text: answers.units },
    })
    expect(await jobs.list(sessionId)).toHaveLength(2)
    expect(await ws.teams.status(sessionId, team.id, jobs)).toMatchObject({
      phase: 'cancelled', revision: cancelled.revision, tasks: cancelled.tasks,
    })
  })
  expect(f.west.calls).toEqual(['chat'])
  expect(f.east.calls).toEqual(['responses'])
}, 30000)
