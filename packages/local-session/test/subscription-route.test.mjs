import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { codingSubscriptions, localWorkspace, modelDirectory, selectModel, withResource } from '@ih-neo/local-session'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { resolveSettingsPath } from '@ih-neo/provider-config'
import { onlyAccount } from '../src/subscription-route.mjs'
import { setModelRuntimeFactoryForTest } from '../src/model-runtime-host.mjs'

const codexFactories = vi.hoisted(() => ({ pending: [] }))
vi.mock('@ih-neo/codex-subscription', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    createCodexManagement(options) {
      const factory = codexFactories.pending.shift()
      if (!factory) throw new Error('Unexpected codex management creation')
      return factory(options)
    },
  }
})

const protocol = 'openai-responses'
const route = 'openai-responses-subscription'
const profileFor = (id) => 'codex-sub-' + createHash('sha256').update(id).digest('hex').slice(0, 16)
const account = 'fixture-account-one'
const other = 'fixture-account-two'
const session = 'labels'
const standardWindow = 272000
const extendedWindow = 872000
const role = 'reviewer'
const plan = {
  id: 'count',
  tasks: [{ id: 'check', role, brief: 'Count five labels.', files: [], dependsOn: [] }],
}
const definition = {
  name: 'Labels',
  steps: [{ name: 'Count', text: 'Count five labels.' }, { name: 'Check', text: 'Check the count.' }],
}

beforeEach(() => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  onTestFinished(() => {
    try {
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      fetch.mockRestore()
    }
  })
})

function directoryRow(accountId, model, profile = profileFor(accountId)) {
  return {
    id: profile, protocol, configured: true, oauthProvider: 'openai-codex', oauthAccountId: accountId,
    auth: { source: 'oauth', configured: true, writable: false },
    models: [{ id: model, name: 'Cedar', contextWindow: standardWindow }],
  }
}

function fixture({
  accountId = account, profile = profileFor(accountId), model = 'fixture-cedar', reasoningEffort = 'high',
} = {}) {
  const selection = { profile, model, reasoningEffort }
  const row = directoryRow(accountId, model, profile)
  const [item] = row.models
  const rows = [row]
  const stream = vi.fn(async function* () {
    yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 2, inputTokenSemantics: 'includes-cache' } }
    yield { type: 'text/chunk', text: 'Five labels.' }
    yield { type: 'end' }
  })
  const forbidden = vi.fn(() => { throw new Error('Expected only the public provider directory and binding') })
  onTestFinished(() => expect(forbidden).not.toHaveBeenCalled())
  const meta = { version: 1, providerId: profile, modelId: model, identityCoverage: 'partial', protocol: route }
  const capability = { version: 1, route, evidenceId: 'adapter-budget-v1:openai-responses-subscription' }
  const binding = {
    providerId: profile, modelId: model, protocol, contextMetadata: meta,
    budgetBinding: { version: 1, capability }, contextWindow: item.contextWindow,
    reasoningEfforts: ['low', 'high'], reasoningEffort, client: { stream },
  }
  // Catch both direct reads and attempts to hash the entire client or binding.
  Object.defineProperty(binding.client, 'accessToken', { get: forbidden, enumerable: true })
  Object.defineProperty(binding, 'apiKey', { get: forbidden, enumerable: true })
  const runtime = {
    directory: vi.fn(async () => structuredClone(rows)),
    resolveModel: vi.fn(async () => ({ status: 'ready', binding })),
    token: forbidden,
  }
  async function load(entry) {
    return forbidden(entry)
  }
  onTestFinished(
    setModelRuntimeFactoryForTest(async (usedLoad) =>
      usedLoad === load || usedLoad?.signal ? runtime : undefined,
    ),
  )
  function resize(size) {
    item.contextWindow = size
    binding.contextWindow = size
  }
  return { selection, rows, row, item, binding, meta, capability, runtime, stream, load, resize }
}

// Keep only the fake provider-runtime service; settings path resolution and the commit journal are Neo-owned.
async function workspace(f) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-subscription-route-'))
  const env = process.env
  process.env = { ...env, IH_CONFIG_DIR: join(root.path, 'settings') }
  onTestFinished(() => {
    process.env = env
    return root.remove()
  })
  const project = join(root.path, 'project')
  const home = join(root.path, 'state')
  await mkdir(project)
  const runtime = { load: f.load }
  return async (run) => withResource(await localWorkspace(project, { home, runtime }), run)
}

async function proof(f, selection = f.selection) {
  const client = await selectModel(f.load, selection)
  expect(client.billingKind).toBe('subscription')
  expect(client.protocol).toBe(protocol)
  expect(client.binding).toStrictEqual({
    ...selection, version: selection.reasoningEffort === undefined ? 1 : 2,
    fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  expect(f.runtime.directory).toHaveBeenCalled()
  expect(f.stream).not.toHaveBeenCalled()
  return client.binding.fingerprint
}

it('proves the selected account, model, effective effort and window using only public route data', async () => {
  const f = fixture()
  const original = await proof(f)
  const reopened = fixture()
  reopened.item.name = 'Renamed Cedar'
  const inactive = directoryRow(other, f.selection.model)
  inactive.auth.configured = false
  reopened.rows.push(inactive)
  expect(await proof(reopened)).toBe(original)
  const menu = await modelDirectory(reopened.load)
  expect(menu.choices).toMatchObject([{ profile: f.selection.profile, model: f.selection.model, protocol }])
  expect(JSON.stringify(menu)).not.toContain(account)
  expect(JSON.stringify(menu)).not.toContain(other)

  expect(await proof(fixture({ accountId: other }))).not.toBe(original)
  expect(await proof(fixture({ model: 'fixture-birch' }))).not.toBe(original)
  expect(await proof(fixture({ reasoningEffort: 'low' }))).not.toBe(original)
  const inherited = { profile: f.selection.profile, model: f.selection.model }
  const high = await proof(f, inherited)
  f.binding.reasoningEffort = 'low'
  expect(await proof(f, inherited)).not.toBe(high)
  f.binding.reasoningEffort = 'high'
  f.resize(extendedWindow)
  expect(await proof(f)).not.toBe(original)
})

// A runtime can still supply a usable but unpinnable client. Unexpected exceptions must fail the test.
async function expectUnverified(f) {
  const [outcome] = await Promise.allSettled([selectModel(f.load, f.selection)])
  if (outcome.status === 'rejected') {
    expect(outcome.reason).toMatchObject({ code: 'SUBSCRIPTION_CHANGED', publicMessage: expect.any(String) })
    expect(outcome.reason.publicMessage).not.toContain(account)
  } else {
    expect(outcome.value.binding.fingerprint).toBeNull()
  }
  expect(f.stream).not.toHaveBeenCalled()
}

it.each([
  ['a missing provider', ({ rows }) => { rows.length = 0 }],
  ['an account under the previous profile', ({ row }) => { row.oauthAccountId = other }],
  ['a different OAuth provider', ({ row }) => { row.oauthProvider = 'fixture-other' }],
  ['an inactive account', ({ row }) => { row.auth.configured = false }],
  ['a non-OAuth source', ({ row }) => { row.auth.source = 'env' }],
  ['writable authentication', ({ row }) => { row.auth.writable = true }],
  ['a different provider protocol', ({ row }) => { row.protocol = 'openai-completions' }],
  ['a custom endpoint', ({ row }) => { row.baseURL = 'http://127.0.0.1:1' }],
  ['a custom catalog', ({ row }) => { row.modelsURL = 'http://127.0.0.1:1/models' }],
  ['a key reference', ({ row }) => { row.apiKeyEnv = 'NEO_FIXTURE_ONLY' }],
  ['custom headers', ({ row }) => { row.headers = { 'x-fixture': 'local' } }],
  ['a delisted model', ({ row }) => { row.models = [] }],
  ['an ambiguous model', ({ row, item }) => { row.models.push({ ...item }) }],
  ['invalid input capabilities', ({ item }) => { item.inputModalities = 'image' }],
  ['a model protocol override', ({ item }) => { item.protocol = 'openai-completions' }],
  ['a stale directory window', ({ item }) => { item.contextWindow = extendedWindow }],
  ['a stale metadata window', ({ meta }) => { meta.contextWindow = extendedWindow }],
  ['missing metadata', ({ binding }) => { delete binding.contextMetadata }],
  ['an unknown metadata version', ({ meta }) => { meta.version = 2 }],
  ['unknown identity coverage', ({ meta }) => { meta.identityCoverage = 'unknown' }],
  ['an unrelated metadata provider', ({ meta }) => { meta.providerId = profileFor(other) }],
  ['an unrelated metadata model', ({ meta }) => { meta.modelId = 'fixture-birch' }],
  ['the API metadata protocol', ({ meta }) => { meta.protocol = protocol }],
  ['a different binding protocol', ({ binding }) => { binding.protocol = 'openai-compatible' }],
  ['missing budget evidence', ({ binding }) => { delete binding.budgetBinding }],
  ['an unknown budget version', ({ binding }) => { binding.budgetBinding.version = 2 }],
  ['an unknown capability version', ({ capability }) => { capability.version = 2 }],
  ['the API budget route', ({ capability }) => { capability.route = protocol }],
  ['unrelated budget evidence', ({ capability }) => { capability.evidenceId = 'adapter-budget-v1:' + protocol }],
])('cannot pin a subscription with %s', async (_reason, change) => {
  const f = fixture()
  change(f)
  await expectUnverified(f)
})

it.each([
  ['providerId', profileFor(other), 'PROFILE_SELECTION_MISMATCH'],
  ['modelId', 'fixture-birch', 'PROFILE_SELECTION_MISMATCH'],
  ['reasoningEffort', 'low', 'REASONING_EFFORT_MISMATCH'],
])('rejects a ready binding whose %s contradicts the requested selection', async (field, value, code) => {
  const f = fixture()
  f.binding[field] = value
  await expect(selectModel(f.load, f.selection)).rejects.toMatchObject({ code })
  expect(f.stream).not.toHaveBeenCalled()
})

it.each([
  ['account', (f) => { f.row.oauthAccountId = other }],
  ['window, even with a matching new binding', (f) => f.resize(extendedWindow)],
  ['input capabilities', (f) => { f.item.inputModalities = ['text', 'image'] }],
])('cannot pin a concurrent change to the %s during resolution', async (_reason, change) => {
  const f = fixture()
  f.runtime.resolveModel.mockImplementationOnce(async () => {
    change(f)
    return { status: 'ready', binding: f.binding }
  })
  await expectUnverified(f)
  expect(f.runtime.resolveModel).toHaveBeenCalledOnce()
})

it('compares input capabilities as a set before and after resolution', async () => {
  const f = fixture()
  f.item.inputModalities = ['text', 'image']
  f.binding.imageInput = true
  const original = await proof(f)
  f.runtime.resolveModel.mockImplementationOnce(async () => {
    f.item.inputModalities = ['image', 'text', 'image']
    return { status: 'ready', binding: f.binding }
  })
  expect(await proof(f)).toBe(original)
  f.item.inputModalities = ['text']
  expect(await proof(f)).not.toBe(original)
})

it('keeps the official subscription and independent API models among imported and duplicate rows', async () => {
  const f = fixture()
  const original = await proof(f)
  f.row.selectedDefaultModel = f.item.id
  const api = {
    id: 'fixture-api', protocol, auth: { source: 'file', configured: true },
    models: [{ id: 'fixture-api-model' }],
  }
  const marked = {
    ...api, id: 'fixture-import', oauthProvider: 'openai-codex', apiKeyEnv: 'NEO_FIXTURE_ONLY',
    selectedDefaultModel: 'fixture-imported',
  }
  const alias = directoryRow(account, 'fixture-retired', 'old-profile')
  alias.selectedDefaultModel = 'fixture-retired'
  const inactive = directoryRow(other, 'fixture-inactive')
  inactive.auth.configured = false
  f.rows.unshift(marked, alias)
  f.rows.push(structuredClone(f.row), inactive, api)
  for (const hidden of [marked, alias, inactive]) {
    const menu = await modelDirectory(f.load, { profile: hidden.id, model: 'unlisted' })
    expect(menu.choices).toMatchObject([
      { profile: f.row.id, model: f.item.id }, { profile: api.id, model: api.models[0].id },
    ])
    expect(menu.preferred).toEqual({ profile: f.row.id, model: f.item.id })
  }
  expect(await proof(f)).toBe(original)
  f.rows.reverse()
  expect(await proof(f)).toBe(original)
  expect(onlyAccount(f.rows, account)).toMatchObject({ id: f.row.id })
  expect(() => onlyAccount(f.rows, other)).toThrow(expect.objectContaining({ code: 'SUBSCRIPTION_CONFLICT' }))
})

it('never promotes an old profile when the official subscription becomes inactive', async () => {
  const f = fixture()
  const alias = directoryRow(account, f.item.id, 'old-profile')
  f.rows.push(alias)
  f.row.auth.configured = false
  expect(await modelDirectory(f.load, f.selection)).toEqual({ choices: [], preferred: null })
  expect(onlyAccount(f.rows, account)).toBeUndefined()
  await expect(selectModel(f.load, f.selection)).rejects.toMatchObject({ code: 'SUBSCRIPTION_CHANGED' })
  expect(f.stream).not.toHaveBeenCalled()
})

it('does not restore a removed subscription as a launch choice after switching accounts', async () => {
  const f = fixture({ accountId: other })
  const launch = { profile: profileFor(account), model: f.item.id }
  const menu = await modelDirectory(f.load, launch)
  expect(menu.choices).toMatchObject([{ profile: f.row.id, model: f.item.id }])
  expect(menu.preferred).toBeNull()
})

it.each([profileFor(other), 'old-profile'])('rejects a second active account under %s', async (profile) => {
  const f = fixture()
  f.rows.push(directoryRow(other, f.selection.model, profile))
  await expect(modelDirectory(f.load)).rejects.toMatchObject({ code: 'SUBSCRIPTION_CONFLICT' })
  await expect(selectModel(f.load, f.selection)).rejects.toMatchObject({ code: 'SUBSCRIPTION_CONFLICT' })
  expect(f.runtime.resolveModel).not.toHaveBeenCalled()
  expect(f.stream).not.toHaveBeenCalled()
})

it.each(['fixture-api', profileFor(account)])('keeps API-key identity rules for %s', async (profile) => {
  const f = fixture({ profile })
  delete f.row.oauthAccountId
  delete f.row.oauthProvider
  f.row.auth = { source: 'env', configured: true, writable: false }
  delete f.binding.budgetBinding
  const fingerprint = 'b'.repeat(64)
  f.binding.contextMetadata = { identityCoverage: 'complete', bindingConfigFingerprint: fingerprint }
  expect((await modelDirectory(f.load, f.selection)).choices).toMatchObject([{ profile, model: f.item.id }])
  const api = await selectModel(f.load, f.selection)
  expect(api.binding.fingerprint).toBe(fingerprint)
  expect(api.billingKind).toBeUndefined()
  f.binding.contextMetadata.identityCoverage = 'partial'
  expect((await selectModel(f.load, f.selection)).binding.fingerprint).toBeNull()
  delete f.binding.contextMetadata
  const missing = await selectModel(f.load, f.selection)
  expect(missing.binding.fingerprint).toBeNull()
  expect(missing.billingKind).toBeUndefined()
  expect(f.stream).not.toHaveBeenCalled()
})

it('retains the billing hint without inventing a route for a legacy binding without metadata', async () => {
  const f = fixture({ profile: 'legacy-profile' })
  delete f.binding.contextMetadata
  const client = await selectModel(f.load, f.selection)
  expect(client.billingKind).toBe('subscription')
  expect(client.binding.fingerprint).toBeNull()
  expect(f.stream).not.toHaveBeenCalled()
})

async function saveSharedWork(f) {
  const open = await workspace(f)
  return open(async (ws) => {
    await withResource(await ws.location(session).writer(false), () => {})
    await ws.teams.models.save(0, { role: null, selection: f.selection })
    const preview = await ws.teams.preview(session, plan)
    expect(preview.roles[role].selectionSource).toBe('shared')
    const first = await ws.workflow(session, 'check', { action: 'start', definition, selection: f.selection })
    expect(first).toMatchObject({ phase: 'ready', completed: 1 })
    expect(f.stream).toHaveBeenCalledOnce()
    return { open, digest: preview.digest, first }
  })
}

async function inputCeiling(f) {
  const client = await selectModel(f.load, f.selection)
  const step = await ihTextModel(client).prepare({
    sessionId: session, inputId: 'measure', start: 1, signal: new AbortController().signal,
    messages: [{ role: 'user', content: 'Count five labels.' }], tools: [],
  })
  return step.measurement.inputCeilingTokens
}

it.each([
  ['input token limit', 150000, 8000, ({ binding }) => {
    const limit = { kind: 'known', value: 150000 }
    binding.budgetBinding.limits = { inputTokens: limit }
    return () => { limit.value = 8000 }
  }],
  ['fallback context window', 271000, 31000, ({ binding, item }) => {
    delete binding.contextWindow
    delete item.contextWindow
    const limit = { kind: 'known', value: standardWindow }
    binding.budgetBinding.limits = { contextTokens: limit }
    return () => { limit.value = 32000 }
  }],
  ['capacity domain', 272000, 271000, ({ binding }) => {
    binding.budgetBinding.capacityDomain = { kind: 'unknown' }
    return () => { binding.budgetBinding.capacityDomain = { kind: 'known', value: 'shared-context' } }
  }],
])('blocks the saved team and workflow when the %s reduces measured capacity', async (_, before, after, setup) => {
  const f = fixture()
  f.binding.budgetBinding.capacityDomain = { kind: 'known', value: 'shared-context' }
  f.binding.client.prepare = async (request) => ({
    measurement: { output: { effectiveCap: 1000 } }, stream: () => f.stream(request),
  })
  const reduce = setup(f)
  expect(await inputCeiling(f)).toBe(before)
  const { open, digest, first } = await saveSharedWork(f)
  reduce()
  expect(await inputCeiling(f)).toBe(after)
  await open(async (ws) => {
    await withResource(ws.backgroundJobs(), async (jobs) => {
      await expect(ws.teams.start(session, plan, digest, jobs)).rejects.toMatchObject({ code: 'ROLE_ROUTE_CHANGED' })
      expect(await jobs.list(session)).toEqual([])
    })
    await expect(ws.workflow(session, 'check', { action: 'continue', version: first.version }))
      .rejects.toMatchObject({ code: 'MODEL_BINDING_CHANGED' })
    expect(await ws.workflow(session, 'check')).toStrictEqual(first)
    expect(f.stream).toHaveBeenCalledOnce()
  })
}, 20000)

it('ignores unused fallback capacity when the binding supplies a window', async () => {
  const f = fixture()
  const original = await proof(f)
  f.binding.budgetBinding.limits = { contextTokens: { kind: 'known', value: 32000 } }
  expect(await proof(f)).toBe(original)
})

it('preserves a shared role and pending workflow across a catalog sync that only reorders modalities', async () => {
  const f = fixture()
  f.item.inputModalities = ['text', 'image']
  f.binding.imageInput = true
  f.rows.unshift(directoryRow(account, 'fixture-retired', 'old-profile'))
  const menu = await modelDirectory(f.load)
  expect(menu.choices).toMatchObject([{ profile: f.row.id, model: f.item.id, imageInput: true }])
  const { open, digest, first } = await saveSharedWork(f)

  const manager = {
    state: async () => ({ status: 'connected', accountId: account }),
    token: async () => ({ accountId: 'fixture-workspace', accessToken: 'fixture-only' }),
    close: async () => {},
  }
  codexFactories.pending.push((options) => {
    expect(options?.directory).toBe(
      join(dirname(resolveSettingsPath()), 'coding-plans', 'openai-codex'),
    )
    return manager
  })
  const catalog = {
    slug: f.item.id, visibility: 'list', display_name: f.item.name,
    context_window: standardWindow, input_modalities: ['image', 'text'],
  }
  f.runtime.replaceSubscriptionModels = vi.fn(async (profile, owner, models) => {
    expect([profile, owner]).toEqual([f.row.id, account])
    f.row.models = structuredClone(models)
  })
  const directFetch = globalThis.fetch
  globalThis.fetch = vi.fn(async () => Response.json({ models: [catalog] }))
  try {
    await withResource(codingSubscriptions(f.load), async (api) => {
      expect(await api.syncLinked()).toBe(true)
    })
  } finally {
    globalThis.fetch = directFetch
  }
  expect(codexFactories.pending).toEqual([])
  expect(f.runtime.replaceSubscriptionModels).toHaveBeenCalledOnce()
  expect(f.row.models[0].inputModalities).toEqual(['image', 'text'])
  expect(await modelDirectory(f.load)).toEqual(menu)
  await open(async (ws) => {
    expect((await ws.teams.preview(session, plan)).digest).toBe(digest)
    expect(await ws.workflow(session, 'check', { action: 'continue', version: first.version }))
      .toMatchObject({ phase: 'completed', completed: 2 })
    expect(f.stream).toHaveBeenCalledTimes(2)
  })
}, 20000)

it('reopens a saved role, blocks a changed window before dispatch and runs only the approved route', async () => {
  const f = fixture()
  const open = await workspace(f)
  const saved = { revision: 1, byRole: { [role]: { ...f.selection, protocol } } }
  const digest = await open(async (ws) => {
    await withResource(await ws.location(session).writer(false), () => {})
    const evidence = f.capability.evidenceId
    f.capability.evidenceId = 'adapter-budget-v1:' + protocol
    await expect(ws.teams.models.save(0, { role, selection: f.selection })).rejects.toMatchObject({
      code: expect.stringMatching(/^(ROLE_ROUTE_CHANGED|SUBSCRIPTION_CHANGED)$/),
    })
    expect(await ws.teams.models.read()).toStrictEqual({ revision: 0, byRole: {} })
    f.capability.evidenceId = evidence
    expect(await ws.teams.models.save(0, { role, selection: f.selection })).toStrictEqual(saved)
    return (await ws.teams.preview(session, plan)).digest
  })
  expect(f.stream).not.toHaveBeenCalled()
  f.runtime.resolveModel.mockClear()
  await open(async (ws) => {
    expect(await ws.teams.models.read()).toStrictEqual(saved)
    const view = await ws.teams.preview(session, plan)
    expect(view.digest).toBe(digest)
    expect(view.roles[role]).toMatchObject({ selectionSource: 'role', selection: f.selection, protocol })
    expect(f.runtime.resolveModel).toHaveBeenCalled()
    await withResource(ws.backgroundJobs(), async (jobs) => {
      f.resize(extendedWindow)
      await expect(ws.teams.start(session, plan, digest, jobs)).rejects.toMatchObject({ code: 'ROLE_ROUTE_CHANGED' })
      expect(await jobs.list(session)).toEqual([])
      expect(f.stream).not.toHaveBeenCalled()
      expect(await ws.teams.models.read()).toStrictEqual(saved)

      f.resize(standardWindow)
      await ws.teams.start(session, plan, digest, jobs)
      expect(await ws.teams.join(session, plan.id, jobs)).toMatchObject({
        phase: 'completed', tasks: [{ role, selectionSource: 'role', selection: f.selection, protocol }],
      })
    })
  })
  expect(f.stream).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reasoningEffort: 'high' }))
}, 20000)

it('re-resolves the saved subscription on the next turn without sending to a replacement account', async () => {
  const f = fixture()
  const open = await workspace(f)
  const first = await open(async (ws) => {
    await withResource(await ws.location(session).writer(false), () => {})
    return ws.workflow(session, 'check', { action: 'start', definition, selection: f.selection })
  })
  expect(first).toMatchObject({ phase: 'ready', completed: 1 })
  expect(f.stream).toHaveBeenCalledOnce()
  await open(async (ws) => {
    const next = () => ws.workflow(session, 'check', { action: 'continue', version: first.version })
    f.row.oauthAccountId = other
    await expect(next()).rejects.toMatchObject({
      code: expect.stringMatching(/^(SUBSCRIPTION_CHANGED|MODEL_BINDING_CHANGED)$/),
    })
    expect(f.stream).toHaveBeenCalledOnce()
    expect(await ws.workflow(session, 'check')).toStrictEqual(first)

    f.row.oauthAccountId = account
    f.resize(extendedWindow)
    await expect(next()).rejects.toMatchObject({ code: 'MODEL_BINDING_CHANGED' })
    expect(f.stream).toHaveBeenCalledOnce()
    expect(await ws.workflow(session, 'check')).toStrictEqual(first)

    f.resize(standardWindow)
    f.runtime.resolveModel.mockClear()
    f.runtime.directory.mockClear()
    expect(await next()).toMatchObject({ phase: 'completed', completed: 2 })
    expect(f.runtime.directory).toHaveBeenCalled()
    expect(f.runtime.resolveModel).toHaveBeenCalledWith({
      sessionSelection: { provider: f.selection.profile, model: f.selection.model, reasoningEffort: 'high' },
    })
    expect(f.stream.mock.calls.map(([req]) => req.reasoningEffort)).toEqual(['high', 'high'])
    expect(JSON.stringify(f.stream.mock.calls)).not.toContain(account)
  })
}, 20000)
