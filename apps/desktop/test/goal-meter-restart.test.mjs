import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openCommitLog } from '@ih-neo/session-commit-log'
import { startLocalModels } from '@ih-neo/test-support'
import { startWorkspaceWorker } from './fixtures/workspace-worker.mjs'

// Use the standard worker's isolated transport and environment. Only the
// first launch in this scratch root injects a journal acknowledgement gate.
const boot = vi.hoisted(() => ({}))
vi.mock('node:child_process', async (original) => {
  const cp = await original()
  return {
    ...cp,
    fork(entry, args, options) {
      const instrument = boot.root && options?.cwd === boot.root && entry.href === boot.worker
      return cp.fork(instrument ? boot.entry : entry, args, options)
    },
  }
})

async function instrumentedWorker(root, point) {
  const storage = pathToFileURL(createRequire(import.meta.url).resolve('@ih-neo/session-commit-log'))
  const entry = join(root, 'meter-worker.mjs')
  const kind = point === 'dispatching' ? 'ih-neo/goal-v3-run' : 'ih-neo/session-goal-v3'
  // Block the reply only after the native store accepts the selected event.
  await writeFile(entry, `
    import { startDesktopWorker } from ${JSON.stringify(new URL('../src/worker.mjs', import.meta.url))}
    import { createDesktopHost } from ${JSON.stringify(new URL('../src/host.mjs', import.meta.url))}
    import * as native from ${JSON.stringify(storage)}
    let source
    const storage = {
      ...native,
      async createCommitLog(options, initial) {
        const log = await native.createCommitLog(options, initial)
        if (log.header().kind === 'ih-neo/text-session')
          source = { root: options.root, sessionId: options.sessionId }
        return log
      },
      async openCommitLog(options, mode) {
        const log = await native.openCommitLog(options, mode)
        if (mode !== 'write' || log.header().kind !== '${kind}') return log
        return new Proxy(log, {
          get(target, name) {
            if (name !== 'append') return Reflect.get(target, name)
            return async input => {
              const row = await target.append(input)
              const { current, command } = row.ops[0].patch.value
              if (command?.type === 'record-usage' || current?.phase === 'dispatching') {
                process.send({ event: { type: 'test/saved', root: options.root, source,
                  sessionId: options.sessionId, digest: row.digest, tokens: command?.tokens, current } })
                await new Promise(() => {})
              }
              return row
            }
          },
        })
      },
    }
    startDesktopWorker(process, (config, notify, transports) =>
      createDesktopHost({ ...config, storage }, notify, transports))
  `)
  return entry
}

const start = { selection: { profile: null, model: 'fixture' }, mode: 'workspace', approval: 'ask-changes' }
const tokens = 27

async function fixture(point, { queue = false, progressGate, team, delayed } = {}) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'neo-meter-restart-'))
  const workspace = join(temp.path, 'project')
  await mkdir(workspace)
  const packets = []
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 20, completion_tokens: 7, total_tokens: tokens }),
    async handleTool({ body, result, offered }) {
      const arrival = packets.push(body)
      if (progressGate && packets.length === 2) await progressGate.promise
      if (point === 'approval' && packets.length === 1)
        return { tool: 'create_workspace_file', id: 'pending-write', args: { path: 'never.txt', content: 'held' } }
      if (delayed && arrival === 3) await delayed.turn.promise
      if (delayed && arrival === 4) return delayed.aside.promise
      if (team && packets.length > 2) return team(body.messages.at(-1).content, result, offered)
      return { text: packets.length === 1 ? 'First receipt.' : 'Second receipt.' }
    },
  })
  const env = {
    IH_NEO_BASE_URL: peer.baseUrl, IH_NEO_PROTOCOL: 'chat', IH_NEO_MODEL: 'fixture', IH_NEO_API_KEY: 'synthetic',
  }
  const workers = []
  let worker, rpc, sessionId, birth
  onTestFinished(async () => {
    progressGate?.resolve()
    delayed?.turn.resolve()
    delayed?.aside.resolve({ text: 'Cleanup' })
    for (const { child, exited } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
    }
    await peer.close()
    await temp.remove()
  })
  async function launch() {
    if (!workers.length && point !== 'approval') {
      boot.entry = await instrumentedWorker(temp.path, point)
      boot.worker = new URL('../src/worker.mjs', import.meta.url).href
      boot.root = temp.path
    }
    try {
      worker = startWorkspaceWorker(temp.path, env)
    } finally {
      delete boot.root
      delete boot.entry
      delete boot.worker
    }
    workers.push(worker)
    const client = worker.client(randomUUID())
    await client('init', { workspace })
    sessionId ??= (await client('create', { mode: 'workspace' })).sessionId
    rpc = (kind, extra = {}) => client(kind, { sessionId, ...extra })
    const view = await rpc('open')
    birth ??= view.birth
    expect(view.birth).toBe(birth)
    return view
  }
  async function stop(crash = false) {
    if (crash) worker.child.kill('SIGKILL')
    else worker.child.send({ kind: 'shutdown-all' })
    expect(await worker.exited).toEqual(crash ? [null, 'SIGKILL'] : [0, null])
  }
  async function newWindow() {
    const client = worker.client(randomUUID())
    await client('init', { workspace })
    return (kind, extra = {}) => client(kind, { sessionId, ...extra })
  }
  await launch()
  if (team) expect(await rpc('teammates/mode', { enabled: true })).toMatchObject({ enabled: true, birth })
  const creating = rpc('goal-v3/control', {
    birth, start,
    command: { type: 'create', commandId: 'A', expected: null, objective: 'Review both receipts.', maxGoalRounds: team || delayed ? 3 : 2 },
  })
  // Dispatch intent precedes even the create reply. This request is expected
  // to lose the worker in that case, so attach its rejection handler now.
  const activation = Promise.allSettled([creating])
  const boundary = await vi.waitFor(() => {
    const events = worker.events.map((m) => m.event)
    const found = events.find((e) => point === 'approval' ? e.item?.callId === 'pending-write' : e.type === 'test/saved')
    expect(found, JSON.stringify(events.map((e) => e.code || e.record?.fact.type || e.type))).toBeTruthy()
    return found
  }, { timeout: 15000 })
  const a = point === 'dispatching' ? null : await creating
  const queued = queue && await rpc('submit', {
    ...start, inputId: 'parked', text: 'PRIVATE-42758 invoice draft', attemptBirth: birth, goalAtSend: a.ref,
  })
  if (queued) expect(queued.status).toBe('queued')
  await stop(true)
  await activation
  expect(packets).toHaveLength(point === 'dispatching' ? 0 : 1)
  async function journal() {
    const log = await openCommitLog({ root: boundary.root, sessionId: birth }, 'read')
    try {
      const records = log.records()
      const commands = records.slice(1).map((row) => row.ops[0].patch.value.command)
      const { current, rounds } = records.at(-1).ops[0].patch.value
      return { head: records.at(-1).digest, commands, current, rounds }
    } finally {
      await log.close()
    }
  }
  return {
    a, launch, newWindow, stop, birth, boundary, packets, workspace, journal, queued,
    events: () => worker.events.map(row => row.event), rpc: (...args) => rpc(...args),
  }
}

async function parkedProgress({ progressGate, team, delayed } = {}) {
  const f = await fixture('approval', { queue: true, progressGate, team, delayed })
  const { birth, packets, queued, rpc } = f
  const cold = await f.launch()
  expect(cold.unconfirmed).toMatchObject({ status: 'started' })
  expect(cold.pending).toMatchObject([cold.unconfirmed, queued])
  expect(packets).toHaveLength(1)
  const status = {
    ...start, inputId: 'progress', text: '先不要繼續，告訴我進度', attemptBirth: birth,
    goalAtSend: (await rpc('goal-v3/read')).ref,
    interrupted: { inputId: cold.unconfirmed.inputId, start: cold.unconfirmed.start },
  }
  await rpc('submit', status)
  await vi.waitFor(() => expect(packets).toHaveLength(2), { timeout: 8000 })
  expect(packets[1].messages.at(-1).content).toBe(status.text)
  return { ...f, cold, status }
}

async function checkWindow(f, count) {
  const other = await f.newWindow()
  const reopened = await other('open')
  expect((await other('goal-v3/read')).activation).toBe('disarmed')
  expect(f.packets).toHaveLength(count)
  await f.stop()
  const cold = await f.launch()
  for (const page of [reopened, cold]) {
    expect(page).toMatchObject({ birth: f.birth, dormantQueue: true, live: null, unconfirmed: null })
    expect(page.pending).toEqual([f.queued])
    const rows = page.events.filter(row => row.fact.inputId === f.queued.inputId)
    expect(rows).toMatchObject([{ revision: f.queued.admitted, fact: { type: 'input/admitted', text: f.queued.text } }])
  }
  expect(cold.headRevision).toBe(reopened.headRevision)
  await f.stop()
  expect(f.packets).toHaveLength(count)
  expect(JSON.stringify(f.packets)).not.toContain(f.queued.text)
  console.log('R11 second window and process', JSON.stringify({
    requests: f.packets.length, head: cold.headRevision, parkedAt: cold.pending[0].admitted,
    dormant: cold.dormantQueue, started: cold.events.filter(row => row.fact.type === 'turn/start').length,
  }))
}

it.skipIf(!process.env.IH_AUDIT_GATEWAY)('resumes only the authorized Goal while a restored human input stays parked', async () => {
  const f = await parkedProgress()
  const { rpc, queued, birth, cold, packets, status } = f
  const progress = await vi.waitFor(async () => {
    const page = await rpc('open')
    expect(page.events.some(({ fact }) => fact.type === 'turn/end' && fact.inputId === status.inputId)).toBe(true)
    expect(page.live).toBeNull()
    expect(page.dormantQueue).toBe(true)
    return page
  }, { timeout: 8000 })
  expect(progress).toMatchObject({ pending: [queued], dormantQueue: true, unconfirmed: null })
  expect(packets).toHaveLength(2)
  const current = await rpc('goal-v3/read')
  expect(current).toMatchObject({ activation: 'disarmed', goal: { roundsStarted: 1 } })
  const resume = { birth, start, command: { type: 'resume', commandId: 'resume-parked', expected: current.ref } }
  const accepted = await rpc('goal-v3/control', resume)
  await rpc('goal-v3/control', resume)
  try {
    await vi.waitFor(async () => {
      const state = await rpc('goal-v3/read')
      expect(state.goal, JSON.stringify(state.coordinator)).toMatchObject({
        roundsStarted: 2, roundsClosed: 2, openRound: null,
      })
    }, { timeout: 6000, interval: 150 })
  } finally {
    const after = await rpc('goal-v3/read')
    const page = await rpc('open')
    const starts = page.events.filter(({ fact }) => fact.type === 'turn/start').map(({ fact }) => fact.inputId)
    console.log('R11 parked queue', JSON.stringify({
      onReopen: cold.pending.map(input => input.status), afterProgress: current.goal.roundsStarted,
      accepted: accepted.activation, revision: after.ref.revision, hint: after.coordinator.hint,
      rounds: [after.goal.roundsStarted, after.goal.roundsClosed], pending: page.pending.map(input => input.inputId),
      starts, requests: packets.length,
    }))
    expect(page.pending).toEqual([queued])
    expect(starts).not.toContain(queued.inputId)
    expect(JSON.stringify(packets)).not.toContain(queued.text)
    expect(await readdir(f.workspace)).toEqual([])
  }
  expect(packets).toHaveLength(3)
  expect(packets[2].messages.at(-1).content).toContain('Goal round 2 of 2')
  await checkWindow(f, 3)
}, 40000)

it.skipIf(!process.env.IH_AUDIT_GATEWAY)('prioritizes a newer human hold over a pending Goal resume and its replay', async () => {
  const gate = Promise.withResolvers()
  const f = await parkedProgress({ progressGate: gate })
  const { rpc, birth, queued, packets } = f
  const current = await rpc('goal-v3/read')
  const resume = { birth, start, command: { type: 'resume', commandId: 'resume-before-hold', expected: current.ref } }
  const armed = await rpc('goal-v3/control', resume)
  expect(armed.activation).toBe('armed')
  const newer = {
    ...start, inputId: 'newer', text: '先不要繼續，只告訴我有沒有待確認的項目。',
    attemptBirth: birth, goalAtSend: armed.ref,
  }
  const fresh = await rpc('submit', newer)
  expect(fresh.status).toBe('queued')
  expect(fresh.admitted).toBeGreaterThan(queued.admitted)
  await rpc('goal-v3/control', resume)
  expect(packets).toHaveLength(2)
  gate.resolve()
  const state = await vi.waitFor(async () => {
    const goal = await rpc('goal-v3/read')
    const page = await rpc('open')
    expect(page.events.some(({ fact }) => fact.type === 'turn/end' && fact.inputId === newer.inputId)).toBe(true)
    expect(goal.activation === 'disarmed' || goal.goal.roundsClosed > 1).toBe(true)
    expect(page.live).toBeNull()
    return { goal, page }
  }, { timeout: 8000, interval: 100 })
  const started = state.page.events.filter(({ fact }) => fact.type === 'turn/start').map(({ fact }) => fact.inputId)
  console.log('R11 later direction', JSON.stringify({
    started, requests: packets.length, activation: state.goal.activation,
    rounds: [state.goal.goal.roundsStarted, state.goal.goal.roundsClosed],
    pending: state.page.pending.map(row => row.inputId),
  }))
  expect(packets[2].messages.at(-1).content).toBe(newer.text)
  expect(state.goal.goal.roundsStarted).toBe(1)
  expect(state.goal.activation).toBe('disarmed')
  expect(started).toEqual([f.cold.unconfirmed.inputId, 'progress', newer.inputId])
  expect(state.page.pending).toEqual([queued])
  await checkWindow(f, 3)
}, 40000)

it.skipIf(!process.env.IH_AUDIT_GATEWAY).each(['end', 'stopped', 'failed'])(
  'rechecks a parked Goal after a late aside/%s without another user action', async outcome => {
    const delayed = { turn: Promise.withResolvers(), aside: Promise.withResolvers() }
    const f = await parkedProgress({ delayed })
    const { birth, packets, queued, rpc } = f
    const read = () => rpc('goal-v3/read')
    await vi.waitFor(async () => {
      expect(await rpc('open')).toMatchObject({ dormantQueue: true, live: null, pending: [queued] })
    }, { timeout: 8000 })
    const goal = await read()
    await rpc('goal-v3/control', {
      birth, start, command: { type: 'resume', commandId: 'resume-before-aside', expected: goal.ref },
    })
    await vi.waitFor(() => expect(packets).toHaveLength(3), { timeout: 8000 })
    expect(packets[2].messages.at(-1).content).toContain('Goal round 2 of 3')
    const { live } = await rpc('open')
    const asideId = 'background-question'
    const text = 'BTW-private-4837'
    await rpc('aside', { asideId, text, attemptBirth: birth, ifStartedAt: live.start, selection: start.selection })
    await vi.waitFor(() => expect(packets).toHaveLength(4), { timeout: 8000 })
    expect(JSON.parse(packets[3].messages.at(-1).content).question).toBe(text)
    delayed.turn.resolve()
    const before = await vi.waitFor(async () => {
      const state = await read()
      expect(state).toMatchObject({
        activation: 'armed', coordinator: { phase: null },
        goal: { roundsStarted: 2, roundsClosed: 2, openRound: null },
      })
      return state.goal
    }, { timeout: 8000 })
    const waiting = await rpc('open')
    expect(waiting).toMatchObject({
      pending: [queued], live: null, dormantQueue: true,
      asides: [{ asideId, status: 'asking', inputId: live.inputId, start: live.start, listening: true }],
    })
    expect(packets).toHaveLength(4)
    if (outcome === 'stopped') await rpc('cancelAside', { asideId })
    // A tool call is not a legal text-only aside answer and cannot dispatch a tool.
    delayed.aside.resolve(outcome === 'failed'
      ? { tool: 'read_file', id: 'invalid-aside-call', args: { path: 'never.txt' } }
      : { text: 'Private answer.' })
    const saved = await vi.waitFor(async () => {
      const receipt = await rpc('controlReceipt', { kind: 'aside', id: asideId })
      expect(receipt).toMatchObject({ inputId: live.inputId, start: live.start,
        status: outcome === 'end' ? 'completed' : outcome })
      return receipt
    }, { timeout: 8000 })
    if (outcome === 'end') expect(saved.answer).toBe('Private answer.')
    try {
      // Only passive reads after the aside settles. No extra resume or wake.
      await vi.waitFor(async () => {
        const state = await read()
        expect(state.goal, JSON.stringify(state.coordinator)).toMatchObject({
          roundsStarted: 3, roundsClosed: 3, openRound: null, status: 'blocked',
        })
      }, { timeout: 8000, interval: 150 })
    } finally {
      const after = await read()
      const page = await rpc('open')
      const parentEnd = page.events.find(row => row.fact.inputId === live.inputId && row.fact.type === 'turn/end')
      const starts = page.events.filter(row => row.fact.type === 'turn/start')
      console.log('R11 parked aside', JSON.stringify({
        outcome, before: [before.roundsStarted, before.roundsClosed], parentEnd: parentEnd?.revision, asideEnd: saved.resolved,
        nextStart: starts[3]?.revision, requests: packets.length, activation: after.activation,
        hint: after.coordinator.hint, rounds: [after.goal.roundsStarted, after.goal.roundsClosed],
        pending: page.pending.map(input => input.inputId),
      }))
      expect(parentEnd.revision).toBeLessThan(saved.resolved)
      expect(page.events.find(row => row.revision === saved.resolved)?.fact)
        .toMatchObject({ type: 'aside/' + outcome, asideId, inputId: live.inputId })
      if (starts[3]) expect(starts[3].revision).toBeGreaterThan(saved.resolved)
      expect(starts.some(row => row.fact.inputId === queued.inputId)).toBe(false)
      expect(page.pending).toEqual([queued])
      expect(page.events.some(row => row.fact.callId === 'invalid-aside-call')).toBe(false)
    }
    expect(packets).toHaveLength(5)
    expect(packets[4].messages.at(-1).content).toContain('Goal round 3 of 3')
    expect(JSON.stringify(packets[4])).not.toContain(text)
    expect(JSON.stringify(packets[4])).not.toContain('Private answer.')
    await checkWindow(f, 5)
  }, 40000,
)

it.skipIf(!process.env.IH_AUDIT_GATEWAY)('retires a fully read Team completion behind a parked user before the next Goal round', async () => {
  const task = 'Read for checker'
  const report = 'One review, reference 4258.'
  const trace = []
  let observed
  const team = (text, result, offered) => {
    if (result?.id === 'spawn-checker') {
      trace.push('spawn-result')
      return { tool: 'wait_agent', id: 'read-checker', args: { targets: ['checker'], timeoutMs: 10000 } }
    }
    if (result?.id === 'read-checker') {
      trace.push('wait-result')
      observed = result.content
      return { text: 'Review received.' }
    }
    if (text === task) {
      trace.push('child')
      return { text: report }
    }
    if (text.includes('Goal round 2 of 3')) {
      trace.push(offered.includes('subagent') ? 'round-2' : 'missing-subagent')
      return { tool: 'subagent', id: 'spawn-checker', args: {
        name: 'checker', role: 'reviewer', description: 'Review the receipt', prompt: task,
      } }
    }
    trace.push(text.includes('Goal round 3 of 3') ? 'round-3' : 'unexpected')
    return { text: 'Done.' }
  }
  const f = await parkedProgress({ team })
  const { birth, packets, rpc, queued } = f
  await vi.waitFor(async () => {
    expect(await rpc('open')).toMatchObject({ dormantQueue: true, live: null, pending: [queued] })
  }, { timeout: 8000 })
  const goal = await rpc('goal-v3/read')
  expect(goal).toMatchObject({ activation: 'disarmed', goal: { roundsStarted: 1 } })
  const resume = { birth, start, command: { type: 'resume', commandId: 'resume-team', expected: goal.ref } }
  await rpc('goal-v3/control', resume)
  const approval = await vi.waitFor(() => {
    const found = f.events().find(e => e.item?.callId === 'spawn-checker')?.item
    expect(found, JSON.stringify(trace)).toMatchObject({ tool: 'subagent' })
    return found
  }, { timeout: 9000 })
  await rpc('approval/decide', { token: approval.token, decision: 'allow', repeat: 'once' })
  await vi.waitFor(() => expect(observed, JSON.stringify(trace)).toContain(report), { timeout: 15000 })
  const member = JSON.parse(observed).agents.find(agent => agent.name === 'checker')
  expect(JSON.parse(member.lastReceipt.summary).answer).toBe(report)
  try {
    await vi.waitFor(async () => {
      const state = await rpc('goal-v3/read')
      expect(state.goal, JSON.stringify(state.coordinator)).toMatchObject({
        roundsStarted: 3, roundsClosed: 3, openRound: null, status: 'blocked',
      })
    }, { timeout: 8000, interval: 150 })
  } finally {
    const state = await rpc('goal-v3/read')
    const page = await rpc('open')
    const facts = page.events.map(row => row.fact)
    const completions = facts.filter(fact => fact.type === 'input/admitted' && fact.inputId.startsWith('teammate:'))
    const retired = facts.filter(fact => fact.type === 'input/cancelled' && fact.inputId.startsWith('teammate:'))
    const starts = facts.filter(fact => fact.type === 'turn/start').map(fact => fact.inputId)
    const results = page.events.filter(({ fact }) => fact.type === 'tool/result' && fact.inputId === starts[2])
    const revision = (type, inputId) =>
      page.events.find(({ fact }) => fact.type === type && fact.inputId === inputId)?.revision
    const admitted = revision('input/admitted', completions[0]?.inputId)
    const read = results.find(({ fact }) => fact.callId === 'read-checker')
    const answered = revision('turn/end', starts[2])
    const cancelled = revision('input/cancelled', completions[0]?.inputId)
    const next = revision('turn/start', starts[3])
    console.log('R11 parked Team', JSON.stringify({
      trace, requests: packets.length, rounds: [state.goal.roundsStarted, state.goal.roundsClosed],
      hint: state.coordinator.hint, completions: completions.length, retired: retired.length,
      revisions: { admitted, read: read?.revision, answered, cancelled, next },
      pending: page.pending.map(row => row.inputId), starts,
    }))
    expect(completions).toHaveLength(1)
    expect(completions[0].text).toBe(member.lastReceipt.summary)
    expect(starts).not.toContain(completions[0].inputId)
    expect(starts).not.toContain(queued.inputId)
    expect(retired.map(row => row.inputId)).toEqual([completions[0].inputId])
    expect(results.map(({ fact }) => [fact.callId, fact.errorCode])).toEqual([
      ['spawn-checker', undefined], ['read-checker', undefined],
    ])
    expect(read.outputRef).toMatch(/^ro1\./)
    expect(read.revision).toBeLessThan(answered)
    expect(cancelled).toBeGreaterThan(Math.max(queued.admitted, admitted, answered))
    expect(cancelled).toBeLessThan(next)
    expect(page.pending).toEqual([queued])
  }
  expect(trace.toSorted()).toEqual(['child', 'round-2', 'round-3', 'spawn-result', 'wait-result'])
  expect(trace.at(-1)).toBe('round-3')
  await checkWindow(f, 7)
}, 60000)

it.skipIf(!process.env.IH_AUDIT_GATEWAY).each([false, true])(
  'requires the original writer to settle an unsent ticket on explicit resume (writer held %s)', async held => {
    const f = await fixture('dispatching')
    const { rpc, birth, boundary, packets } = f
    const view = await f.launch()
    expect(view).toMatchObject({ inputCount: 0, unconfirmed: null })
    await f.stop()
    expect(await f.launch()).toMatchObject({ inputCount: 0, unconfirmed: null })
    const before = await rpc('goal-v3/read')
    expect(before.goal).toMatchObject({ roundsStarted: 1, openRound: 1, roundsClosed: 0, usedTokens: 0 })
    expect((await f.journal()).head).toBe(boundary.digest)
    expect(boundary.source.sessionId).toBe(view.sessionId)
    expect(packets).toHaveLength(0)
    if (held) {
      const writer = await openCommitLog(boundary.source, 'write')
      onTestFinished(() => writer.close())
      expect(writer.records()[0].digest).toBe(birth)
      expect(writer.records()).toHaveLength(1)
    }
    const resume = { birth, start, command: { type: 'resume', commandId: 'check-A', expected: before.ref } }
    const accepted = await rpc('goal-v3/control', resume)
    await rpc('goal-v3/control', resume)
    const after = await vi.waitFor(async () => {
      const state = await rpc('goal-v3/read')
      expect(state.goal, JSON.stringify(state.coordinator)).toMatchObject(held
        ? { roundsStarted: 1, openRound: 1, roundsClosed: 0, usedTokens: 0 }
        : { roundsStarted: 2, openRound: null, roundsClosed: 2, usedTokens: tokens, status: 'blocked' })
      return state
    }, { timeout: 8000 })
    const ledger = await f.journal()
    const reopened = await rpc('open')
    expect(reopened.inputCount).toBe(held ? 0 : 1)
    const starts = reopened.events.filter(row => row.fact.type === 'turn/start')
    const usage = await rpc('usage/requests', { purpose: 'turn' })
    if (held) {
      expect(ledger.current).toMatchObject({ phase: 'dispatching', inputId: boundary.current.inputId })
      expect(ledger.rounds).toHaveLength(0)
      expect(starts).toHaveLength(0)
      expect(usage.rows).toHaveLength(0)
    } else {
      expect(ledger.current).toBeNull()
      expect(accepted.activationFailed).not.toBe(true)
      expect(ledger.rounds).toMatchObject([
        { round: 1, inputId: boundary.current.inputId, status: 'not-submitted' },
        { round: 2, status: 'completed' },
      ])
      const next = ledger.rounds[1].inputId
      expect(next).not.toBe(boundary.current.inputId)
      expect(starts.map(row => row.fact.inputId)).toEqual([next])
      expect(usage.rows.map(row => row.inputId)).toEqual([next])
    }
    expect(packets).toHaveLength(held ? 0 : 1)
    console.log('R9 missing admission', JSON.stringify({
      calls: packets.length, activationFailed: !!accepted.activationFailed, coordinator: after.coordinator,
      held, oldRevision: before.ref.revision, currentRevision: after.ref.revision,
      rounds: ledger.rounds.map(row => [row.round, row.status]), used: after.goal.usedTokens,
    }))
    await f.stop()
    expect(packets).toHaveLength(held ? 0 : 1)
  }, 45000,
)

it.skipIf(!process.env.IH_AUDIT_GATEWAY).each(['accounted', 'approval'])(
  'reopens twice without dispatching and settles the original Goal ticket exactly once after %s', async point => {
    const f = await fixture(point)
    const { a, rpc, birth, packets } = f
    const charged = point === 'accounted'
    const history = (goalId) => rpc('goal-v3/read', { birth, goalId }).then((value) => value.usage)
    const evidence = []
    let view
    for (let i = 0; i < 2; i++) {
      if (i) await f.stop()
      view = await f.launch()
      const state = await rpc('goal-v3/read')
      expect(state).toMatchObject({
        activation: 'disarmed', ref: a.ref,
        goal: { usedTokens: charged ? tokens : 0, roundsStarted: 1, roundsClosed: 0, openRound: 1 },
      })
      expect(packets).toHaveLength(1)
      expect(view.inputCount).toBe(1)
      if (charged) {
        expect(view.unconfirmed).toBeNull()
        expect(f.boundary).toMatchObject({ sessionId: birth, tokens })
        const { head, commands } = await f.journal()
        expect(head).toBe(f.boundary.digest)
        expect(commands.map(c => c.type)).toEqual(['create', 'admit-round', 'record-usage'])
        expect(await history(a.ref.id)).toMatchObject({ knownTokens: tokens, complete: true })
      } else {
        expect(view.unconfirmed).toMatchObject({ status: 'started' })
        await expect(rpc('approval/decide', { token: f.boundary.item.token, decision: 'allow' }))
          .rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
      }
      evidence.push({ requests: packets.length, used: state.goal.usedTokens, closed: state.goal.roundsClosed })
    }
    const resume = {
      birth, start, command: { type: 'resume', commandId: 'resume-A', expected: a.ref },
      ...(view.unconfirmed && { interrupted: { inputId: view.unconfirmed.inputId, start: view.unconfirmed.start } }),
    }
    const accepted = await rpc('goal-v3/control', resume)
    expect(accepted.activationFailed).not.toBe(true)
    const settled = await vi.waitFor(async () => {
      const state = await rpc('goal-v3/read')
      expect(state.goal, JSON.stringify(state.coordinator)).toMatchObject({
        status: 'blocked', blockedReason: { code: 'round-limit' },
        roundsStarted: 2, roundsClosed: 2, openRound: null, usedTokens: 2 * tokens,
      })
      return state
    }, { timeout: 12000 })
    await rpc('goal-v3/control', resume)
    const after = await rpc('open')
    expect(after.unconfirmed).toBeNull()
    expect(after.inputCount).toBe(2)
    const facts = after.events.map((row) => row.fact)
    const starts = facts.filter((fact) => fact.type === 'turn/start').map((fact) => fact.inputId)
    expect(starts).toHaveLength(2)
    expect(new Set(starts).size).toBe(2)
    const { rows } = await rpc('usage/requests', { purpose: 'turn' })
    expect(rows.map(r => r.inputId).sort()).toEqual(starts.toSorted())
    expect(facts.filter((fact) => fact.type === 'turn/interrupted')).toHaveLength(charged ? 0 : 1)
    expect(await readdir(f.workspace)).toEqual([])
    expect(packets).toHaveLength(2)
    const summary = await history(a.ref.id)
    expect(summary).toMatchObject({ knownTokens: 2 * tokens, complete: true, pending: 0, conflicts: 0 })
    let sequence
    if (charged) {
      const { commands } = await f.journal()
      sequence = commands.map((c) => c.type)
      const charges = commands.filter((c) => c.type === 'record-usage')
      expect(charges.map((c) => c.tokens)).toEqual([tokens, tokens])
      expect(new Set(charges.map((c) => c.commandId)).size).toBe(2)
      expect(sequence.filter((type) => type === 'close-round')).toHaveLength(2)
      expect(sequence.indexOf('close-round')).toBeLessThan(sequence.lastIndexOf('admit-round'))
    }
    const done = await rpc('goal-v3/control', { birth, command: {
      type: 'complete', expected: settled.ref, commandId: 'finish-A', evidence: ['Checked the second receipt.'],
    } })
    const b = await rpc('goal-v3/control', { birth, command: {
      type: 'create', commandId: 'B', expected: done.ref, objective: 'Separate work.',
    } })
    expect(b.goal).toMatchObject({ id: 'B', usedTokens: 0, roundsStarted: 0, roundsClosed: 0 })
    expect(await history(a.ref.id)).toEqual(summary)
    expect(await history(b.ref.id)).toMatchObject({ knownTokens: 0, complete: true })
    expect(packets).toHaveLength(2)
    console.log('R8/R9 meter replay', JSON.stringify({
      point, evidence, sequence, calls: packets.length, usageRecords: rows.length, closed: settled.goal.roundsClosed,
      chargedToA: summary.knownTokens, chargedToB: b.goal.usedTokens,
    }))
    await f.stop()
  }, 65000,
)
