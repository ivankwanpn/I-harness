import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { localWorkspace, selectModel, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { chatDelegation } from '../src/chat-delegation.mjs'
import { outcomeFor } from '../src/team-handoff.mjs'
import { planTeam, teamDigest, teamLedger, teamOperation } from '../src/team-ledger.mjs'

const id = 'preflight'
const leader = { profile: 'local', model: 'reader' }
const parentCall = { inputId: 'request', request: 2, start: 1, callId: 'delegate' }
const first = { id: 'a', role: 'test_engineer', brief: 'Read label A.', files: ['a.txt'], dependsOn: [] }

it.each([1, 2])('rejects a changed leader on route resolution %i before inspecting files', async (change) => {
  const route = { ...leader, protocol: 'openai-compatible', fingerprint: teamDigest('original') }
  const inspect = vi.fn()
  let calls = 0
  await expect(planTeam({ id, leader, tasks: [first] }, {
    sessionId: id, birth: teamDigest(id), scope: id, signal: new AbortController().signal,
    choices: [route], leaderFingerprint: route.fingerprint, inspect,
    resolveRoute: () => ++calls === change ? { ...route, fingerprint: teamDigest('moved') } : route,
  })).rejects.toMatchObject({ code: 'ROLE_ROUTE_CHANGED' })
  expect(inspect).not.toHaveBeenCalled()
})

async function fixture(answer) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-team-preflight-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  const file = join(project, first.files[0])
  await mkdir(project)
  await writeFile(file, 'Label A is blue.')
  const packets = []
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 7, completion_tokens: 3 }),
    handleTool({ body }) {
      const data = JSON.parse(body.messages.findLast((m) => m.role === 'user').content)
      packets.push(data)
      return { text: answer(data) }
    },
  })
  onTestFinished(() => peer.close())
  onTestFinished(() => vi.unstubAllEnvs())
  vi.stubEnv('IH_CONFIG_DIR', root.path)
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', leader.model)
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const options = { home: join(root.path, 'state'), runtime: process.env.IH_AUDIT_GATEWAY }
  const open = async (run) => withResource(await localWorkspace(project, options), (ws) =>
    withResource(ws.backgroundJobs(), (jobs) => run(ws, jobs)))
  async function prepare(ws, jobs, tasks, teams = ws.teams) {
    const location = ws.location(id)
    const log = (await location.read(true)) ?? (await location.writer(false))
    const birth = await withResource(log, (reader) => reader.records()[0].digest)
    const { binding } = await selectModel(ws.load, { model: leader.model })
    const chat = chatDelegation({ id, birth, teams, jobs, location: ws.location, onReport: vi.fn() })
    chat.admit(parentCall.inputId, binding)
    const args = { tasks }
    const ctx = { ...parentCall, sessionId: id, signal: ws.load.signal }
    const preview = () => chat.approval({ argumentsJson: JSON.stringify(args) }, ctx, ctx.signal)
    return { work: await preview(), preview, execute: () => chat.tool.execute(args, ctx) }
  }
  return { open, prepare, file, packets, home: options.home }
}

it('rejects a changed endpoint on approval renewal and before creation', async () => {
  const f = await fixture(() => 'Original.')
  const other = await startLocalModels()
  onTestFinished(() => other.close())
  await f.open(async (ws, jobs) => {
    const renewal = await f.prepare(ws, jobs, [first])
    const pending = await f.prepare(ws, jobs, [first])
    vi.stubEnv('IH_NEO_BASE_URL', other.baseUrl)
    expect(await renewal.preview()).toBeUndefined()
    expect(await renewal.execute()).toMatchObject({ errorCode: 'TEAM_AUTHORIZATION_REQUIRED' })
    expect(await pending.execute()).toMatchObject({ errorCode: 'ROLE_ROUTE_CHANGED' })
    expect(await ws.teams.list(id, jobs)).toEqual([])
    expect(await jobs.list(id)).toEqual([])
  })
  expect(f.packets).toEqual([])
  expect(other.calls).toEqual([])
}, 20000)

it('returns a refusal for stale evidence and propagates a lost receipt after creation', async () => {
  const f = await fixture(() => 'Gold.')
  await f.open(async (ws, jobs) => {
    const original = await f.prepare(ws, jobs, [first])
    const files = original.work.tasks[0].files
    expect(files).toEqual([{ path: 'a.txt', bytes: 16, version: expect.any(String) }])
    await writeFile(f.file, 'Label A is gold.')
    const refusal = await original.execute()
    expect(refusal.errorCode).toBe('TEAM_CHANGED')
    expect(refusal.content).toContain(refusal.errorCode)
    expect(await ws.teams.list(id, jobs)).toEqual([])
    expect(await jobs.list(id)).toEqual([])
    const lost = Object.assign(new Error('Missing acknowledgement'), { code: 'TEAM_CHANGED' })
    let created
    const fresh = await f.prepare(ws, jobs, [first], {
      ...ws.teams,
      async start(...args) {
        created = await ws.teams.start(...args)
        throw lost
      },
    })
    expect(fresh.work.tasks[0].files[0].version).not.toBe(files[0].version)
    await expect(fresh.execute()).rejects.toBe(lost)
    expect(await ws.teams.join(id, created.id, jobs)).toMatchObject({ phase: 'completed', fromChat: true })
    expect(f.packets).toHaveLength(1)
  })
}, 20000)

it('checks both original and operator receipts in a handoff after reopening', async () => {
  const second = { ...first, id: 'b', files: [], brief: 'Count two red labels.' }
  const last = { ...second, id: 'all', brief: 'Combine the answers.', dependsOn: [first.id, second.id] }
  let attempts = 0
  const f = await fixture(({ brief }) => brief === second.brief && ++attempts === 1 ? ' ' : 'Done.')
  const blocked = await f.open(async (ws, jobs) => {
    const { execute } = await f.prepare(ws, jobs, [first, second, last])
    const { teamId } = JSON.parse((await execute()).content)
    return ws.teams.join(id, teamId, jobs)
  })
  expect(blocked).toMatchObject({ fromChat: true, phase: 'blocked' })
  const { id: teamId, revision, tasks: [done, failed] } = blocked
  await f.open(async (ws, jobs) => {
    expect(await ws.teams.resume(id, teamId, { revision }, jobs)).toEqual(blocked)
    const command = { revision, operationId: failed.operationId }
    expect(await ws.teams.resume(id, teamId, command, jobs)).toMatchObject({ fromChat: true, running: true })
    const state = await ws.teams.join(id, teamId, jobs)
    expect(state).toMatchObject({ fromChat: true, phase: 'completed' })
    for (const task of [done, failed])
      expect(await jobs.get(id, task.jobId, true)).toMatchObject({ trigger: 'approved-tool', parentCall })
    for (const task of state.tasks.slice(1)) {
      const job = await jobs.get(id, task.jobId, true)
      expect(job).toMatchObject({ trigger: 'operator', status: 'completed' })
      expect(job).not.toHaveProperty('parentCall')
    }
    expect(f.packets.at(-1).handoff.dependencies.map((d) => d.evidence)).toEqual(
      state.tasks.slice(0, 2).map((t) => t.receipt.evidence),
    )
  })
  await f.open(async (ws, jobs) => {
    const root = join(f.home, 'agent-teams', basename(ws.root), ws.directoryId)
    const ledger = teamLedger(await ws.load('session-commit-log'), root, id, blocked.birth)
    const row = await ledger.read(teamId)
    const [a, b] = row.state.tasks
    const [original, retry] = await Promise.all([a, b].map((t) =>
      jobs.lookup(id, blocked.birth, teamOperation(t))))
    expect(outcomeFor(row, a, original).event).toEqual(a.receipt)
    expect(outcomeFor(row, b, retry).event).toEqual(b.receipt)
    for (const [task, job] of [
      [a, { ...original, parentCall: { ...parentCall, request: 9 } }],
      [a, { ...original, trigger: 'operator', parentCall: undefined }],
      [b, { ...retry, trigger: 'approved-tool', parentCall }],
      [b, { ...retry, parentCall }],
    ])
      expect(() => outcomeFor(row, task, job)).toThrow(expect.objectContaining({ code: 'TEAM_CHANGED' }))
  })
  expect(f.packets).toHaveLength(4)
}, 20000)

it('hides completed team notices from model work while retaining identical ordinary input', async () => {
  const f = await fixture(() => 'Received.')
  const report = 'team-report:chat-' + teamDigest('delivery')
  const text = JSON.stringify({ brief: 'Synthetic team result.' })
  await f.open(async (ws) => {
    const loc = ws.location(id)
    const client = await selectModel(ws.load, { model: leader.model })
    await withResource(await loc.writer(false), async (log) => {
      await withResource(await loc.execute(log, client), async (actor) => {
        for (const key of [report, 'ordinary']) {
          await actor.submit(key, text)
          expect(await actor.session.settled(key)).toMatchObject({ status: 'completed' })
        }
      })
    })
  })
  await f.open(async (ws) => {
    const { cuts } = await ws.modelWork.context(id)
    expect(cuts.map((cut) => cut.inputId)).toEqual(['ordinary', report])
    expect(cuts[0].label).toBe(text)
    expect(cuts[1].label).not.toContain('Synthetic team result.')
  })
}, 20000)
