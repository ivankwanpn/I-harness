import { execFileSync } from 'node:child_process'
import { EventEmitter, on } from 'node:events'
import { mkdir, mkdtempDisposable, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost, desktopPtcOption } from '../src/host.mjs'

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
  program = false,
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
  const steps = on(bus, 'step', { signal: AbortSignal.timeout(program ? 60000 : 20000) })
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

  let release
  const peer = await startLocalModels({
    handleTool({ offered, result, body }) {
      if (program) {
        const gate = Promise.withResolvers()
        release = gate.resolve
        emit({ type: 'model', offered, result, body, reply: gate.resolve })
        return gate.promise
      }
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
  onTestFinished(async () => {
    release?.({ text: 'Finished.' })
    await host?.close()
  })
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
    workspace,
    home,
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

// Exercise the real resolver, per-call approvals, QuickJS, durable journals
// and a second host. Only the external HTTPS replies and model are synthetic.
const program = (id, code) => ({ id, tool: 'run_code', args: { code } })
async function webProgram(contents) {
  const f = await fixture({ program: true })
  await f.save({ fetchProvider: 'deepseek', fetchBilling: 'env' })
  wire.send.mockImplementation(async (endpoint, init) => {
    expect(endpoint).toBe(fetchURL)
    const key = JSON.parse(init.body).url.split('/').at(-1)
    const content = await contents[key]
    if (content === undefined) return Response.json({}, { status: 400 })
    return Response.json({ content })
  })
  await f.request('ptc/mode', { enabled: true })
  const start = async (id, tools, sessionId = 'main') => {
    await f.request('submit', { ...f.submission, sessionId, inputId: id })
    const first = await f.next('model')
    expect(first.offered).toEqual(['run_code'])
    first.reply(program(id + '-discover', 'inspect(await tools.tool_search({names:' + JSON.stringify(tools) + '}))'))
    const bound = await f.next('model')
    expect(bound.body.tools[0].function.description).toContain('read_saved_output')
    return bound
  }
  const allow = async (tool, decision = 'allow') => {
    const { item } = await f.next('approval/pending')
    expect(item).toMatchObject({ tool, repeatable: false })
    await f.request('approval/decide', { token: item.token, decision })
  }
  return { ...f, start, allow }
}

test('pages a long web response in the original program and after a restart without another network access', async () => {
  const large = 'q'.repeat(16383) + '🚀' + '編輯\n'.repeat(30000) + 'z'.repeat(84304) + 'last-page'
  expect(large.length).toBeGreaterThan(163840)
  const f = await webProgram({ a: 'first-page', b: 'second-page', c: large })
  const bound = await f.start('long', ['web_fetch'])
  bound.reply(program('batch', [
    'const batch = await Promise.all(["a","b","c"].map(k => tools.web_fetch({url:"https://atlas.example.test/"+k})))',
    'const p = batch[2]',
    'let complete = p.content',
    'for (let offset=p.nextOffset; offset != null;) {',
    ' const page = await tools.read_saved_output({kind:"read",ref:p.ref,offset})',
    ' if (offset !== page.offset || page.text.length === 0) throw Error("Bad cursor")',
    ' complete += page.text; offset=page.nextOffset',
    '}',
    'inspect([batch[0].content,batch[1].content,p.nextOffset,complete.length,complete.slice(-9),p.sourceTruncated])',
  ].join('\n')))
  for (let i = 0; i < 3; i++) await f.allow('web_fetch')
  const next = await f.next('model')
  const result = JSON.parse(next.result.content)
  expect(result).toMatchObject({ status: 'completed',
    value: ['first-page','second-page',16383,large.length,'last-page',false] })
  const info = result.calls[2]
  expect(info).toMatchObject({ tool:'web_fetch', status:'success', reader:'read_saved_output',
    nextOffset:16383,totalUnits:large.length })
  expect(JSON.stringify(next.body)).not.toContain('q'.repeat(100))
  expect(wire.send).toHaveBeenCalledTimes(3)
  next.reply({ text: 'Processed three results.' })
  await f.next('turn/end')
  const saved = await f.open()
  expect(saved.completedCount).toBe(1)
  const retry = await f.start('read-again',['read_saved_output'])
  retry.reply(program('review', `const p = await tools.read_saved_output({kind:'read',ref:${JSON.stringify(info.ref)},offset:16383,limit:2}); inspect([p.text,p.trust,p.nextOffset])`))
  const restored = await f.next('model')
  expect(JSON.parse(restored.result.content).value).toEqual(['🚀',trust,16385])
  restored.reply({ text: 'Restored.' })
  await f.next('turn/end')
  expect(wire.send).toHaveBeenCalledTimes(3)
  expect(wire.page).not.toHaveBeenCalled()
}, 65000)

test('crosses the desktop fetch paging boundary without losing a character or repeating a confirmed write', async () => {
  const limit = desktopPtcOption({}).limits.maxStructuredStringLength
  const pageSize = 16 * 1024
  // Keep the encoded payload below the separate byte limit. Put a surrogate pair
  // across the first page boundary and distinguish every subsequent block.
  const numbered = Array.from({ length: Math.ceil((limit + 1) / 16) },
    (_, i) => 'entry-' + String(i).padStart(9, '0') + '|').join('')
  const source = numbered.slice(0, pageSize - 1) + '🚀' + numbered.slice(pageSize + 1)
  const sizes = [limit - 1, limit, limit + 1]
  const content = { a: 'first result', b: '第二筆結果', c: '' }
  const f = await webProgram(content)
  const inputId = 'page-boundary'
  const bound = await f.start(inputId, ['web_fetch'])
  bound.reply(program('write-once', "await tools.write({path:'once.txt',content:'one confirmed write'})"))
  await f.allow('create_workspace_file')
  let next = await f.next('model')
  expect(JSON.parse(next.result.content).calls).toEqual([{ tool: 'create_workspace_file', status: 'success' }])

  // The URLs, input, host and collection program stay fixed. Only the mock's third response changes.
  const readPages = [
    'for (let offset = nextOffset; offset != null;) {',
    '  const page = await tools.read_saved_output({kind:"read",ref,offset})',
    '  if (page.offset !== offset || !page.text || page.offsetUnit !== "utf16" ||',
    '      page.ref !== ref || page.sourceTruncated !== false) throw Error("Bad page")',
    '  const end = offset + page.text.length',
    '  if (page.nextOffset !== (end === page.totalUnits ? null : end)) throw Error("Bad cursor")',
    '  parts.push(page.text)',
    '  offset = page.nextOffset',
    '}',
  ]
  const collect = [
    'const batch = await Promise.all(["a","b","c"].map(k => tools.web_fetch({url:"https://atlas.example.test/"+k})))',
    'const third = batch[2]',
    'const {ref,nextOffset} = third',
    'const parts = [third.content]',
    ...readPages,
    'inspect({others:batch.slice(0,2).map(p=>p.content),parts,truncated:third.truncated,sourceTruncated:third.sourceTruncated ?? third.truncated})',
  ].join('\n')
  let ref
  for (const size of sizes) {
    content.c = source.slice(0, size)
    expect(content.c).toHaveLength(size)
    next.reply(program('collect-' + size, collect))
    for (let i = 0; i < 3; i++) await f.allow('web_fetch')
    next = await f.next('model')
    const { status, value, calls } = JSON.parse(next.result.content)
    expect(status).toBe('completed')
    expect(value.others).toEqual([content.a, content.b])
    expect(value.sourceTruncated).toBe(false)
    expect(value.truncated).toBe(size > limit)
    expect(value.parts.join('')).toBe(content.c)
    expect(calls.slice(0, 3).map(c => [c.tool, c.status])).toEqual(Array(3).fill(['web_fetch', 'success']))
    if (size <= limit) {
      expect(value.parts).toEqual([content.c])
      expect(calls).toHaveLength(3)
      expect(calls[2]).not.toHaveProperty('ref')
    } else {
      expect(calls[2]).toMatchObject({
        reader: 'read_saved_output', sourceTruncated: false, totalUnits: size, nextOffset: pageSize - 1,
      })
      ref = calls[2].ref
      expect(ref).toMatch(/^ptc-web\./)
      expect(value.parts[0]).toBe(content.c.slice(0, pageSize - 1))
    }
  }
  next.reply({ text: 'Checked the three batches.' })
  await f.next('turn/end')
  const count = f.peer.calls.length
  const retry = () => f.request('submit', { ...f.submission, inputId })
  expect(await retry()).toMatchObject({ status: 'completed' })
  const saved = await f.open()
  expect(await retry()).toMatchObject({ status: 'completed' })
  expect(f.peer.calls).toHaveLength(count)

  const reopened = await f.start('reread-pages', ['read_saved_output'])
  reopened.reply(program('read-from-zero', [
    `const ref = ${JSON.stringify(ref)}, nextOffset = 0, parts = []`,
    ...readPages,
    'inspect(parts)',
  ].join('\n')))
  const restored = await f.next('model')
  expect(JSON.parse(restored.result.content).value.join('')).toBe(content.c)
  restored.reply({ text: 'Read the saved pages.' })
  await f.next('turn/end')

  // Count actual dispatches in the durable journal, independently of model text or file existence.
  const runs = await withResource(await localWorkspace(f.workspace, { home: f.home }),
    ws => ws.ptcRuns('main', saved.birth).list())
  const calls = runs.flatMap(run => run.result.calls)
  const runFor = id => runs.find(row => row.binding.callId === id).result
  expect(calls.filter(c => c.tool === 'create_workspace_file')).toMatchObject([{
    started: true, handlerInvoked: true, outcome: { kind: 'success' }, args: { path: 'once.txt' },
  }])
  expect(await readFile(path.join(f.workspace, 'once.txt'), 'utf8')).toBe('one confirmed write')
  expect(wire.send).toHaveBeenCalledTimes(9)
  expect(wire.page).not.toHaveBeenCalled()
  for (const size of sizes) {
    const run = runFor('collect-' + size)
    expect(run.calls.slice(0, 3).map(c => c.outcome.value.content)).toEqual([content.a, content.b, source.slice(0, size)])
    expect(run.calls.slice(0, 3).every(c => c.outcome.value.truncated === false)).toBe(true)
  }
  const pages = runFor('read-from-zero').calls.map(c => c.outcome.value)
  expect(pages.at(-1).nextOffset).toBeNull()
  expect(pages.map(page => page.text)).toEqual(runFor('collect-' + (limit + 1)).value.parts)
  expect(pages.map(page => page.text).join('')).toBe(content.c)
}, 65000)

test('Promise.all rejects on the first error but a delayed successful fetch still has a recoverable receipt', async () => {
  const slow = Promise.withResolvers()
  const f = await webProgram({ a: 'first success', b: slow.promise })
  const bound = await f.start('late', ['web_fetch'])
  bound.reply(program('early-reject', [
    'let finished = false',
    'const get = k => tools.web_fetch({url:"https://atlas.example.test/"+k})',
    'try {',
    '  await Promise.all([get("a"), get("missing"), get("b").then(v=>{finished=true;return v})])',
    '} catch(error) { throw Error((finished ? "late: " : "first: ") + error.message) }',
  ].join('\n')))
  for (let i = 0; i < 3; i++) await f.allow('web_fetch')
  await vi.waitFor(() => expect(wire.send).toHaveBeenCalledTimes(3))
  slow.resolve('late success')
  const retry = await f.next('model')
  const result = JSON.parse(retry.result.content.slice(retry.result.content.indexOf('{"type":"ptc/run"')))
  expect(result).toMatchObject({status:'failed',memoryCleared:true})
  expect(result.error.message).toContain('first: ')
  expect(result.error.message).toContain(result.calls[1].error.message)
  expect(result.calls.map(c => c.status)).toEqual(['success', 'error', 'success'])
  expect(result.calls[1]).not.toHaveProperty('ref')
  const refs = [result.calls[0].ref, result.calls[2].ref]
  retry.reply(program('recover-late', 'const pages=await Promise.all(' + JSON.stringify(refs) +
    '.map(ref=>tools.read_saved_output({kind:"read",ref}))); inspect(pages.map(x=>x.text))'))
  const read = await f.next('model')
  expect(JSON.parse(read.result.content).value).toEqual(['first success', 'late success'])
  read.reply({ text:'Both successful results recovered.' })
  await f.next('turn/end')
  expect(wire.send).toHaveBeenCalledTimes(3)
}, 40000)

test('can recover only committed successful web calls from a failed batch, without repeating the write', async () => {
  const f = await webProgram({ a:'retained-1',b:'retained-2' })
  const bound = await f.start('mixed', ['web_fetch'])
  bound.reply(program('mixed-batch', [
    "await tools.write({path:'new.txt',content:'exactly-once'})",
    'await Promise.all(["a","b","c"].map(k => tools.web_fetch({url:"https://atlas.example.test/"+k})))',
  ].join('\n')))
  await f.allow('create_workspace_file')
  for (let i = 0; i < 3; i++) await f.allow('web_fetch')
  const retry = await f.next('model')
  expect(retry.result.content).toContain('PTC_RUN_FAILED')
  const result = JSON.parse(retry.result.content.slice(retry.result.content.indexOf('{"type":"ptc/run"')))
  expect(result).toMatchObject({status:'failed',memoryCleared:true})
  expect(result.calls.map(c=>c.status)).toEqual(['success','success','success','error'])
  expect(result.calls[0]).not.toHaveProperty('ref')
  expect(result.calls[3]).not.toHaveProperty('ref')
  expect(JSON.stringify(retry.body)).not.toContain('retained-')
  const refs = result.calls.slice(1,3).map(c => c.ref)
  expect(new Set(refs).size).toBe(2)
  retry.reply(program('resume', `const pages=await Promise.all(${JSON.stringify(refs)}.map(ref=>tools.read_saved_output({kind:'read',ref}))); inspect(pages.map(x=>x.text))`))
  const again = await f.next('model')
  expect(JSON.parse(again.result.content).value).toEqual(['retained-1','retained-2'])
  again.reply({ text:'Recovered.' })
  await f.next('turn/end')
  expect(await f.request('submit', { ...f.submission,inputId:'mixed' })).toMatchObject({status:'completed'})
  expect(await readFile(path.join(f.workspace,'new.txt'),'utf8')).toBe('exactly-once')
  const dir = await f.request('create', {mode:'workspace'})
  await f.request('open', dir)
  await f.request('ptc/mode', { ...dir,enabled:true })
  const other = await f.start('foreign', ['read_saved_output'],dir.sessionId)
  other.reply(program('other', `try { inspect(await tools.read_saved_output({kind:'read',ref:${JSON.stringify(refs[0])}})) } catch(e) { inspect(e.message) }`))
  const denied = await f.next('model')
  expect(denied.result.content).toContain('RECORDED_OUTPUT_UNAVAILABLE')
  expect(denied.result.content).not.toContain('retained-')
  denied.reply({text:'Unavailable.'})
  await f.next('turn/end')
  expect(wire.send).toHaveBeenCalledTimes(3)
}, 65000)

test('keeps a provider cap distinct from a local cursor and never assigns a reference to a denial', async () => {
  const f = await webProgram({ a: 'W'.repeat(200000) + 'beyond-provider-limit' })
  const bound = await f.start('capped', ['web_fetch'])
  bound.reply(program('settled', [
    'const answers = await Promise.allSettled(["a","b"].map(k => tools.web_fetch({url:"https://atlas.example.test/"+k})))',
    'const first = answers[0].value',
    'const tail = await tools.read_saved_output({kind:"read",ref:first.ref,offset:199999})',
    'inspect([answers.map(v=>v.status), first.sourceTruncated, tail.sourceTruncated, tail.text, tail.nextOffset])',
  ].join('\n')))
  await f.allow('web_fetch')
  await f.allow('web_fetch', 'deny')
  const next = await f.next('model')
  const result = JSON.parse(next.result.content)
  expect(result.status).toBe('completed')
  expect(result.value).toEqual([['fulfilled','rejected'],true,true,'W',null])
  expect(result.calls[0]).toMatchObject({totalUnits:200000,sourceTruncated:true})
  expect(result.calls[1].status).toBe('denied')
  expect(result.calls[1]).not.toHaveProperty('ref')
  expect(wire.send).toHaveBeenCalledOnce()
  next.reply({text:'Only the allowed page was fetched.'})
  await f.next('turn/end')
}, 40000)
