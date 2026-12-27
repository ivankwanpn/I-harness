import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { startWorkspaceWorker } from './fixtures/workspace-worker.mjs'

const integration = it.skipIf(!process.env.IH_AUDIT_GATEWAY)
const sessionId = 'main'
const selection = { profile: null, model: 'fixture' }
const start = { selection, mode: 'workspace', approval: 'ask-changes' }
const create = (commandId, limit = 2) => ({
  type: 'create', commandId, expected: null, objective: 'Check the current receipt.', maxGoalRounds: limit,
})
const clear = (view) => ({
  birth: view.birth, command: { type: 'clear', commandId: 'remove-A', expected: view.ref },
})
const empty = { goal: null, ref: null, activation: 'disarmed' }

async function fixture(mode, update) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-goal-control-'))
  const workspace = join(root.path, 'project')
  await mkdir(workspace)
  const workers = []
  const hold = Promise.withResolvers()
  const requests = []
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 }),
    async handleTool({ body, result }) {
      const text = body.messages.at(-1).content
      requests.push({ model: body.model, text })
      if (update && !result) return { tool: 'update_goal', id: 'report', args: update }
      if (mode === 'generating') await hold.promise
      if (mode === 'approval' || (mode === 'handover' && requests.length === 1))
        return { tool: 'create_workspace_file', id: 'write', args: { path: 'never.txt', content: 'held' } }
      if (mode === 'delayed' && !result && (text === 'old request' || text === 'new request')) {
        if (text === 'old request') await hold.promise
        return { tool: 'create_goal', id: 'create-again', args: { objective: 'Check a new receipt.', max_goal_rounds: 1 } }
      }
      return { text: 'Done.' }
    },
  })
  onTestFinished(async () => {
    hold.resolve()
    for (const { child, exited } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
    }
    await peer.close()
    await root.remove()
  })
  let worker, send, channel
  const rpc = (kind, params = {}) => send(kind, { sessionId, ...params })
  const events = () => worker.events.filter(row => row.channel === channel).map(row => row.event)
  const wait = (match) => vi.waitFor(() => {
    const found = events().find(match)
    expect(found, JSON.stringify(events().map(e => e.record?.fact.type || e.code || e.event || e.type))).toBeTruthy()
    return found
  }, { timeout: 9000 })
  const open = async () => {
    worker = startWorkspaceWorker(root.path, {
      IH_NEO_BASE_URL: peer.baseUrl, IH_NEO_PROTOCOL: 'chat', IH_NEO_MODEL: 'fixture', IH_NEO_API_KEY: 'synthetic',
    })
    workers.push(worker)
    channel = randomUUID()
    send = worker.client(channel)
    await send('init', { workspace })
    return rpc('open')
  }
  const close = async () => {
    worker.child.send({ kind: 'shutdown-all' })
    expect(await worker.exited).toEqual([0, null])
  }
  async function anotherWindow() {
    const second = randomUUID()
    const client = worker.client(second)
    await client('init', { workspace })
    const request = (kind, params = {}) => client(kind, { sessionId, ...params })
    request.events = () => worker.events.filter(row => row.channel === second).map(row => row.event)
    return request
  }
  const blank = await open()
  expect(blank).toMatchObject({ sessionId, inputCount: 0, events: [] })
  expect(blank.birth).toBeUndefined()
  return {
    rpc, wait, events, requests, workspace, open, close, anotherWindow, release: hold.resolve,
    read: () => rpc('goal-v3/read'), control: params => rpc('goal-v3/control', params),
  }
}

integration('creates an uncapped goal, lets the operator pause and reopen without a new dispatch', async () => {
  const f = await fixture('generating')
  const command = {type:'create', commandId:'uncapped', expected:null, objective:'Review the current receipt.'}
  const first = await f.control({birth:null, expectedSeq:0, start, command})
  expect(first.goal).toMatchObject({maxGoalRounds:null, budgetTokens:null})
  await vi.waitFor(() => expect(f.requests).toHaveLength(1), { timeout:9000 })
  expect(f.requests[0].text).toMatch(/^Goal round 1\n/)
  expect(f.requests[0].text).not.toMatch(/of (256|null|undefined)/)
  const pause = {type:'pause',expected:first.ref,commandId:'user-pause'}
  await f.control({birth:first.birth,command:pause})
  f.release()
  await vi.waitFor(async () => expect((await f.read()).goal).toMatchObject({status:'paused', openRound:null}), {timeout:9000})
  await f.close()
  await f.open()
  expect((await f.read()).goal).toMatchObject({status:'paused', maxGoalRounds:null, budgetTokens:null})
  const opened = await f.rpc('open')
  expect(opened.title).toBe(command.objective)
  expect((await f.rpc('list')).find(s => s.id === sessionId).title).toBe(opened.title)
  const hits = await f.rpc('search/start',{dialog:'uncapped',id:randomUUID(),scope:'workspace',query:'current receipt'})
  expect(hits.hits.some(row => row.role === 'session' && row.title === opened.title)).toBe(true)
  await f.rpc('search/close',{dialog:'uncapped'})
  const { current, excerpt } = await f.rpc('title/read', {birth:opened.birth})
  expect(current.title).toBe(opened.title)
  expect(excerpt).toBe('')
  await f.rpc('title/save', { birth:opened.birth, expected: current, title:'A manual title' })
  expect((await f.rpc('open')).title).toBe('A manual title')
  expect(f.requests).toHaveLength(1)
  await f.close()
}, 30000)

integration('prepares the selected blank chat only on create and fences delayed controls across a clear', async () => {
  const f = await fixture('paused')
  const initial = { birth: null, expectedSeq: 0, command: create('A') }
  for (let i = 0; i < 2; i++) {
    expect(await f.read()).toMatchObject({ ...empty, supported: true, sessionId, preparable: true, birth: null, seq: 0 })
    expect(await f.rpc('list')).toEqual([])
  }
  await expect(f.control({ ...initial, sessionId: 'other' })).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  expect(await f.rpc('list')).toEqual([])
  const first = await f.control(initial)
  const { birth } = first
  expect(first).toMatchObject({
    sessionId, birth: expect.stringMatching(/^[a-f0-9]{64}$/), seq: 1, activation: 'disarmed',
    ref: { sessionId, id: 'A', revision: 1 }, goal: { id: 'A', status: 'active', roundsStarted: 0 },
  })
  expect((await f.rpc('list')).map(row => row.id)).toEqual([sessionId])
  expect(await f.rpc('open')).toMatchObject({ birth, workspaceEdits: true, fullAccessActive: false, inputCount: 0 })
  await expect(f.control({ birth, start: { ...start, approval: 'full-access' },
    command: { type: 'resume', commandId: 'bad-grant', expected: first.ref },
  })).rejects.toMatchObject({ code: 'FULL_ACCESS_UNAVAILABLE' })
  const paused = await f.control({ birth, command: { type: 'pause', commandId: 'pause-A', expected: first.ref } })
  expect(paused.goal).toMatchObject({ status: 'paused', id: 'A', revision: 2 })
  await expect(f.control(clear(first))).rejects.toMatchObject({ code: 'GOAL_V3_STALE_GOAL' })
  await expect(f.control({ ...clear(paused), birth: 'wrong' })).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  const removed = await f.control(clear(paused))
  expect(removed).toMatchObject({ ...empty, birth, seq: paused.seq + 1 })
  expect(await f.control(clear(paused))).toMatchObject({ ...empty, seq: removed.seq })
  const replacement = { command: create('B'), birth }
  for (const attempt of [replacement, { ...replacement, expectedSeq: 0 }])
    await expect(f.control(attempt)).rejects.toMatchObject({ code: 'GOAL_V3_STALE_GOAL' })
  expect(await f.read()).toMatchObject({ ...empty, seq: removed.seq })
  const next = await f.control({ ...replacement, expectedSeq: removed.seq })
  expect(next).toMatchObject({ birth, seq: removed.seq + 1, goal: { id: 'B', revision: 1, roundsStarted: 0 } })
  await f.close()
  expect(await f.open()).toMatchObject({ birth, inputCount: 0 })
  expect(await f.control(clear(paused))).toMatchObject({ goal: next.goal, seq: next.seq, ref: next.ref })
  await f.close()
  expect(f.requests).toHaveLength(0)
  console.log('Goal replacement', JSON.stringify({
    initial: first.seq, paused: paused.seq, cleared: removed.seq, replacement: next.seq,
    current: next.goal.id, requests: f.requests.length,
  }))
}, 30000)

integration.each(['generating', 'approval', 'limit'])('clears a Goal during %s without another request', async mode => {
  const f = await fixture(mode)
  const first = await f.control({ birth: null, expectedSeq: 0, start, command: create('A', mode === 'limit' ? 1 : 2) })
  expect(first.ref).toMatchObject({ sessionId, id: 'A' })
  await vi.waitFor(() => expect(f.requests).toHaveLength(1), { timeout: 9000 })
  expect(f.requests[0]).toMatchObject({ model: selection.model, text: expect.stringContaining('Goal round 1 of') })
  let pending
  const history = async () => (await f.rpc('goal-v3/read', { birth: first.birth, goalId: first.goal.id })).usage
  if (mode === 'approval') {
    pending = (await f.wait(e => e.item?.callId === 'write')).item
    expect(pending).toMatchObject({ tool: 'create_workspace_file', source: { policy: 'ask-changes' } })
    await vi.waitFor(async () => {
      const { rows } = await f.rpc('usage/requests', { purpose: 'turn' })
      expect(rows).toMatchObject([{ outcome: 'tools', totals: { total: 27 } }])
    }, { timeout: 6000 })
  }
  if (mode === 'limit') await vi.waitFor(async () => {
    expect((await f.read()).goal).toMatchObject({ status: 'blocked', blockedReason: { code: 'round-limit' }, roundsClosed: 1 })
  }, { timeout: 9000 })
  const before = await f.read()
  if (mode !== 'limit') expect(before).toMatchObject({ activation: 'armed', goal: { openRound: 1, status: 'active' } })
  const remove = clear(before)
  const removed = await f.control(remove)
  expect(removed).toMatchObject({ ...empty, birth: first.birth })
  expect(removed.seq).toBeGreaterThan(before.seq)
  expect(removed.lastVerification).toBeUndefined()
  if (mode !== 'limit') await f.wait(e => e.record?.fact.type === 'turn/stopped')
  if (pending) await expect(f.rpc('approval/decide', { token: pending.token, decision: 'allow' }))
    .rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  f.release()
  const saved = await f.rpc('open')
  expect(saved).toMatchObject({ birth: first.birth, live: null, pending: [], unconfirmed: null, inputCount: 1 })
  const admitted = saved.events.filter(row => row.fact.type === 'input/admitted')
  expect(admitted).toHaveLength(1)
  expect(admitted[0].fact).toMatchObject({
    inputId: expect.stringMatching(/^goal-v3-round:/), approval: start.approval, binding: selection,
  })
  expect(await f.control(remove)).toMatchObject({ ...empty, seq: removed.seq })
  const afterClear = pending && await history()
  await f.close()
  expect(await f.open()).toMatchObject({ birth: first.birth, headRevision: saved.headRevision, pending: [] })
  expect(await f.read()).toMatchObject({ ...empty, seq: removed.seq })
  const afterReopen = pending && await history()
  expect(await f.control(remove)).toMatchObject({ ...empty, seq: removed.seq })
  await f.close()
  expect(await readdir(f.workspace)).toEqual([])
  expect(f.requests).toHaveLength(1)
  console.log('Goal clear', JSON.stringify({
    mode, requests: f.requests.length, seq: removed.seq, head: saved.headRevision, afterClear, afterReopen,
  }))
  if (pending) {
    expect(afterClear).toMatchObject({ goalId: first.goal.id, knownTokens: 27, complete: true, pending: 0, conflicts: 0 })
    expect(afterReopen).toEqual(afterClear)
  }
}, 35000)

integration.each([false, true])('a second window clears the Goal during pending approval (replace immediately %s)', async replace => {
  const f = await fixture('approval')
  const first = await f.control({ birth: null, expectedSeq: 0, start, command: create('A') })
  const approval = (await f.wait(e => e.item?.callId === 'write')).item
  const other = await f.anotherWindow()
  expect(await other('open')).toMatchObject({ birth: first.birth, sessionId })
  const before = await other('goal-v3/read')
  expect(before).toMatchObject({ birth: first.birth, ref: first.ref, goal: { status: 'active', openRound: 1 } })
  const removed = await other('goal-v3/control', clear(before))
  expect(removed).toMatchObject({ ...empty, birth: first.birth })
  let expected = { ...empty, seq: removed.seq }
  if (replace) {
    // Do not wait for a notification in the original window before creating B.
    const next = await other('goal-v3/control', { birth: first.birth, expectedSeq: removed.seq, command: create('B') })
    expect(next).toMatchObject({ goal: { id: 'B', revision: 1, roundsStarted: 0 }, seq: removed.seq + 1 })
    expected = { goal: next.goal, ref: next.ref, seq: next.seq, activation: 'disarmed' }
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect(await other('goal-v3/read')).toMatchObject(expected)
  }
  // Do not send a decision, refresh the owner, or explicitly cancel the turn.
  try {
    const stopped = await f.wait(e => e.record?.fact.type === 'turn/stopped')
    const pending = f.events().find(e => e.record?.fact.type === 'tool/request' &&
      e.record.fact.calls.some(call => call.id === 'write'))
    expect(stopped.record.fact.inputId).toBe(pending.record.fact.inputId)
    expect(f.events().filter(e => e.record?.fact.type === 'turn/stopped')).toHaveLength(1)
    expect(await other('goal-v3/read')).toMatchObject(expected)
  } finally {
    const facts = f.events().map(e => e.record?.fact).filter(Boolean)
    const files = await readdir(f.workspace)
    console.log('Cross-window Goal clear', JSON.stringify({
      requests: f.requests.length, files: files.length, cleared: removed.seq, current: expected.goal?.id ?? null,
      events: facts.map(fact => fact.type),
    }))
    expect(files).toEqual([])
    expect(f.requests).toHaveLength(1)
    expect(facts.filter(fact => fact.type === 'tool/approval')).toHaveLength(0)
  }
  expect(await f.rpc('open')).toMatchObject({ live: null, pending: [], unconfirmed: null })
  await expect(f.rpc('approval/decide', { token: approval.token, decision: 'allow' }))
    .rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  expect(await f.read()).toMatchObject(expected)
  await f.close()
  expect(await f.open()).toMatchObject({ live: null, pending: [], unconfirmed: null })
  expect(await f.read()).toMatchObject(expected)
  await f.close()
  expect(await readdir(f.workspace)).toEqual([])
  expect(f.requests).toHaveLength(1)
}, 35000)

async function replaceAtApproval() {
  const f = await fixture('handover')
  const other = await f.anotherWindow()
  const first = await f.control({ birth: null, expectedSeq: 0, start, command: create('A') })
  const { birth } = first
  const approval = (await f.wait(e => e.item?.callId === 'write')).item
  expect(await other('open')).toMatchObject({ birth, sessionId })
  const active = await other('goal-v3/read')
  expect(active).toMatchObject({ ref: first.ref, goal: { openRound: 1, status: 'active' } })
  expect(f.requests).toHaveLength(1)
  const stopped = () => f.events().filter(e => e.record?.fact.type === 'turn/stopped')
  expect(stopped()).toHaveLength(0)
  const begin = performance.now()
  const removed = await other('goal-v3/control', clear(active))
  const beforeStop = stopped().length === 0
  const objective = 'Confirm the replacement receipt.'
  const b = await other('goal-v3/control', {
    birth, expectedSeq: removed.seq, start, command: { ...create('B', 1), objective },
  })
  expect(b.goal.id).toBe('B')
  return { f, first, approval, other, stopped, begin, beforeStop, objective, b }
}

integration('a second window starts replacement B once after clearing A at an outstanding approval', async () => {
  const { f, first, approval, other, stopped, begin, beforeStop, objective, b } = await replaceAtApproval()
  let stoppedMs
  try {
    // Observe the channels only. No refresh, approval, explicit wake or extra resume.
    await f.wait(e => e.record?.fact.type === 'turn/stopped')
    stoppedMs = Math.round(performance.now() - begin)
    await vi.waitFor(() => {
      expect(other.events().some(e => e.event === 'goal-v3/round-closed')).toBe(true)
    }, { timeout: 9000, interval: 60 })
  } finally {
    const after = await other('goal-v3/read')
    const page = await other('open')
    const files = await readdir(f.workspace)
    const timeline = page.events.map(({ revision, fact }) => [revision, fact.type, fact.origin?.goalId])
    console.log('Goal replacement dispatch', JSON.stringify({
      beforeStop, stoppedMs, observedMs: Math.round(performance.now() - begin),
      initialHint: b.coordinator.hint, hint: after.coordinator.hint, activation: after.activation,
      rounds: [after.goal.roundsStarted, after.goal.roundsClosed], requests: f.requests.length,
      timeline, writes: files.length,
    }))
    expect(stopped()).toHaveLength(1)
    expect(files).toEqual([])
    expect(page.events.some(row => row.fact.type === 'tool/approval')).toBe(false)
  }
  const final = await vi.waitFor(async () => {
    const state = await other('goal-v3/read')
    expect(state).toMatchObject({ activation: 'disarmed', goal: {
      id: 'B', status: 'blocked', blockedReason: { code: 'round-limit' },
      roundsStarted: 1, roundsClosed: 1, openRound: null,
    } })
    return state
  }, { timeout: 6000 })
  const page = await other('open')
  const admissions = page.events.filter(row => row.fact.type === 'input/admitted')
  expect(admissions.map(row => row.fact.origin.goalId)).toEqual(['A', 'B'])
  expect(stopped()[0].record.fact.inputId).toBe(admissions[0].fact.inputId)
  expect(stopped()[0].record.revision).toBeLessThan(admissions[1].revision)
  expect(page.events.filter(row => row.fact.type === 'turn/end')).toMatchObject([{
    fact: { inputId: admissions[1].fact.inputId, answer: 'Done.' },
  }])
  expect(f.requests.map(row => row.text)).toEqual([
    expect.stringContaining(first.goal.objective), expect.stringContaining(objective),
  ])
  await expect(f.rpc('approval/decide', { token: approval.token, decision: 'allow' }))
    .rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  expect((await other('goal-v3/read')).goal).toEqual(final.goal)
  await f.close()
  expect(f.requests).toHaveLength(2)
  expect(await readdir(f.workspace)).toEqual([])
}, 35000)

integration.each(['pause', 'clear'])('respects %s of replacement B even after A stops in another window', async action => {
  const { f, first, approval, other, stopped, begin, beforeStop, b } = await replaceAtApproval()
  expect(beforeStop).toBe(true)
  expect(b).toMatchObject({
    activation: 'armed', coordinator: { hint: 'waiting-for-prior-round' }, goal: { id: 'B', roundsStarted: 0 },
  })
  expect(stopped()).toHaveLength(0)
  const superseded = await other('goal-v3/control', {
    birth: first.birth, command: { type: action, commandId: action + '-B', expected: b.ref },
  })
  const expected = action === 'clear' ? empty : {
    activation: 'disarmed', goal: { id: 'B', status: 'paused', roundsStarted: 0, roundsClosed: 0, openRound: null },
  }
  expect(superseded).toMatchObject(expected)
  await f.wait(e => e.record?.fact.type === 'turn/stopped')
  const stoppedMs = Math.round(performance.now() - begin)
  // A stale scheduled recheck would fire after 2.5s even without a window refresh.
  await new Promise(resolve => setTimeout(resolve, 3000))
  expect(stopped()).toHaveLength(1)
  expect(await other('goal-v3/read')).toMatchObject({ ...expected, seq: superseded.seq })
  const page = await other('open')
  expect(page).toMatchObject({ live: null, pending: [], inputCount: 1, unconfirmed: null })
  const inputs = page.events.filter(row => row.fact.type === 'input/admitted')
  expect(inputs).toMatchObject([{ fact: { origin: { kind: 'goal', goalId: 'A' } } }])
  expect(stopped()[0].record.fact.inputId).toBe(inputs[0].fact.inputId)
  expect(page.events.some(row => row.fact.type === 'tool/approval')).toBe(false)
  expect(other.events().some(e => e.event === 'goal-v3/round-admitted')).toBe(false)
  await expect(f.rpc('approval/decide', { token: approval.token, decision: 'allow' }))
    .rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  await f.close()
  expect(f.requests).toHaveLength(1)
  expect(await readdir(f.workspace)).toEqual([])
  console.log('Goal replacement stopped', JSON.stringify({
    action, beforeStop, stoppedMs, observedMs: Math.round(performance.now() - begin),
    requests: f.requests.length, admitted: inputs.map(row => row.fact.origin.goalId),
    successor: superseded.goal?.status ?? 'cleared',
  }))
}, 35000)

integration('a required personal sign-off waits once and can be satisfied in the bound conversation', async () => {
  const f = await fixture('terminal', { action:'complete', goal_id:'A', revision:1 })
  const first = await f.control({
    birth:null, expectedSeq:0, start,
    command:{ ...create('A'), objective:'核對現況，完成後由我驗收。' },
  })
  await vi.waitFor(async () => {
    const state = await f.read()
    expect(state.activation).toBe('disarmed')
    expect(state.goal.roundsClosed).toBeGreaterThan(0)
  }, { timeout:12000 })
  const held = await f.read()
  console.log('Awaiting explicit acceptance', { requests:f.requests.length, rounds:held.goal.roundsClosed })
  expect(held.goal).toMatchObject({ status:'active', roundsClosed:1, roundsStarted:1, openRound:null })
  expect(f.requests).toHaveLength(2)
  await f.close()
  await f.open()
  expect((await f.read()).activation).toBe('disarmed')
  expect(f.requests).toHaveLength(2)
  for (const [index, text, ref, accepted] of [
    [1, '確認', first.ref, false],
    [2, '我已驗收通過', { ...first.ref, revision:2 }, false],
    [3, '我已驗收通過', first.ref, true],
  ]) {
    const inputId = 'answer-' + index
    await f.rpc('submit', { inputId, text, selection, mode:'workspace', approval:'scoped',
      goalAtSend:ref, attemptBirth:first.birth })
    await f.wait(e => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === inputId)
    const current = await f.read()
    expect(current.goal.status).toBe(accepted ? 'complete' : 'active')
    expect(current.goal.roundsStarted).toBe(1)
    expect(current.activation).toBe('disarmed')
    expect(f.requests).toHaveLength(2 + 2 * index)
  }
  const final = await f.read()
  expect(final.goal.completion.actor).toBe('model')
  expect(final.goal.completion.evidence.map(s => JSON.parse(s).kind)).toEqual(['user-acceptance'])
  expect(await readdir(f.workspace)).toEqual([])
  await f.close()
}, 35000)

integration.each([
  ['own completion', 'ask-changes', {}],
  ['ask-all', 'ask-all', {}],
  ['manual turn', 'ask-changes', {}],
  ['other goal', 'ask-changes', { goal_id: 'B' }],
  ['other revision', 'ask-changes', { revision: 2 }],
  ['edit', 'ask-changes', { action: 'edit', objective: 'Different task.' }],
])('applies the automatic reporting exception narrowly for %s', async (scenario, approval, change) => {
  const automatic = scenario !== 'manual turn'
  const edited = scenario === 'edit'
  const permitted = scenario === 'own completion' || edited
  const f = await fixture('terminal', { action: 'complete', goal_id: 'A', revision: 1, ...change })
  const first = await f.control({
    birth: null, expectedSeq: 0, command: create('A', 1), ...(automatic && { start: { ...start, approval } }),
  })
  if (!automatic) await f.rpc('submit', {
    ...start, inputId: 'manual', attemptBirth: first.birth, goalAtSend: first.ref, text: 'Mark this goal complete.',
  })
  const boundary = await f.wait(e => e.item?.callId === 'report' ||
    (e.record?.fact.type === 'tool/result' && e.record.fact.callId === 'report'))
  if (permitted) {
    expect(boundary.record?.fact).toMatchObject({ type: 'tool/result', callId: 'report' })
    expect(boundary.record.fact.errorCode).toBeUndefined()
  } else {
    expect(boundary.item).toMatchObject({ tool: 'update_goal', callId: 'report', source: { policy: approval } })
    expect((await f.read()).goal).toMatchObject({ id: 'A', revision: 1, status: 'active' })
    expect(f.requests).toHaveLength(1)
    await f.rpc('approval/decide', { token: boundary.item.token, decision: 'deny' })
  }
  await f.wait(e => e.record?.fact.type === 'turn/end')
  if (automatic) await vi.waitFor(async () => {
    expect((await f.read()).goal).toMatchObject({
      status: scenario === 'own completion' ? 'complete' : 'blocked', roundsStarted: 1, roundsClosed: 1, openRound: null,
    })
  }, { timeout: 9000 })
  else expect((await f.read()).goal).toMatchObject({ status: 'active', revision: 1, roundsStarted: 0 })
  const page = await f.rpc('open')
  const approvals = f.events().filter(e => e.type === 'approval/pending' && e.item)
  const decisions = page.events.filter(row => row.fact.type === 'tool/approval')
  const results = page.events.filter(row => row.fact.type === 'tool/result')
  expect(approvals).toHaveLength(permitted ? 0 : 1)
  expect(decisions).toMatchObject([{ fact: { callId: 'report', decision: permitted ? 'allow' : 'deny' } }])
  expect(results).toHaveLength(1)
  expect(results[0].fact.errorCode).toBe(permitted ? undefined : 'TOOL_APPROVAL_DENIED')
  const live = f.events().filter(e => e.record?.fact.type === 'tool/approval').map(e => e.record)
  expect(live).toHaveLength(1)
  let coldOrigin
  if (permitted) {
    const { goal } = await f.read()
    if (edited) {
      // The UI event omits raw content. Check what the model actually
      // received before the round closed at its original one-round limit.
      expect(JSON.parse(f.requests[1].text).goal).toMatchObject({
        id: 'A', revision: 2, objective: change.objective, phase: 'active', roundsStarted: 1, maxGoalRounds: 1,
      })
      expect(goal).toMatchObject({ id: 'A', revision: 3, objective: change.objective,
        blockedReason: { code: 'round-limit' } })
      expect(goal.completion).toBeUndefined()
    } else expect(goal.completion.actor).toBe('model')
    expect(live[0].approvalOrigin).toBe('host')
    expect(decisions[0].approvalOrigin).toBe('host')
    await f.close()
    const cold = await f.open()
    const saved = cold.events.filter(row => row.fact.type === 'tool/approval')
    expect(saved).toMatchObject([{
      approvalOrigin: 'host', fact: { callId: 'report', decision: 'allow' },
    }])
    coldOrigin = saved[0].approvalOrigin
  } else {
    expect(live[0].approvalOrigin).toBeUndefined()
    expect(decisions[0].approvalOrigin).toBeUndefined()
  }
  await f.close()
  expect(f.requests).toHaveLength(2)
  console.log('Goal report permission', JSON.stringify({
    scenario, approval, pending: approvals.length, decision: decisions[0].fact.decision, calls: f.requests.length,
    liveOrigin: live[0].approvalOrigin ?? null, coldOrigin,
  }))
}, 30000)

integration('refuses an old human turn creating after clear and permits a newly bound request after reopening', async () => {
  const f = await fixture('delayed')
  const first = await f.control({ birth: null, expectedSeq: 0, command: create('A') })
  const submit = (inputId, text, observed) => f.rpc('submit', {
    inputId, text, mode: 'workspace', attemptBirth: first.birth, selection, ...observed,
  })
  await submit('old', 'old request', { goalAtSend: first.ref })
  await vi.waitFor(() => expect(f.requests).toHaveLength(1), { timeout: 8000 })
  const removed = await f.control(clear(first))
  f.release()
  const result = id => f.wait(e => e.record?.fact.type === 'tool/result' && e.record.fact.inputId === id)
  const old = (await result('old')).record.fact
  expect(old.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
  await f.wait(e => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === 'old')
  expect(await f.read()).toMatchObject({ ...empty, seq: removed.seq })
  await f.close()
  await f.open()
  expect(await f.read()).toMatchObject({ ...empty, seq: removed.seq })
  await expect(submit('other-birth', 'new request', { emptyGoalSeq: removed.seq, attemptBirth: 'f'.repeat(64) }))
    .rejects.toMatchObject({ code: 'DRAFT_SESSION_CHANGED' })
  expect(f.requests).toHaveLength(2)
  await submit('fresh', 'new request', { emptyGoalSeq: removed.seq })
  expect((await result('fresh')).record.fact.errorCode).toBeUndefined()
  await vi.waitFor(async () => {
    expect((await f.read()).goal).toMatchObject({ roundsStarted: 1, roundsClosed: 1, status: 'blocked' })
  }, { timeout: 9000 })
  await f.close()
  expect(f.requests).toHaveLength(5)
  console.log('Goal delayed create', JSON.stringify({
    rejection: old.errorCode, requests: f.requests.length,
    automatic: f.requests.filter(row => row.text.includes('Goal round 1 of 1')).length,
  }))
}, 35000)

integration('materializes a blank view once and rejects stale null-birth deliveries after a clear', async () => {
  const f = await fixture('generating')
  const blank = { birth: null, expectedSeq: 0, command: create('A'), start }
  const replies = await Promise.allSettled([f.control(blank), f.control(blank)])
  const accepted = replies.filter(item => item.status === 'fulfilled').map(item => item.value)
  expect(accepted.length).toBeGreaterThan(0)
  const first = accepted[0]
  for (const item of accepted)
    expect(item).toMatchObject({ birth: first.birth, ref: { sessionId, id: 'A', revision: 1 } })
  for (const item of replies.filter(item => item.status === 'rejected'))
    expect(item.reason.code).toBe('VIEW_REPLACED')
  await vi.waitFor(() => expect(f.requests).toHaveLength(1), { timeout: 8000 })
  const original = await f.read()
  expect(original.goal).toMatchObject({ id: 'A', roundsStarted: 1, openRound: 1 })
  // A timed-out window can repeat the original delivery without knowing the new birth.
  const [replay] = await Promise.allSettled([f.control(blank)])
  if (replay.status === 'fulfilled') expect(replay.value.ref).toEqual(first.ref)
  else expect(replay.reason.code).toBe('VIEW_REPLACED')
  expect(await f.read()).toMatchObject({ seq: original.seq, birth: original.birth, ref: original.ref })
  expect((await f.rpc('open')).inputCount).toBe(1)
  const cleared = await f.control(clear(original))
  f.release()
  await f.close()
  const cold = await f.open()
  expect(cold).toMatchObject({ birth: first.birth, inputCount: 1 })
  for (const expectedSeq of [0, cleared.seq]) {
    const stale = { ...blank, expectedSeq, command: create('delayed-blank') }
    await expect(f.control(stale)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  }
  expect(await f.read()).toMatchObject({ ...empty, seq: cleared.seq, birth: first.birth })
  expect((await f.rpc('list')).map(row => row.id)).toEqual([sessionId])
  await f.close()
  expect(f.requests).toHaveLength(1)
  console.log('Goal blank delivery', JSON.stringify({
    doubleClick: replies.map(row => row.reason?.code ?? 'accepted'), repeat: replay.reason?.code ?? 'accepted',
    requests: f.requests.length, prior: original.seq, cleared: cleared.seq,
  }))
}, 30000)

integration.each(['old-goal', 'old-empty', 'missing', 'no-birth'])(
  'rejects a first delivery composed before the current clear (%s)', async source => {
    const f = await fixture('delayed')
    const first = await f.control({ birth: null, expectedSeq: 0, command: create('A') })
    const { birth } = first
    const held = {
      inputId: 'delayed', text: 'new request', mode: 'workspace', selection, attemptBirth: birth,
      ...(source === 'old-goal' && { goalAtSend: first.ref }),
    }
    let removed = await f.control(clear(first))
    if (source === 'no-birth') {
      delete held.attemptBirth
      held.emptyGoalSeq = removed.seq
    }
    if (source === 'old-empty') {
      held.emptyGoalSeq = removed.seq
      const other = await f.control({ birth, expectedSeq: removed.seq, command: create('B') })
      removed = await f.control({ birth, command: { type: 'clear', expected: other.ref, commandId: 'remove-B' } })
      expect(removed.seq).toBeGreaterThan(held.emptyGoalSeq)
    }
    // The pane has already refreshed. The in-flight request still carries the earlier view.
    expect(await f.read()).toMatchObject({ ...empty, birth, seq: removed.seq })
    expect(f.requests).toHaveLength(0)
    await f.rpc('submit', held)
    const response = await f.wait(e => e.record?.fact.type === 'tool/result' && e.record.fact.inputId === held.inputId)
    const state = await f.read()
    console.log('Goal delayed delivery', JSON.stringify({
      source, sent: held.goalAtSend?.id ?? held.emptyGoalSeq ?? null, cleared: removed.seq, observed: state.seq,
      error: response.record.fact.errorCode ?? null, created: !!state.goal,
    }))
    expect(response.record.fact.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
    await f.wait(e => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === held.inputId)
    expect(await f.read()).toMatchObject({ ...empty, seq: removed.seq })
    expect((await f.rpc('open')).inputCount).toBe(1)
    expect(f.requests).toHaveLength(2)
    await f.close()
  }, 25000,
)

integration('requires the completed successor reference before a human turn can create another Goal', async () => {
  const f = await fixture('delayed')
  const a = await f.control({ birth: null, expectedSeq: 0, command: create('A') })
  const { birth } = a
  const common = { mode: 'workspace', selection, text: 'new request', attemptBirth: birth }
  const old = { ...common, inputId: 'saw-A', goalAtSend: a.ref }
  const removed = await f.control(clear(a))
  const b = await f.control({ birth, expectedSeq: removed.seq, command: create('B') })
  const beforeCompletion = { ...common, inputId: 'saw-active-B', goalAtSend: b.ref }
  const done = await f.control({ birth, command: { type: 'complete', commandId: 'finish-B', expected: b.ref } })
  expect(done.goal).toMatchObject({ id: 'B', status: 'complete' })
  expect(await f.read()).toMatchObject({ ref: done.ref, birth })
  const deliver = async payload => {
    await f.rpc('submit', payload)
    const reply = await f.wait(e => e.record?.fact.type === 'tool/result' && e.record.fact.inputId === payload.inputId)
    await f.wait(e => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === payload.inputId)
    return reply.record.fact.errorCode
  }
  for (const payload of [old, beforeCompletion]) {
    const error = await deliver(payload)
    const current = await f.read()
    console.log('Goal late successor', JSON.stringify({
      inputId: payload.inputId, expected: payload.goalAtSend.revision, actual: current.goal.id, error: error ?? null,
    }))
    expect(error).toBe('GOAL_TOOL_STALE_REVISION')
    expect(current).toMatchObject({ goal: done.goal, ref: done.ref, seq: done.seq })
  }
  expect(f.requests).toHaveLength(4)
  expect(await deliver({ ...common, inputId: 'saw-complete-B', goalAtSend: done.ref })).toBeUndefined()
  await vi.waitFor(async () => {
    const next = await f.read()
    expect(next.goal.id).not.toBe('B')
    expect(next.goal).toMatchObject({ roundsStarted: 1, roundsClosed: 1, status: 'blocked' })
  }, { timeout: 9000 })
  await f.close()
  expect(f.requests).toHaveLength(7)
}, 30000)
