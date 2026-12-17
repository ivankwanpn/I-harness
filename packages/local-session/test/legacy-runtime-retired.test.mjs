import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it, onTestFinished, test, vi } from 'vitest'
import { codingSubscriptions, openLocalSettings, withResource } from '@ih-neo/local-session'
import { createCredentialStore } from '@ih-neo/credential-refs'
import { subscriptionProfile } from '../src/subscription-route.mjs'
import { videoTransport } from '../src/video-model.mjs'
import { webCredentials } from '../src/web-credentials.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'
import { profileRuntime, selectModel } from '../src/model.mjs'
import { providerSettings } from '../src/provider-settings.mjs'
import { setModelRuntimeFactoryForTest } from '../src/model-runtime-host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const retire = ['settings', 'credentials', 'coding-plans', 'provider-runtime/file']
const gateway = process.env.IH_AUDIT_GATEWAY
const gatewayIt = test.skipIf(!gateway)
const execFileAsync = promisify(execFile)

function guardedLoad(services) {
  const calls = []
  async function load(name) {
    calls.push(name)
    if (retire.includes(name))
      throw Object.assign(new Error('Legacy runtime entry must not be requested: ' + name), {
        code: 'RUNTIME_ENTRY_UNQUALIFIED',
      })
    if (!Object.hasOwn(services, name))
      throw new Error('Unexpected runtime entry: ' + name)
    return services[name]
  }
  load.calls = calls
  return load
}

it('keeps importing local-session and Neo owners disk-free until a credential store method is called', async () => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-retired-import-'))
  onTestFinished(() => scratch.remove())
  const config = path.join(scratch.path, 'config')
  await mkdir(config)
  await writeFile(path.join(config, 'credentials.json'), '{"refs":')
  const entry = new URL('../src/index.mjs', import.meta.url).href
  const storeEntry = new URL('../../credential-refs/src/index.ts', import.meta.url).href
  const storePath = path.join(config, 'credentials.json')
  const env = { ...process.env, IH_CONFIG_DIR: config }
  const imported = await execFileAsync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        `const api = await import(${JSON.stringify(entry)})`,
        `const store = await import(${JSON.stringify(storeEntry)})`,
        `process.stdout.write(JSON.stringify({ coding: typeof api.codingSubscriptions, store: typeof store.createCredentialStore }))`,
      ].join('\n'),
    ],
    { cwd: scratch.path, env, encoding: 'utf8', windowsHide: true },
  )
  expect(JSON.parse(imported.stdout)).toEqual({ coding: 'function', store: 'function' })
  expect(imported.stderr).not.toContain('[credential-refs]')
  const lazy = await execFileAsync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        `const { createCredentialStore } = await import(${JSON.stringify(storeEntry)})`,
        `const store = createCredentialStore(${JSON.stringify(storePath)})`,
        `const info = store.describe(['P4_LAZY_KEY'])`,
        `process.stdout.write(JSON.stringify(info))`,
      ].join('\n'),
    ],
    { cwd: scratch.path, env, encoding: 'utf8', windowsHide: true },
  )
  expect(JSON.parse(lazy.stdout)).toEqual({ P4_LAZY_KEY: { configured: false, source: 'file', writable: true } })
  expect(lazy.stderr).toContain('[credential-refs] credential file')
  expect(lazy.stderr).toContain('unreadable or corrupt')
})

it('resolves web and video credentials through Neo while runtime.load rejects retired legacy entries', async () => {
  const env = process.env
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-retired-credentials-'))
  onTestFinished(async () => {
    process.env = env
    vi.unstubAllGlobals()
    await scratch.remove()
  })
  const config = path.join(scratch.path, 'config')
  await mkdir(config)
  const settingsPath = path.join(config, 'settings.json')
  const credentialsPath = path.join(config, 'credentials.json')
  const webSecret = 'p4-web-file-secret'
  const videoSecret = 'p4-video-file-secret'
  await writeFile(
    credentialsPath,
    JSON.stringify({ refs: { P4_WEB_API_KEY: webSecret, P4_VIDEO_API_KEY: videoSecret } }),
  )
  process.env = { ...env, IH_CONFIG_DIR: config, NO_PROXY: '*', no_proxy: '*' }
  delete process.env.P4_WEB_API_KEY
  delete process.env.P4_VIDEO_API_KEY
  delete process.env.DEEPSEEK_API_KEY

  let rows = []
  let runtimeSettings
  const load = guardedLoad({
  })
  onTestFinished(
    setModelRuntimeFactoryForTest(async (usedLoad, selectedSettingsPath) => {
      if (usedLoad !== load) return undefined
      runtimeSettings = selectedSettingsPath
      return { directory: async () => structuredClone(rows) }
    }),
  )
  const webRow = {
    id: 'p4-web',
    displayName: 'P4 web route',
    protocol: 'openai-completions',
    baseURL: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'P4_WEB_API_KEY',
    configured: true,
    auth: { configured: true, source: 'file', writable: true },
  }
  rows = [webRow]
  const credentials = await webCredentials(load, 'p4-web')
  expect(runtimeSettings).toBe(settingsPath)
  expect(credentials.accounts).toEqual([{ id: 'p4-web', name: 'P4 web route' }])
  expect(credentials.hasEnvKey).toBe(false)
  const bound = credentials.select('auto')
  expect(bound).toMatchObject({ id: 'p4-web', ref: 'P4_WEB_API_KEY', source: 'file' })
  await expect(credentials.resolve('auto', bound, new AbortController().signal)).resolves.toBe(webSecret)
  await expect(credentials.resolve('auto', bound, AbortSignal.abort())).rejects.toMatchObject({
    name: 'AbortError',
  })

  process.env.P4_WEB_API_KEY = 'p4-web-env-secret'
  // The legacy directory projection reports env shadows; the secret itself must come from Neo.
  rows = [{ ...webRow, auth: { configured: true, source: 'env', writable: false } }]
  const shadowed = await webCredentials(load, 'p4-web')
  const envBound = shadowed.select('auto')
  expect(envBound).toMatchObject({ id: 'p4-web', ref: 'P4_WEB_API_KEY', source: 'env' })
  await expect(shadowed.resolve('auto', envBound, new AbortController().signal)).resolves.toBe(
    'p4-web-env-secret',
  )
  delete process.env.P4_WEB_API_KEY

  const videoRow = {
    id: 'p4-video',
    protocol: 'openai-responses',
    baseURL: 'https://video.invalid/v1',
    apiKeyEnv: 'P4_VIDEO_API_KEY',
    configured: true,
    auth: { configured: true, source: 'file', writable: true },
    models: [{ id: 'gpt-6.3-astra', name: 'Astra' }],
  }
  rows = [videoRow]
  const sent = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input, init = {}) => {
      sent.push({
        url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        init,
      })
      return new Response('fixture', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }),
  )
  const selected = {
    protocol: 'openai-responses',
    billingKind: 'api',
    binding: { profile: 'p4-video', model: 'gpt-6.3-astra' },
  }
  const send = await videoTransport(load, selected, {})
  await send('{"fixture":"video"}', new AbortController().signal)
  expect(sent).toHaveLength(1)
  expect(sent[0].url).toBe('https://video.invalid/v1/responses')
  expect(sent[0].init.method).toBe('POST')
  expect(sent[0].init.redirect).toBe('error')
  expect(sent[0].init.body).toBe('{"fixture":"video"}')
  expect(new Headers(sent[0].init.headers).get('authorization')).toBe('Bearer ' + videoSecret)
  expect(new Headers(sent[0].init.headers).get('content-type')).toBe('application/json')
  expect(load.calls).toEqual([])
  expect(load.calls).not.toContain('settings')
  expect(load.calls).not.toContain('provider-runtime/file')
})

it('drives the real Neo codex subscription service for state, catalog, refresh, sign-out, pending login and cancel', async () => {
  const env = process.env
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-retired-subscription-'))
  const fetchSpy = vi.fn()
  const changed = vi.fn()
  onTestFinished(async () => {
    process.env = env
    vi.unstubAllGlobals()
    await scratch.remove()
  })
  const config = path.join(scratch.path, 'config')
  const directory = path.join(config, 'coding-plans', 'openai-codex')
  const settingsPath = path.join(config, 'settings.json')
  const managementPath = path.join(directory, 'management.json')
  await mkdir(directory, { recursive: true })
  process.env = { ...env, NO_PROXY: '*', no_proxy: '*', IH_CONFIG_DIR: config }
  const accountId = 'p4-account-id'
  const workspaceId = 'p4-workspace'
  const account = createHash('sha256').update(accountId).digest('hex')
  const profileId = subscriptionProfile(accountId)
  expect(profileId).toBe('codex-sub-' + account.slice(0, 16))
  const future = Date.now() + 3_600_000
  const seeded = {
    version: 1,
    redemptions: [{ accountId, requestId: 'p4-request', creditId: 'p4-credit' }],
    unknownTopLevel: { keep: true },
    profile: {
      status: 'connected',
      accountId,
      subject: 'p4-subject',
      workspaceId,
      sessionId: 'p4-session',
      email: 'p4@example.invalid',
      accessToken: 'p4-access-token',
      expiresAt: future,
      unknownProfileField: 'keep-me',
      view: {
        plan: 'plus',
        availableCount: 2,
        creditBalance: { balance: '12.50', unlimited: false, hasCredits: true },
        usageUpdatedAt: 123,
        windows: [{ name: '5h', usedPercent: 10, resetsAt: 456 }],
        credits: [{ id: 'credit-1', status: 'available', resetType: 'codex_rate_limits' }],
        outcome: 'reset',
      },
      models: [{ id: 'legacy-cache-model', name: 'Legacy cache' }],
    },
  }
  await writeFile(managementPath, JSON.stringify(seeded))
  let rows = [
    {
      id: profileId,
      configured: true,
      protocol: 'openai-responses',
      oauthProvider: 'openai-codex',
      oauthAccountId: accountId,
      auth: { source: 'oauth', configured: true, writable: false },
      models: [{ id: 'fixture-old-model', name: 'Old' }],
    },
  ]
  const runtime = {
    directory: vi.fn(async () => structuredClone(rows)),
    createProvider: vi.fn(async () => {
      throw new Error('Catalog sync must update the existing linked route')
    }),
    replaceSubscriptionModels: vi.fn(async (id, owner, models) => {
      const row = rows.find((entry) => entry.id === id && entry.oauthAccountId === owner)
      if (!row) throw new Error('Unexpected subscription route')
      row.models = structuredClone(models)
    }),
  }
  const load = guardedLoad({})
  onTestFinished(
    setModelRuntimeFactoryForTest(async (usedLoad) =>
      usedLoad === load ? runtime : undefined,
    ),
  )
  fetchSpy.mockImplementation(async (input, init = {}) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = new Headers(init.headers)
    if (href.startsWith('https://chatgpt.com/backend-api/codex/models?client_version=')) {
      expect(headers.get('authorization')).toBe('Bearer p4-access-token')
      expect(headers.get('chatgpt-account-id')).toBe(workspaceId)
      expect(href).toBe('https://chatgpt.com/backend-api/codex/models?client_version=0.177.4')
      return Response.json({
        account_id: workspaceId,
        models: [
          {
            slug: 'gpt-6.3-astra',
            display_name: 'GPT-6.3-Astra',
            visibility: 'list',
            supported_in_api: true,
            minimal_client_version: '0.177.4',
            context_window: 272000,
            max_context_window: 872000,
            input_modalities: ['text', 'image'],
          },
        ],
      })
    }
    if (href === 'https://chatgpt.com/backend-api/wham/usage') {
      expect(headers.get('authorization')).toBe('Bearer p4-access-token')
      expect(headers.get('chatgpt-account-id')).toBe(workspaceId)
      return Response.json({
        account_id: workspaceId,
        plan_type: 'pro',
        rate_limit: {
          primary_window: { used_percent: 42, reset_at: 1_800_000_100, limit_window_seconds: 1800 },
        },
        credits: { balance: '9.50', unlimited: false, has_credits: true },
        rate_limit_reset_credits: { available_count: 2 },
      })
    }
    if (href === 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits') {
      expect(headers.get('authorization')).toBe('Bearer p4-access-token')
      expect(headers.get('chatgpt-account-id')).toBe(workspaceId)
      return Response.json({
        account_id: workspaceId,
        available_count: 3,
        credits: [
          {
            id: 'credit-1',
            status: 'available',
            reset_type: 'codex_rate_limits',
            title: 'Reset card',
            expires_at: '2027-01-01T00:00:00.000Z',
          },
        ],
      })
    }
    if (href === 'https://auth.openai.com/api/accounts/deviceauth/usercode')
      return Response.json({
        device_auth_id: 'p4-device',
        user_code: 'P4-CODE',
        expires_in: 60,
        interval: 1,
      })
    if (href === 'https://auth.openai.com/api/accounts/deviceauth/token')
      return new Response(null, { status: 403 })
    throw new Error('Unexpected subscription fixture request: ' + href)
  })
  vi.stubGlobal('fetch', fetchSpy)

  const api = codingSubscriptions(load, changed)
  onTestFinished(() => api.close())

  const initial = await api.read()
  expect(initial).toMatchObject({
    provider: 'openai-codex',
    status: 'connected',
    account,
    label: 'p4@example.invalid',
    plan: 'plus',
    availableCount: 2,
    creditBalance: { balance: '12.50' },
    windows: [{ name: '5h', usedPercent: 10, resetsAt: 456 }],
    linked: true,
    catalogVersion: '0.177.4',
  })
  expect(initial.models).toStrictEqual([{ id: 'fixture-old-model', name: 'Old' }])
  const initialJson = JSON.stringify(initial)
  expect(initialJson).not.toContain('legacy-cache-model')
  expect(initialJson).not.toContain('outcome')
  expect(initialJson).not.toContain('pendingRedemption')
  expect(initialJson).not.toContain('p4-access-token')
  expect(initial).not.toHaveProperty('outcome')
  expect(initial).not.toHaveProperty('pendingRedemption')
  expect(fetchSpy).not.toHaveBeenCalled()

  const linked = await api.action('use-models', account)
  expect(linked.models).toStrictEqual([{ id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' }])
  expect(linked.contexts).toStrictEqual([
    { id: 'gpt-6.3-astra', current: 272000, standard: 272000, maximum: 872000 },
  ])
  expect(runtime.replaceSubscriptionModels).toHaveBeenCalledWith(profileId, accountId, [
    expect.objectContaining({ id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' }),
  ])
  expect(changed).toHaveBeenCalled()
  const managed = JSON.parse(await readFile(managementPath, 'utf8'))
  expect(managed.unknownTopLevel).toEqual({ keep: true })
  expect(managed.profile.unknownProfileField).toBe('keep-me')
  expect(managed.profile.view.outcome).toBe('reset')
  expect(managed.redemptions).toEqual(seeded.redemptions)
  expect(managed.profile.models).toEqual(seeded.profile.models)

  const refreshed = await api.action('refresh', account)
  expect(refreshed).toMatchObject({
    status: 'connected',
    account,
    plan: 'pro',
    availableCount: 3,
    creditBalance: { balance: '9.50' },
    windows: [{ name: '30 minutes', usedPercent: 42, resetsAt: 1_800_000_100_000 }],
  })
  expect(refreshed.models).toStrictEqual([{ id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' }])
  expect(JSON.parse(await readFile(managementPath, 'utf8')).unknownTopLevel).toEqual({ keep: true })

  const signedOut = await api.action('signout', account)
  expect(signedOut).toMatchObject({ provider: 'openai-codex', status: 'disconnected', account: null })
  expect(signedOut.models).toEqual([])
  const afterSignOut = JSON.parse(await readFile(managementPath, 'utf8'))
  expect(afterSignOut).toMatchObject({
    version: 1,
    redemptions: seeded.redemptions,
    unknownTopLevel: { keep: true },
  })
  expect(afterSignOut.profile).toBeUndefined()
  expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('revocation'))).toBe(false)

  const pending = await api.action('start')
  expect(pending).toMatchObject({
    provider: 'openai-codex',
    status: 'pending',
    account: null,
    models: [],
    login: { code: 'P4-CODE', url: 'https://auth.openai.com/codex/device' },
  })
  expect(JSON.stringify(pending)).not.toContain('p4-device')
  expect(await api.action('cancel')).toMatchObject({
    provider: 'openai-codex',
    status: 'disconnected',
    account: null,
  })
  const afterCancel = JSON.parse(await readFile(managementPath, 'utf8'))
  expect(afterCancel).toMatchObject({ version: 1, redemptions: seeded.redemptions, unknownTopLevel: { keep: true } })
  expect(afterCancel.profile).toBeUndefined()
  expect(afterCancel.attempt).toBeUndefined()

  expect(load.calls).not.toContain('credentials')
  expect(load.calls).not.toContain('coding-plans')
  expect(load.calls).not.toContain('settings')
  expect(load.calls).not.toContain('provider-runtime/file')
  expect(load.calls).toEqual([])
})

gatewayIt(
  'runs provider settings and catalog discovery through Neo provider-config and credential-refs with legacy runtime entries rejected',
  async () => {
    const env = process.env
    const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-retired-provider-'))
    onTestFinished(async () => {
      process.env = env
      vi.unstubAllGlobals()
      await scratch.remove()
    })
    const config = path.join(scratch.path, 'config')
    const home = path.join(scratch.path, 'state')
    await mkdir(config)
    process.env = { ...env, IH_CONFIG_DIR: config, HOME: home, USERPROFILE: home, NO_PROXY: '*', no_proxy: '*' }
    delete process.env.P4_CATALOG_API_KEY
    const credentialsPath = path.join(config, 'credentials.json')
    const settingsPath = path.join(config, 'settings.json')
    await writeFile(credentialsPath, JSON.stringify({ refs: { P4_UNRELATED_KEY: 'keep-me' } }))

    const requests = []
    const server = createServer((req, res) => {
      requests.push({ method: req.method, url: req.url, headers: req.headers })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'dawn' }, { id: 'ember', name: 'Ember' }] }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    onTestFinished(() => server[Symbol.asyncDispose]())
    const baseURL = 'http://127.0.0.1:' + server.address().port + '/lab'

    const gatewayLoad = await openRuntime(gateway)
    onTestFinished(() => gatewayLoad.close())
    const requested = []
    async function load(name, scope) {
      requested.push(name)
      if (retire.includes(name))
        throw Object.assign(new Error('Legacy runtime entry must not be requested: ' + name), {
          code: 'RUNTIME_ENTRY_UNQUALIFIED',
        })
      return gatewayLoad(name, scope)
    }
    load.signal = gatewayLoad.signal
    const settings = await openLocalSettings({ home, runtime: { load } })
    onTestFinished(() => settings.close())
    const api = settings.providerSettings
    await expect(settings.load('credentials')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
    await expect(settings.load('coding-plans')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
    await expect(settings.load('settings')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
    await expect(settings.load('provider-runtime/file')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })

    const id = 'p4-catalog'
    const created = await api.change({
      action: 'create',
      id,
      name: 'P4 catalog',
      protocol: 'openai-completions',
      url: baseURL,
      models: ['local'],
    })
    let row = created.rows.find((entry) => entry.id === id)
    expect(row).toMatchObject({ credential: false, models: [{ id: 'local', name: 'local' }] })
    const keyed = await api.change({
      action: 'credential',
      id,
      revision: row.revision,
      value: 'p4-synthetic-key',
    })
    row = keyed.rows.find((entry) => entry.id === id)
    expect(row).toMatchObject({ credential: true, removal: 'with-key' })
    expect(JSON.parse(await readFile(credentialsPath, 'utf8')).refs).toEqual({
      P4_UNRELATED_KEY: 'keep-me',
      P4_CATALOG_API_KEY: 'p4-synthetic-key',
    })
    expect(JSON.parse(await readFile(settingsPath, 'utf8')).llm.providers[id].apiKeyEnv).toBe(
      'P4_CATALOG_API_KEY',
    )

    const preview = await api.discover({ id, revision: row.revision })
    expect(preview.models).toMatchObject([{ id: 'dawn', name: 'dawn' }, { id: 'ember', name: 'Ember' }])
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      method: 'GET',
      headers: { authorization: 'Bearer p4-synthetic-key' },
    })
    expect(requests[0].url).toBe('/lab/v1/models')
    expect(JSON.stringify(preview)).not.toContain('p4-synthetic-key')

    const removed = await api.change({ action: 'remove', id, revision: row.revision })
    expect(removed.rows.find((entry) => entry.id === id)).toBeUndefined()
    expect(JSON.parse(await readFile(credentialsPath, 'utf8')).refs).toEqual({
      P4_UNRELATED_KEY: 'keep-me',
    })
    expect(JSON.parse(await readFile(settingsPath, 'utf8')).llm.providers[id]).toBeUndefined()
    expect(requests).toHaveLength(1)
    expect(requested).not.toContain('settings')
    expect(requested).not.toContain('provider-runtime/file')
    expect(requested).not.toContain('credentials')
    expect(requested).not.toContain('coding-plans')
  },
  20000,
)

gatewayIt(
  'keeps provider writes readable through fresh Neo runtimes while runtime.load rejects provider-runtime/file',
  async () => {
    const env = process.env
    const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-settings-handoff-'))
    onTestFinished(async () => {
      process.env = env
      await scratch.remove()
    })
    const config = path.join(scratch.path, 'config')
    const home = path.join(scratch.path, 'state')
    const settingsPath = path.join(config, 'settings.json')
    const credentialsPath = path.join(config, 'credentials.json')
    await mkdir(config)
    process.env = { ...env, IH_CONFIG_DIR: config, HOME: home, USERPROFILE: home, NO_PROXY: '*', no_proxy: '*' }
    delete process.env.P4_PROOF_API_KEY

    const requests = []
    const server = createServer((req, res) => {
      requests.push({ method: req.method, url: req.url, headers: req.headers })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'dawn' }, { id: 'ember', name: 'Ember' }] }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    onTestFinished(() => server[Symbol.asyncDispose]())
    const baseURL = 'http://127.0.0.1:' + server.address().port + '/lab'

    const gatewayLoad = await openRuntime(gateway)
    onTestFinished(() => gatewayLoad.close())
    const requested = []
    async function load(name, scope) {
      requested.push(name)
      if (name === 'settings')
        throw Object.assign(new Error('Legacy settings must not be requested'), {
          code: 'RUNTIME_ENTRY_UNQUALIFIED',
        })
      return gatewayLoad(name, scope)
    }
    load.signal = gatewayLoad.signal
    const client = await openLocalSettings({ home, runtime: { load } })
    onTestFinished(() => client.close())
    const api = client.providerSettings
    await expect(client.load('settings')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
    await expect(load('settings')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
    requested.length = 0

    const id = 'p4-handoff'
    const row = (directory) => directory.rows.find((entry) => entry.id === id)
    const created = await api.change({
      action: 'create',
      id,
      name: 'P4 handoff',
      protocol: 'openai-completions',
      url: baseURL,
      models: ['local'],
    })
    expect(row(created)).toMatchObject({ credential: false, models: [{ id: 'local', name: 'local' }] })
    const keyed = await api.change({
      action: 'credential',
      id,
      revision: row(created).revision,
      value: 'p4-synthetic-proof-key',
    })
    const defaulted = await api.change({
      action: 'default',
      id,
      revision: row(keyed).revision,
      model: 'local',
    })
    expect(row(defaulted)).toMatchObject({ credential: true, defaultModel: 'local', removal: 'with-key' })

    // Add fields outside the known provider schema before Neo performs the model edit and removal.
    const seeded = JSON.parse(await readFile(settingsPath, 'utf8'))
    seeded.onboarding = { welcomeNoticeVersion: 'keep' }
    seeded.unknownTopLevel = { keep: true }
    seeded.llm.providers[id].unknownProviderField = 'keep-provider'
    await writeFile(settingsPath, JSON.stringify(seeded, null, 2) + '\n')
    expect(JSON.parse(await readFile(credentialsPath, 'utf8')).refs).toHaveProperty('P4_HANDOFF_API_KEY')

    const beforeEdit = row(await api.list())
    const edited = await api.change({
      action: 'edit-model',
      id,
      revision: beforeEdit.revision,
      model: 'local',
      fields: { name: 'Edited by Neo', contextWindow: 65536 },
    })
    expect(row(edited).models).toContainEqual({ id: 'local', name: 'Edited by Neo' })
    const afterEdit = await readFile(settingsPath, 'utf8')
    expect(afterEdit).toContain('unknownTopLevel')
    expect(afterEdit).toContain('welcomeNoticeVersion')
    expect(afterEdit).toContain('unknownProviderField')

    await expect(gatewayLoad('provider-runtime/file')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })
    // A fresh Neo file runtime reads the same file Neo just wrote.
    const fresh = await profileRuntime(client.load)
    const freshRow = (await fresh.directory()).find((entry) => entry.id === id)
    expect(freshRow).toMatchObject({
      id,
      displayName: 'P4 handoff',
      models: [expect.objectContaining({ id: 'local', name: 'Edited by Neo', contextWindow: 65536 })],
    })

    const preview = await api.discover({ id, revision: row(edited).revision })
    expect(preview.models).toMatchObject([{ id: 'dawn', name: 'dawn' }, { id: 'ember', name: 'Ember' }])
    expect(requests).toHaveLength(1)
    expect(requests[0].headers.authorization).toBe('Bearer p4-synthetic-proof-key')

    const beforeRemove = row(await api.list())
    const removed = await api.change({ action: 'remove', id, revision: beforeRemove.revision })
    expect(row(removed)).toBeUndefined()
    expect((await (await profileRuntime(client.load)).directory()).find((entry) => entry.id === id)).toBeUndefined()
    expect(JSON.parse(await readFile(credentialsPath, 'utf8')).refs).not.toHaveProperty('P4_HANDOFF_API_KEY')
    const afterRemove = await readFile(settingsPath, 'utf8')
    expect(afterRemove).toContain('unknownTopLevel')
    expect(afterRemove).toContain('welcomeNoticeVersion')
    expect(afterRemove).not.toContain('p4-synthetic-proof-key')

    expect(requested).not.toContain('provider-runtime/file')
    expect(requested).not.toContain('settings')
    expect(requested).not.toContain('credentials')
    expect(requested).not.toContain('coding-plans')
  },
  20000,
)

gatewayIt(
  'drives Neo model runtime CRUD, discovery, resolveModel and selectModel through the legacy adapter bridge offline',
  async () => {
    const env = process.env
    const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-model-bridge-'))
    onTestFinished(async () => {
      process.env = env
      vi.unstubAllGlobals()
      await scratch.remove()
    })
    const config = path.join(scratch.path, 'config')
    const home = path.join(scratch.path, 'state')
    await mkdir(config)
    process.env = {
      ...env,
      IH_CONFIG_DIR: config,
      HOME: home,
      USERPROFILE: home,
      NO_PROXY: '*',
      no_proxy: '*',
    }
    delete process.env.BRIDGE_PROOF_API_KEY
    const server = await startLocalModels({
      catalog: () => ({ data: [{ id: 'dawn' }, { id: 'ember', name: 'Ember' }] }),
      handleTool: () => ({ text: 'bridge-ok' }),
    })
    onTestFinished(() => server.close())
    const load = await openRuntime(gateway)
    onTestFinished(() => load.close())
    await expect(load('provider-runtime/file')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })
    const settings = providerSettings(load)
    const id = 'bridge-proof'
    const row = (directory) => directory.rows.find((entry) => entry.id === id)
    const created = await settings.change({
      action: 'create',
      id,
      name: 'Bridge proof',
      protocol: 'openai-completions',
      url: server.baseUrl + '/v1',
      models: ['local'],
    })
    expect(row(created)).toMatchObject({
      credential: false,
      models: [{ id: 'local', name: 'local' }],
    })
    const keyed = await settings.change({
      action: 'credential',
      id,
      revision: row(created).revision,
      value: 'bridge-synthetic-key',
    })
    const defaulted = await settings.change({
      action: 'default',
      id,
      revision: row(keyed).revision,
      model: 'local',
    })
    expect(row(defaulted)).toMatchObject({ credential: true, defaultModel: 'local' })
    const edited = await settings.change({
      action: 'edit-model',
      id,
      revision: row(defaulted).revision,
      model: 'local',
      fields: { name: 'Renamed local', contextWindow: 65536 },
    })
    expect(row(edited).models).toContainEqual({ id: 'local', name: 'Renamed local' })
    const preview = await settings.discover({ id, revision: row(edited).revision })
    expect(preview.models.map((model) => model.id)).toEqual(['dawn', 'ember'])
    const cataloged = await settings.change({
      action: 'catalog',
      id,
      revision: row(edited).revision,
      version: preview.version,
      models: ['dawn'],
    })
    expect(row(cataloged).models.map((model) => model.id)).toEqual(['local', 'dawn'])
    expect(server.calls).toEqual([])

    const runtime = await profileRuntime(load, path.join(config, 'settings.json'))
    const resolved = await runtime.resolveModel({ override: id + ':local' })
    expect(resolved.status).toBe('ready')
    if (resolved.status === 'ready') {
      expect(resolved.binding.protocol).toBe('openai-compatible')
      expect(resolved.binding.providerId).toBe(id)
      expect(resolved.binding.modelId).toBe('local')
      expect(typeof resolved.binding.client.prepare).toBe('function')
    }
    const selected = await selectModel(load, { profile: id, model: 'local' })
    let text = ''
    for await (const event of selected.prepare ? await (await selected.prepare({
      messages: [{ role: 'user', content: 'hello bridge' }],
      tools: [],
      systemPrompt: '',
    })).stream() : []) {
      if (event.type === 'text/chunk') text += event.text
    }
    expect(text).toBe('bridge-ok')
    expect(server.calls).toEqual(['chat'])
    const removed = await settings.change({ action: 'remove', id, revision: row(cataloged).revision })
    expect(row(removed)).toBeUndefined()
  },
  20000,
)
