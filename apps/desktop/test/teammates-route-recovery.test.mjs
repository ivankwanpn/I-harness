import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { TEAMMATE_ACTOR_CAPABILITIES, createTeammatesLedger, localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'

it.each([
  ['changes', 'worker', 'MODEL_BINDING_CHANGED'],
  ['is removed', 'other-worker', 'PROFILE_MODEL_UNAVAILABLE'],
])('keeps the lead usable when a queued child profile %s across Desktop restarts', async (_, profile, failureCode) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-route-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'home')
  const config = path.join(root, 'config')
  await mkdir(workspace)
  await mkdir(config)
  const gate = Promise.withResolvers()
  const child = await startLocalModels({
    async handleTool() { await gate.promise; return { text: 'Late answer' } },
  })
  const replacement = await startLocalModels()
  const leadInputs = []
  const lead = await startLocalModels({
    handleTool({ result, body }) {
      if (!result) leadInputs.push(body.messages.at(-1).content)
      if (result?.id === 'start')
        return { tool: 'send_message', id: 'followup', args: { target: 'alpha', message: 'Private second input' } }
      if (!result && body.messages.at(-1).content.includes('Start worker'))
        return { tool: 'subagent', id: 'start', args: {
          role: 'reviewer', name: 'alpha', description: 'Review', prompt: 'Private first input',
        } }
      return { text: 'Lead available' }
    },
  })
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_BASE_URL', lead.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'lead')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  vi.stubEnv('NEO_ROUTE_TEST', 'synthetic')
  const configure = (peer, name = 'worker') => writeFile(path.join(config, 'settings.json'), JSON.stringify({
    llm: { providers: { [name]: {
      protocol: 'openai-completions', apiKeyEnv: 'NEO_ROUTE_TEST', baseURL: peer.baseUrl,
      models: [{ id: 'review', name: 'review' }],
    } } },
  }))
  const notices = []
  const open = () => createDesktopHost({
    workspace, home, openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
  }, notice => notices.push(notice))
  let host
  let probe
  onTestFinished(async () => {
    gate.resolve()
    await host?.close()
    await probe?.close()
    await Promise.all([lead.close(), child.close(), replacement.close()])
    await rm(root, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })
  await configure(child)
  host = await open()
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const rpc = (kind, args = {}) => host.request(kind, { sessionId, ...args })
  const { birth, selectionVersion } = await rpc('open')
  await host.request('settings/save-role-model', {
    role: 'reviewer', revision: 0, selection: { profile: 'worker', model: 'review' },
  })
  await rpc('approval/native-full', { birth, selectionVersion, policy: 'full-access' })
  await rpc('teammates/mode', { enabled: true })
  await rpc('submit', { inputId: 'before', text: 'Start worker', mode: 'workspace', approval: 'full-access' })
  probe = await localWorkspace(workspace, { home })
  const inputs = async () => withResource(await probe.location(sessionId).read(true), log => openTextEventHistory(log).inputs)
  const ledger = createTeammatesLedger(probe.storage, path.join(probe.root, '.teammates-service', birth.slice(0, 16), 'ledger'), {
    sessionId, birth, stateRoot: probe.stateRoot,
    config: {
      teamId: 'desktop-team:' + sessionId, rootId: sessionId, rootSessionId: sessionId,
      rootAuthorizedCapabilities: TEAMMATE_ACTOR_CAPABILITIES, availableCapabilities: TEAMMATE_ACTOR_CAPABILITIES,
    },
  })
  await vi.waitFor(async () => {
    expect((await inputs()).find(input => input.inputId === 'before')?.status).toBe('completed')
    expect(child.calls).toHaveLength(1)
    expect(lead.calls).toHaveLength(3)
  }, { timeout: 8000 })
  const before = (await ledger.read()).state
  const worker = before.members.find(member => member.name === 'alpha')
  const assignments = before.messages.filter(message => message.to === worker.id)
  expect(assignments).toMatchObject([
    { kind: 'initial', body: 'Private first input', status: 'acknowledged' },
    { kind: 'message', body: 'Private second input', status: 'acknowledged' },
  ])
  const [first, queued] = assignments.map(message => message.delivery.turnId)
  expect(first).toBe(worker.activeTurnId)
  expect(queued).not.toBe(first)
  expect([first, queued]).toEqual(assignments.map(message => message.id))
  await host.close()
  gate.resolve()
  await configure(replacement, profile)
  host = await open()
  expect((await rpc('open')).birth).toBe(birth)
  await rpc('submit', { inputId: 'after', text: 'Continue independently', mode: 'workspace' })
  await vi.waitFor(async () => {
    const history = await inputs()
    expect(history.find(input => input.inputId === 'after')).toMatchObject({
      status: 'completed', answer: 'Lead available',
    })
    const reports = history.filter(input => input.origin?.purpose === 'teammate')
    expect(reports.map(input => JSON.parse(input.text))).toMatchObject([
      { status: 'stopped', answer: null },
      { status: 'failed', answer: null, code: failureCode },
    ])
    expect(reports.every(input => input.status === 'completed')).toBe(true)
  }, { timeout: 8000 })
  const history = await inputs()
  const delivered = history.map(input => input.inputId)
  await host.close()
  const { state } = await ledger.read()
  expect(state.receipts.filter(r => r.memberId === sessionId).map(r => r.turnId)).toEqual(delivered)
  const receipts = state.receipts.filter(r => r.memberId === worker.id)
  expect(receipts).toMatchObject([
    { turnId: first, status: 'stopped' },
    { turnId: queued, status: 'failed' },
  ])
  const messages = state.messages.filter(m => m.kind === 'completion')
  expect(messages).toHaveLength(2)
  expect(messages[0].id).not.toBe(messages[1].id)
  for (const [i, message] of messages.entries()) {
    const { status, summary } = receipts[i]
    const token = 'teammate:' + message.id
    expect(message).toMatchObject({
      from: worker.id, to: sessionId, status: 'acknowledged', body: summary,
      completion: { outcome: status, summary }, delivery: { inputId: token },
    })
    expect(history.filter(input => input.inputId === token)).toMatchObject([
      { origin: { kind: 'host', purpose: 'teammate' }, text: summary, status: 'completed' },
    ])
    expect(JSON.parse(summary).usage).toMatchObject({ knownInputTokens: null, outputTokens: null, totalTokens: null })
  }
  host = await open()
  expect((await rpc('open')).birth).toBe(birth)
  await rpc('submit', { inputId: 'again', text: 'Check for duplicate reports', mode: 'workspace' })
  await vi.waitFor(async () => {
    const history = await inputs()
    expect(history.at(-1)).toMatchObject({ inputId: 'again', status: 'completed', answer: 'Lead available' })
    expect(history.map(input => input.inputId)).toEqual([...delivered, 'again'])
  }, { timeout: 8000 })
  expect(child.calls).toHaveLength(1)
  expect(replacement.calls).toEqual([])
  expect(JSON.stringify(leadInputs)).not.toContain('Private ')
  await host.close()
  const reopened = (await ledger.read()).state
  expect(reopened.receipts.filter(r => r.memberId === sessionId).map(r => r.turnId)).toEqual([...delivered, 'again'])
  expect(reopened.receipts.filter(r => r.memberId === worker.id)).toEqual(receipts)
  expect(reopened.messages.filter(m => m.kind === 'completion')).toEqual(messages)
  expect(notices.filter(n => n.type === 'teammates/lifecycle-error')).toEqual([])
}, 30000)
