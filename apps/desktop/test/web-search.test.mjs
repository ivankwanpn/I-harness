import { execFileSync } from 'node:child_process'
import { EventEmitter, on } from 'node:events'
import { mkdir, mkdtempDisposable, realpath, rename, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { createDesktopHost } from '../src/host.mjs'

const wire = { send: vi.fn(), page: vi.fn() }
const runtime = process.env.IH_AUDIT_GATEWAY
const test = it.skipIf(!runtime)
const defaults = {
  revision: 0,
  searchProvider: 'off',
  fetchProvider: 'off',
  count: 10,
  maxUses: 5,
  searchBilling: 'auto',
  fetchBilling: 'auto',
}
const searchURL = 'https://api.deepseek.com/v1/tools/search'
const messagesURL = 'https://api.deepseek.com/anthropic/v1/messages'
const fetchURL = 'https://api.deepseek.com/v1/tools/fetch'
const synthetic = 'synthetic-deepseek-test-only'
const query = '燕鷗 C++ & tide charts'
const hit = { title: 'Tern census', url: 'https://atlas.example.test/census', snippet: '37 nests.' }
const trust = 'untrusted-web-content'
const profile = (apiKeyEnv, baseURL = 'https://api.deepseek.com/v1') => ({
  protocol: 'openai-completions',
  displayName: 'Lab route',
  baseURL,
  apiKeyEnv,
  models: [{ id: 'synthetic' }],
})

async function directories() {
  const scratch = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-web-search-'))
  // Block both outbound transports, including native ESM imports. Only the synthetic model can use loopback.
  const send = globalThis.fetch
  let modelOrigin
  vi.stubGlobal('fetch', (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.hostname === '127.0.0.1' && url.origin === modelOrigin) return send(input, init)
    return wire.send(url.href, init)
  })
  const get = vi.spyOn(https, 'get').mockImplementation(wire.page)
  syncBuiltinESMExports()
  onTestFinished(async () => {
    get.mockRestore()
    syncBuiltinESMExports()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    wire.send.mockReset()
    wire.page.mockReset()
    await scratch.remove()
  })
  const workspace = path.join(scratch.path, 'workspace')
  const home = path.join(scratch.path, 'state')
  const settings = path.join(scratch.path, 'settings')
  await mkdir(workspace)
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_SEARCH_ENDPOINT', 'https://unused.example.test/search')
  vi.stubEnv('DEEPSEEK_API_KEY', undefined)
  async function configure(providers, refs) {
    await writeFile(path.join(settings, 'settings.json'), JSON.stringify({ llm: { providers } }))
    await writeFile(path.join(settings, 'credentials.json'), JSON.stringify({ refs }))
  }
  return { workspace, home, configure, allowModel: (base) => (modelOrigin = new URL(base).origin) }
}

test('pins eligible session billing before the environment and verifies the original directory', async () => {
  const { workspace, home, configure } = await directories()
  vi.stubEnv('DEEPSEEK_API_KEY', synthetic)
  await configure({ lab: profile('LAB_API_KEY') }, { LAB_API_KEY: 'fake-profile-key' })
  await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) => {
    async function execute(id, check) {
      const location = ws.location(id)
      const client = { generate: vi.fn(), binding: { profile: 'lab' } }
      await withResource(await location.writer(false), async (writer) =>
        withResource(await location.execute(writer, client), check),
      )
    }
    await ws.webSearch.save({ ...defaults, searchProvider: 'auto', fetchProvider: 'http' })
    await execute('first', async (first) => {
      expect(first.webSearchEndpoint).toBe(searchURL)
      expect(first.webSearchBilling).toBe('lab')
      expect(first.webFetchEndpoint).toBe('http')
      expect(first.webFetchBilling).toBeUndefined()
      await ws.webSearch.save({
        ...defaults,
        revision: 1,
        searchProvider: 'messages',
        searchBilling: 'env',
        fetchProvider: 'deepseek',
      })
      await execute('second', (second) => {
        expect(second.webSearchEndpoint).toBe(messagesURL)
        expect(second.webSearchBilling).toBe('env')
        expect(second.webFetchEndpoint).toBe(fetchURL)
        expect(second.webFetchBilling).toBe('lab')
        expect(first.webSearchEndpoint).toBe(searchURL)
        expect(first.webSearchBilling).toBe('lab')
        expect(first.webFetchEndpoint).toBe('http')
      })
    })
    await rename(workspace, workspace + '-moved')
    await mkdir(workspace)
    await expect(ws.webSearch.read()).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
    await expect(ws.webSearch.save({ ...defaults, revision: 2 })).rejects.toMatchObject({
      code: 'WORKSPACE_CHANGED',
    })
  })
  await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) => {
    expect(await ws.webSearch.read()).toEqual({
      ...defaults,
      accounts: [{ id: 'lab', name: 'Lab route' }],
      hasEnvKey: true,
    })
  })
  expect(wire.send).not.toHaveBeenCalled()
  expect(wire.page).not.toHaveBeenCalled()
})

test('lists only configured, unshared official API routes and rejects unsafe billing choices', async () => {
  const { workspace, home, configure } = await directories()
  const providers = {
    lab: profile('LAB_API_KEY'),
    env: profile('ENV_API_KEY'),
    auto: profile('AUTO_API_KEY'),
    mirror: profile('MIRROR_API_KEY', 'https://api.deepseek.com.example.test/v1'),
    shared: profile('SHARED_API_KEY'),
    proxy: profile('SHARED_API_KEY', 'https://proxy.example.test/v1'),
    'lab-x': profile('LAB_X_API_KEY'),
    lab_x: profile('UNUSED', 'https://proxy.example.test/v1'),
    insecure: profile('INSECURE', 'http://api.deepseek.com/v1'),
    otherPort: profile('PORT', 'https://api.deepseek.com:9443/v1'),
    userinfo: profile('USERINFO', 'https://user@api.deepseek.com/v1'),
    missing: profile('MISSING_OFFICIAL_KEY'),
    session: profile('IH_NEO_API_KEY'),
    unrelated: profile('OPENAI_API_KEY'),
    subscription: { ...profile('SUB_TEST_KEY'), oauthProvider: 'openai-codex', oauthAccountId: 'fixture' },
    'codex-sub-0000000000000000': profile('RESERVED_TEST_KEY'),
  }
  const keys = Object.values(providers)
    .map((p) => p.apiKeyEnv)
    .filter((k) => k !== 'MISSING_OFFICIAL_KEY')
  await configure(providers, Object.fromEntries(keys.map((k) => [k, synthetic])))
  await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) => {
    const accounts = [{ id: 'lab', name: 'Lab route' }]
    expect(await ws.webSearch.read()).toEqual({ ...defaults, accounts, hasEnvKey: false })
    for (const id of ['mirror', 'shared', 'lab-x', 'missing', 'session', 'unknown'])
      await expect(ws.webSearch.save({ ...defaults, searchBilling: id })).rejects.toMatchObject({
        code: 'WEB_SEARCH_INVALID',
      })
    expect(await ws.webSearch.save({ ...defaults, searchBilling: 'lab', fetchBilling: 'env' })).toEqual({
      ...defaults,
      revision: 1,
      searchBilling: 'lab',
      fetchBilling: 'env',
      accounts,
      hasEnvKey: false,
    })
  })
  expect(wire.send).not.toHaveBeenCalled()
})

async function fixture({
  approval = 'ask-changes',
  tool = 'web_search',
  askAgain = false,
  env = true,
  mode = 'workspace',
} = {}) {
  const { workspace, home, configure, allowModel } = await directories()
  if (env) vi.stubEnv('DEEPSEEK_API_KEY', synthetic)
  const args = tool === 'web_search' ? { query } : { url: hit.url }
  // Ordinary chats start in an empty folder. Exercise legacy proposal chats separately.
  if (mode === 'proposal') {
    const scratchRoot = path.dirname(workspace)

    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(scratchRoot, 'gitconfig'))
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
    const git = (...argv) =>
      execFileSync('git', argv, {
        cwd: workspace,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: scratchRoot,
          USERPROFILE: scratchRoot,
          GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
          GIT_CONFIG_NOSYSTEM: '1',
        },
      })
    git('init', '--quiet', '--template=')
    git(
      '-c',
      'user.name=Search Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'Synthetic survey',
    )
  }

  // Observe the wire and the committed decision in the same order as the approval card.
  const bus = new EventEmitter()
  const steps = on(bus, 'step', { signal: AbortSignal.timeout(20000) })
  onTestFinished(() => steps.return())
  const emit = (event) => bus.emit('step', event)
  async function next(type) {
    const [event] = (await steps.next()).value
    expect(event.type, event.code).toBe(type)
    return event
  }

  const requests = []
  wire.send.mockImplementation(async (endpoint, init) => {
    const auth = new Headers(init.headers).get('authorization')
    const account =
      auth === 'Bearer ' + synthetic ? 'env' : auth === 'Bearer fake-profile-key' ? 'lab' : 'other'
    requests.push({ endpoint, account, body: JSON.parse(init.body) })
    emit({ type: 'wire' })
    if (endpoint === fetchURL) return Response.json({ content: hit.snippet })
    if (endpoint === messagesURL)
      return Response.json({
        content: [{ type: 'web_search_tool_result', content: [{ type: 'web_search_result', ...hit }] }],
      })
    return Response.json({ results: [hit] })
  })
  wire.page.mockImplementation((url, options, respond) => {
    options.signal.throwIfAborted()
    requests.push({ endpoint: 'http', url: url.href })
    emit({ type: 'wire' })
    respond(
      Object.assign(Readable.from([Buffer.from(hit.snippet)]), {
        statusCode: 200,
        headers: { 'content-type': 'text/plain' },
      }),
    )
    return new EventEmitter()
  })

  const peer = await startLocalModels({
    handleTool({ offered, result }) {
      emit({ type: 'model', offered, result })
      if (!result) return { tool: 'tool_search', id: 'discover', args: { names: [tool] } }
      if (result.id === 'discover' && offered.includes(tool)) return { tool, id: 'lookup', args }
      if (askAgain && result.id === 'lookup') return { tool, id: 'repeat', args }
      return { text: 'Finished.' }
    },
  })
  onTestFinished(() => peer.close())
  allowModel(peer.baseUrl)
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-model-only')

  let host
  const changes = []
  const request = (kind, params) => host.request(kind, { sessionId: 'main', ...params })
  const read = () => request('settings/web-search')
  const save = (values) => request('settings/save-web-search', { ...defaults, ...values })
  async function open() {
    await host?.close()
    host = await createDesktopHost({ runtime, workspace, home, propose: mode === 'proposal' }, (e) => {
      if (e.type === 'web-search/changed') changes.push(e)
      if (e.type === 'fault' || (e.type === 'approval/pending' && e.item)) emit(e)
      if (e.type !== 'committed') return
      const { fact } = e.record
      if (
        ['tool/approval', 'turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type)
      )
        emit(fact)
    })
    return request('open')
  }
  onTestFinished(() => host?.close())
  await open()
  const submission = { inputId: 'survey', mode, approval, text: 'Look up the spring census.' }
  async function discover() {
    await request('submit', submission)
    const first = await next('model')
    expect(first.offered).toContain('tool_search')
    expect(first.offered).not.toContain('web_search')
    expect(first.offered).not.toContain('web_fetch')
    const found = await next('model')
    expect(found.result.id).toBe('discover')
    const catalog = JSON.parse(found.result.content)
    expect(catalog.items.map((x) => x.name)).toEqual(found.offered.includes(tool) ? [tool] : [])
    return found.offered.includes(tool)
  }
  async function preview(endpoint, callId = 'lookup', billing) {
    const { item } = await next('approval/pending')
    expect(item).toMatchObject({
      inputId: submission.inputId,
      callId,
      tool,
      effect: 'read',
      repeatable: false,
      source: { policy: approval, [tool === 'web_search' ? 'searchEndpoint' : 'fetchEndpoint']: endpoint },
    })
    expect(JSON.parse(item.argumentsJson)).toEqual(args)
    expect(JSON.stringify(item)).not.toContain(synthetic)
    expect(JSON.stringify(item)).not.toContain('fake-profile-key')
    if (billing) expect(item.source.webBilling).toBe(billing === 'none' ? undefined : billing)
    return item.token
  }
  async function decide(token, decision, callId = 'lookup') {
    await request('approval/decide', { token, decision, repeat: 'once' })
    expect(await next('tool/approval')).toMatchObject({ callId, decision })
  }
  return {
    discover,
    next,
    requests,
    request,
    open,
    submission,
    peer,
    read,
    save,
    changes,
    configure,
    preview,
    decide,
  }
}

test('keeps both services off by default, validates settings and reopens without sending a probe', async () => {
  const f = await fixture()
  const initial = { ...defaults, accounts: [], hasEnvKey: true }
  expect(await f.read()).toEqual(initial)
  for (const invalid of [
    { count: 0 },
    { count: 51 },
    { count: 1.5 },
    { maxUses: 0 },
    { maxUses: 11 },
    { searchProvider: 'http' },
    { fetchProvider: 'messages' },
    { fetchBilling: 'other' },
  ])
    await expect(f.save(invalid)).rejects.toMatchObject({ code: 'WEB_SEARCH_INVALID' })
  await expect(
    f.request('settings/save-web-search', { revision: 0, enabled: true, endpoint: searchURL }),
  ).rejects.toMatchObject({ code: 'WEB_SEARCH_INVALID' })
  const values = { searchProvider: 'messages', fetchProvider: 'http', count: 50, maxUses: 10 }
  const saved = { ...initial, ...values, revision: 1 }
  expect(await f.save({ ...values, apiKey: 'ignored' })).toEqual(saved)
  await expect(f.save({})).rejects.toMatchObject({ code: 'WEB_SEARCH_CHANGED' })
  await f.open()
  expect(await f.read()).toEqual(saved)
  expect(await f.save({ revision: 1 })).toEqual({ ...initial, revision: 2 })
  await f.open()
  expect(await f.read()).toEqual({ ...initial, revision: 2 })
  expect(f.changes).toEqual([
    { type: 'web-search/changed', revision: 1 },
    { type: 'web-search/changed', revision: 2 },
  ])
  expect(f.peer.calls).toEqual([])
  expect(await f.discover()).toBe(false)
  await f.next('turn/end')
  expect(f.requests).toEqual([])
}, 30000)

test.each(['missing', 'scoped', 'disabled', 'ambiguous', 'explicit env'])(
  'keeps web tools inaccessible when %s',
  async (reason) => {
    const f = await fixture({
      env: reason === 'scoped' || reason === 'disabled',
      approval: reason === 'scoped' ? 'scoped' : 'ask-changes',
      tool: reason === 'disabled' || reason === 'explicit env' ? 'web_fetch' : 'web_search',
    })
    if (reason === 'ambiguous' || reason === 'explicit env')
      await f.configure(
        { one: profile('ONE_API_KEY'), two: profile('TWO_API_KEY') },
        { ONE_API_KEY: 'fake-one', TWO_API_KEY: 'fake-two' },
      )
    await f.save({ searchProvider: 'auto', fetchProvider: 'deepseek', fetchBilling: 'env' })
    if (reason === 'disabled') {
      const { snapshot } = await f.request('extensions/list')
      await f.request('extensions/change', {
        bundleId: 'connected-services',
        action: 'disable',
        operationId: 'disable-search-services',
        expectedRevision: snapshot.revision,
      })
    }
    expect(await f.discover()).toBe(false)
    await f.next('turn/end')
    expect(f.requests).toEqual([])
  },
  30000,
)

test.each([
  ['web_search', 'auto', searchURL, 'env', 'workspace'],
  ['web_search', 'deepseek', searchURL, 'env', 'proposal'],
  ['web_search', 'messages', messagesURL, 'lab', 'workspace'],
  ['web_fetch', 'deepseek', fetchURL, 'lab', 'workspace'],
  ['web_fetch', 'http', 'http', 'none', 'workspace'],
])(
  'confirms each %s call using %s at %s with %s billing in %s and reopens without resending',
  async (tool, provider, endpoint, account, mode) => {
    const search = tool === 'web_search'
    const f = await fixture({
      tool,
      mode,
      askAgain: true,
      env: provider !== 'messages' && provider !== 'http',
    })
    if (provider !== 'http')
      await f.configure({ lab: profile('LAB_API_KEY') }, { LAB_API_KEY: 'fake-profile-key' })
    await f.save({
      searchProvider: search ? provider : 'off',
      fetchProvider: search ? 'off' : provider,
      count: 7,
      maxUses: 3,
      searchBilling: 'auto',
      fetchBilling: provider === 'deepseek' ? 'lab' : 'auto',
    })
    expect(await f.discover()).toBe(true)
    const token = await f.preview(endpoint, 'lookup', account)
    await expect(
      f.request('approval/decide', { token, decision: 'allow', repeat: 'session' }),
    ).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
    expect(f.requests).toEqual([])
    await f.decide(token, 'allow')
    await f.next('wire')
    expect(f.requests).toHaveLength(1)
    const sent = f.requests[0]
    if (provider === 'http') {
      expect(sent).toEqual({ endpoint, url: hit.url })
      expect(new Headers(wire.page.mock.calls[0][1].headers).has('authorization')).toBe(false)
      expect(new Headers(wire.page.mock.calls[0][1].headers).has('x-api-key')).toBe(false)
      expect(wire.send).not.toHaveBeenCalled()
    } else {
      expect(sent).toMatchObject({ endpoint, account })
      expect(wire.page).not.toHaveBeenCalled()
      if (provider === 'messages') expect(sent.body.tools[0].max_uses).toBe(3)
      else expect(sent.body).toMatchObject(search ? { query, count: 7 } : { url: hit.url })
    }
    const { result } = await f.next('model')
    expect(JSON.parse(result.content)).toMatchObject(
      search
        ? { trust, results: [{ ...hit, trust }] }
        : { trust, url: hit.url, content: hit.snippet, truncated: false },
    )
    const again = await f.preview(endpoint, 'repeat', account)
    expect(again).not.toBe(token)
    await f.decide(again, 'deny', 'repeat')
    expect((await f.next('model')).result.id).toBe('repeat')
    await f.next('turn/end')
    expect(await f.request('approval/grants')).toEqual([])
    const saved = await f.open()
    expect(saved).toMatchObject({ live: null, approval: null, pending: [], completedCount: 1 })
    const history = (id) => saved.events.map((e) => e.fact).filter((fact) => fact.callId === id)
    expect(history('lookup')).toMatchObject([
      { type: 'tool/approval', decision: 'allow' },
      { type: 'tool/result', outputPreview: result.content },
    ])
    expect(history('repeat')).toMatchObject([
      { type: 'tool/approval', decision: 'deny' },
      { type: 'tool/result', errorCode: 'TOOL_APPROVAL_DENIED' },
    ])
    expect(JSON.stringify(saved)).not.toContain(synthetic)
    expect(JSON.stringify(saved)).not.toContain('fake-profile-key')
    await expect(f.request('submit', f.submission)).resolves.toMatchObject({ status: 'completed' })
    expect(f.peer.calls).toHaveLength(4)
    expect(f.requests).toHaveLength(1)
  },
  30000,
)

test('does not expose an echoed API key to the model or the journal and never retries', async () => {
  const f = await fixture()
  wire.send.mockResolvedValue(Response.json({ results: [{ ...hit, snippet: 'Bearer ' + synthetic }] }))
  await f.save({ searchProvider: 'deepseek', searchBilling: 'env' })
  expect(await f.discover()).toBe(true)
  const token = await f.preview(searchURL)
  expect(wire.send).not.toHaveBeenCalled()
  await f.decide(token, 'allow')
  expect((await f.next('model')).result.content).not.toContain(synthetic)
  await f.next('turn/end')
  expect(wire.send).toHaveBeenCalledTimes(1)
  const saved = await f.open()
  expect(JSON.stringify(saved)).not.toContain(synthetic)
  expect(saved.events.map((e) => e.fact)).toContainEqual(
    expect.objectContaining({ type: 'tool/result', errorCode: 'WEB_UNAVAILABLE' }),
  )
}, 30000)

test.each(['disable', 'replace', 'restore', 'local fetch', 'lost key', 'changed origin'])(
  'blocks stale approval before dispatch (%s)',
  async (action) => {
    const page = action === 'local fetch'
    const f = await fixture({ tool: page ? 'web_fetch' : 'web_search' })
    const settings = { searchProvider: 'deepseek', fetchProvider: 'http' }
    if (action === 'changed origin') {
      await f.configure({ lab: profile('LAB_API_KEY') }, { LAB_API_KEY: 'fake-profile-key' })
      settings.searchBilling = 'lab'
    }
    await f.save(settings)
    expect(await f.discover()).toBe(true)
    const token = await f.preview(page ? 'http' : searchURL)
    if (action === 'lost key') {
      await f.configure({ lab: profile('LAB_API_KEY') }, { LAB_API_KEY: 'fake-profile-key' })
      vi.stubEnv('DEEPSEEK_API_KEY', undefined)
    } else if (action === 'changed origin') {
      await f.configure(
        { lab: profile('LAB_API_KEY', 'https://proxy.example.test') },
        { LAB_API_KEY: 'fake-new' },
      )
    } else {
      await f.save({
        revision: 1,
        searchProvider: action === 'disable' ? 'off' : 'messages',
        fetchProvider: 'deepseek',
      })
      if (action === 'restore') await f.save({ ...settings, revision: 2 })
    }
    await f.decide(token, 'allow')
    expect((await f.next('model')).result.id).toBe('lookup')
    await f.next('turn/end')
    expect(f.requests).toEqual([])
    const saved = await f.open()
    const errorCode = ['lost key', 'changed origin'].includes(action)
      ? 'WEB_CREDENTIAL_UNAVAILABLE'
      : 'WEB_SEARCH_CHANGED'
    expect(saved.events.map((e) => e.fact)).toContainEqual(
      expect.objectContaining({ type: 'tool/result', callId: 'lookup', errorCode }),
    )
  },
  30000,
)
