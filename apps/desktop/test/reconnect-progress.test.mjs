import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { automationRunner, localWorkspace, withResource } from '@ih-neo/local-session'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'
import { commandActivity, runningCommand } from '../src/command-activity.mjs'
import { applyNotice, initialView, timelineRows } from '../src/view.mjs'
import { windowApprovals } from '../src/window-approvals.mjs'

vi.mock('@ih-neo/local-session', async load => {
  const m=await load()
  return { ...m, automationRunner: vi.fn(m.automationRunner) }
})

vi.mock('../src/window-approvals.mjs', async (original) => {
  const module = await original()
  return { ...module, windowApprovals: vi.fn(module.windowApprovals) }
})

const integration = it.skipIf(!process.env.IH_AUDIT_GATEWAY)
const owner = ({ sessionId, birth, selectionVersion }) => ({ sessionId, birth, selectionVersion })
const answers = (records) => timelineRows(records)
  .filter((row) => row.kind === 'message' && row.role === 'assistant')
  .map((row) => row.text)
const recovered = { id: 'a'.repeat(32), status: 'running', recovered: true }
const retained = { id: 'b'.repeat(32), status: 'unconfirmed', recovered: true }
const live = { id: 'c'.repeat(32), status: 'running' }

async function fixture() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-reconnect-'))
  onTestFinished(() => root.remove())
  const workspace = join(root.path, 'project')
  await mkdir(workspace)
  const replies = [Promise.withResolvers(), Promise.withResolvers()]
  const received = []
  const peer = await startLocalModels({
    handleTool({ body }) {
      received.push(body.messages.findLast((m) => m.role === 'user').content)
      return replies[received.length - 1].promise
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const notices = []
  const host = await createDesktopHost({
    workspace, home: join(root.path, 'state'), runtime: process.env.IH_AUDIT_GATEWAY,
  }, (notice) => notices.push(notice))
  onTestFinished(async () => {
    for (const reply of replies) reply.resolve({ text: 'done' })
    await host.close()
    vi.unstubAllEnvs()
  })
  // Delay just the process inspection. The session, host capture and notification
  // sequence are real, including the host callback used by local command changes.
  const policy = windowApprovals.mock.results.at(-1).value
  const notify = windowApprovals.mock.lastCall[0].onLocalCommands
  const holdActivity = () => {
    const entered = Promise.withResolvers()
    const done = Promise.withResolvers()
    vi.spyOn(policy, 'localActivity').mockImplementationOnce((sessionId, birth) => {
      entered.resolve({ sessionId, birth })
      return done.promise
    })
    onTestFinished(() => done.resolve([]))
    return { entered: entered.promise, release: done.resolve }
  }
  const open = (sessionId) => host.request('open', { sessionId })
  const create = async () => open((await host.request('create', { mode: 'workspace' })).sessionId)
  return { host, open, create, holdActivity, notify, received, replies, notices, workspace, home:join(root.path,'state') }
}

integration('joins a committed answer, its successor and recovered jobs while opening a view', async () => {
  const { host, open, create, holdActivity, notify, received, replies, notices } = await fixture()
  const { sessionId, birth } = await create()
  await host.request('submit', { sessionId, inputId: 'first', text: 'one', mode: 'workspace' })
  await vi.waitFor(() => expect(received).toEqual(['one']), { timeout: 5000 })
  const queued = await host.request('submit', { sessionId, inputId: 'next', text: 'two', mode: 'workspace' })
  expect(queued.status).toBe('queued')
  const held = holdActivity()
  const opening = open(sessionId)
  expect(await held.entered).toEqual({ sessionId, birth })

  replies[0].resolve({ text: 'first answer' })
  await vi.waitFor(() => expect(received).toEqual(['one', 'two']), { timeout: 5000 })
  const changed = { ...recovered, status: 'completed', exitCode: 0 }
  notify(sessionId, birth, [live, changed])
  // A recovery detail is a one-off notice. A subsequent background update
  // contains only the currently owned commands and must not undo that detail.
  const stopping = { ...live, status: 'stopping' }
  notify(sessionId, birth, [stopping])
  notify(sessionId, '0'.repeat(64), [{ ...live, status: 'cancelled' }])
  held.release([recovered, retained, { id: 'd'.repeat(32), status: 'running' }])
  const snapshot = await opening
  const second = notices.find((n) => n.record?.fact.type === 'turn/start' && n.record.fact.inputId === 'next')
  expect(snapshot).toMatchObject({
    inputCount: 2, completedCount: 1, headRevision: second.record.revision,
    pending: [{ inputId: 'next', admitted: queued.admitted, start: second.record.revision, status: 'started' }],
    live: { inputId: 'next', start: second.record.revision }, unconfirmed: null,
  })
  expect(snapshot.events.filter(({ fact }) => fact.type === 'turn/end')).toHaveLength(1)
  expect(answers(snapshot.events)).toEqual(['first answer'])
  expect(snapshot.localCommands).toEqual([stopping, changed, retained])
  // The renderer also receives the buffered notices. Applying them cannot repeat the answer.
  let view = notices.reduce(applyNotice, initialView(snapshot))
  expect(answers(view.records)).toEqual(['first answer'])
  expect(view.gap).not.toBe(true)
  notify(sessionId, birth, [{ ...live, status: 'failed', exitCode: 1 }])
  expect(notices.at(-1).type).toBe('local-commands/changed')
  view = applyNotice(view, notices.at(-1))
  expect(view.localCommands).toEqual([{ ...live, status: 'failed', exitCode: 1 }, changed, retained])
  notify(sessionId, birth, [])
  view = applyNotice(view, notices.at(-1))
  expect(view.localCommands).toEqual([changed, retained])
  // A late poll sees A still running and a new result for B. Its notice updates
  // the command counter without downgrading the terminal receipt already seen.
  const poll = holdActivity()
  const listing = host.request('local-command/list', owner(snapshot))
  await poll.entered
  const failed = { ...retained, status: 'failed', exitCode: 2 }
  poll.release([recovered, failed])
  expect(await listing).toEqual([recovered, failed])
  expect(notices.at(-1)).toMatchObject({
    type: 'local-commands/changed', sessionId, birth, commands: [recovered, failed],
  })
  view = applyNotice(view, notices.at(-1))
  expect(view.localCommands).toEqual([changed, failed])
  expect(commandActivity(view).filter(runningCommand)).toHaveLength(0)
  replies[1].resolve({ text: 'next answer' })
  await vi.waitFor(() => expect(notices.some((n) => n.record?.fact.answer === 'next answer')).toBe(true), {
    timeout: 5000,
  })
  view = notices.reduce(applyNotice, view)
  expect(view).toMatchObject({ pending: [], live: null, completedCount: 2 })
  expect(answers(view.records)).toEqual(['first answer', 'next answer'])
  expect(view.gap).not.toBe(true)
  const saved = await open(sessionId)
  expect(saved.headRevision).toEqual(view.headRevision)
  expect(answers(saved.events)).toEqual(answers(view.records))
  expect(received).toEqual(['one', 'two'])
  console.log('R6 reconnect', {
    openedAt: snapshot.headRevision, pending: snapshot.pending.map((i) => i.inputId),
    responsesAtOpen: answers(snapshot.events), confirmed: answers(saved.events),
    commands: view.localCommands.map((row) => [row.status, row.exitCode]),
  })
}, 20000)

integration('rejects old opens and command lookups which finish after a different selection', async () => {
  const { host, open, create, holdActivity, notify, notices, received } = await fixture()
  const a = await create()
  const b = await create()
  const list = (view) => host.request('local-command/list', owner(view))
  const holdOpen = holdActivity()
  const stale = open(a.sessionId)
  expect(await holdOpen.entered).toEqual({ sessionId: a.sessionId, birth: a.birth })
  await expect(list(b)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  const selected = await open(b.sessionId)
  const before = notices.length
  notify(a.sessionId, a.birth, [recovered])
  holdOpen.release([retained])
  await expect(stale).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  expect(notices.slice(before).filter((n) => n.type === 'local-commands/changed')).toEqual([])
  await expect(list(selected)).resolves.toEqual([])
  await expect(list({ ...selected, birth: a.birth })).rejects.toMatchObject({ code: 'VIEW_REPLACED' })

  const holdList = holdActivity()
  const delayed = list(selected)
  expect(await holdList.entered).toEqual({ sessionId: b.sessionId, birth: b.birth })
  const current = await open(a.sessionId)
  const afterSelection = notices.length
  holdList.release([live])
  await expect(delayed).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  expect(notices.slice(afterSelection).filter((n) => n.type === 'local-commands/changed')).toEqual([])
  await expect(list(a)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  await expect(host.request('local-command/details', { ...owner(a), id: recovered.id }))
    .rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  await expect(list(current)).resolves.toEqual([])
  expect(current.localCommands).toEqual([])
  expect(received).toEqual([])
}, 15000)

integration('isolates a host delivery from a cold queue and restores the resume button after viewing an active question', async () => {
  const f = await fixture()
  const {sessionId, birth}=await f.create()
  f.replies[0].resolve({text:'ready'})
  await f.host.request('submit',{sessionId,inputId:'setup',text:'prepare',mode:'workspace'})
  await vi.waitFor(() => expect(f.notices.some(n => n.record?.fact.type === 'turn/end')).toBe(true),{timeout:5000})
  await f.host.close()
  const anchor = await withResource(await localWorkspace(f.workspace,{home:f.home}),async ws =>
    withResource(await ws.location(sessionId,{workspaceEdits:true}).writer(true), async log => {
      const [input] = openTextEventHistory(log).inputs
      const { fingerprint, model, profile } = input.binding
      expect(fingerprint).toBeTruthy()
      const neoTextFact = {type:'input/admitted', inputId:'old', text:'Old user text',
        origin:{kind:'human'}, binding:input.binding}
      await log.append({ops:[{kind:'meta',patch:{neoTextFact}}]})
      return {birth, fingerprint, selection:{profile, model}}
    }))
  const seen = []
  const fresh = await createDesktopHost({workspace:f.workspace,home:f.home,runtime:process.env.IH_AUDIT_GATEWAY},n=>seen.push(n))
  try {
    const open = () => fresh.request('open',{sessionId})
    const snapshot = await open()
    expect(snapshot.pending.map(i=>i.inputId)).toEqual(['old'])
    // Drive just the incoming host callback. No schedule is created.
    const handler = automationRunner.mock.lastCall[1]
    const id = await handler.submit({anchor},{
      scope:{sessionId},input:{kind:'coding-request',text:'Separate work'},operationKey:'fixture-only',
    })
    expect(id).toMatch(/^scheduled-/)
    const dormant=await open()
    expect(dormant.pending.map(i=>[i.inputId,i.status])).toEqual([['old','queued'],[id,'queued']])
    expect(f.received).toEqual(['prepare'])
    await fresh.request('submit',{sessionId,inputId:'now',text:'New question',mode:'workspace',attemptBirth:birth})
    await vi.waitFor(()=>expect(f.received).toEqual(['prepare','New question']),{timeout:5000})
    const during=await open()
    expect(during.live?.inputId).toBe('now')
    expect(during.dormantQueue).toBe(false)
    f.replies[1].resolve({text:'Answer'})
    await vi.waitFor(()=>expect(seen.some(n=>n.record?.fact.type==='turn/end')).toBe(true),{timeout:5000})
    const view=seen.reduce(applyNotice, initialView(during))
    expect(view.dormantQueue).toBe(true)
    expect(view.pending.map(i=>i.inputId)).toEqual(['old',id])
    expect(f.received).toEqual(['prepare','New question'])
    expect(view.live).toBeNull()
  } finally {
    f.replies[1].resolve({text:'done'})
    await fresh.close()
  }
},25000)
