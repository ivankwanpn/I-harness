import { once } from 'node:events'
import { mkdir, mkdtempDisposable, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const test = it.skipIf(!runtime)
const id = 'catalog-lab'
const key = 'synthetic-catalog-only'
const manual = { id: 'local', name: 'My manual model', contextWindow: 8192, inputModalities: ['text'] }

async function loopback(reply) {
  const env = process.env
  const scratch = await mkdtempDisposable(path.join(env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-catalog-'))
  const config = path.join(scratch.path, 'config')
  const workspace = path.join(scratch.path, 'project')
  const home = path.join(scratch.path, 'state')
  const settingsPath = path.join(config, 'settings.json')
  onTestFinished(async () => {
    vi.unstubAllGlobals()
    process.env = env
    await scratch.remove()
  })
  await mkdir(workspace)
  await mkdir(config)
  // The file runtime also consults environment references when listing providers.
  process.env = { IH_CONFIG_DIR: config, HOME: home, USERPROFILE: home, NO_PROXY: '*' }

  const requests = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, origin)
    requests.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
    })
    const { status = 200, body } = reply(url.searchParams)
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => server[Symbol.asyncDispose]())
  const origin = 'http://127.0.0.1:' + server.address().port
  const send = globalThis.fetch
  vi.stubGlobal('fetch', (input, init) => {
    if (new URL(input instanceof Request ? input.url : input).origin !== origin)
      throw new Error('Catalog requests must stay on the fixture server')
    return send(input, init)
  })

  return { workspace, home, config, settingsPath, requests, baseURL: origin + '/lab' }
}

async function openDesktop({ workspace, home, settingsPath }) {
  const events = []
  const host = await createDesktopHost({ workspace, home, runtime }, (event) => events.push(event))
  onTestFinished(() => host.close())
  const row = ({ rows }) => rows.find((item) => item.id === id)
  const current = async () => row(await host.request('settings/providers'))
  const choices = async () =>
    (await host.request('models')).choices.filter((choice) => choice.profile === id)
  async function snapshot() {
    const provider = await current()
    // An identical rewrite or atomic replacement must not pass as a read-only preview.
    const { ino, mtimeNs } = await stat(settingsPath, { bigint: true })
    return {
      provider,
      ino,
      mtimeNs,
      settings: await readFile(settingsPath, 'utf8'),
      changes: events.filter((event) => event.type === 'models/changed').length,
    }
  }
  return { host, events, row, current, choices, snapshot }
}

async function fixture(protocol, reply) {
  const lab = await loopback(reply)
  const { config, settingsPath, requests, baseURL } = lab
  const provider = {
    displayName: 'Catalog lab',
    protocol,
    baseURL,
    apiKeyEnv: 'NEO_CATALOG_FIXTURE',
    models: [manual],
  }
  const defaultModel = { provider: id, model: manual.id }
  const settings = JSON.stringify({ llm: { providers: { [id]: provider }, defaultModel } })
  await writeFile(settingsPath, settings)
  const credentials = JSON.stringify({ refs: { NEO_CATALOG_FIXTURE: key } })
  await writeFile(path.join(config, 'credentials.json'), credentials)
  const { host, events, row, current, choices, snapshot } = await openDesktop(lab)
  const before = await snapshot()
  expect(before.settings).toBe(settings)
  expect(before.provider).toMatchObject({ protocol, credential: true, subscription: false, defaultModel: manual.id })
  const target = { id, revision: before.provider.revision }
  const discover = () => host.request('settings/discover-models', target)
  const change = (input) => host.request('settings/change-provider', { ...target, ...input })
  const apply = (version, models) => change({ action: 'catalog', version, models })

  async function unchanged(expected = before) {
    expect(await snapshot()).toEqual(expected)
  }
  async function preview() {
    const result = await discover()
    expect(result).toEqual({ models: expect.any(Array), version: expect.stringMatching(/\S/) })
    expect(JSON.stringify(result)).not.toContain(key)
    await unchanged()
    return result
  }
  async function select(version, additions, checked = additions.map((model) => model.id)) {
    expect(await choices()).toMatchObject([{ model: manual.id }])
    const result = await apply(version, checked)
    const updated = row(result)
    const expected = [manual, ...additions]
    expect(updated.models).toEqual(expected.map(({ id, name }) => ({ id, name })))
    expect(await current()).toEqual(updated)
    const available = await choices()
    expect(available).toMatchObject(expected.map(({ id, name }) => ({ model: id, label: name })))
    const { llm } = JSON.parse(await readFile(settingsPath, 'utf8'))
    expect(llm.providers[id].models).toEqual([
      manual,
      ...additions.map((model) => expect.objectContaining(model)),
    ])
    expect(llm.defaultModel).toMatchObject(defaultModel)
    expect(JSON.stringify([result, events])).not.toContain(key)
    return available
  }
  return { requests, preview, discover, apply, select, unchanged, change, snapshot }
}

test.each(['openai-completions', 'openai-responses'])(
  'previews %s without changing settings and adds only the selected models',
  async (protocol) => {
    const f = await fixture(protocol, () => ({
      body: {
        object: 'list',
        data: [{ id: 'dawn' }, { id: 'ember', name: 'Ember', context_length: 65536 }, { id: 'mist' }],
      },
    }))
    const { models, version } = await f.preview()
    expect(f.requests).toMatchObject([
      { method: 'GET', path: '/lab/v1/models', headers: { authorization: 'Bearer ' + key } },
    ])
    const chosen = [
      { id: 'ember', name: 'Ember', contextWindow: 65536 },
      { id: 'mist', name: 'mist' },
    ]
    expect(models).toMatchObject([{ id: 'dawn', name: 'dawn' }, ...chosen])
    await f.select(version, chosen)
  },
  15000,
)

test('creates a connection with no model IDs, previews its catalog, then adds the checked model', async () => {
  const lab = await loopback(() => ({
    body: { data: [{ id: 'dawn' }, { id: 'dusk', name: 'Dusk' }] },
  }))
  const { host, events, row, current, choices, snapshot } = await openDesktop(lab)
  const change = async (input) => row(await host.request('settings/change-provider', { id, ...input }))
  expect(await current()).toBeUndefined()
  const created = await change({
    action: 'create',
    name: 'Catalog lab',
    protocol: 'openai-completions',
    url: lab.baseURL,
    models: [],
  })
  expect(created).toMatchObject({ id, credential: false, models: [] })
  expect(await current()).toEqual(created)

  const ready = await change({ action: 'credential', revision: created.revision, value: key })
  expect(ready).toMatchObject({ credential: true, models: [] })
  const before = await snapshot()
  expect(before.provider).toEqual(ready)
  expect(await choices()).toEqual([])
  expect(lab.requests).toEqual([])

  const { revision } = ready
  const preview = await host.request('settings/discover-models', { id, revision })
  expect(lab.requests).toMatchObject([
    { method: 'GET', path: '/lab/v1/models', headers: { authorization: 'Bearer ' + key } },
  ])
  const chosen = { id: 'dusk', name: 'Dusk' }
  expect(preview.models).toMatchObject([{ id: 'dawn', name: 'dawn' }, chosen])
  expect(preview.version).toMatch(/\S/)
  expect(await snapshot()).toEqual(before)
  expect(await choices()).toEqual([])

  const saved = await change({ action: 'catalog', revision, version: preview.version, models: [chosen.id] })
  expect(saved.models).toEqual([chosen])
  expect(await current()).toEqual(saved)
  expect(await choices()).toMatchObject([{ model: chosen.id, label: chosen.name }])
  const { llm } = JSON.parse((await snapshot()).settings)
  expect(llm.providers[id].models).toMatchObject([chosen])
  expect(JSON.stringify([ready, preview, saved, events])).not.toContain(key)
})

test('follows the Anthropic Messages cursor and keeps a checked manual model intact', async () => {
  const cursor = 'part+1/&='
  const first = {
    data: [{ id: manual.id, display_name: 'Remote label', max_input_tokens: 16000 }, { id: 'fern' }],
    has_more: true,
    last_id: cursor,
  }
  const second = {
    data: [{ id: 'orchid', display_name: 'Orchid', max_input_tokens: 96000 }],
    has_more: false,
    last_id: 'orchid',
  }
  const f = await fixture('anthropic-messages', (query) => ({
    body: query.get('after_id') === cursor ? second : first,
  }))
  const { models, version } = await f.preview()
  const page = {
    method: 'GET',
    path: '/lab/v1/models',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
  }
  expect(f.requests).toMatchObject([page, page])
  expect(f.requests.map(({ query }) => query.after_id)).toEqual([undefined, cursor])
  const chosen = { id: 'orchid', name: 'Orchid', contextWindow: 96000 }
  expect(models).toMatchObject([
    { id: manual.id, name: 'Remote label', contextWindow: 16000 },
    { id: 'fern', name: 'fern' },
    chosen,
  ])
  await f.select(version, [chosen], [manual.id, chosen.id])
})

test('combines image input from a later page with the first listing of the same model', async () => {
  const first = {
    data: [{ id: 'iris', display_name: 'Iris', max_input_tokens: 64000, input_modalities: ['text'] }],
    has_more: true,
    last_id: 'iris',
  }
  const second = {
    data: [{ id: 'iris', capabilities: { image_input: { supported: true } } }],
    has_more: false,
  }
  const f = await fixture('anthropic-messages', (query) => ({
    body: query.get('after_id') === 'iris' ? second : first,
  }))
  const { models, version } = await f.preview()
  expect(f.requests.map(({ query }) => query.after_id)).toEqual([undefined, 'iris'])
  const merged = { id: 'iris', name: 'Iris', contextWindow: 64000, inputModalities: ['text', 'image'] }
  expect(models).toMatchObject([merged])
  const available = await f.select(version, [merged])
  expect(available.find((choice) => choice.model === 'iris')).toMatchObject({ imageInput: true })
})

test('follows Gemini API pageToken even when the first page contains only embeddings', async () => {
  const cursor = 'next+A/4='
  const first = {
    models: [{ name: 'models/vector', supportedGenerationMethods: ['embedContent'] }],
    nextPageToken: cursor,
  }
  const second = {
    models: [
      {
        name: 'models/lumen',
        displayName: 'Lumen',
        inputTokenLimit: 131072,
        supportedGenerationMethods: ['generateContent'],
      },
    ],
  }
  const f = await fixture('gemini', (query) => ({
    body: query.get('pageToken') === cursor ? second : first,
  }))
  const { models, version } = await f.preview()
  const page = { method: 'GET', path: '/lab/v1beta/models', headers: { 'x-goog-api-key': key } }
  expect(f.requests).toMatchObject([page, page])
  for (const { headers } of f.requests) expect(headers).not.toHaveProperty('authorization')
  expect(f.requests.map(({ query }) => query)).toEqual([
    { pageSize: '1000' },
    { pageSize: '1000', pageToken: cursor },
  ])
  const chosen = { id: 'lumen', name: 'Lumen', contextWindow: 131072 }
  expect(models).toMatchObject([chosen])
  await f.select(version, [chosen])
})

test.each([
  ['HTTP denial', { status: 403, body: { data: [{ id: 'denied' }] } }, 'CATALOG_ACCESS'],
  ['an error envelope', { body: { error: { message: key }, data: [{ id: 'invalid' }] } }, 'CATALOG_INVALID'],
  ['an empty body', { body: '' }, 'CATALOG_INVALID'],
])('leaves settings intact on %s', async (_, reply, code) => {
  const f = await fixture('openai-completions', () => reply)
  await expect(f.discover()).rejects.toMatchObject({ code, publicMessage: expect.not.stringContaining(key) })
  expect(f.requests).toMatchObject([{ method: 'GET', path: '/lab/v1/models' }])
  await f.unchanged()
})

test.each([
  ['HTTP 503', { status: 503, body: { error: 'unavailable' } }, 'CATALOG_UNAVAILABLE'],
  ['HTTP 200 with success: false', { status: 200, body: { success: false, data: [] } }, 'CATALOG_INVALID'],
])('rejects the entire catalog when the second page returns %s', async (_, failure, code) => {
  const f = await fixture('anthropic-messages', (query) =>
    query.has('after_id')
      ? failure
      : { body: { data: [{ id: 'first' }], has_more: true, last_id: 'first' } },
  )
  await expect(f.discover()).rejects.toMatchObject({ code })
  expect(f.requests.map(({ query }) => query.after_id)).toEqual([undefined, 'first'])
  await f.unchanged()
})

test('previews an empty catalog without clearing manual models or inventing candidates', async () => {
  const f = await fixture('openai-responses', () => ({ body: { data: [] } }))
  const { models, version } = await f.preview()
  expect(f.requests).toHaveLength(1)
  expect(models).toEqual([])
  await expect(f.apply(version, ['unlisted'])).rejects.toMatchObject({ code: 'MODEL_ID_INVALID' })
  await f.unchanged()
})

test('rejects the entire selection when one ID was never reported by the provider', async () => {
  const f = await fixture('openai-completions', () => ({ body: { data: [{ id: 'listed' }] } }))
  const { models, version } = await f.preview()
  expect(models).toEqual([{ id: 'listed', name: 'listed' }])
  models.push({ id: 'guessed', name: 'Guessed' })
  await expect(f.apply(version, ['listed', 'guessed'])).rejects.toMatchObject({ code: 'MODEL_ID_INVALID' })
  await f.unchanged()
})

test('rejects an earlier catalog version even for an ID that is still listed', async () => {
  let name = 'First label'
  const f = await fixture('openai-responses', () => ({ body: { data: [{ id: 'stable', name }] } }))
  const first = await f.preview()
  name = 'Revised label'
  const latest = await f.preview()
  expect(latest.version).not.toBe(first.version)
  await expect(f.apply(first.version, ['stable'])).rejects.toMatchObject({ code: 'CATALOG_CHANGED' })
  await f.unchanged()
  await f.select(latest.version, [{ id: 'stable', name }])
})

test('preserves a manual edit made after preview and rejects the old provider revision', async () => {
  const f = await fixture('openai-completions', () => ({ body: { data: [{ id: 'remote' }] } }))
  const { version } = await f.preview()
  await f.change({ action: 'models', models: ['added-by-hand'] })
  const edited = await f.snapshot()
  expect(edited.provider.models.map((model) => model.id)).toEqual([manual.id, 'added-by-hand'])
  await expect(f.apply(version, ['remote'])).rejects.toMatchObject({ code: 'PROVIDER_CHANGED' })
  await expect(f.discover()).rejects.toMatchObject({ code: 'PROVIDER_CHANGED' })
  expect(f.requests).toHaveLength(1)
  await f.unchanged(edited)
})
