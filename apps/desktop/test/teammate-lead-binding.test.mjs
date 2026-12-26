import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import * as sessions from '@ih-neo/local-session'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const ready = 'Acknowledge the first lead assignment.'
const delegate = 'Delegate a review, then finish your turn.'
const review = 'Review this synthetic assignment.'
const finding = 'Reviewer-only result: the second route owns this report.'
const fresh = 'Confirm the new lead is available.'
const privateB = 'Private instruction for lead B only. Read check.txt if the review has not arrived.'
const route = profile => ({ profile, model: 'lead-' + profile })
const until = assertion => vi.waitFor(assertion, { timeout: 15000 })

// The peers have distinct loopback endpoints as well as distinct model IDs.
// A stale selection must fail the test even if the answer text looks right.
async function fixture(busy = false, firstDelegates = false) {
  const temp = await mkdtempDisposable(path.join(tmpdir(), 'neo-team-binding-'))
  const workspace = path.join(temp.path, 'workspace'), home = path.join(temp.path, 'home')
  const config = path.join(temp.path, 'config')
  await mkdir(workspace)
  await mkdir(config)
  await writeFile(path.join(workspace, 'check.txt'), 'The lead is still working.')
  const child = Promise.withResolvers()
  const lead = Promise.withResolvers()
  let paused = false
  const requests = [], notices = [], errors = []
  const peers = new Map()
  let host
  onTestFinished(async () => {
    child.resolve()
    lead.resolve()
    await host?.close()
    await Promise.all([...peers.values()].map(peer => peer.close()))
    await temp.remove()
  })
  const providers = {}
  for (const profile of ['a', 'b']) {
    const peer = await startLocalModels({
      usage: () => ({ prompt_tokens: 24, completion_tokens: 6 }),
      onError: error => errors.push(error.message),
      async handleTool({ body, result }) {
        const text = body.messages.at(-1).content
        requests.push({ profile, model: body.model, messages: body.messages, text })
        if (text === ready) return { text: 'Ready.' }
        if (text === delegate) return { tool: 'subagent', id: 'dispatch', args: {
          role: 'reviewer', name: 'reviewer', description: 'Review the assignment', prompt: review,
        } }
        if (text === review) {
          await child.promise
          return { text: finding }
        }
        if (text === privateB || result?.id === 'dispatch') {
          if (!busy && text !== privateB) return { text: 'Reviewer dispatched.' }
          paused = true
          await lead.promise
          return { tool: 'read_file', id: 'lead-read', args: { path: 'check.txt' } }
        }
        if (text === fresh) return { text: 'New request acknowledged.' }
        return { text: text.includes(finding) ? 'Report integrated.' : 'Unexpected model request.' }
      },
    })
    peers.set(profile, peer)
    const { model } = route(profile)
    providers[profile] = {
      protocol: 'openai-completions', baseURL: peer.baseUrl, apiKeyEnv: 'NEO_TEST_TEAM_BINDING',
      models: [{ id: model, name: model }],
    }
  }
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('NEO_TEST_TEAM_BINDING', 'synthetic')
  vi.stubEnv('IH_NEO_BASE_URL', peers.get('a').baseUrl)
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', 'fallback')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  await writeFile(path.join(config, 'settings.json'), JSON.stringify({ llm: { providers } }))
  const open = () => createDesktopHost({
    workspace, home, openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
  }, notice => notices.push(notice))
  host = await open()
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const rpc = (kind, args = {}) => host.request(kind, { sessionId, ...args })
  const { birth, selectionVersion } = await rpc('open')
  await rpc('approval/native-full', { birth, selectionVersion, policy: 'full-access' })
  await rpc('teammates/mode', { enabled: true })
  const history = async () => sessions.withResource(await sessions.localWorkspace(workspace, { home }), async ws =>
    sessions.withResource(await ws.location(sessionId).read(), log => openTextEventHistory(log)))
  async function submit(inputId, text, profile, approval = 'full-access') {
    await rpc('submit', { inputId, text, selection: route(profile), mode: 'workspace', approval })
    if (busy && inputId === 'second') return until(() => expect(paused).toBe(true))
    await until(() => expect(notices.some(n => n.record?.fact.type === 'turn/end' &&
      n.record.fact.inputId === inputId)).toBe(true))
  }
  await submit('first', firstDelegates ? delegate : ready, 'a')
  if (!firstDelegates) await submit('second', delegate, 'b')
  await until(() => expect(requests.filter(r => r.text === review)).toHaveLength(1))
  expect(await rpc('teammates/mode/read')).toMatchObject({ enabled: true, busy })
  expect(requests.find(r => r.text === review)).toMatchObject(route(firstDelegates ? 'a' : 'b'))
  if (!firstDelegates) expect(requests.filter(r => r.profile === 'a').map(r => r.text)).toEqual([ready])
  return {
    rpc, history, submit, birth, requests, notices, errors,
    release: () => child.resolve(),
    proceed: () => lead.resolve(),
    async reopen() {
      await host.close()
      host = await open()
      expect((await rpc('open')).birth).toBe(birth)
    },
  }
}

it.each([false, true])('routes reports from A’s Team to the selected named lead B (busy %s)', async busy => {
  const f = await fixture(busy)
  const before = f.requests.length
  f.release()
  await until(() => expect(f.notices.some(n => n.record?.fact.type === 'input/admitted' &&
    n.record.fact.inputId.startsWith('teammate:'))).toBe(true))
  f.proceed()
  await until(() => expect(f.notices.some(n => ['turn/end', 'input/cancelled'].includes(n.record?.fact.type) &&
    n.record.fact.inputId.startsWith('teammate:'))).toBe(true))
  const prior = await f.history()
  expect(prior.inputs).toHaveLength(3)
  const [first, second, report] = prior.inputs
  expect(first.binding).toMatchObject(route('a'))
  expect(second.binding).toMatchObject(route('b'))
  expect(second.binding.fingerprint).not.toBe(first.binding.fingerprint)
  expect(report).toMatchObject({
    origin: { kind: 'host', purpose: 'teammate' }, binding: second.binding,
    status: busy ? 'cancelled' : 'completed',
  })
  expect((busy ? second : report).answer).toBe('Report integrated.')
  expect(JSON.parse(report.text).answer).toBe(finding)
  expect(f.requests.slice(before)).toMatchObject([{ ...route('b'), text: report.text }])
  if (busy) {
    expect(prior.steering).toMatchObject([{
      steerId: report.inputId, inputId: 'second', start: second.start, status: 'applied', text: report.text,
    }])
    expect(f.requests[before].messages.at(-2)).toMatchObject({ role: 'tool', tool_call_id: 'lead-read' })
    expect(f.notices.find(n => n.record?.fact.type === 'input/cancelled')?.record)
      .toMatchObject({ teammateReportParent: 'second', teammateReportText: report.text })
  }
  await f.reopen()
  if (busy) {
    const replay = (await f.rpc('open')).events.find(e => e.fact.type === 'input/cancelled')
    expect(replay).toMatchObject({ teammateReportParent: 'second', teammateReportText: report.text })
  }
  expect((await f.history()).headRevision).toBe(prior.headRevision)
  expect(f.requests).toHaveLength(before + 1)
  await f.submit('fresh', fresh, 'b', 'ask-changes')
  const after = await f.history()
  expect(after.inputs.map(i => i.inputId)).toEqual(['first', 'second', report.inputId, 'fresh'])
  expect(after.inputs[2]).toEqual(report)
  expect(after.steering).toEqual(prior.steering)
  expect(f.requests).toHaveLength(before + 2)
  expect(f.requests.filter(r => r.profile === 'a').map(r => r.text)).toEqual([ready])
  expect(f.requests.filter(r => r.text.includes(finding))).toHaveLength(1)
  expect(f.errors).toEqual([])
}, 45000)

it('routes a report queued behind a pending switch to B without exposing B’s input to A', async () => {
  const select = sessions.selectModel, create = sessions.createTeammatesService
  const releaseSelection = Promise.withResolvers()
  onTestFinished(() => releaseSelection.resolve())
  let selecting = false, queued = false
  // B already holds the session queue, but has not committed its input.
  // The real child delivery enters that same queue before B is allowed to start.
  vi.spyOn(sessions, 'selectModel').mockImplementation(async (load, choice) => {
    if (choice?.profile === 'b') {
      selecting = true
      await releaseSelection.promise
    }
    return select(load, choice)
  })
  vi.spyOn(sessions, 'createTeammatesService').mockImplementation(options => create({
    ...options, rootSink: {
      ...options.rootSink,
      deliverMessage(effect) {
        const pending = options.rootSink.deliverMessage(effect)
        queued = true
        return pending
      },
    },
  }))
  const f = await fixture(false, true)
  const admission = f.rpc('submit', {
    inputId: 'second', text: privateB, selection: route('b'), mode: 'workspace', approval: 'full-access',
  })
  try {
    await until(() => expect(selecting).toBe(true))
    f.release()
    await until(() => expect(queued).toBe(true))
    expect((await f.history()).inputs.map(i => i.inputId)).toEqual(['first'])
  } finally {
    releaseSelection.resolve()
  }
  await admission
  const notice = (...types) => f.notices.some(n => types.includes(n.record?.fact.type) &&
    n.record.fact.inputId.startsWith('teammate:'))
  await until(() => expect(notice('input/admitted')).toBe(true))
  f.proceed()
  await until(() => expect(notice('turn/end', 'input/cancelled')).toBe(true))
  const prior = await f.history()
  const [, second, report] = prior.inputs
  expect(second.binding).toMatchObject(route('b'))
  expect(f.requests.filter(r => r.profile === 'a' && JSON.stringify(r.messages).includes(privateB))).toHaveLength(0)
  expect(report).toMatchObject({ binding: second.binding, status: 'cancelled' })
  expect(JSON.parse(report.text).answer).toBe(finding)
  expect(second.answer).toBe('Report integrated.')
  const packets = f.requests.filter(r => r.profile === 'b')
  // The notice may join B's first request or the request just after the read.
  // In either order it appears once, following the human input in the same turn.
  expect(packets[0].messages.some(m => m.role === 'user' && m.content === privateB)).toBe(true)
  expect(packets.map(r => r.text)).toEqual(packets[0].text === privateB ? [privateB, report.text] : [report.text])
  expect(packets.at(-1).messages.filter(m => m.role === 'user' && [privateB, report.text].includes(m.content))
    .map(m => m.content)).toEqual([privateB, report.text])
  expect(f.notices.find(n => n.record?.fact.type === 'input/cancelled')?.record)
    .toMatchObject({ teammateReportParent: 'second', teammateReportText: report.text })
  expect(f.errors).toEqual([])
}, 45000)

it('releases the submission queue before closing Team and rejects delivery from a detached service', async () => {
  const mode = sessions.teammatesMode, create = sessions.createTeammatesService
  const releaseMode = Promise.withResolvers()
  onTestFinished(() => releaseMode.resolve())
  let disabling = false, queued = false, deliveryError, oldDelivery
  let generations = 0
  // Hold the real mode change inside the host's serialized section. Start
  // actual completion delivery behind it, then let the mode write finish.
  vi.spyOn(sessions, 'teammatesMode').mockImplementation((...args) => {
    const original = mode(...args)
    return { ...original, async set(enabled) {
      if (!enabled) {
        disabling = true
        await releaseMode.promise
      }
      return original.set(enabled)
    } }
  })
  vi.spyOn(sessions, 'createTeammatesService').mockImplementation(options => {
    if (++generations !== 1) return create(options)
    return create({ ...options, rootSink: {
      ...options.rootSink,
      async deliverMessage(effect) {
        oldDelivery = () => options.rootSink.deliverMessage(effect)
        const pending = oldDelivery()
        queued = true
        try { return await pending }
        catch (error) { deliveryError = error.code; throw error }
      },
    } })
  })
  const f = await fixture()
  const before = f.requests.length
  const change = f.rpc('teammates/mode', { enabled: false })
  try {
    await until(() => expect(disabling).toBe(true))
    f.release()
    await until(() => expect(queued).toBe(true))
    expect(deliveryError).toBeUndefined()
  } finally {
    releaseMode.resolve()
  }
  expect(await change).toEqual({ enabled: false, birth: f.birth })
  expect(deliveryError).toBe('TEAMMATE_SERVICE_SHUTTING_DOWN')
  expect(f.requests).toHaveLength(before)
  expect((await f.history()).inputs.map(i => i.inputId)).toEqual(['first', 'second'])
  await f.rpc('teammates/mode', { enabled: true })
  await f.submit('fresh', fresh, 'b')
  expect(generations).toBe(2)
  await expect(oldDelivery()).rejects.toMatchObject({ code: 'TEAMMATE_SERVICE_SHUTTING_DOWN' })
  expect((await f.history()).inputs.map(i => i.inputId)).toEqual(['first', 'second', 'fresh'])
  expect(f.requests.slice(before)).toMatchObject([{ ...route('b'), text: fresh }])
  expect(f.errors).toEqual([])
}, 45000)
