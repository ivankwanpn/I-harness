import { EventEmitter, on } from 'node:events'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'
import { openLocalRunner } from '../src/local-command.mjs'

const runtime = Object.freeze({
  load() {
    throw new Error('The legacy runtime must not be called')
  },
})
const sessionId = 'main'
const inputId = 'inspect'
const read = (id) => ({ tool: 'read_file', id, args: { path: id + '.txt' } })
const records = (view, type) => view.events.filter((r) => r.fact.type === type)

async function startTurn(approval, native = false) {
  const root = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-live-approval-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await root.remove()
  })
  const workspace = path.join(root.path, 'workspace')
  const settings = path.join(root.path, 'settings')
  await mkdir(workspace)
  await mkdir(settings)
  await writeFile(path.join(workspace, 'first.txt'), 'first page')
  await writeFile(path.join(workspace, 'second.txt'), 'second page')

  // Keep cards and model requests in one ordered queue. An unexpected automatic
  // read or an extra prompt then fails at the very next step without polling.
  const bus = new EventEmitter()
  const began = performance.now()
  const trace = []
  const note = (name) => trace.push(name + '@' + Math.round(performance.now() - began) + 'ms')
  const steps = on(bus, 'step', { signal: AbortSignal.timeout(20000) })
  async function next(type) {
    const { value } = await steps.next().catch((cause) => {
      throw new Error('Waiting for ' + type + ' after ' + trace.join(' → '), { cause })
    })
    const [event] = value
    expect(event.type, event.code).toBe(type)
    note(event.type)
    return event
  }
  let releaseModel
  const peer = await startLocalModels({
    handleTool({ offered, result }) {
      const { promise, resolve } = Promise.withResolvers()
      releaseModel = resolve
      bus.emit('step', { type: 'model', offered, result, reply: resolve })
      return promise
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const config = {
    runtime,
    workspace,
    home: path.join(root.path, 'state'),
    ...(native && {
      async openLocalRunner(options) {
        const runner = await openLocalRunner(options)
        if (!runner) return
        return {
          ...runner,
          async run(...args) {
            note('native command started')
            try {
              return await runner.run(...args)
            } finally {
              note('native command returned')
            }
          },
        }
      },
    }),
  }
  async function openWindow(emit = () => {}) {
    const host = await createDesktopHost(config, emit)
    onTestFinished(() => host.close())
    return host
  }
  const host = await openWindow((e) => {
    if (e.type === 'fault' || (e.type === 'approval/pending' && e.item)) bus.emit('step', e)
    if (e.type !== 'committed') return
    const { fact } = e.record
    note(fact.type + (fact.errorCode ? '/' + fact.errorCode : ''))
    if (['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type))
      bus.emit('step', fact)
  })
  onTestFinished(async () => {
    releaseModel?.({ text: 'Stopped.' })
    await steps.return()
  })
  const request = (kind, params) => host.request(kind, { sessionId, ...params })
  const submission = { sessionId, inputId, approval, mode: 'read', text: 'Inspect the test files.' }
  const empty = await request('open')
  if (approval === 'full-access') {
    expect(empty.fullAccessEligible).toBe(true)
    const params = {
      sessionId,
      selectionVersion: empty.selectionVersion,
      policy: approval,
      birth: empty.birth,
    }
    await expect(request('submit', submission)).rejects.toMatchObject({ code: 'FULL_ACCESS_UNAVAILABLE' })
    await expect(request('approval/reset', params)).rejects.toMatchObject({ code: 'FULL_ACCESS_UNAVAILABLE' })
    const selection = await request('approval/native-full', params)
    expect(selection).toMatchObject({ policy: approval, birth: expect.any(String) })
  }
  await request('submit', submission)
  const first = await next('model')
  expect(first.offered).toContain('read_file')
  const initial = await request('open')
  const start = records(initial, 'turn/start')[0].revision
  const admitted = structuredClone(records(initial, 'input/admitted'))
  expect(admitted).toMatchObject([{ fact: { inputId, text: submission.text } }])
  expect(admitted[0].fact.approval ?? 'scoped').toBe(approval)
  expect(initial.live).toMatchObject({ inputId, start, approval, approvalRevision: start })
  const target = { sessionId, birth: initial.birth, inputId, start, expectedRevision: start }
  async function change(policy) {
    const state = await request('approval/change', { ...target, policy })
    expect(state).toEqual({ inputId, start, policy, revision: expect.any(Number) })
    expect(state.revision).toBeGreaterThan(start)
    return state
  }
  async function finish() {
    const { result, reply } = await next('model')
    reply({ text: 'Finished.' })
    await next('turn/end')
    return result
  }
  return {
    host,
    first,
    initial,
    peer,
    openWindow,
    request,
    submission,
    admitted,
    target,
    change,
    issueRead: () => first.reply(read('first')),
    card: async () => (await next('approval/pending')).item,
    decide: (token, decision) => request('approval/decide', { token, decision }),
    next,
    finish,
  }
}

it.skipIf(!runtime)(
  'reissues a pending read with new host consent, runs once and retires the grant live',
  async () => {
    const f = await startTurn('ask-all', true)
    expect(f.first.offered).not.toContain('run_local_command')
    f.issueRead()
    const old = await f.card()
    const inactive = { code: 'FULL_ACCESS_UNAVAILABLE' }
    const selection = { ...f.target, selectionVersion: f.initial.selectionVersion, policy: 'full-access' }
    await expect(f.request('approval/change', selection)).rejects.toMatchObject(inactive)
    await expect(
      f.request('approval/native-full', { ...selection, selectionVersion: selection.selectionVersion + 1 }),
    ).rejects.toMatchObject(inactive)
    const live = await f.request('approval/native-full', selection)
    expect(live.policy).toBe('full-access')
    await expect(f.decide(old.token, 'allow')).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
    const after = await f.next('model')
    expect(after.offered).toContain('run_local_command')
    expect(JSON.parse(after.result.content)).toMatchObject({ content: 'first page' })
    // Exercise a real shell and both native pipes without implicitly loading a
    // cmdlet module. The separate Windows startup check also runs Write-Output.
    const command =
      process.platform === 'win32' ? '[Console]::WriteLine("desktop-fixture")' : 'echo desktop-fixture'
    after.reply({ tool: 'run_local_command', id: 'local', args: { command } })
    const shell = await f.next('model')
    expect(JSON.parse(shell.result.content)).toMatchObject({
      exitCode: 0,
      stdout: expect.stringMatching(/desktop-fixture/),
    })
    const switched = await f.request('approval/change', {
      ...f.target,
      policy: 'ask-all',
      expectedRevision: live.revision,
    })
    expect(switched.revision).toBeGreaterThan(live.revision)
    shell.reply(read('second'))
    const item = await f.card()
    expect(item.tool).toBe('read_file')
    await f.decide(item.token, 'allow')
    const last = await f.next('model')
    expect(last.offered).not.toContain('run_local_command')
    last.reply({ text: 'done' })
    await f.next('turn/end')
    const saved = await f.request('open')
    expect(saved.fullAccessActive).toBe(false)
    expect(records(saved, 'tool/result').map((e) => e.fact.callId)).toEqual(['first', 'local', 'second'])
    expect(records(saved, 'tool/approval').map((e) => e.approvalOrigin)).toEqual(['host', 'host', undefined])
    expect(records(saved, 'input/admitted')).toEqual(f.admitted)
  },
  30000,
)

it.skipIf(!runtime)(
  'revokes a local tool in the response to an already issued model request',
  async () => {
    const f = await startTurn('full-access', true)
    expect(f.first.offered).toContain('run_local_command')
    await f.change('ask-all')
    f.first.reply({ tool: 'run_local_command', id: 'late', args: { command: 'echo test' } })
    const next = await f.next('model')
    expect(next.offered).not.toContain('run_local_command')
    next.reply({ text: 'done' })
    await f.next('turn/end')
    const saved = await f.request('open')
    expect(records(saved, 'tool/result')[0].fact.errorCode).toBe('TOOL_UNAVAILABLE')
    expect(saved.approval).toBeNull()
  },
  30000,
)

it.skipIf(!runtime)(
  'checks the policy again at claim and never carries a native grant to a second window',
  async () => {
    const f = await startTurn('full-access', true)
    const second = { ...f.submission, inputId: 'queued' }
    expect((await f.request('submit', second)).status).toBe('queued')
    const inactive = { code: 'FULL_ACCESS_UNAVAILABLE' }
    const other = await f.openWindow()
    expect((await other.request('open', { sessionId })).fullAccessActive).toBe(false)
    await expect(other.request('submit', { ...f.submission, inputId: 'foreign' })).rejects.toMatchObject(
      inactive,
    )
    await f.change('ask-all')
    f.first.reply({ text: 'next' })
    await f.next('turn/end')
    const next = await f.next('model')
    expect(next.offered).not.toContain('run_local_command')
    next.reply(read('second'))
    const card = await f.card()
    expect(card.source.policy).toBe('ask-all')
    await f.decide(card.token, 'allow')
    await f.finish()
    const end = await f.request('open')
    expect(records(end, 'input/admitted').at(-1).fact.approval).toBe('full-access')
    expect(records(end, 'turn/approval-policy').at(-1).fact).toMatchObject({
      inputId: 'queued',
      policy: 'ask-all',
    })
    expect(records(end, 'tool/result')).toHaveLength(1)
  },
  30000,
)

it.skipIf(!runtime)(
  'keeps a confirmed choice for this window only while navigating and idle',
  async () => {
    const f = await startTurn('full-access', true)
    f.issueRead()
    expect(JSON.parse((await f.finish()).content).content).toBe('first page')
    expect((await f.request('open', { sessionId: 'another' })).fullAccessActive).toBe(false)
    const own = await f.request('open')
    expect(own.fullAccessActive).toBe(true)
    await f.host.close()
    const cold = await f.openWindow()
    const reopened = await cold.request('open', { sessionId })
    expect(reopened.fullAccessActive).toBe(false)
    expect(records(reopened, 'tool/approval')[0].approvalOrigin).toBe('host')
    await expect(cold.request('submit', { ...f.submission, inputId: 'cold' })).rejects.toMatchObject({
      code: 'FULL_ACCESS_UNAVAILABLE',
    })
  },
  30000,
)

it.skipIf(!runtime)(
  'gates an unsent read in a read-only turn and reopens the original admission without resending',
  async () => {
    const f = await startTurn('scoped')
    const { start, birth } = f.target
    const { revision } = await f.change('ask-all')
    await f.request('open', { sessionId: 'elsewhere' })
    const active = await f.request('open')
    expect(active.live).toMatchObject({ inputId, start, approval: 'ask-all', approvalRevision: revision })
    expect(records(active, 'turn/approval-policy')).toEqual([
      {
        revision,
        historyAnchor: expect.stringMatching(new RegExp('^' + revision + '[.][a-f0-9]{64}$')),
        fact: { type: 'turn/approval-policy', inputId, start, previousRevision: start, policy: 'ask-all' },
      },
    ])
    expect(records(active, 'input/admitted')).toEqual(f.admitted)
    expect(f.peer.calls).toHaveLength(1)

    f.issueRead()
    const item = await f.card()
    expect(item).toMatchObject({
      inputId,
      start,
      callId: 'first',
      tool: 'read_file',
      effect: 'read',
      source: { birth, policy: 'ask-all' },
    })
    expect(records(await f.request('open'), 'tool/result')).toEqual([])
    await f.decide(item.token, 'allow')
    const result = await f.finish()
    expect(result.id).toBe('first')
    expect(JSON.parse(result.content)).toMatchObject({ path: 'first.txt', content: 'first page' })

    await f.host.close()
    const cold = await f.openWindow()
    const saved = await cold.request('open', { sessionId })
    expect(saved).toMatchObject({ birth, live: null, approval: null, pending: [], completedCount: 1 })
    expect(records(saved, 'input/admitted')).toEqual(f.admitted)
    expect(records(saved, 'turn/approval-policy')).toEqual(records(active, 'turn/approval-policy'))
    expect(records(saved, 'tool/approval')).toMatchObject([
      { fact: { callId: 'first', decision: 'allow', policy: 'ask-all', source: 'responder' } },
    ])
    await expect(cold.request('submit', f.submission)).resolves.toMatchObject({ status: 'completed', start })
    await expect(cold.request('submit', { ...f.submission, approval: 'ask-all' })).rejects.toMatchObject({
      code: 'INPUT_ID_CONFLICT',
    })
    expect(f.peer.calls).toHaveLength(2)
  },
  30000,
)

it.skipIf(!runtime).each(['ask-changes', 'scoped'])(
  'replaces a pending ask-all card under %s and automatically allows only the following read',
  async (policy) => {
    const f = await startTurn('ask-all')
    f.issueRead()
    const old = await f.card()
    const { start } = f.target
    expect(old).toMatchObject({ inputId, start, callId: 'first', token: expect.any(String) })
    expect((await f.request('open')).approval.token).toBe(old.token)
    const { revision } = await f.change(policy)
    const fresh = await f.card()
    expect(fresh.token).not.toBe(old.token)
    expect(fresh).toMatchObject({
      inputId,
      start,
      request: old.request,
      callId: 'first',
      tool: 'read_file',
      argumentsJson: old.argumentsJson,
      source: { policy },
    })
    await expect(f.decide(old.token, 'allow')).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
    const waiting = await f.request('open')
    expect(waiting.approval.token).toBe(fresh.token)
    expect(waiting.live).toMatchObject({ inputId, start, approval: policy, approvalRevision: revision })
    expect(records(waiting, 'turn/approval-policy')).toMatchObject([
      {
        revision,
        fact: {
          policy,
          previousRevision: start,
          call: { request: old.request, callId: 'first', phase: 'pending' },
        },
      },
    ])
    expect(records(waiting, 'tool/approval')).toEqual([])
    expect(records(waiting, 'tool/result')).toEqual([])
    expect(f.peer.calls).toHaveLength(1)

    const receipt = await f.decide(fresh.token, 'allow')
    const followup = await f.next('model')
    expect(followup.result.id).toBe('first')
    expect(JSON.parse(followup.result.content)).toMatchObject({ path: 'first.txt', content: 'first page' })
    expect((await f.request('open')).live).toMatchObject({ approval: policy, approvalRevision: revision })
    followup.reply(read('second'))
    const second = await f.finish()
    expect(second.id).toBe('second')
    expect(JSON.parse(second.content)).toMatchObject({ path: 'second.txt', content: 'second page' })
    const saved = await f.request('open')
    expect(records(saved, 'tool/approval')).toMatchObject([
      {
        revision: receipt.revision,
        fact: { callId: 'first', policy, decision: 'allow', source: 'responder' },
      },
      { fact: { callId: 'second', policy, decision: 'allow', source: 'policy' } },
    ])
    expect(records(saved, 'input/admitted')).toMatchObject([{ fact: { inputId, approval: 'ask-all' } }])
    expect(records(saved, 'input/admitted')).toEqual(f.admitted)
    expect(f.peer.calls).toHaveLength(3)
  },
  30000,
)

it.skipIf(!runtime)(
  'protects a live card from another window, a different birth, a stale revision and ungranted full access',
  async () => {
    const f = await startTurn('scoped')
    const changed = await f.change('ask-all')
    f.issueRead()
    const item = await f.card()
    const change = { ...f.target, expectedRevision: changed.revision, policy: 'scoped' }
    const other = await f.openWindow()
    const observed = await other.request('open', { sessionId })
    expect(observed.birth).toBe(change.birth)
    expect(observed.unconfirmed).toMatchObject({ inputId, start: change.start })
    expect(records(observed, 'turn/approval-policy')).toMatchObject([
      { revision: changed.revision, fact: { inputId, policy: 'ask-all' } },
    ])
    const closed = { code: 'APPROVAL_TARGET_CLOSED' }
    await expect(other.request('approval/change', change)).rejects.toMatchObject(closed)
    const wrongBirth = change.birth.replace(/^./, (c) => (c === '0' ? '1' : '0'))
    const update = (overrides) => f.request('approval/change', { ...change, ...overrides })
    await expect(update({ birth: wrongBirth })).rejects.toMatchObject(closed)
    await expect(update({ inputId: 'other' })).rejects.toMatchObject(closed)
    await expect(update({ start: change.start + 1 })).rejects.toMatchObject(closed)
    await expect(update({ expectedRevision: change.start })).rejects.toMatchObject({
      code: 'APPROVAL_REVISION_CONFLICT',
    })
    await expect(update({ policy: 'full-access' })).rejects.toMatchObject({ code: 'FULL_ACCESS_UNAVAILABLE' })
    await expect(update({ policy: 'ask-all' })).resolves.toEqual(changed)
    const intact = await f.request('open')
    expect(intact.headRevision).toBe(observed.headRevision)
    expect(intact.live).toMatchObject({ approval: 'ask-all', approvalRevision: changed.revision })
    expect(intact.approval.token).toBe(item.token)

    const latest = await update()
    expect(latest.revision).toBeGreaterThan(changed.revision)
    const replacement = await f.card()
    await expect(f.decide(item.token, 'allow')).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
    await f.decide(replacement.token, 'deny')
    expect((await f.finish()).content).not.toContain('first page')
    const saved = await f.request('open')
    expect(records(saved, 'turn/approval-policy')).toMatchObject([
      { revision: changed.revision, fact: { policy: 'ask-all', previousRevision: change.start } },
      { revision: latest.revision, fact: { policy: 'scoped', previousRevision: changed.revision } },
    ])
    expect(records(saved, 'tool/approval')).toMatchObject([
      { fact: { callId: 'first', decision: 'deny', policy: 'scoped', source: 'responder' } },
    ])
    expect(records(saved, 'tool/result')).toMatchObject([
      { fact: { callId: 'first', errorCode: 'TOOL_APPROVAL_DENIED' } },
    ])
    await expect(update({ expectedRevision: latest.revision, policy: 'ask-all' })).rejects.toMatchObject(
      closed,
    )
  },
  30000,
)

it.skipIf(!runtime)(
  'reports the last mode recorded in the session so a restart can restore it',
  async () => {
    const f = await startTurn('ask-changes')
    await f.change('ask-all')
    f.first.reply({ text: 'Done.' })
    await f.next('turn/end')
    expect((await f.request('open')).lastApproval).toEqual({
      policy: 'ask-all',
      at: expect.any(String),
    })
    await f.host.close()
    const cold = await f.openWindow()
    const reopened = await cold.request('open', { sessionId })
    expect(reopened.fullAccessActive).toBe(false)
    expect(reopened.lastApproval).toEqual({ policy: 'ask-all', at: expect.any(String) })
  },
  30000,
)

it.skipIf(!runtime)(
  'reports a full-access session as the last recorded mode without a native grant',
  async () => {
    const f = await startTurn('full-access', true)
    f.first.reply({ text: 'Done.' })
    await f.next('turn/end')
    await f.host.close()
    const cold = await f.openWindow()
    const reopened = await cold.request('open', { sessionId })
    expect(reopened.fullAccessActive).toBe(false)
    expect(reopened.lastApproval).toMatchObject({ policy: 'full-access' })
  },
  30000,
)

it.skipIf(!runtime)(
  'restores a scoped admission after an earlier full-access turn without granting full access on cold open',
  async () => {
    const f = await startTurn('full-access', true)
    f.first.reply({ text: 'Finished with full access.' })
    await f.next('turn/end')
    const scoped = {
      ...f.submission,
      inputId: 'scoped-next',
      text: 'Inspect without full access.',
      approval: 'scoped',
    }
    await f.request('submit', scoped)
    const next = await f.next('model')
    expect(next.offered).not.toContain('run_local_command')
    next.reply({ text: 'Finished in scoped mode.' })
    await f.next('turn/end')
    const saved = await f.request('open')
    expect(saved.lastApproval).toEqual({ policy: 'scoped', at: expect.any(String) })
    expect(records(saved, 'input/admitted')).toMatchObject([
      { fact: { inputId, approval: 'full-access' } },
      { fact: { inputId: 'scoped-next' } },
    ])
    expect(records(saved, 'input/admitted').at(-1).fact).not.toHaveProperty('approval')
    await f.host.close()
    const cold = await f.openWindow()
    const reopened = await cold.request('open', { sessionId })
    expect(reopened.fullAccessActive).toBe(false)
    expect(reopened.lastApproval).toEqual({ policy: 'scoped', at: expect.any(String) })
    await expect(
      cold.request('submit', { ...f.submission, inputId: 'cold-full-access' }),
    ).rejects.toMatchObject({ code: 'FULL_ACCESS_UNAVAILABLE' })
  },
  30000,
)

it.skipIf(!runtime)(
  'requires a configured reviewer before remembering the delegate mode while idle',
  async () => {
    const f = await startTurn('scoped')
    f.first.reply({ text: 'Done.' })
    await f.next('turn/end')
    const view = await f.request('open')
    await expect(
      f.request('approval/reset', { birth: view.birth, policy: 'delegate' }),
    ).rejects.toMatchObject({ code: 'REVIEWER_NOT_CONFIGURED' })
  },
  30000,
)
