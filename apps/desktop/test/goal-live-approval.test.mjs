import { EventEmitter, on } from 'node:events'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const sessionId = 'main'
const runId = 'check-dates'
const full = 'full-access'
const ask = 'ask-all'
const records = (view, type) => view.events.filter((row) => row.fact.type === type)
const read = (id) => ({ tool: 'read_file', id, args: { path: id + '.txt' } })
const report = (args) => ({ tool: 'report_goal_round', id: 'progress', args })

function liveTarget({ birth, live }) {
  return { birth, inputId: live.inputId, start: live.start, expectedRevision: live.approvalRevision }
}

async function startGoal(approval) {
  const root = await mkdtempDisposable(join(await realpath(tmpdir()), 'neo-goal-approval-'))
  onTestFinished(async () => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await root.remove()
  })
  const workspace = join(root.path, 'workspace')
  const home = join(root.path, 'state')
  const settings = join(root.path, 'settings')
  await mkdir(workspace)
  await mkdir(settings)
  await writeFile(join(workspace, 'april.txt'), 'April 30')
  await writeFile(join(workspace, 'may.txt'), 'May 31')
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(key, root.path)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('NO_PROXY', '*')

  // Keep requests and card events in order. An unexpected prompt or an
  // automatic read instead of a prompt fails on the very next step.
  const bus = new EventEmitter()
  const steps = on(bus, 'step', { signal: AbortSignal.timeout(20000) })
  async function next(type) {
    const [event] = (await steps.next()).value
    expect(event.type, event.code).toBe(type)
    return event
  }
  let release
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }),
    handleTool({ result, offered, body }) {
      const { promise, resolve } = Promise.withResolvers()
      release = resolve
      const user = body.messages.findLast((m) => m.role === 'user')?.content
      bus.emit('step', { type: 'model', result, offered, user, reply: resolve })
      return promise
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', (url, init) => {
    if (new URL(url).origin !== peer.baseUrl || init?.dispatcher) throw Error('Unexpected transport')
    return fetch(url, { ...init, redirect: 'error' })
  })
  const run = vi.fn(() => {
    throw Error('no local commands')
  })
  const config = { runtime, workspace, home, openLocalRunner: async () => ({ shell: 'powershell', run }) }
  const host = await createDesktopHost(config, (e) => {
    if (e.type === 'fault' || e.type === 'approval/pending') bus.emit('step', e)
    if (e.type === 'committed' && e.record.fact.type === 'turn/approval-policy')
      bus.emit('step', { type: e.record.fact.type, record: e.record })
    if (e.type === 'goal-run/changed' && !e.run.owned)
      bus.emit('step', { type: e.run.phase, code: e.run.code })
  })
  onTestFinished(async () => {
    release?.({ text: 'Stopped.' })
    await steps.return()
    await host.close()
    expect(run).not.toHaveBeenCalled()
  })
  const rpc = (kind, params) => host.request(kind, { sessionId, ...params })
  await rpc('open')
  const goal = await rpc('goal/edit', {
    command: {
      type: 'create',
      actor: 'user',
      commandId: 'dates',
      expected: null,
      objective: 'Report the closing dates in the selected calendar files.',
    },
  })
  const view = await rpc('open')
  expect(view).toMatchObject({ fullAccessEligible: true, fullAccessActive: false })
  const request = {
    operationId: runId,
    expected: goal.ref,
    selection: { profile: null, model: 'fixture' },
    mode: 'read',
    approval,
  }
  // Simulate the desktop main process only after its native confirmation.
  const confirm = (view) =>
    rpc('approval/native-full', {
      selectionVersion: view.selectionVersion,
      policy: full,
      ...(view.live ? liveTarget(view) : { birth: view.birth }),
    })
  if (approval === full) {
    await expect(rpc('goal-run/start', { request })).rejects.toMatchObject({
      code: 'FULL_ACCESS_UNAVAILABLE',
    })
    await expect(confirm(view)).resolves.toEqual({ policy: full, birth: view.birth })
  }
  await expect(rpc('goal-run/start', { request })).resolves.toMatchObject({ runId })

  async function model(id, expected) {
    const { result, offered, reply } = await next('model')
    expect(result?.id).toBe(id)
    if (id) expect(JSON.parse(result.content)).toMatchObject(expected)
    expect(offered).toEqual(expect.arrayContaining(['read_file', 'report_goal_round']))
    return reply
  }
  async function card(live, call) {
    const { item } = await next('approval/pending')
    expect(item).toMatchObject({
      inputId: live.inputId,
      start: live.start,
      callId: call.id,
      tool: call.tool,
      source: { birth: view.birth, policy: ask },
    })
    expect(JSON.parse(item.argumentsJson)).toEqual(call.args)
    const waiting = await rpc('open')
    expect(waiting.approval.token).toBe(item.token)
    for (const type of ['tool/approval', 'tool/result'])
      expect(records(waiting, type).filter(({ fact }) => fact.request === item.request)).toEqual([])
    return item
  }
  const allow = (token) => rpc('approval/decide', { token, decision: 'allow' })
  async function approve(live, call) {
    const { token } = await card(live, call)
    await allow(token)
    expect((await next('approval/pending')).item).toBeNull()
  }
  async function finish(reply, answer, live) {
    const call = report({ status: 'complete', reason: 'The dates are in the reply.', evidence: ['answer'] })
    reply(call)
    if (live.approval === ask) await approve(live, call)
    const deliver = await model(call.id, { recorded: true, report: call.args })
    deliver({ text: answer })
    const review = await next('model')
    expect(review.offered).toEqual([])
    expect(JSON.parse(review.user).finalAnswer).toBe(answer)
    review.reply({ text: JSON.stringify(call.args) })
    await next('complete')
    const done = await rpc('open')
    expect(done).toMatchObject({ live: null, approval: null, goalRun: { runId, phase: 'complete' } })
    return done
  }
  return { rpc, confirm, next, model, card, approve, allow, finish }
}

it.skipIf(!runtime)(
  'keeps local command authority separate from parallel model delegation on Goal rounds',
  async () => {
    const f = await startGoal(full)
    const first = await f.next('model')
    expect(first.offered).toContain('run_local_command')
    first.reply({ tool: 'tool_search', id: 'team-discovery', args: { names: ['start_team'] } })
    const found = await f.next('model')
    expect(JSON.parse(found.result.content).items).toEqual([])
    expect(found.offered).not.toContain('start_team')
    const saved = await f.finish(found.reply, 'No delegation was started.', { approval: full })
    expect(records(saved, 'tool/request').flatMap((r) => r.fact.calls.map((c) => c.name))).toEqual([
      'tool_search',
      'report_goal_round',
    ])
  },
  30000,
)

it.skipIf(!runtime)(
  'preserves full-access Goal admissions and applies ask-all before the next round contacts the model',
  async () => {
    const f = await startGoal(full)
    const first = await f.model()
    first(read('april'))
    const afterRead = await f.model('april', { path: 'april.txt', content: 'April 30' })
    afterRead({ tool: 'read_goal_evidence', id: 'evidence', args: {} })
    const afterEvidence = await f.model('evidence', { items: expect.any(Array), jobs: [] })
    const progress = report({ status: 'continue', reason: 'April checked.', nextAction: 'Read may.txt.' })
    afterEvidence(progress)
    const endRound = await f.model(progress.id, { recorded: true, report: progress.args })

    // Hold the last reply so the operator changes the live turn before the driver continues it.
    const initial = await f.rpc('open')
    const { inputId, start } = initial.live
    expect(initial.fullAccessActive).toBe(true)
    expect(initial.live).toMatchObject({ approval: full, approvalRevision: start })
    const automatic = records(initial, 'tool/approval')
    expect(automatic).toMatchObject([
      { approvalOrigin: 'host', fact: { callId: 'april', decision: 'allow' } },
      { approvalOrigin: 'host', fact: { callId: 'evidence', decision: 'allow' } },
      { approvalOrigin: 'host', fact: { callId: 'progress', decision: 'allow' } },
    ])
    const change = await f.rpc('approval/change', { ...liveTarget(initial), policy: ask })
    expect(change).toMatchObject({ inputId, start, policy: ask })
    const updated = await f.next('turn/approval-policy')
    expect(updated.record.revision).toBe(change.revision)
    endRound({ text: 'April closes on April 30.' })

    const claim = await f.next('turn/approval-policy')
    const second = await f.model()
    const claimed = await f.rpc('open')
    const { live } = claimed
    expect(claimed).toMatchObject({
      fullAccessActive: false,
      goalRun: { runId, round: 2, owned: true },
      live: { approval: ask, approvalRevision: live.start + 1 },
    })
    expect(live.inputId).not.toBe(inputId)
    expect(records(claimed, 'turn/start')).toMatchObject([
      { revision: start, fact: { inputId } },
      { revision: live.start, fact: { inputId: live.inputId } },
    ])
    const admitted = records(claimed, 'input/admitted')
    expect(admitted).toMatchObject([
      { origin: { kind: 'goal', runId, round: 1 }, fact: { inputId, approval: full } },
      { origin: { kind: 'goal', runId, round: 2 }, fact: { inputId: live.inputId, approval: full } },
    ])
    expect(records(claimed, 'turn/approval-policy')).toEqual([updated.record, claim.record])
    expect([updated.record, claim.record]).toEqual([
      {
        revision: change.revision,
        historyAnchor: expect.stringMatching(new RegExp('^' + change.revision + '[.][a-f0-9]{64}$')),
        fact: { type: 'turn/approval-policy', inputId, start, policy: ask, previousRevision: start },
      },
      {
        revision: live.start + 1,
        historyAnchor: expect.stringMatching(new RegExp('^' + (live.start + 1) + '[.][a-f0-9]{64}$')),
        fact: {
          type: 'turn/approval-policy',
          inputId: live.inputId,
          start: live.start,
          policy: ask,
          previousRevision: live.start,
        },
      },
    ])

    const may = read('may')
    second(may)
    await f.approve(live, may)
    const afterMay = await f.model('may', { path: 'may.txt', content: 'May 31' })
    const done = await f.finish(afterMay, 'April 30 and May 31.', live)
    expect(records(done, 'input/admitted')).toEqual(admitted)
    expect(records(done, 'tool/approval')).toMatchObject([
      ...automatic,
      { fact: { start: live.start, callId: 'may', decision: 'allow', policy: ask, source: 'responder' } },
      {
        fact: { start: live.start, callId: 'progress', decision: 'allow', policy: ask, source: 'responder' },
      },
    ])
  },
  30000,
)

it.skipIf(!runtime)(
  'requires native confirmation to replace a pending ask-all Goal read and executes it exactly once',
  async () => {
    const f = await startGoal(ask)
    const first = await f.model()
    const initial = await f.rpc('open')
    const { inputId, start } = initial.live
    const april = read('april')
    first(april)
    const old = await f.card(initial.live, april)
    await expect(f.rpc('approval/change', { ...liveTarget(initial), policy: full })).rejects.toMatchObject({
      code: 'FULL_ACCESS_UNAVAILABLE',
    })
    // Reopening the session invalidates a confirmation from the previous selection.
    const current = await f.rpc('open')
    expect(current.selectionVersion).toBeGreaterThan(initial.selectionVersion)
    await expect(f.confirm(initial)).rejects.toMatchObject({ code: 'FULL_ACCESS_UNAVAILABLE' })
    const waiting = await f.rpc('open')
    expect(waiting).toMatchObject({
      fullAccessActive: false,
      approval: { token: old.token },
      live: { inputId, start, approval: ask, approvalRevision: start },
    })
    expect(records(waiting, 'turn/approval-policy')).toEqual([])

    const change = await f.confirm(waiting)
    expect(change).toMatchObject({ inputId, start, policy: full })
    expect((await f.next('turn/approval-policy')).record.revision).toBe(change.revision)
    expect((await f.next('approval/pending')).item).toBeNull()
    await expect(f.allow(old.token)).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
    const afterRead = await f.model('april', { path: 'april.txt', content: 'April 30' })
    const resumed = await f.rpc('open')
    expect(resumed).toMatchObject({
      fullAccessActive: true,
      approval: null,
      live: { inputId, start, approval: full, approvalRevision: change.revision },
    })
    const done = await f.finish(afterRead, 'April 30.', resumed.live)
    expect(records(done, 'input/admitted')).toMatchObject([{ fact: { inputId, approval: ask } }])
    expect(records(done, 'turn/approval-policy')).toMatchObject([
      {
        revision: change.revision,
        fact: {
          inputId,
          start,
          previousRevision: start,
          policy: full,
          call: { request: old.request, callId: old.callId, phase: 'pending' },
        },
      },
    ])
    const original = { inputId, start, request: old.request, callId: old.callId }
    expect(records(done, 'tool/request')).toMatchObject([
      { revision: old.request, fact: { calls: [{ id: 'april', name: 'read_file' }] } },
      { fact: { calls: [{ id: 'progress', name: 'report_goal_round' }] } },
    ])
    expect(records(done, 'tool/approval')).toMatchObject([
      { approvalOrigin: 'host', fact: { ...original, decision: 'allow', policy: full, source: 'responder' } },
      { approvalOrigin: 'host', fact: { callId: 'progress', decision: 'allow', policy: full } },
    ])
    expect(records(done, 'tool/result')).toMatchObject([{ fact: original }, { fact: { callId: 'progress' } }])
  },
  30000,
)
