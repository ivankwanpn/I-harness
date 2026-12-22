import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { conversationTarget } from '../src/composer-references.mjs'
import { sideSessionId } from '../src/side-session.mjs'
import { startWorkspaceWorker } from './fixtures/workspace-worker.mjs'

const selection = (model, reasoningEffort) => ({ profile: 'fixture', model, reasoningEffort })
const main = selection('pine', 'low')
const side = selection('oak', 'high')
const aside = selection('maple', 'medium')
const submit = (sessionId, inputId, text, selection, extra) => ({
  sessionId, inputId, text, selection, mode: 'workspace', approval: 'ask-changes', ...extra,
})
const facts = (view, type) => view.events.map(({ fact }) => fact).filter((fact) => fact.type === type)

async function fixture(retryURL) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-side-recovery-'))
  const workspace = join(root.path, 'project')
  const config = join(root.path, 'config')
  const workers = []
  const packets = []
  const hold = Promise.withResolvers()
  const follow = Promise.withResolvers()
  const peer = await startLocalModels({
    async handleTool({ body, offered }) {
      const text = body.messages.findLast((m) => m.role === 'user').content
      packets.push({ model: body.model, effort: body.reasoning_effort, text, offered, body })
      for (const label of ['MAIN', 'SIDE']) {
        if (text.includes(label + '-original')) return {
          tool: 'create_workspace_file', id: label + '-write',
          args: { path: label + '.txt', content: label + '-private-body' },
        }
      }
      if (text === 'MAIN-progress') await hold.promise
      if (text === 'MAIN-follow-up') await follow.promise
      if (text.includes('BTW-status')) return { text: 'BTW-private-answer' }
      return { text: text === 'SIDE-progress' ? 'SIDE-answer' : 'MAIN-answer' }
    },
  })
  onTestFinished(async () => {
    hold.resolve()
    follow.resolve()
    for (const { child, exited } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
    }
    await peer.close()
    await root.remove()
  })
  await mkdir(workspace)
  await mkdir(config)
  const llm = {
    defaultModel: { provider: main.profile, model: main.model },
    providers: {
      ...(retryURL && { delayed: {
        protocol: 'openai-completions', baseURL: retryURL, apiKeyEnv: 'SIDE_FIXTURE',
        models: [{ id: aside.model }],
      } }),
      fixture: {
        protocol: 'openai-completions', baseURL: peer.baseUrl, apiKeyEnv: 'SIDE_FIXTURE',
        models: [main, side, aside].map(({ model }) => ({ id: model })),
      },
    },
  }
  await writeFile(join(config, 'settings.json'), JSON.stringify({ llm }))
  await writeFile(join(config, 'credentials.json'), JSON.stringify({ refs: { SIDE_FIXTURE: 'synthetic' } }))
  let worker, send
  async function launch() {
    worker = startWorkspaceWorker(root.path)
    workers.push(worker)
    send = worker.client(randomUUID())
    await send('init', { workspace })
  }
  async function stop(crash = false) {
    if (crash) worker.child.kill('SIGKILL')
    else worker.child.send({ kind: 'shutdown-all' })
    expect(await worker.exited).toEqual(crash ? [null, 'SIGKILL'] : [0, null])
  }
  const wait = (sessionId, match) => vi.waitFor(() => {
    const events = worker.events.map((m) => m.event).filter((e) => e.sessionId === sessionId)
    const event = events.find(match)
    expect(event, JSON.stringify(events.map((e) => e.code || e.record?.fact.type || e.type))).toBeTruthy()
    return event
  }, { interval: 40, timeout: 12000 })
  await launch()
  async function removeDelayedProfile() {
    delete llm.providers.delayed
    await writeFile(join(config, 'settings.json'), JSON.stringify({ llm }))
  }
  return { workspace, packets, launch, stop, wait, hold, follow, removeDelayedProfile,
    rpc: (kind, p) => send(kind, p) }
}

async function delayedAside(seconds) {
  const requests = []
  const peer = createServer(async (req, res) => {
    let data = ''
    for await (const part of req) data += part
    requests.push(JSON.parse(data))
    res.writeHead(503, { 'content-type': 'application/json', 'retry-after': String(seconds) })
    res.end(JSON.stringify({ error: { message: 'service unavailable' } }))
  })
  await new Promise(resolve => peer.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => { peer.closeAllConnections(); peer.close() })
  const f = await fixture('http://127.0.0.1:' + peer.address().port + '/v1')
  const { sessionId } = await f.rpc('create', { mode: 'workspace' })
  const open = () => f.rpc('open', { sessionId })
  await f.rpc('submit', submit(sessionId, 'shared', 'MAIN-progress', main))
  await vi.waitFor(() => expect(f.packets).toHaveLength(1), { timeout: 10000 })
  const active = await open()
  return { f, sessionId, active, open, requests }
}

it.skipIf(!process.env.IH_AUDIT_GATEWAY)('does not retry an attached question after its named model is removed', async () => {
  const { f, sessionId, active, open, requests } = await delayedAside(2)
  await f.rpc('aside', { sessionId, asideId: 'shared', attemptBirth: active.birth, ifStartedAt: active.live.start,
    text: 'Status', selection: { ...aside, profile: 'delayed' } })
  await f.wait(sessionId, e => e.type === 'model/aside-retry-progress' && e.retry.phase === 'waiting')
  await f.removeDelayedProfile()
  await f.wait(sessionId, e => e.record?.fact.type === 'aside/failed')
  expect(requests.map(r => r.model)).toEqual([aside.model])
  expect((await open()).live).toMatchObject({ inputId: 'shared', selection: main })
  f.hold.resolve()
  await f.wait(sessionId, e => e.record?.fact.type === 'turn/end')
  expect(f.packets).toHaveLength(1)
  expect(await readdir(f.workspace)).toEqual([])
}, 30000)

it.skipIf(!process.env.IH_AUDIT_GATEWAY).each([0, 65])('restores only the matching aside retry across reload and process loss with %i later events', async count => {
  const { f, sessionId, active, open, requests } = await delayedAside(50)
  for (const id of ['shared', 'later']) {
    await f.rpc('aside', { sessionId, asideId: id, attemptBirth: active.birth, ifStartedAt: active.live.start,
      text: 'Status ' + id, selection: { ...aside, profile: 'delayed' } })
    const event = await f.wait(sessionId, e => e.type === 'model/aside-retry-progress' &&
      e.retry.inputId === id && e.retry.phase === 'waiting')
    const observed = await open()
    const item = observed.asides.find(q => q.asideId === id)
    expect(item).toMatchObject({ listening: true, retry: { ...event.retry, httpStatus: 503,
      start: item.admitted, step: item.admitted, retriesUsed: 0, nextAttemptAt: expect.any(Number) } })
    expect(observed.retry).toBeFalsy()
    expect(observed.live.inputId).toBe('shared')
    if (id === 'shared') {
      await f.rpc('cancelAside', { sessionId, asideId: id })
      await f.wait(sessionId, e => e.record?.fact.type === 'aside/stopped')
    }
  }
  // Older pages share the same passive retry snapshot as the latest page.
  // Keep the main reply pending so none of these messages reaches the model.
  for (let n = 0; n < count; n++) await f.rpc('submit', submit(sessionId, 'q' + n, 'parked-' + n, main))
  await f.stop(true)
  await f.launch()
  for (let i = 0; i < 2; i++) {
    const cold = await open()
    if (count) {
      expect(cold.asides ?? []).toEqual([])
      expect(cold.nextBefore).toBeTruthy()
    }
    const page = count ? await f.rpc('older', { sessionId, before: cold.nextBefore }) : cold
    expect(page.asides).toMatchObject([
      { asideId: 'shared', status: 'stopped', retry: { phase: 'stopped' } },
      { asideId: 'later', retry: { phase: 'waiting' } },
    ])
    expect(page.asides.every(q => q.listening === false)).toBe(true)
    expect(cold.retry).toBeFalsy()
  }
  expect(requests.map(r => r.model)).toEqual([aside.model, aside.model])
  expect(f.packets).toHaveLength(1)
  expect(await readdir(f.workspace)).toEqual([])
}, 45000)

it.skipIf(!process.env.IH_AUDIT_GATEWAY)('keeps independent side sessions and turn-bound /btw isolated across worker restarts', async () => {
  const f = await fixture()
  const { sessionScope } = await f.rpc('bootstrap')
  const { sessionId } = await f.rpc('create', { mode: 'workspace' })
  const parent = await f.rpc('open', { sessionId })
  const link = { sessionId: sideSessionId(parent.birth), parentId: sessionId, parentBirth: parent.birth }
  const reference = conversationTarget({
    name: 'Parent', folder: { id: sessionScope, path: f.workspace }, s: { id: sessionId, birth: parent.birth },
  })
  const open = (draft) => f.rpc('open', { sessionId, draft })
  const openSide = (draft) => f.rpc('side/open', { ...link, draft })
  const send = (payload) => f.rpc('submit', payload)
  const btw = (payload) => f.rpc('aside', payload)
  const finish = (id, inputId = 'question') =>
    f.wait(id, (e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === inputId)

  expect((await openSide()).birth).toBeUndefined()
  // Deliberately reuse the input IDs. Only the session and its birth distinguish the two deliveries.
  for (const [id, label, route] of [[sessionId, 'MAIN', main], [link.sessionId, 'SIDE', side]]) {
    await send(submit(id, 'work', label + '-original', route, id === sessionId ? {} : { references: [reference] }))
    await f.wait(id, (e) => e.type === 'approval/pending' && e.item?.callId === label + '-write')
    await send(submit(id, 'queue', label + '-unsent', route))
  }
  const first = await open()
  const second = await openSide()
  expect(second.birth).toBeTruthy()
  expect(second.birth).not.toBe(first.birth)
  expect(f.packets.map(({ model, effort }) => [model, effort])).toEqual([
    [main.model, main.reasoningEffort], [side.model, side.reasoningEffort],
  ])
  await f.stop(true)
  await f.launch()
  const deliveries = []
  for (const [saved, current, label, route] of [
    [first, await open(), 'MAIN', main], [second, await openSide(), 'SIDE', side],
  ]) {
    const interrupted = { inputId: 'work', start: saved.live.start }
    expect(current).toMatchObject({ birth: saved.birth, unconfirmed: interrupted, lastSelection: route })
    expect(current.pending).toEqual(saved.pending)
    expect(current.pending[1]).toMatchObject({ inputId: 'queue', text: label + '-unsent', selection: route })
    deliveries.push(submit(saved.sessionId, 'question', label + '-progress', route, {
      attemptBirth: saved.birth, interrupted,
    }))
  }
  const [askMain, askSide] = deliveries
  const stale = {
    sessionId, asideId: 'late', attemptBirth: first.birth, ifStartedAt: first.live.start,
    text: 'BTW-too-late', selection: aside,
  }
  await expect(btw(stale)).rejects.toMatchObject({ code: 'ASIDE_NO_ACTIVE_TURN' })
  await expect(send({ ...askSide, attemptBirth: first.birth })).rejects.toMatchObject({ code: 'DRAFT_SESSION_CHANGED' })
  expect(f.packets).toHaveLength(2)
  await send(askSide)
  await finish(link.sessionId)
  expect(f.packets[2]).toMatchObject({ text: 'SIDE-progress', model: side.model, effort: side.reasoningEffort })
  expect(JSON.stringify(f.packets[2].body)).toContain('SIDE-original')
  expect((await open()).unconfirmed).toMatchObject(askMain.interrupted)
  await send(askMain)
  await vi.waitFor(() => expect(f.packets).toHaveLength(4), { timeout: 10000 })
  expect(f.packets[3]).toMatchObject({ text: 'MAIN-progress', model: main.model, effort: main.reasoningEffort })
  expect(JSON.stringify(f.packets[3].body)).toContain('MAIN-original')
  const active = await open()
  expect(active.live).toMatchObject({ inputId: 'question', selection: main })
  await expect(btw(stale)).rejects.toMatchObject({ code: 'ASIDE_NO_ACTIVE_TURN' })
  const attached = { ...stale, asideId: 'btw', ifStartedAt: active.live.start, text: 'BTW-status' }
  await btw(attached)
  await f.wait(sessionId, (e) => e.record?.fact.type === 'aside/end')
  const receipt = await btw(attached)
  expect(receipt).toMatchObject({
    inputId: 'question', start: active.live.start, status: 'completed', answer: 'BTW-private-answer',
  })
  expect(f.packets[4]).toMatchObject({ model: aside.model, effort: aside.reasoningEffort, offered: [] })
  expect(JSON.parse(f.packets[4].text)).toMatchObject({
    question: 'BTW-status', foreground: { task: { text: 'MAIN-progress' } },
  })
  expect((await open()).live.selection).toEqual(main)
  f.hold.resolve()
  await finish(sessionId)
  const late = { ...attached, asideId: 'after-end', text: 'BTW-after-end' }
  await expect(btw(late)).rejects.toMatchObject({ code: 'ASIDE_NO_ACTIVE_TURN' })
  const beforeReplay = f.packets.length
  await f.stop()
  await f.launch()
  const receipts = []
  for (const [saved, delivery, current, answer] of [
    [first, askMain, await open(askMain), 'MAIN-answer'],
    [second, askSide, await openSide(askSide), 'SIDE-answer'],
  ]) {
    expect(current).toMatchObject({
      birth: saved.birth, inputCount: 3, unconfirmed: null, dormantQueue: true, lastSelection: delivery.selection,
      draftReceipt: { inputId: 'question', matched: true }, pending: [saved.pending[1]],
    })
    expect(facts(current, 'turn/interrupted')).toHaveLength(1)
    expect(facts(current, 'turn/start').map((fact) => fact.inputId)).toEqual(['work', 'question'])
    expect(facts(current, 'turn/end')).toMatchObject([{ inputId: 'question', answer }])
    const savedReply = await send(delivery)
    expect(savedReply).toMatchObject({ inputId: 'question', status: 'completed', selection: delivery.selection })
    const { rows } = await f.rpc('usage/requests', { sessionId: saved.sessionId })
    const recorded = rows.map(({ inputId, purpose, model }) => [inputId, purpose, model])
    expect(recorded.filter(([, purpose]) => purpose === 'turn').sort()).toEqual([
      ['question', 'turn', delivery.selection.model], ['work', 'turn', delivery.selection.model],
    ])
    expect(recorded.filter(([, purpose]) => purpose === 'aside')).toEqual(
      saved === first ? [['btw', 'aside', aside.model]] : [],
    )
    receipts.push({
      question: savedReply, queued: current.pending[0], interrupted: facts(current, 'turn/interrupted')[0], recorded,
    })
  }
  expect(await btw(attached)).toEqual(receipt)
  await expect(btw(late)).rejects.toMatchObject({ code: 'ASIDE_NO_ACTIVE_TURN' })
  expect(await f.rpc('controlReceipt', { sessionId: link.sessionId, kind: 'aside', id: 'btw' })).toBeNull()
  expect(f.packets).toHaveLength(5)
  for (const { body, model } of f.packets) {
    const request = JSON.stringify(body)
    expect(request).not.toMatch(/-unsent|-private-body|BTW-after-end|BTW-too-late/)
    expect(request).not.toContain(model === side.model ? 'MAIN-' : 'SIDE-')
  }
  const wrongTurn = { ...attached, ifStartedAt: first.live.start }
  expect((await open(wrongTurn)).draftReceipt).toEqual({ asideId: attached.asideId, matched: false })
  await expect(btw(wrongTurn)).rejects.toMatchObject({ code: 'ASIDE_ID_CONFLICT' })
  expect(f.packets).toHaveLength(beforeReplay)
  const extraRequestsAfterReplay = f.packets.length - beforeReplay

  // The old aside ID cannot bind to a new live turn, even with exactly the same question.
  await send(submit(sessionId, 'next', 'MAIN-follow-up', main, { attemptBirth: first.birth }))
  await vi.waitFor(() => expect(f.packets).toHaveLength(beforeReplay + 1), { timeout: 10000 })
  expect(f.packets.at(-1)).toMatchObject({ text: 'MAIN-follow-up', model: main.model, effort: main.reasoningEffort })
  expect(JSON.stringify(f.packets.at(-1).body)).not.toMatch(/SIDE-|BTW-|MAIN-unsent|-private-body/)
  const next = await open()
  expect(next.live.inputId).toBe('next')
  await expect(btw({ ...attached, ifStartedAt: next.live.start })).rejects.toMatchObject({ code: 'ASIDE_ID_CONFLICT' })
  expect(await btw(attached)).toEqual(receipt)
  f.follow.resolve()
  await finish(sessionId, 'next')
  expect((await open()).pending).toEqual([first.pending[1]])
  await f.stop()
  expect(f.packets).toHaveLength(beforeReplay + 1)
  const files = await readdir(f.workspace)
  expect(files).toEqual([])
  console.log('R11 side recovery', JSON.stringify({
    routes: f.packets.map(({ model, effort }) => [model, effort]),
    firstAfterRestart: f.packets[2].text, beforeReplay, requestsIncludingFollowUp: f.packets.length,
    aside: receipt, receipts, extraRequestsAfterReplay, writes: files.length,
  }))
}, 75000)
