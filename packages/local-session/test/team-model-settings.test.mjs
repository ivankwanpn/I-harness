import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localWorkspace, modelDirectory, selectModel, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { setModelRuntimeFactoryForTest } from '../src/model-runtime-host.mjs'

const sessionId = 'labels'
const chat = 'openai-compatible'
const responses = 'openai-responses'
const leader = Object.freeze({ profile: 'north', model: 'cedar', reasoningEffort: 'high' })
const shared = { profile: 'south', model: 'cedar' }
const reviewer = { profile: 'north', model: 'birch', reasoningEffort: 'low' }
const custom = { profile: 'north', model: 'cedar', reasoningEffort: 'medium' }
const southBirch = { profile: 'south', model: 'birch' }
const red = { id: 'red', role: 'implementer', brief: 'Count two red labels.', files: [], dependsOn: [] }
const blue = { ...red, id: 'blue', role: 'counter', brief: 'Count three blue labels.' }
const check = { ...red, id: 'total', role: 'reviewer', brief: 'Check the total.', dependsOn: ['red', 'blue'] }
const plan = {
  id: 'count',
  leader,
  roles: { counter: { description: 'Count labels in the requested colour.' } },
  accessByRole: { reviewer: 'review' },
  policy: { concurrency: 1, requireReview: true },
  tasks: [red, blue, check],
}
const single = { id: 'single', leader, roles: plan.roles, tasks: [blue] }

const save = (ws, revision, role, selection) =>
  ws.teams.models.save(revision, { role, selection }, ws.load.signal)
const editEffort = (ws, revision, role, selection) =>
  ws.teams.models.save(revision, { role, selection, effortOnly: true }, ws.load.signal)
const preview = (ws, input) => ws.teams.preview(sessionId, input, ws.load.signal)
const start = (ws, jobs, input, digest) => ws.teams.start(sessionId, input, digest, jobs, ws.load.signal)

async function fixture() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-team-models-'))
  onTestFinished(() => root.remove())
  const config = join(root.path, 'config')
  await mkdir(config)
  const packets = []
  async function peer(endpoint) {
    const server = await startLocalModels({
      usage: (protocol) =>
        protocol === 'chat' ? { prompt_tokens: 11, completion_tokens: 2 } : { input_tokens: 17, output_tokens: 3 },
      handleTool({ protocol, body, offered }) {
        const { content } = (body.messages ?? body.input).findLast((m) => m.role === 'user')
        const data = JSON.parse(typeof content === 'string' ? content : content.map((b) => b.text).join(''))
        packets.push({
          endpoint, protocol, brief: data.brief, model: body.model, offered,
          chatEffort: body.reasoning_effort, responsesEffort: body.reasoning?.effort,
        })
        if (data.brief !== check.brief) return { text: data.brief === red.brief ? 'Two.' : 'Three.' }
        const evidence = data.handoff.dependencies.map((d) => d.evidence)
        return { text: JSON.stringify({ verdict: 'approve', summary: 'Five labels.', evidence }) }
      },
    })
    onTestFinished(() => server.close())
    return server
  }
  const north = await peer('north')
  const south = await peer('south')
  const catalog = {
    apiKeyEnv: 'NEO_TEAM_FIXTURE',
    models: [{ id: 'cedar', name: 'Cedar' }, { id: 'birch', name: 'Birch' }],
  }
  const providers = {
    north: { ...catalog, displayName: 'North', protocol: 'openai-completions', baseURL: north.baseUrl },
    south: { ...catalog, displayName: 'South', protocol: responses, baseURL: south.baseUrl },
  }
  const defaultModel = { provider: leader.profile, model: leader.model, reasoningEffort: leader.reasoningEffort }
  async function configureSouth(changes = {}) {
    Object.assign(providers.south, changes)
    await writeFile(join(config, 'settings.json'), JSON.stringify({ llm: { providers, defaultModel } }))
  }
  await configureSouth()
  await writeFile(join(config, 'credentials.json'), JSON.stringify({ refs: { NEO_TEAM_FIXTURE: 'synthetic' } }))
  onTestFinished(() => vi.unstubAllEnvs())
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_API_KEY', '')
  vi.stubEnv('NEO_TEAM_FIXTURE', undefined)

  const home = join(root.path, 'state')
  async function open(run, project = 'project', runtime = process.env.IH_AUDIT_GATEWAY) {
    const directory = join(root.path, project)
    await mkdir(directory, { recursive: true })
    return withResource(await localWorkspace(directory, { home, runtime }), async (ws) => {
      const location = ws.location(sessionId)
      const log = (await location.read(true)) ?? (await location.writer(false))
      await log.close()
      return withResource(ws.backgroundJobs(), (jobs) => run(ws, jobs))
    })
  }
  async function expectIdle(ws, jobs) {
    expect(await ws.teams.list(sessionId, jobs)).toEqual([])
    expect(await jobs.list(sessionId)).toEqual([])
    expect(await ws.usageRequests(sessionId)).toMatchObject({ totalRequests: 0, unconfirmedJobs: 0, rows: [] })
    expect(north.calls).toEqual([])
    expect(south.calls).toEqual([])
  }
  return { open, expectIdle, configureSouth, north, south, packets }
}

it('pins live teammates to their role or shared route, refuses drift and keeps the lead independent', async () => {
  const f = await fixture()
  await f.open(async (ws) => {
    const open = (role) => ws.teams.models.openMember(role, leader, (selection) => selectModel(ws.load, selection))
    const bound = async (role) => {
      const client = await open(role)
      try { return client.binding }
      finally { await client.dispose?.() }
    }
    expect(await bound('reviewer')).toMatchObject(leader)
    await save(ws, 0, null, shared)
    await save(ws, 1, 'reviewer', reviewer)
    expect(await bound('reviewer')).toMatchObject(reviewer)
    expect(await bound('architect')).toMatchObject(shared)
    await f.configureSouth({ baseURL: f.north.baseUrl })
    await expect(open('architect')).rejects.toMatchObject({ code: 'ROLE_ROUTE_CHANGED' })
    expect(await bound('reviewer')).toMatchObject(reviewer)
    expect(f.packets).toEqual([])
  })
}, 20000)

it('uses override, role, shared and leader in order without changing foreground or review authority', async () => {
  const f = await fixture()
  const input = { ...plan, overrides: { counter: southBirch } }
  const saved = {
    revision: 3,
    shared: { ...shared, protocol: responses },
    byRole: { reviewer: { ...reviewer, protocol: chat }, counter: { ...custom, protocol: chat } },
  }
  const approval = await f.open(async (ws, jobs) => {
    expect(await ws.teams.models.read()).toStrictEqual({ revision: 0, byRole: {} })
    expect((await modelDirectory(ws.load)).preferred).toEqual(leader)
    const { binding } = await selectModel(ws.load, leader)
    const prior = await ws.reviewerSettings.save(0, { selection: leader, fingerprint: binding.fingerprint })
    const original = await preview(ws, plan)
    expect(original.roles.counter).toMatchObject({
      selectionSource: 'leader', inherited: true, selection: leader, protocol: chat,
    })
    const first = await save(ws, 0, null, shared)
    const second = await save(ws, first.revision, 'reviewer', { ...reviewer, protocol: chat })
    expect(await save(ws, second.revision, 'counter', custom)).toStrictEqual(saved)
    expect(await ws.teams.models.read()).toStrictEqual(saved)
    await f.expectIdle(ws, jobs)
    return prior
  })

  const finished = await f.open(async (ws, jobs) => {
    expect(await ws.teams.models.read()).toStrictEqual(saved)
    const defaults = await preview(ws, plan)
    expect(defaults.roles.counter).toMatchObject({
      selectionSource: 'role', inherited: false, selection: custom, protocol: chat,
    })
    const view = await preview(ws, input)
    expect(view.digest).not.toBe(defaults.digest)
    expect(view.roles).toMatchObject({
      implementer: { selectionSource: 'shared', inherited: false, protocol: responses, access: 'read-only' },
      counter: { selectionSource: 'override', inherited: false, protocol: responses, access: 'read-only' },
      reviewer: { selectionSource: 'role', inherited: false, protocol: chat, access: 'read-only' },
    })
    expect(view.roles.implementer.selection).toStrictEqual(shared)
    expect(view.roles.counter.selection).toStrictEqual(southBirch)
    expect(view.roles.reviewer.selection).toStrictEqual(reviewer)
    expect(view.accessByRole).toEqual({ implementer: 'read', counter: 'read', reviewer: 'review' })
    expect(view.tasks.map((t) => t.permission)).toEqual(['read', 'read', 'review'])
    await f.expectIdle(ws, jobs)

    await start(ws, jobs, input, view.digest)
    const done = await ws.teams.join(sessionId, plan.id, jobs)
    expect(done).toMatchObject({
      phase: 'completed', roles: view.roles,
      tasks: [
        { role: 'implementer', permission: 'read', selection: shared, selectionSource: 'shared' },
        { role: 'counter', permission: 'read', selection: southBirch, selectionSource: 'override' },
        {
          role: 'reviewer', permission: 'review', selection: reviewer, selectionSource: 'role',
          receipt: { approved: true },
        },
      ],
    })
    // Neither the foreground high nor the custom role's medium should reach Responses.
    const noEffort = { chatEffort: undefined, responsesEffort: undefined }
    expect(f.packets).toStrictEqual([
      { endpoint: 'south', protocol: 'responses', brief: red.brief, model: 'cedar', offered: [], ...noEffort },
      { endpoint: 'south', protocol: 'responses', brief: blue.brief, model: 'birch', offered: [], ...noEffort },
      {
        endpoint: 'north', protocol: 'chat', brief: check.brief, model: 'birch', offered: [],
        chatEffort: 'low', responsesEffort: undefined,
      },
    ])
    const usage = await ws.usageRequests(sessionId)
    expect(usage).toMatchObject({ totalRequests: 3, unconfirmedJobs: 0 })
    for (const [index, selection] of [shared, southBirch, reviewer].entries()) {
      const { jobId } = done.tasks[index]
      const protocol = index === 2 ? chat : responses
      const job = await jobs.get(sessionId, jobId, true)
      expect(job).toMatchObject({ status: 'completed', protocol, binding: selection })
      expect(job.binding.reasoningEffort).toBe(selection.reasoningEffort)
      expect(usage.rows.find((r) => r.inputId === jobId)).toMatchObject({
        profile: selection.profile, model: selection.model, protocol, outcome: 'end',
      })
    }
    expect(await ws.teams.models.read()).toStrictEqual(saved)
    expect((await modelDirectory(ws.load)).preferred).toEqual(leader)
    expect(await ws.reviewerSettings.read()).toEqual(approval)
    return done
  })

  await f.open(async (ws, jobs) => {
    expect(await ws.teams.status(sessionId, plan.id, jobs)).toMatchObject({
      phase: 'completed', roles: finished.roles, tasks: finished.tasks,
    })
    expect((await preview(ws, plan)).roles.counter.selection).toStrictEqual(custom)
    expect(await ws.usageRequests(sessionId)).toMatchObject({ totalRequests: 3, unconfirmedJobs: 0 })
  })
  expect(f.south.calls).toEqual(['responses', 'responses'])
  expect(f.north.calls).toEqual(['chat'])
}, 30000)

it('shares revisions between windows, rejects stale saves and previews, and isolates other workspaces', async () => {
  const f = await fixture()
  await f.open(async (ws, jobs) => {
    const before = await ws.teams.models.read()
    const original = await preview(ws, single)
    const saved = await f.open((writer) => save(writer, before.revision, null, shared))
    expect(saved).toStrictEqual({ revision: 1, shared: { ...shared, protocol: responses }, byRole: {} })
    await expect(save(ws, before.revision, null, null)).rejects.toMatchObject({ code: 'ROLE_DEFAULTS_CHANGED' })
    await expect(editEffort(ws, before.revision, 'counter', shared)).rejects.toMatchObject({
      code: 'ROLE_DEFAULTS_CHANGED',
    })
    expect(await ws.teams.models.read()).toStrictEqual(saved)
    const latest = await preview(ws, single)
    expect(latest.roles.counter.selection).toStrictEqual(shared)
    expect(latest.digest).not.toBe(original.digest)
    await expect(start(ws, jobs, single, original.digest)).rejects.toMatchObject({ code: 'TEAM_CHANGED' })

    // Same home, provider settings and session name, different project directory.
    await f.open(async (other, otherJobs) => {
      expect(await other.teams.models.read()).toStrictEqual({ revision: 0, byRole: {} })
      expect((await preview(other, single)).roles.counter.selection).toStrictEqual(leader)
      await save(other, 0, 'counter', custom)
      expect((await preview(other, single)).roles.counter.selection).toStrictEqual(custom)
      await f.expectIdle(other, otherJobs)
    }, 'other')
    expect(await ws.teams.models.read()).toStrictEqual(saved)
    expect((await preview(ws, single)).digest).toBe(latest.digest)
    await f.expectIdle(ws, jobs)
  })
}, 20000)

it('rejects even an unchanged effort when another window writes during model lookup', async () => {
  const f = await fixture()
  await f.open(async (writer, jobs) => {
    const before = await save(writer, 0, null, shared)
    let updated
    const restore = setModelRuntimeFactoryForTest(async (load, _settingsPath, createDefault) => {
      if (load === writer.load) return undefined
      const real = await createDefault()
      return {
        ...real,
        async directory() {
          // Interleave a real second save at the first directory lookup, without timing assumptions.
          if (!updated) updated = await save(writer, before.revision, null, custom)
          return real.directory()
        },
      }
    })
    onTestFinished(restore)
    await f.open(async (ws) => {
      expect(updated).toBeUndefined()
      await expect(editEffort(ws, before.revision, 'counter', shared)).rejects.toMatchObject({
        code: 'ROLE_DEFAULTS_CHANGED',
      })
      expect(updated).toStrictEqual({ revision: 2, shared: { ...custom, protocol: chat }, byRole: {} })
      expect(await ws.teams.models.read()).toStrictEqual(updated)
    }, 'project')
    await f.expectIdle(writer, jobs)
  })
}, 20000)

it('rejects invalid or cancelled edits atomically and never falls back from a bad explicit override', async () => {
  const f = await fixture()
  await f.open(async (ws, jobs) => {
    await save(ws, 0, null, shared)
    const saved = await save(ws, 1, 'counter', custom)
    const { revision } = saved
    const { digest } = await preview(ws, single)
    for (const [selection, code] of [
      [{ ...shared, model: 'missing' }, 'MODEL_UNAVAILABLE'],
      [{ ...shared, protocol: chat }, 'PROTOCOL_CHANGED'],
      [{ ...shared, reasoningEffort: 'unknown' }, 'REASONING_EFFORT_UNAVAILABLE'],
      [{ ...shared, access: 'propose' }, 'INVALID_MODEL'],
    ]) {
      await expect(save(ws, revision, 'counter', selection)).rejects.toMatchObject({ code })
      const input = { ...single, overrides: { counter: selection } }
      await expect(preview(ws, input)).rejects.toMatchObject({ code, role: 'counter' })
      await expect(start(ws, jobs, input, digest)).rejects.toMatchObject({ code, role: 'counter' })
    }
    await expect(save(ws, revision, '', shared)).rejects.toMatchObject({ code: 'INVALID_ROLE_SETTING' })
    await expect(ws.teams.models.save(revision, { role: 'counter', selection: null }, AbortSignal.abort()))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(await ws.teams.models.read()).toStrictEqual(saved)
    expect((await preview(ws, single)).digest).toBe(digest)
    await f.expectIdle(ws, jobs)
  })
}, 20000)

it('keeps an unavailable role visible until cleared, then uses shared and finally the leader', async () => {
  const f = await fixture()
  const { saved, digest } = await f.open(async (ws) => {
    await save(ws, 0, null, shared)
    const saved = await save(ws, 1, 'counter', southBirch)
    const view = await preview(ws, single)
    expect(view.roles.counter.selection).toStrictEqual(southBirch)
    return { saved, digest: view.digest }
  })

  // The same model still exists on north, and the shared model is still available on south.
  await f.configureSouth({ models: [{ id: 'cedar', name: 'Cedar' }] })
  await f.open(async (ws, jobs) => {
    expect(await ws.teams.models.read()).toStrictEqual(saved)
    const missing = { code: 'MODEL_UNAVAILABLE', role: 'counter' }
    await expect(preview(ws, single)).rejects.toMatchObject(missing)
    await expect(start(ws, jobs, single, digest)).rejects.toMatchObject(missing)
    const manual = await preview(ws, { ...single, overrides: { counter: reviewer } })
    expect(manual.roles.counter).toMatchObject({ selectionSource: 'override', selection: reviewer })
    expect(await ws.teams.models.read()).toStrictEqual(saved)

    const cleared = await save(ws, saved.revision, 'counter', null)
    expect(cleared).toStrictEqual({ revision: 3, shared: saved.shared, byRole: {} })
    const next = await preview(ws, single)
    expect(next.roles.counter.selectionSource).toBe('shared')
    expect(next.roles.counter.selection).toStrictEqual(shared)
    expect(await save(ws, cleared.revision, null, null)).toStrictEqual({ revision: 4, byRole: {} })
    await f.expectIdle(ws, jobs)
  })

  await f.open(async (ws, jobs) => {
    expect(await ws.teams.models.read()).toStrictEqual({ revision: 4, byRole: {} })
    expect((await preview(ws, single)).roles.counter).toMatchObject({
      selectionSource: 'leader', inherited: true, selection: leader, protocol: chat,
    })
    await f.expectIdle(ws, jobs)
  })
}, 20000)

it('edits only the effective effort after reopening and skips unchanged revisions', async () => {
  const f = await fixture()
  const high = { ...shared, reasoningEffort: 'high' }
  const low = { ...shared, reasoningEffort: 'low' }
  const saved = await f.open((ws) => save(ws, 0, null, high))
  await f.configureSouth({ baseURL: f.south.baseUrl })
  await f.open(async (ws, jobs) => {
    expect(await save(ws, 1, null, high)).toStrictEqual(saved)
    expect(await save(ws, 1, 'counter', null)).toStrictEqual(saved)
    expect(await editEffort(ws, 1, 'counter', high)).toStrictEqual(saved)

    const own = await editEffort(ws, 1, 'counter', { ...low, protocol: responses })
    expect(own).toStrictEqual({
      revision: 2, shared: saved.shared, byRole: { counter: { ...low, protocol: responses } },
    })
    expect((await preview(ws, single)).roles.counter).toMatchObject({
      selectionSource: 'role', selection: low, protocol: responses,
    })
    expect(await editEffort(ws, 2, 'counter', low)).toStrictEqual(own)

    const reset = await editEffort(ws, 2, 'counter', shared)
    expect(reset).toStrictEqual({
      revision: 3, shared: saved.shared, byRole: { counter: { ...shared, protocol: responses } },
    })
    expect((await preview(ws, single)).roles.counter.selection).toStrictEqual(shared)
    const updated = await editEffort(ws, 3, null, low)
    expect(updated).toStrictEqual({ ...reset, revision: 4, shared: { ...low, protocol: responses } })
    expect((await preview(ws, plan)).roles.implementer.selection).toStrictEqual(low)
    await f.expectIdle(ws, jobs)
  })
}, 20000)

it('requires a saved model and forbids clearing or switching it through an effort edit', async () => {
  const f = await fixture()
  await f.open(async (ws, jobs) => {
    const changed = { code: 'ROLE_ROUTE_CHANGED' }
    await expect(editEffort(ws, 0, 'counter', leader)).rejects.toMatchObject(changed)
    const saved = await save(ws, 0, null, shared)
    await expect(editEffort(ws, 1, 'counter', leader)).rejects.toMatchObject(changed)
    await expect(editEffort(ws, 1, 'counter', southBirch)).rejects.toMatchObject(changed)
    await expect(editEffort(ws, 1, null, null)).rejects.toMatchObject({ code: 'INVALID_ROLE_SETTING' })
    await expect(editEffort(ws, 1, null, { ...shared, reasoningEffort: 'unknown' }))
      .rejects.toMatchObject({ code: 'REASONING_EFFORT_UNAVAILABLE' })
    expect(await ws.teams.models.read()).toStrictEqual(saved)
    await f.expectIdle(ws, jobs)
  })
}, 20000)

it('rejects a changed protocol even when the saved selection originally omitted it', async () => {
  const f = await fixture()
  await f.open(async (ws, jobs) => {
    const saved = await save(ws, 0, null, shared)
    const { digest } = await preview(ws, single)
    await f.configureSouth({ protocol: 'openai-completions' })
    const changed = { code: 'PROTOCOL_CHANGED', role: 'counter' }
    await expect(preview(ws, single)).rejects.toMatchObject(changed)
    await expect(start(ws, jobs, single, digest)).rejects.toMatchObject(changed)
    const low = { ...shared, reasoningEffort: 'low' }
    await expect(editEffort(ws, saved.revision, null, low)).rejects.toMatchObject({ code: changed.code })
    await expect(editEffort(ws, saved.revision, 'counter', { ...low, protocol: chat }))
      .rejects.toMatchObject({ code: changed.code })
    expect(await ws.teams.models.read()).toStrictEqual(saved)
    await f.expectIdle(ws, jobs)
  })
}, 20000)

it.each([['shared', null], ['role', 'counter']])(
  'requires explicit confirmation when a %s profile moves to a different endpoint on reopen',
  async (source, role) => {
    const f = await fixture()
    const high = { ...shared, reasoningEffort: 'high' }
    const low = { ...shared, protocol: responses, reasoningEffort: 'low' }
    const { saved, digest } = await f.open(async (ws) => {
      const saved = await save(ws, 0, role, high)
      const view = await preview(ws, single)
      expect(view.roles.counter.selectionSource).toBe(source)
      return { saved, digest: view.digest }
    })

    // Only the endpoint changes. Both peers accept Responses for the same model.
    await f.configureSouth({ baseURL: f.north.baseUrl })
    await f.open(async (ws, jobs) => {
      expect(await ws.teams.models.read()).toStrictEqual(saved)
      await expect(preview(ws, single)).rejects.toMatchObject({ code: 'ROLE_ROUTE_CHANGED' })
      await expect(editEffort(ws, saved.revision, 'counter', low)).rejects.toMatchObject({
        code: 'ROLE_ROUTE_CHANGED',
      })
      await expect(editEffort(ws, saved.revision, role, high)).rejects.toMatchObject({
        code: 'ROLE_ROUTE_CHANGED',
      })
      await expect(start(ws, jobs, single, digest)).rejects.toMatchObject({ code: 'ROLE_ROUTE_CHANGED' })
      expect(await ws.teams.models.read()).toStrictEqual(saved)
      await f.expectIdle(ws, jobs)

      const confirmed = await save(ws, saved.revision, role, high)
      expect(confirmed).toStrictEqual({ ...saved, revision: saved.revision + 1 })
      const next = await preview(ws, single)
      expect(next.digest).not.toBe(digest)
      await expect(start(ws, jobs, single, digest)).rejects.toMatchObject({ code: 'TEAM_CHANGED' })
      await f.expectIdle(ws, jobs)
      await start(ws, jobs, single, next.digest)
      const result = await ws.teams.join(sessionId, single.id, jobs)
      expect(result).toMatchObject({
        phase: 'completed', tasks: [{ selection: high, protocol: responses, selectionSource: source }],
      })
      expect(await ws.usageRequests(sessionId)).toMatchObject({
        totalRequests: 1, rows: [{ profile: 'south', model: 'cedar', protocol: responses }],
      })
    })
    expect(f.south.calls).toEqual([])
    expect(f.north.calls).toEqual(['responses'])
  },
  20000,
)

it.each(['role default', 'endpoint'])(
  'does not redirect a pending task if its %s changes after start',
  async (change) => {
    const f = await fixture()
    const input = { ...single, tasks: [red, { ...blue, dependsOn: [red.id] }] }
    const selected = { ...southBirch, reasoningEffort: 'low' }
    await f.open(async (ws, jobs) => {
      const saved = await save(ws, 0, 'counter', selected)
      const { digest } = await preview(ws, input)
      const gate = f.north.holdNextEnd(15000)
      try {
        await start(ws, jobs, input, digest)
        await vi.waitFor(() => expect(f.packets).toHaveLength(1), { timeout: 5000 })
        expect(await ws.teams.status(sessionId, input.id, jobs)).toMatchObject({
          tasks: [{ status: 'claimed' }, { status: 'pending', selection: selected }],
        })
        if (change === 'endpoint') await f.configureSouth({ baseURL: f.north.baseUrl })
        else await save(ws, saved.revision, 'counter', reviewer)
        expect(gate.expired()).toBe(false)
      } finally {
        gate.release()
      }
      const result = await ws.teams.join(sessionId, input.id, jobs)
      expect(result.tasks[0]).toMatchObject({ status: 'completed', selection: leader, selectionSource: 'leader' })
      expect(result.tasks[1]).toMatchObject({ selection: selected, protocol: responses, selectionSource: 'role' })
      expect(f.north.calls).toEqual(['chat'])
      expect(f.packets[0]).toMatchObject({ brief: red.brief, chatEffort: 'high' })
      if (change === 'endpoint') {
        expect(result.phase).toBe('blocked')
        expect(result.tasks[1]).toMatchObject({ status: 'failed', code: 'TEAM_CHANGED' })
        expect(f.south.calls).toEqual([])
        expect(await jobs.list(sessionId)).toHaveLength(1)
        expect(await ws.usageRequests(sessionId)).toMatchObject({ totalRequests: 1, unconfirmedJobs: 0 })
      } else {
        expect(result.phase).toBe('completed')
        expect(f.south.calls).toEqual(['responses'])
        expect(f.packets[1]).toMatchObject({ brief: blue.brief, model: 'birch', responsesEffort: 'low' })
        expect((await preview(ws, single)).roles.counter.selection).toStrictEqual(reviewer)
      }
    })
  },
  30000,
)
