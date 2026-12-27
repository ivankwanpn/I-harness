import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

const { desktopRequestKinds, homeRequestKinds } = createRequire(import.meta.url)('../src/desktop-requests.cjs')
const human = { kind: 'human' }
const ticket = (birth, { inputId, admitted }) => ({ birth, inputId, admitted })
const changed = { code: 'QUEUE_CHANGED' }

async function fixture() {
  const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-withdraw-'))
  const workspace = path.join(root.path, 'project')
  const home = path.join(root.path, 'state')
  const config = path.join(root.path, 'config')
  await mkdir(workspace)
  await mkdir(config)
  const holds = [], notices = []
  const peer = await startLocalModels({
    async handleTool() {
      const gate = Promise.withResolvers()
      holds.push(gate)
      await gate.promise
      return { text: 'Finished normally.' }
    },
  })
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  let host
  onTestFinished(async () => {
    for (const gate of holds) gate.resolve()
    await host?.close()
    await peer.close()
    vi.unstubAllEnvs()
    await root.remove()
  })
  host = await createDesktopHost({
    workspace, home,
    openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
  }, notice => notices.push(notice))
  const request = (sessionId, kind, params = {}) => host.request(kind, { sessionId, ...params })
  const wait = condition => vi.waitFor(condition, { timeout: 12000, interval: 20 })
  const committed = type => notices.filter(row => row.record?.fact.type === type).map(row => row.record.fact)
  return { host, request, holds, committed, wait, peer, workspace, home }
}

it('withdraws one human turn, never stops a newly started one or clears its current approval', async () => {
  expect(desktopRequestKinds).toContain('cancelQueued')
  expect(homeRequestKinds).not.toContain('cancelQueued')
  const f = await fixture()
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params) => f.request(sessionId, kind, params)
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access',
  })
  const submit = (inputId, text = inputId) =>
    rpc('submit', { inputId, text, mode: 'workspace', approval: 'full-access' })
  await submit('first')
  await f.wait(() => expect(f.holds).toHaveLength(1))
  const next = ticket(opened.birth, await submit('next'))
  const text = '  Original draft\nwith line breaks.  '
  const middle = ticket(opened.birth, await submit('middle', text))
  const last = ticket(opened.birth, await submit('last'))
  await expect(rpc('cancelQueued', { ...middle, admitted: last.admitted })).rejects.toMatchObject(changed)
  await expect(rpc('cancelQueued', { ...middle, admitted: undefined })).rejects.toMatchObject({ code: 'INVALID_QUEUE_RECEIPT' })
  await expect(rpc('cancelQueued', { ...middle, birth: '0'.repeat(64) })).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  const recover = () => rpc('cancelQueued', { ...middle, textOnly: true })
  const [winner, repeated] = await Promise.allSettled([recover(), recover()])
  expect(winner).toMatchObject({ status: 'fulfilled', value: { inputId: 'middle', admitted: middle.admitted, text, status: 'cancelled' } })
  expect(repeated).toMatchObject({ status: 'rejected', reason: changed })
  expect((await rpc('open')).pending.map(input => input.inputId)).toEqual(['first', 'next', 'last'])
  f.holds[0].resolve()
  await f.wait(() => expect(f.holds).toHaveLength(2))
  await expect(rpc('cancelQueued', { ...next, textOnly: true })).rejects.toMatchObject(changed)
  expect((await rpc('open')).live).toMatchObject({ inputId: 'next', approval: 'full-access' })
  expect(await rpc('cancelQueued', last)).toEqual({ inputId: 'last', admitted: last.admitted, status: 'cancelled' })
  f.holds[1].resolve()
  await f.wait(() => expect(f.committed('turn/end')).toHaveLength(2))
  await expect(rpc('cancelQueued', next)).rejects.toMatchObject(changed)
  expect(f.committed('turn/stopped')).toEqual([])
  expect(f.committed('input/cancelled').map(fact => fact.inputId)).toEqual(['middle', 'last'])
  expect(f.committed('turn/start').map(fact => fact.inputId)).toEqual(['first', 'next'])
  expect(f.peer.calls).toHaveLength(2)
}, 30000)

it('checks dormant receipts against the selected birth and never turns attachments or host messages into draft text', async () => {
  const f = await fixture()
  const ws = await localWorkspace(f.workspace, { home: f.home })
  onTestFinished(() => ws.close())
  const image = { sha256: 'a'.repeat(64), name: 'test.png', mediaType: 'image/png', width: 1, height: 1, bytes: 10 }
  const ref = { id: 'ref', kind: 'file', name: 'src/example.js', content: 'export const a = 1' }
  const rows = [
    { inputId: 'first', origin: human },
    { inputId: 'quoted', origin: human, references: [ref] },
    { inputId: 'image', origin: human, images: [image] },
    { inputId: 'video:recording', origin: human },
    { inputId: 'legacy' },
    { inputId: 'teammate:~tm-c-' + '1'.repeat(24), origin: { kind: 'host', purpose: 'teammate' } },
    { inputId: 'last', origin: human },
  ]
  for (const id of ['a', 'b']) await withResource(await ws.location(id).writer(false), async log => {
    for (const row of rows) await log.append({ ops: [
      { kind: 'meta', patch: { neoTextFact: { type: 'input/admitted', text: 'Text ' + row.inputId, ...row } } },
    ] })
  })
  const a = await f.request('a', 'open')
  expect(a.dormantQueue).toBe(true)
  expect(a.pending[1].referenceNames).toEqual([ref.name])
  expect(a.pending[0]).not.toHaveProperty('canRecoverText')
  for (const item of a.pending.slice(1, -1)) expect(item.canRecoverText).toBe(false)
  const original = ticket(a.birth, a.pending[0])
  const b = await f.request('b', 'open')
  expect(b.birth).not.toBe(a.birth)
  await expect(f.request('a', 'cancelQueued', original)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  await expect(f.request('b', 'cancelQueued', original)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  await f.request('a', 'open')
  for (const item of a.pending.slice(1, -1)) {
    await expect(f.request('a', 'cancelQueued', { ...ticket(a.birth, item), textOnly: true }))
      .rejects.toMatchObject({ code: 'QUEUE_TEXT_UNAVAILABLE' })
  }
  expect((await f.request('a', 'open')).pending).toEqual(a.pending)
  expect(await f.request('a', 'cancelQueued', { ...original, textOnly: true }))
    .toEqual({ inputId: 'first', admitted: 1, status: 'cancelled', text: 'Text first' })
  await expect(f.request('a', 'cancelQueued', original)).rejects.toMatchObject(changed)
  for (const item of [a.pending[1], a.pending.at(-2)]) {
    expect(await f.request('a', 'cancelQueued', ticket(a.birth, item)))
      .toEqual({ inputId: item.inputId, admitted: item.admitted, status: 'cancelled' })
  }
  const after = await f.request('a', 'open')
  expect(after.dormantQueue).toBe(true)
  expect(after.pending.map(item => item.inputId)).toEqual(['image', 'video:recording', 'legacy', 'last'])
  expect(after.events.filter(e => e.fact.type === 'input/cancelled')).toHaveLength(3)
  expect(after.events.find(e => e.fact.type === 'input/cancelled' && e.fact.inputId.startsWith('teammate:')))
    .toMatchObject({ teammateReportText: 'Text ' + a.pending.at(-2).inputId, teammateReportOnly: true })
  expect((await f.request('b', 'open')).pending).toEqual(b.pending)
  expect(f.peer.calls).toEqual([])
}, 30000)

it('a stale queue action cannot pause or terminate a running Goal round', async () => {
  const f = await fixture()
  const rpc = (kind, params) => f.request('main', kind, params)
  await rpc('open')
  await rpc('goal-v3/control', {
    birth: null, expectedSeq: 0,
    start: { selection: { profile: null, model: 'fixture' }, mode: 'workspace', approval: 'ask-changes' },
    command: { type: 'create', commandId: 'start', expected: null, objective: 'Review this receipt.', maxGoalRounds: 1 },
  })
  await f.wait(() => expect(f.holds).toHaveLength(1))
  const opened = await rpc('open')
  const running = opened.pending.find(input => input.status === 'started')
  expect(running.origin?.kind).toBe('goal')
  const current = await rpc('goal-v3/read')
  await expect(rpc('cancelQueued', ticket(opened.birth, running))).rejects.toMatchObject(changed)
  expect((await rpc('goal-v3/read')).goal).toEqual(current.goal)
  expect((await rpc('open')).live.inputId).toBe(running.inputId)
  f.holds[0].resolve()
  await f.wait(() => expect(f.committed('turn/end')).toHaveLength(1))
  expect(f.committed('turn/stopped')).toEqual([])
  expect(f.committed('input/cancelled')).toEqual([])
}, 30000)
