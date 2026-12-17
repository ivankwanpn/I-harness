import { createHash } from 'node:crypto'
import { mkdtempDisposable, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { codingSubscriptions } from '@ih-neo/local-session'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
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

// These unit fixtures assert the exact files written beside settings.json.
// Keep the OS lock file out of that projection; real lock behavior is covered
// by packages/fs-lock and fs-lock-migration.test.mjs.
vi.mock('@ih-neo/fs-lock', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    acquireSessionLock: async () => ({ held: true, release: async () => {} }),
  }
})

// read() normally watches the management directory. This fixture never opens one.
vi.mock('node:fs', async (original) => ({
  ...(await original()),
  watch: () => ({ on() {}, close() {} }),
}))

const catalogUrl = 'https://chatgpt.com/backend-api/codex/models?client_version=0.177.4'
const accountId = 'fixture-profile'
const workspaceId = 'fixture-workspace'
const accessToken = 'fixture-access-token'
const email = 'catalog@example.invalid'
const astra = {
  slug: 'gpt-6.3-astra',
  display_name: 'GPT-6.3-Astra',
  visibility: 'list',
  supported_in_api: true,
  minimal_client_version: '0.177.4',
  context_window: 272000,
  max_context_window: 872000,
  input_modalities: ['text', 'image', 'audio'],
  supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }, { effort: 'ultra' }, { effort: 'persistent' }],
  base_instructions: 'fixture-private-instructions',
  metadata: { email, workspaceId },
}
const catalog = {
  account_id: workspaceId,
  models: [
    { ...astra, slug: 'hidden', visibility: 'hide' },
    { slug: 'implicit' },
    { ...astra, slug: 'unavailable', available: false },
    { ...astra, slug: 'disabled', disabled: true },
    { ...astra, slug: 'unsupported', supported_in_api: false },
    { ...astra, slug: 'future', minimal_client_version: '0.177.10' },
    { ...astra, slug: 'restricted', allow_only_chatgpt_workspace_executor: true },
    { visibility: 'list', slug: ' ' },
    astra,
  ],
}
const savedModels = [
  { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', contextWindow: 272000, inputModalities: ['text', 'image'] },
]
const oldModels = [{ id: 'previous-model', name: 'Previous' }]
const activeAuth = { source: 'oauth', configured: true, writable: false }

// All windows in a test must stay offline, including during cleanup.
beforeEach(() => {
  const directFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Use the fixture transport'))
  onTestFinished(() => {
    try {
      expect(directFetch).not.toHaveBeenCalled()
    } finally {
      directFetch.mockRestore()
    }
  })
})

function fixture(rows = [], settingsPath = join(tmpdir(), 'neo-subscription-fixture', 'settings.json')) {
  const env = process.env
  process.env = { ...env, IH_CONFIG_DIR: dirname(settingsPath) }
  const state = { status: 'connected', accountId, email, models: [{ id: 'manager-cache' }] }
  onTestFinished(() => {
    process.env = env
    expect(codexFactories.pending).toEqual([])
  })
  const manager = {
    state: async () => structuredClone(state),
    token: vi.fn(async (id, signal) => {
      signal?.throwIfAborted()
      if (id !== state.accountId) throw new Error('Unknown fixture account')
      return { accountId: workspaceId, accessToken, authEpoch: 'fixture-epoch' }
    }),
    models: vi.fn(async () => state.models),
    start: vi.fn(),
    refresh: vi.fn(),
    redeem: vi.fn(),
    signOut: vi.fn(),
    close: vi.fn(),
  }
  const factory = (options) => {
    if (options?.directory !== join(dirname(settingsPath), 'coding-plans', 'openai-codex'))
      throw new Error('Expected a management directory')
    return manager
  }
  codexFactories.pending.push(factory)
  const runtime = {
    directory: async () => structuredClone(rows),
    createProvider: vi.fn(async (id, config) => {
      rows.push({ id, configured: true, auth: { ...activeAuth }, ...structuredClone(config) })
    }),
    replaceSubscriptionModels: vi.fn(async (id, owner, models) => {
      const row = rows.find((p) => p.id === id && p.oauthAccountId === owner)
      if (!row) throw new Error('Wrong subscription')
      row.models = structuredClone(models)
    }),
    resolveModel: vi.fn(),
  }
  const systemFetch = vi.fn(async () => Response.json(catalog))
  // Coding subscriptions now statically import the Neo system fetch; route its
  // dispatch through this fixture's spy while keeping real network forbidden.
  const previousFetch = globalThis.fetch
  globalThis.fetch = systemFetch
  const load = async (name) => {
    throw new Error('Unexpected runtime entry: ' + name)
  }
  const restoreRuntime = setModelRuntimeFactoryForTest(async (usedLoad) =>
    usedLoad === load ? runtime : undefined,
  )
  const changed = vi.fn()
  const api = codingSubscriptions(load, changed)
  let closing
  const close = () =>
    (closing ??= (async () => {
      const pending = codexFactories.pending.indexOf(factory)
      if (pending >= 0) codexFactories.pending.splice(pending, 1)
      try {
        await api.close()
      } finally {
        restoreRuntime()
      }
    })())
  onTestFinished(async () => {
    await close()
    if (globalThis.fetch === systemFetch) globalThis.fetch = previousFetch
    expect(runtime.resolveModel).not.toHaveBeenCalled()
    expect(manager.start).not.toHaveBeenCalled()
    expect(manager.redeem).not.toHaveBeenCalled()
    expect(manager.signOut).not.toHaveBeenCalled()
  })

  async function seedLink() {
    const { account } = await api.read()
    const id = 'codex-sub-' + account.slice(0, 16)
    rows.push({
      id,
      configured: true,
      protocol: 'openai-responses',
      oauthProvider: 'openai-codex',
      oauthAccountId: state.accountId,
      auth: { ...activeAuth },
      models: structuredClone(oldModels),
    })
    return { id, account }
  }
  function expectCatalogRequest() {
    expect(systemFetch).toHaveBeenCalledTimes(1)
    const request = new Request(...systemFetch.mock.calls[0])
    expect(request.url).toBe(catalogUrl)
    expect(request.method).toBe('GET')
    expect(request.body).toBeNull()
    expect(request.headers.get('authorization')).toBe('Bearer ' + accessToken)
    expect(request.headers.get('chatgpt-account-id')).toBe(workspaceId)
    expect(manager.token.mock.calls.map(([id]) => id)).toEqual([accountId])
    expect(manager.models).not.toHaveBeenCalled()
  }
  function expectNoWrites() {
    expect(runtime.createProvider).not.toHaveBeenCalled()
    expect(runtime.replaceSubscriptionModels).not.toHaveBeenCalled()
  }
  function expectIdle() {
    expect(manager.token).not.toHaveBeenCalled()
    expect(manager.models).not.toHaveBeenCalled()
    expect(manager.refresh).not.toHaveBeenCalled()
    expect(systemFetch).not.toHaveBeenCalled()
    expectNoWrites()
  }
  return {
    api, state, rows, seedLink, runtime, systemFetch, changed, close,
    expectCatalogRequest, expectNoWrites, expectIdle,
  }
}

it('reads an account with linked models without discovery, billing or inference', async () => {
  const f = fixture()
  const { account } = await f.seedLink()
  const view = await f.api.read()
  expect(view).toMatchObject({ provider: 'openai-codex', status: 'connected', account, linked: true })
  expect(view.models).toStrictEqual(oldModels)
  expect(account).toBeTruthy()
  expect(JSON.stringify(view)).not.toContain(accountId)
  f.expectIdle()
})

it('still presents the connected account and allowance when the provider directory is unreadable', async () => {
  const f = fixture()
  f.state.plan = 'Plus'
  f.state.windows = [
    { name: '5h', usedPercent: 37, resetsAt: 1893456000000 },
    { name: '7d', usedPercent: 0 },
  ]
  f.runtime.directory = vi.fn().mockRejectedValue(new Error('fixture-directory-error'))
  const view = await f.api.read()
  expect(f.runtime.directory).toHaveBeenCalled()
  expect(view).toMatchObject({
    provider: 'openai-codex',
    status: 'connected',
    account: expect.stringMatching(/\S/),
    label: email,
    plan: 'Plus',
  })
  expect(view.windows).toStrictEqual([
    { name: '5h', usedPercent: 37, resetsAt: 1893456000000 },
    { name: '7d', usedPercent: 0, resetsAt: null },
  ])
  // The Neo account state has no model cache; only a linked provider route supplies models.
  expect(view.models).toEqual([])
  expect(JSON.stringify(view)).not.toContain('fixture-directory-error')
  expect(JSON.stringify(view)).not.toContain(accountId)
  f.expectIdle()
})

it('links the current profile using only listed, usable models and supported settings', async () => {
  const f = fixture()
  const { account } = await f.api.read()
  const view = await f.api.action('use-models', account)
  f.expectCatalogRequest()
  expect(view.models).toStrictEqual([{ id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' }])
  expect(f.runtime.createProvider.mock.calls).toStrictEqual([
    [
      expect.any(String),
      {
        displayName: expect.any(String),
        protocol: 'openai-responses',
        oauthProvider: 'openai-codex',
        oauthAccountId: accountId,
        models: savedModels,
      },
    ],
  ])
  expect(f.runtime.replaceSubscriptionModels).not.toHaveBeenCalled()
  expect(f.changed).toHaveBeenCalled()
  const published = JSON.stringify([view, f.changed.mock.calls])
  for (const value of [accountId, workspaceId, accessToken, astra.base_instructions])
    expect(published).not.toContain(value)
  const settings = JSON.stringify(f.rows)
  for (const value of [email, workspaceId, accessToken, astra.base_instructions])
    expect(settings).not.toContain(value)
})

it('updates a linked subscription on demand without retaining obsolete models', async () => {
  const f = fixture()
  const { id, account } = await f.seedLink()
  await f.api.action('use-models', account)
  f.expectCatalogRequest()
  expect(f.runtime.createProvider).not.toHaveBeenCalled()
  expect(f.runtime.replaceSubscriptionModels.mock.calls).toStrictEqual([[id, accountId, savedModels]])
})

it('filters a top-level model array before saving the subscription', async () => {
  const f = fixture()
  const { id, account } = await f.seedLink()
  f.systemFetch.mockResolvedValue(Response.json(catalog.models))
  await f.api.action('use-models', account)
  f.expectCatalogRequest()
  expect(f.runtime.createProvider).not.toHaveBeenCalled()
  expect(f.runtime.replaceSubscriptionModels.mock.calls).toStrictEqual([[id, accountId, savedModels]])
})

it('keeps the local name and limits by ID, drops delisted models and gives new IDs no overrides', async () => {
  const f = fixture()
  const { id } = await f.seedLink()
  const manual = { name: 'Pinned Astra', maxTokens: 3072, inputTokenLimit: 65536, outputTokenLimit: 4096 }
  f.rows[0].models = [
    { id: 'retired', name: 'Retired', maxTokens: 1024 },
    { id: astra.slug, ...manual },
  ]
  f.systemFetch.mockResolvedValue(
    Response.json({
      models: [
        { ...astra, maxTokens: 1, inputTokenLimit: 2, outputTokenLimit: 3 },
        { slug: 'new-model', display_name: 'New', visibility: 'list', maxTokens: 4 },
      ],
    }),
  )
  await f.api.syncLinked()
  f.expectCatalogRequest()
  const expected = [{ ...savedModels[0], ...manual }, { id: 'new-model', name: 'New' }]
  expect(f.runtime.createProvider).not.toHaveBeenCalled()
  expect(f.runtime.replaceSubscriptionModels.mock.calls).toStrictEqual([[id, accountId, expected]])
  expect(f.rows[0].models).toStrictEqual(expected)
})

it('rejects a key from the previous account before requesting a token', async () => {
  const f = fixture()
  const { account } = await f.seedLink()
  f.state.accountId = 'other-profile'
  await expect(f.api.action('use-models', account)).rejects.toMatchObject({ code: 'SUBSCRIPTION_CHANGED' })
  f.expectIdle()
})

it.each([
  ['no link', null],
  ['a different account', { oauthAccountId: 'other-profile' }],
  ['an ordinary provider', { oauthProvider: undefined, oauthAccountId: undefined }],
  ['a missing subscription provider', { oauthProvider: undefined }],
])('skips automatic discovery with %s', async (_reason, route) => {
  const f = fixture()
  if (route) {
    await f.seedLink()
    Object.assign(f.rows[0], route)
  }
  await f.api.syncLinked()
  f.expectIdle()
})

it.each(['pending', 'reauth-required', 'disconnected'])('skips a linked account while %s', async (status) => {
  const f = fixture()
  await f.seedLink()
  f.state.status = status
  if (status === 'disconnected') delete f.state.accountId
  await f.api.syncLinked()
  f.expectIdle()
})

it('shares an in-flight sync and replaces only the current subscription once', async () => {
  const f = fixture()
  const { id } = await f.seedLink()
  f.rows.unshift({
    ...f.rows[0], id: 'old-route', oauthAccountId: 'other-profile', auth: { ...activeAuth, configured:false },
  })
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  f.systemFetch.mockImplementation(() => {
    started.resolve()
    return response.promise
  })
  const first = f.api.syncLinked()
  await Promise.race([started.promise, first])
  const second = f.api.syncLinked()
  // Let both calls reach the transport while the first response is still pending.
  await new Promise((resolve) => setImmediate(resolve))
  response.resolve(Response.json(catalog))
  await Promise.all([first, second])
  f.expectCatalogRequest()
  expect(f.runtime.createProvider).not.toHaveBeenCalled()
  expect(f.runtime.replaceSubscriptionModels.mock.calls).toStrictEqual([[id, accountId, savedModels]])
  expect(f.rows.map((p) => p.models)).toStrictEqual([oldModels, savedModels])
})

it.each(['automatic', 'manual'])('rejects a late %s update after another window saves a newer list', async (mode) => {
  const first = fixture()
  const { id, account } = await first.seedLink()
  const second = fixture(first.rows)
  expect(await second.api.read()).toMatchObject({ account, linked: true, models: oldModels })
  const update = (api) => mode === 'automatic' ? api.syncLinked() : api.action('use-models', account)
  const started = Promise.withResolvers()
  const delayed = Promise.withResolvers()
  first.systemFetch.mockImplementation(() => {
    started.resolve()
    return delayed.promise
  })

  globalThis.fetch = first.systemFetch
  const pending = update(first.api)
  try {
    await Promise.race([started.promise, pending])
    expect(first.systemFetch).toHaveBeenCalledTimes(1)
    globalThis.fetch = second.systemFetch
    await update(second.api)
    second.expectCatalogRequest()
    expect(second.runtime.createProvider).not.toHaveBeenCalled()
    expect(second.runtime.replaceSubscriptionModels.mock.calls).toStrictEqual([[id, accountId, savedModels]])
    expect(first.rows[0].models).toStrictEqual(savedModels)
  } finally {
    delayed.resolve(Response.json({ models: [{ ...astra, slug: 'earlier-model', display_name: 'Earlier' }] }))
  }
  await expect(pending).rejects.toMatchObject({ code: 'PROVIDER_CHANGED', publicMessage: expect.any(String) })
  first.expectCatalogRequest()
  first.expectNoWrites()
  expect(second.rows[0].models).toStrictEqual(savedModels)
  expect((await first.api.read()).models).toStrictEqual([{ id: astra.slug, name: astra.display_name }])
})

const failures = [
  ['empty list', 'CATALOG_EMPTY', () => Response.json({ models: [] })],
  ['empty top-level array', 'CATALOG_EMPTY', () => Response.json([])],
  ['no usable rows', 'CATALOG_EMPTY', () => Response.json({ models: [{ ...astra, available: false }, null] })],
  ['invalid JSON', 'CATALOG_INVALID', () => new Response('{')],
  ['malformed list', 'CATALOG_INVALID', () => Response.json({ models: 'unavailable' })],
  ['error envelope', 'CATALOG_INVALID', () => Response.json({ ...catalog, error: { message: email } })],
  ['HTTP failure', 'CATALOG_UNAVAILABLE', () => Response.json(catalog, { status: 503 })],
  ['transport failure', 'CATALOG_UNAVAILABLE', () => Promise.reject(new Error(accessToken))],
  ['wrong workspace', 'SUBSCRIPTION_CHANGED', () => Response.json({ ...catalog, account_id: 'other-workspace' })],
]

for (const mode of ['manual', 'automatic']) {
  it.each(failures)(mode + ' update keeps linked models on %s', async (_reason, code, reply) => {
    const f = fixture()
    const { account } = await f.seedLink()
    f.systemFetch.mockImplementation(async () => reply())
    const update = mode === 'manual' ? f.api.action('use-models', account) : f.api.syncLinked()
    const [outcome] = await Promise.allSettled([update])
    expect(outcome).toMatchObject({ status: 'rejected', reason: { code, publicMessage: expect.any(String) } })
    const view = await f.api.read()
    const diagnostics = JSON.stringify([outcome.reason.publicMessage, view.catalogIssue])
    for (const value of [email, accountId, workspaceId, accessToken, astra.base_instructions])
      expect(diagnostics).not.toContain(value)
    expect(view.models).toStrictEqual(oldModels)
    expect(f.rows[0].models).toStrictEqual(oldModels)
    f.expectCatalogRequest()
    f.expectNoWrites()
  })
}

it('does not create a provider if the account changes during explicit discovery', async () => {
  const f = fixture()
  const { account } = await f.api.read()
  f.systemFetch.mockImplementation(async () => {
    f.state.accountId = 'other-profile'
    return Response.json(catalog)
  })
  await expect(f.api.action('use-models', account)).rejects.toMatchObject({ code: 'SUBSCRIPTION_CHANGED' })
  f.expectCatalogRequest()
  f.expectNoWrites()
})

it('discards an in-flight sync if the account changes before the response arrives', async () => {
  const f = fixture()
  await f.seedLink()
  f.systemFetch.mockImplementation(async () => {
    f.state.accountId = 'other-profile'
    return Response.json(catalog)
  })
  await expect(f.api.syncLinked()).rejects.toMatchObject({ code: 'SUBSCRIPTION_CHANGED' })
  f.expectCatalogRequest()
  f.expectNoWrites()
  expect(f.rows[0].models).toStrictEqual(oldModels)
})

it('does not recreate a subscription unlinked during automatic discovery', async () => {
  const f = fixture()
  await f.seedLink()
  f.systemFetch.mockImplementation(async () => {
    f.rows.length = 0
    return Response.json(catalog)
  })
  await expect(f.api.syncLinked()).rejects.toMatchObject({ code: 'SUBSCRIPTION_CHANGED' })
  f.expectCatalogRequest()
  f.expectNoWrites()
})

const standardContext = { id: astra.slug, current: 272000, standard: 272000, maximum: 872000 }
const extendedContext = { ...standardContext, current: 872000 }
const extendedModels = [{ ...savedModels[0], contextWindow: 872000 }]
const contextOffer = (fields) => Response.json({ account_id: workspaceId, models: [{ ...astra, ...fields }] })

// Every test owns one settings directory. Only its synthetic provider rows and
// that directory survive opening another service in the same test.
async function isolatedFixture() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-subscription-context-'))
  onTestFinished(() => root.remove())
  const settingsPath = join(root.path, 'settings.json')
  const rows = []
  const open = () => fixture(rows, settingsPath)
  return { ...open(), open, directory: root.path }
}

async function contextFixture() {
  const f = await isolatedFixture()
  const { account } = await f.seedLink()
  const [route] = f.rows
  route.auth = { ...activeAuth }
  route.models = structuredClone(savedModels)
  const select = (mode = 'maximum', current = 272000) =>
    f.api.action('set-context', account, { id: astra.slug, mode, current })
  return { ...f, account, route, select }
}

it('links at 272k and offers 872k only from a verified Codex catalog in the current window', async () => {
  const f = await isolatedFixture()
  const { account } = await f.api.read()
  const linked = await f.api.action('use-models', account)
  expect(linked.catalogVersion).toBe('0.177.4')
  expect(linked.contexts).toStrictEqual([standardContext])
  expect((await f.api.read()).contexts).toStrictEqual([standardContext])
  expect(f.rows[0].models).toStrictEqual(savedModels)
  f.expectCatalogRequest()

  await f.close()
  const reopened = f.open()
  reopened.state.models = [{ ...savedModels[0], maximumContextWindow: 872000 }]
  expect((await reopened.api.read()).contexts).toStrictEqual([{ id: astra.slug, current: 272000 }])
  reopened.expectIdle()
})

it('sets and restores only the selected model using fresh limits and preserves local settings', async () => {
  const f = await contextFixture()
  const sibling = { ...astra, slug: 'fixture-sibling', display_name: 'Sibling', max_context_window: 512000 }
  const other = { ...savedModels[0], id: sibling.slug, name: 'Sibling' }
  const local = { ...savedModels[0], name: 'Pinned', maxTokens: 3072, outputTokenLimit: 4096 }
  f.route.models = structuredClone([other, local])
  f.systemFetch.mockImplementation(async () => Response.json({ account_id: workspaceId, models: [sibling, astra] }))
  const unchanged = { id: sibling.slug, current: 272000, standard: 272000, maximum: 512000 }

  const selected = await f.select()
  f.expectCatalogRequest()
  expect(selected.contexts).toStrictEqual([unchanged, extendedContext])
  expect((await f.api.read()).contexts).toStrictEqual(selected.contexts)
  const extended = [other, { ...local, contextWindow: 872000 }]
  expect(f.route.models).toStrictEqual(extended)

  const restored = await f.select('default', 872000)
  expect(restored.contexts).toStrictEqual([unchanged, standardContext])
  expect((await f.api.read()).contexts).toStrictEqual(restored.contexts)
  expect(f.route.models).toStrictEqual([other, local])
  expect(f.systemFetch).toHaveBeenCalledTimes(2)
  expect(f.runtime.createProvider).not.toHaveBeenCalled()
  expect(f.runtime.replaceSubscriptionModels.mock.calls).toStrictEqual([
    [f.route.id, accountId, extended],
    [f.route.id, accountId, [other, local]],
  ])
  expect(f.changed).toHaveBeenCalledTimes(2)
})

it('creates a separate local file only for an explicit maximum and saves only the account key and choice', async () => {
  const f = await contextFixture()
  await f.api.action('use-models', f.account)
  expect(await readdir(f.directory)).toStrictEqual([])
  await f.select('default', 272000)
  expect(await readdir(f.directory)).toStrictEqual([])
  await f.select()
  expect(f.account).toBe(createHash('sha256').update(accountId).digest('hex'))
  expect(await readdir(f.directory)).toStrictEqual(['.neo-codex-context.json'])
  const content = await readFile(join(f.directory, '.neo-codex-context.json'), 'utf8')
  expect(JSON.parse(content)).toStrictEqual({
    version: 1, account: f.account, choices: [{ id: astra.slug, tokens: 872000 }],
  })
})

it('follows a new 128k standard on restart after selecting 872k and then restoring the default', async () => {
  const f = await contextFixture()
  expect((await f.select()).contexts).toStrictEqual([extendedContext])
  expect((await f.select('default', 872000)).contexts).toStrictEqual([standardContext])
  expect(f.route.models).toStrictEqual(savedModels)
  await f.close()

  const next = f.open()
  next.systemFetch.mockResolvedValueOnce(contextOffer({ context_window: 128000, max_context_window: 872000 }))
  expect(await next.api.syncLinked()).toBe(true)
  next.expectCatalogRequest()
  expect((await next.api.read()).contexts).toStrictEqual([
    { id: astra.slug, current: 128000, standard: 128000, maximum: 872000 },
  ])
  expect(f.route.models).toStrictEqual([{ ...savedModels[0], contextWindow: 128000 }])
})

it('remembers an explicit 872k across restart, ignores a higher offer and clamps to a lower one', async () => {
  const f = await contextFixture()
  expect((await f.select()).contexts).toStrictEqual([extendedContext])
  await f.close()

  const next = f.open()
  expect(await next.api.syncLinked()).toBe(true)
  expect((await next.api.read()).contexts).toStrictEqual([extendedContext])
  expect(f.route.models).toStrictEqual(extendedModels)
  for (const [maximum, current] of [[960000, 872000], [512000, 512000], [872000, 512000]]) {
    next.systemFetch.mockResolvedValueOnce(contextOffer({ max_context_window: maximum }))
    const view = await next.api.action('use-models', f.account)
    expect(view.contexts).toStrictEqual([{ ...standardContext, current, maximum }])
    expect(f.route.models).toStrictEqual([{ ...savedModels[0], contextWindow: current }])
  }
  expect(next.systemFetch).toHaveBeenCalledTimes(4)
})

it.each([
  ['unchanged', 872000, 872000],
  ['increased', 960000, 872000],
  ['reduced', 512000, 512000],
  ['withdrawn', undefined, 272000],
])('refreshes the same account after reopening when the maximum is %s', async (_reason, maximum, current) => {
  const f = await contextFixture()
  expect((await f.select()).contexts).toStrictEqual([extendedContext])
  expect(f.route.models).toStrictEqual(extendedModels)

  // A new window sees the saved choice but must establish the offer for itself.
  await f.close()
  const next = f.open()
  expect((await next.api.read()).contexts).toStrictEqual([{ id: astra.slug, current: 872000 }])
  next.expectIdle()
  next.systemFetch.mockResolvedValueOnce(contextOffer({ max_context_window: maximum }))
  expect(await next.api.syncLinked()).toBe(true)
  next.expectCatalogRequest()
  const expected = maximum === undefined ? { id: astra.slug, current } : { ...standardContext, maximum, current }
  expect((await next.api.read()).contexts).toStrictEqual([expected])
  expect(f.route.models).toStrictEqual([{ ...savedModels[0], contextWindow: current }])

  const refreshed = await next.api.action('use-models', f.account)
  expect(refreshed.contexts).toStrictEqual([{ ...standardContext, current }])
  expect(f.route.models).toStrictEqual([{ ...savedModels[0], contextWindow: current }])
  expect(next.systemFetch).toHaveBeenCalledTimes(2)
})

async function expectRejectedChange(f, action, code) {
  const [outcome] = await Promise.allSettled([action])
  expect({
    status: outcome.status,
    code: outcome.reason?.code,
    creations: f.runtime.createProvider.mock.calls.length,
    replacements: f.runtime.replaceSubscriptionModels.mock.calls.length,
    files: await readdir(f.directory),
    changes: f.changed.mock.calls.length,
  }).toStrictEqual({ status: 'rejected', code, creations: 0, replacements: 0, files: [], changes: 0 })
  expect(outcome.reason.publicMessage).toEqual(expect.any(String))
}

it('uses the latest verified maximum even if the displayed offer was larger', async () => {
  const f = await contextFixture()
  expect((await f.api.action('use-models', f.account)).contexts).toStrictEqual([standardContext])
  f.systemFetch.mockResolvedValueOnce(contextOffer({ max_context_window: 512000 }))
  expect((await f.select()).contexts).toStrictEqual([{ ...standardContext, current: 512000, maximum: 512000 }])
  expect(f.systemFetch).toHaveBeenCalledTimes(2)
  expect(f.route.models).toStrictEqual([{ ...savedModels[0], contextWindow: 512000 }])
})

it.each([
  ['a missing maximum', 'CATALOG_CONTEXT_CHANGED', () =>
    contextOffer({ max_context_window: undefined, maximumContextWindow: 872000 })],
  ['an invalid maximum', 'CATALOG_CONTEXT_CHANGED', () => contextOffer({ max_context_window: '872000' })],
  ['a delisted model', 'CATALOG_CONTEXT_CHANGED', () => contextOffer({ slug: 'fixture-replacement' })],
  ['a different workspace', 'SUBSCRIPTION_CHANGED', () => Response.json({ ...catalog, account_id: 'other' })],
  ['expired access', 'CATALOG_ACCESS', () => new Response(null, { status: 401 })],
  ['an offline catalog', 'CATALOG_UNAVAILABLE', () => Promise.reject(new Error('offline'))],
])('cannot apply a previously verified maximum after %s', async (_reason, code, reply) => {
  const f = await contextFixture()
  expect((await f.api.action('use-models', f.account)).contexts).toStrictEqual([standardContext])
  f.systemFetch.mockImplementationOnce(reply)
  await expectRejectedChange(f, f.select(), code)
  expect(f.systemFetch).toHaveBeenCalledTimes(2)
  expect(f.route.models).toStrictEqual(savedModels)
})

it.each([
  { current: undefined }, { current: 0 }, { current: '272000' }, { current: 272000.5 },
  { current: Number.MAX_SAFE_INTEGER + 1 }, { id: ' ' }, { mode: 'custom' },
])('rejects invalid set-context input %j before discovery', async (invalid) => {
  const f = await contextFixture()
  const choice = { id: astra.slug, mode: 'maximum', current: 272000, ...invalid }
  await expectRejectedChange(f, f.api.action('set-context', f.account, choice), 'CATALOG_CONTEXT_CHANGED')
  f.expectIdle()
})

it('rejects a stale current value after another window restores the standard size', async () => {
  const f = await contextFixture()
  f.route.models = structuredClone(extendedModels)
  const [previous] = (await f.api.read()).contexts
  expect(previous.current).toBe(872000)
  const other = f.open()
  await other.api.action('set-context', f.account, { id: previous.id, mode: 'default', current: previous.current })
  expect(f.route.models).toStrictEqual(savedModels)
  await expectRejectedChange(f, f.select('maximum', previous.current), 'CATALOG_CONTEXT_CHANGED')
  expect(f.route.models).toStrictEqual(savedModels)
})

it('keeps the saved maximum intact if restoring the default cannot be verified offline', async () => {
  const f = await contextFixture()
  expect((await f.select()).contexts).toStrictEqual([extendedContext])
  const file = join(f.directory, '.neo-codex-context.json')
  const saved = await readFile(file, 'utf8')
  f.systemFetch.mockRejectedValueOnce(new Error('offline'))
  await expect(f.select('default', 872000)).rejects.toMatchObject({ code: 'CATALOG_UNAVAILABLE' })
  expect(f.systemFetch).toHaveBeenCalledTimes(2)
  expect(f.runtime.replaceSubscriptionModels).toHaveBeenCalledTimes(1)
  expect(f.route.models).toStrictEqual(extendedModels)
  expect(await readFile(file, 'utf8')).toBe(saved)
})

it('discards an old preference when the stored window was changed outside the service', async () => {
  const f = await contextFixture()
  expect((await f.select()).contexts).toStrictEqual([extendedContext])
  await f.close()
  f.route.models = structuredClone(savedModels)
  const next = f.open()
  next.systemFetch.mockResolvedValueOnce(contextOffer({ context_window: 128000 }))
  expect(await next.api.syncLinked()).toBe(true)
  expect((await next.api.read()).contexts).toStrictEqual([{ ...standardContext, standard: 128000, current: 128000 }])
  expect(f.route.models).toStrictEqual([{ ...savedModels[0], contextWindow: 128000 }])
})

async function linkOtherAccount(f) {
  const other = f.open()
  other.state.accountId = 'other-profile'
  await other.seedLink()
  const route = f.rows.at(-1)
  route.auth = { ...activeAuth }
  route.models = structuredClone(savedModels)
  return { other, route }
}

it('does not transfer a saved maximum to a new account even with the same model and effective window', async () => {
  const f = await contextFixture()
  expect((await f.select()).contexts).toStrictEqual([extendedContext])
  await f.close()
  f.rows.length = 0
  const { other, route } = await linkOtherAccount(f)
  route.models = structuredClone(extendedModels)
  expect(await other.api.syncLinked()).toBe(true)
  expect((await other.api.read()).contexts).toStrictEqual([standardContext])
  expect(route.models).toStrictEqual(savedModels)
})

it.each(['connected', 'pending'])('prevents a second sign-in while the subscription is %s', async (status) => {
  const f = await contextFixture()
  f.state.status = status
  await expectRejectedChange(f, f.api.action('start'), 'SUBSCRIPTION_ALREADY_ACTIVE')
  f.expectIdle()
})

it('does not create a second active Codex subscription for a newly selected account', async () => {
  const f = await contextFixture()
  f.state.accountId = 'other-profile'
  const { account } = await f.api.read()
  await expectRejectedChange(f, f.api.action('use-models', account), 'SUBSCRIPTION_CONFLICT')
  expect(f.rows).toHaveLength(1)
})

it('blocks context changes if two accounts are active for the same provider', async () => {
  const f = await contextFixture()
  await linkOtherAccount(f)
  await expectRejectedChange(f, f.select(), 'SUBSCRIPTION_CONFLICT')
  f.expectIdle()
})

it('rejects a profile without a confirmed OAuth connection before updating its context', async () => {
  const f = await contextFixture()
  delete f.route.auth
  await expectRejectedChange(f, f.select(), 'SUBSCRIPTION_CHANGED')
  f.expectIdle()
})

it('ignores an inactive subscription and a configured API profile when counting active accounts', async () => {
  const f = await contextFixture()
  const { route } = await linkOtherAccount(f)
  route.auth.configured = false
  f.rows.push({ id: 'fixture-api', configured: true, auth: { source: 'env', configured: true }, models: [] })
  const untouched = structuredClone(f.rows.slice(1))
  expect((await f.select()).contexts).toStrictEqual([extendedContext])
  expect(f.route.models).toStrictEqual(extendedModels)
  expect(f.rows.slice(1)).toStrictEqual(untouched)
})

const routeChanged = expect.stringMatching(/^(PROVIDER_CHANGED|SUBSCRIPTION_CHANGED)$/)
it.each([
  ['the account changes', 'SUBSCRIPTION_CHANGED', (f) => { f.state.accountId = 'other-profile' }],
  ['authorization expires', 'SUBSCRIPTION_CHANGED', (f) => { f.state.status = 'reauth-required' }],
  ['the route is removed', 'SUBSCRIPTION_CHANGED', (f) => { f.rows.length = 0 }],
  ['the owner changes', routeChanged, (f) => { f.route.oauthAccountId = 'other-profile' }],
  ['the model window changes', 'PROVIDER_CHANGED', (f) => { f.route.models[0].contextWindow = 128000 }],
  ['the protocol changes', routeChanged, (f) => { f.route.protocol = 'openai-completions' }],
  ['the endpoint changes', routeChanged, (f) => { f.route.baseURL = 'http://127.0.0.1:1' }],
  ['the subscription is deactivated', routeChanged, (f) => { f.route.auth.configured = false }],
  ['another account becomes active', 'SUBSCRIPTION_CONFLICT', linkOtherAccount],
])('discards set-context if %s during discovery', async (_reason, code, change) => {
  const f = await contextFixture()
  let updated
  f.systemFetch.mockImplementationOnce(async () => {
    await change(f)
    updated = structuredClone(f.rows)
    return Response.json(catalog)
  })
  await expectRejectedChange(f, f.select(), code)
  f.expectCatalogRequest()
  expect(f.rows).toStrictEqual(updated)
})
