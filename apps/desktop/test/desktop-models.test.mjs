import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as local from '@ih-neo/local-session'
import { desktopModels } from '../src/desktop-models.mjs'
import { settingsTargets } from '../src/settings-targets.mjs'
import { workspacePreferences } from '../src/workspace-settings.mjs'
import { windowApprovals } from '../src/window-approvals.mjs'
import { createApprovalReviewer } from '../src/approval-reviewer.mjs'
import { toolApprovals } from '../src/tool-approvals.mjs'
import { setModelRuntimeFactoryForTest } from '../../../packages/local-session/src/model-runtime-host.mjs'

const original = { profile: 'shared', model: 'original' }
const renamed = { profile: 'shared', model: 'renamed' }
const unavailable = { code: 'MODEL_CHOICE_UNAVAILABLE' }
const fingerprint = 'b'.repeat(64)

function catalog() {
  const row = {
    id: original.profile,
    configured: true,
    protocol: 'openai-responses',
    models: [{ id: original.model, inputModalities: ['image'] }],
    selectedDefaultModel: original.model,
  }
  const peer = { ...row, id: 'peer', selectedDefaultModel: null }
  const directory = vi.fn(async () => [row, peer])
  // Some providers can resolve arbitrary IDs, including one that was just renamed.
  const resolveModel = vi.fn(async ({ sessionSelection: s }) => ({
    status: 'ready',
    binding: {
      providerId: s.provider,
      modelId: s.model,
      protocol: row.protocol,
      reasoningEfforts: ['high'],
      reasoningEffort: s.reasoningEffort,
      contextMetadata: { identityCoverage: 'complete', bindingConfigFingerprint: fingerprint },
      client: {},
    },
  }))
  async function load(name) {
    throw Error('Unexpected runtime access')
  }
  onTestFinished(
    setModelRuntimeFactoryForTest(async (usedLoad) =>
      usedLoad === load ? { directory, resolveModel } : undefined,
    ),
  )
  function rename() {
    row.models = [{ id: renamed.model }]
    row.selectedDefaultModel = renamed.model
  }
  return { load, directory, resolveModel, row, rename }
}

it.each([null, original])(
  'rejects a stale explicit choice before notification (launch %j)',
  async (launch) => {
    const shared = catalog()
    const a = desktopModels(shared, { maxOutputTokens: 128 }, launch)
    const cached = a.directory()
    expect(a.directory()).toBe(cached)
    expect((await cached).preferred).toEqual(original)
    shared.rename()
    expect(a.directory()).toBe(cached)
    expect(shared.directory).toHaveBeenCalledOnce()
    await expect(a.selectedClient(original)).rejects.toMatchObject(unavailable)
    expect(shared.resolveModel).not.toHaveBeenCalled()
    const menu = await a.directory()
    expect(menu.choices).not.toContainEqual(expect.objectContaining(original))
    expect(menu.preferred).toEqual(launch ? null : renamed)
    expect(shared.directory).toHaveBeenCalledTimes(2)
    a.invalidate()
    await expect(a.selectedClient(original)).rejects.toMatchObject(unavailable)
    const choice = { ...renamed, reasoningEffort: 'high' }
    expect((await a.selectedClient(choice)).binding).toMatchObject({ ...choice, maxOutputTokens: 128 })
    expect(shared.resolveModel).toHaveBeenCalledOnce()
  },
)

it('keeps a launch-only choice and rechecks image and effort support before binding', async () => {
  const shared = catalog()
  const launch = { ...original, model: 'launch-only' }
  const models = desktopModels(shared, {}, launch)
  expect((await models.directory()).preferred).toEqual(launch)
  expect((await models.selectedClient(launch)).binding).toMatchObject(launch)
  shared.row.models = [{ id: original.model }]
  shared.row.protocol = 'unknown'
  await expect(models.selectedClient(original, true)).rejects.toMatchObject({
    code: 'IMAGE_INPUT_UNSUPPORTED',
  })
  await expect(models.selectedClient({ ...original, reasoningEffort: 'high' })).rejects.toMatchObject({
    code: 'REASONING_EFFORT_UNAVAILABLE',
  })
  expect(shared.resolveModel).toHaveBeenCalledOnce()
})

it('binds the direct launch offline without opening the shared profile directory', async () => {
  const env = process.env
  onTestFinished(() => {
    process.env = env
  })
  process.env = { IH_NEO_BASE_URL: 'https://fixture.invalid', IH_NEO_PROTOCOL: 'chat' }
  const launch = { profile: null, model: 'direct' }
  const load = vi.fn(async () => {
    throw Error('Direct Chat must not load a legacy runtime adapter')
  })
  const models = desktopModels({ load }, {}, launch)
  const selected = await models.selectedClient(launch)
  expect(selected.binding).toMatchObject(launch)
  expect(selected.protocol).toBe('openai-compatible')
  expect(typeof selected.prepare).toBe('function')
  expect(load).not.toHaveBeenCalled()
})

it('discards an invalidated read and recovers from a failed local catalog refresh', async () => {
  const shared = catalog()
  const models = desktopModels(shared, {})
  const pending = Promise.withResolvers()
  shared.directory.mockReturnValueOnce(pending.promise)
  const stale = models.selectedClient(original)
  models.invalidate()
  pending.resolve([shared.row])
  await expect(stale).rejects.toMatchObject(unavailable)
  expect(shared.resolveModel).not.toHaveBeenCalled()
  shared.directory.mockRejectedValueOnce(Error('Unavailable catalog'))
  await expect(models.directory()).rejects.toThrow('Unavailable catalog')
  shared.rename()
  expect((await models.directory()).preferred).toEqual(renamed)
  expect((await models.selectedClient()).binding).toMatchObject(renamed)
})

it('does not persist a reviewer when a change arrives while resolving the profile', async () => {
  const shared = catalog()
  const models = desktopModels(shared, {})
  const save = vi.fn(async (revision, reviewer) => ({ revision: revision + 1, reviewer }))
  const emit = vi.fn()
  const request = workspacePreferences(
    { reviewerSettings: { save } },
    { signal: new AbortController().signal, emit, selectedClient: models.selectedClient },
  )
  const resolve = shared.resolveModel.getMockImplementation()
  shared.resolveModel.mockImplementationOnce((args) => {
    shared.rename()
    models.invalidate()
    return resolve(args)
  })
  const select = (selection) => request('settings/save-reviewer', { revision: 0, selection })
  await expect(select(original)).rejects.toMatchObject(unavailable)
  await expect(select(original)).rejects.toMatchObject(unavailable)
  expect(save).not.toHaveBeenCalled()
  expect(emit).not.toHaveBeenCalled()
  expect(await select(renamed)).toEqual({
    revision: 1,
    reviewer: { selection: renamed, fingerprint },
    fullAccess: false,
  })
  expect(emit).toHaveBeenCalledExactlyOnceWith({ type: 'reviewer/changed' })
})

it('reconfigures local questions and publishes only a successful save', async () => {
  const save = vi.fn(async (revision, idleMinutes) => ({ revision: revision + 1, idleMinutes }))
  const onWait = vi.fn()
  const wake = vi.fn()
  const emit = vi.fn()
  const request = workspacePreferences(
    { questionWait: { save } },
    { signal: new AbortController().signal, onWait, wake, emit },
  )
  const change = (revision, idleMinutes) => request('settings/save-question-wait', { revision, idleMinutes })
  save.mockRejectedValueOnce(local.localFailure('QUESTION_WAIT_CHANGED', 'changed'))
  await expect(change(0, 5)).rejects.toMatchObject({ code: 'QUESTION_WAIT_CHANGED' })
  expect(onWait).not.toHaveBeenCalled()
  expect(emit).not.toHaveBeenCalled()
  expect(await change(1, 1)).toEqual({ revision: 2, idleMinutes: 1 })
  expect(await change(2, null)).toEqual({ revision: 3, idleMinutes: null })
  expect(onWait.mock.calls).toEqual([[60000], [null]])
  expect(emit.mock.calls).toEqual([[{ type: 'question-wait/changed' }], [{ type: 'question-wait/changed' }]])
  expect(wake).not.toHaveBeenCalled()
})

it('routes settings notices by the actual target scope and rejects a stale reviewer offline', async () => {
  const shared = catalog()
  const ws = {
    load: shared.load,
    workspace: path.join(import.meta.dirname, 'fixture'),
    storageId: 'storage',
    directoryId: 'directory',
    sessionScope: 'target',
    assertWorkspace: vi.fn(),
    close: vi.fn(),
    questionWait: { save: vi.fn(async () => ({ revision: 1, idleMinutes: 5 })) },
    reviewerSettings: { save: vi.fn(async (revision, reviewer) => ({ revision: revision + 1, reviewer })) },
  }
  const mount = vi.spyOn(local, 'localWorkspace').mockResolvedValue(ws)
  onTestFinished(() => mount.mockRestore())
  const notices = []
  const targets = settingsTargets({}, { storageId: ws.storageId }, (event) => notices.push(event))
  onTestFinished(() => targets.close())
  const { token } = await targets.request('settings/bind-folder', {
    workspace: ws.workspace,
    directoryId: ws.directoryId,
  })
  const scoped = (kind, params) => targets.request('settings/for-folder', { token, kind, params })
  expect((await scoped('models')).preferred).toEqual(original)
  shared.rename()
  const select = (selection) => scoped('settings/save-reviewer', { revision: 0, selection, fullAccess: true })
  await expect(select(original)).rejects.toMatchObject(unavailable)
  expect(ws.reviewerSettings.save).not.toHaveBeenCalled()
  expect(shared.resolveModel).not.toHaveBeenCalled()
  expect(notices).toEqual([])
  expect(await select(renamed)).toMatchObject({ fullAccess: false, reviewer: { selection: renamed } })
  expect(shared.directory).toHaveBeenCalledTimes(3)
  await scoped('settings/save-question-wait', { revision: 0, idleMinutes: 5, settingsWorkspace: 'other' })
  expect(notices).toEqual([
    { type: 'reviewer/changed', settingsTarget: token, settingsWorkspace: ws.sessionScope },
    { type: 'question-wait/changed', settingsTarget: token, settingsWorkspace: ws.sessionScope },
  ])
})

it('does not inherit a full-access grant or reviewer admission in another session', async () => {
  const signal = new AbortController().signal
  const runner = { shell: 'sh', run: vi.fn() }
  const one = windowApprovals({ scope: 'one', runner, lifetime: signal })
  const two = windowApprovals({ scope: 'two', runner, lifetime: signal })
  const birth = 'a'.repeat(64)
  one.select('first', { birth, policy: 'full-access' })
  expect(one.current('first', birth)).toMatchObject({ policy: 'full-access' })
  expect(one.current('second', birth)).toBeUndefined()
  expect(one.current('first', 'other-birth')).toBeUndefined()
  expect(two.current('first', birth)).toBeUndefined()
  const settings = { read: vi.fn() }
  const reviewer = createApprovalReviewer({ scope: 'one', settings, review: vi.fn() })
  reviewer.admit('first', 'input', birth)
  expect(
    await reviewer.decide({
      ctx: { sessionId: 'second', inputId: 'input', signal },
      source: { birth, policy: 'delegate' },
      call: { name: 'read_file', argumentsJson: '{}' },
      effect: 'read',
      human: () => 'ask',
    }),
  ).toBe('ask')
  expect(settings.read).not.toHaveBeenCalled()
  expect(runner.run).not.toHaveBeenCalled()
})

it('limits a remembered tool approval to its original session even with identical call details', async () => {
  const approvals = toolApprovals(() => {})
  const signal = new AbortController().signal
  const source = { workspaceId: 'workspace', birth: 'a'.repeat(64) }
  const call = { id: 'call', name: 'read_file', argumentsJson: '{"path":"fixture"}' }
  const input = { inputId: 'input', start: 1, request: 2 }
  async function answer(sessionId, decision, repeat) {
    const choice = approvals.ask(call, { ...input, sessionId, signal }, 'read', source)
    const pending = approvals.get(sessionId)
    expect(pending).toMatchObject({ sessionId, repeatable: true })
    const receipt = approvals.decide(sessionId, pending.token, decision, repeat)
    expect(await choice).toBe(decision)
    approvals.committed(sessionId, {
      fact: { type: 'tool/approval', ...input, callId: call.id, decision },
      revision: 3,
    })
    await receipt
  }
  await answer('first', 'allow', 'session')
  expect(approvals.grants('first', source.birth)).toHaveLength(1)
  expect(approvals.grants('second', source.birth)).toEqual([])
  await answer('second', 'deny', 'once')
})
