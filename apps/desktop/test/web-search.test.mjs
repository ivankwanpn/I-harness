import { execFileSync } from 'node:child_process'
import { EventEmitter, on, once } from 'node:events'
import { mkdir, mkdtempDisposable, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const args = { query: '燕鷗 C++ & tide charts', page: 2 }
const hit = {
  title: 'Tern census',
  url: 'https://atlas.example.test/census#spring',
  content: 'The spring survey recorded 37 nests.',
  engine: 'fixture-index',
}

async function fixture(approval, { configured = true, askAgain = false } = {}) {
  const scratch = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-web-search-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await scratch.remove()
  })
  const workspace = path.join(scratch.path, 'workspace')
  const home = path.join(scratch.path, 'state')
  const settings = path.join(scratch.path, 'settings')
  await mkdir(workspace)
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)

  // web_search requires a live admission, which the desktop gives a proposal turn.
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(scratch.path, 'gitconfig'))
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  const git = (...argv) =>
    execFileSync('git', argv, {
      cwd: workspace,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: scratch.path,
        USERPROFILE: scratch.path,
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
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://' + req.headers.host)
    url.searchParams.sort()
    requests.push({ method: req.method, endpoint: url.origin + url.pathname, params: [...url.searchParams] })
    emit({ type: 'search' })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results: [hit] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => server[Symbol.asyncDispose]())
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/atlas/search'
  vi.stubEnv('IH_NEO_SEARCH_ENDPOINT', configured ? endpoint : undefined)

  const peer = await startLocalModels({
    handleTool({ offered, result }) {
      emit({ type: 'model', offered, result })
      if (!result) return { tool: 'find_tools', id: 'discover', args: { names: ['web_search'] } }
      if (result.id === 'discover' && offered.includes('web_search'))
        return { tool: 'web_search', id: 'lookup', args }
      if (askAgain && result.id === 'lookup') return { tool: 'web_search', id: 'repeat', args }
      return { text: 'Finished.' }
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')

  let host
  const request = (kind, params) => host.request(kind, { sessionId: 'main', ...params })
  async function open() {
    await host?.close()
    host = await createDesktopHost({ runtime, workspace, home, propose: true }, (e) => {
      if (e.type === 'fault' || (e.type === 'approval/pending' && e.item)) emit(e)
      if (e.type !== 'committed') return
      const { fact } = e.record
      if (['tool/approval', 'turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type))
        emit(fact)
    })
    return request('open')
  }
  onTestFinished(() => host?.close())
  await open()
  const submission = { inputId: 'survey', mode: 'proposal', approval, text: 'Look up the spring census.' }
  await request('submit', submission)
  const first = await next('model')
  expect(first.offered).toContain('find_tools')
  expect(first.offered).not.toContain('web_search')
  const found = await next('model')
  expect(found.result.id).toBe('discover')
  const catalog = JSON.parse(found.result.content)
  return { catalog, offered: found.offered, next, requests, endpoint, request, open, submission, peer }
}

it.skipIf(!runtime).each([
  ['ask-changes', false],
  ['scoped', true],
])(
  'keeps web_search undiscoverable with policy %s and endpoint configured=%s',
  async (policy, configured) => {
    const f = await fixture(policy, { configured })
    expect(f.catalog).toMatchObject({ items: [], total: 0 })
    expect(f.offered).not.toContain('web_search')
    await f.next('turn/end')
    expect(f.requests).toEqual([])
  },
  30000,
)

async function preview(f, callId) {
  const { item } = await f.next('approval/pending')
  expect(item).toMatchObject({
    inputId: f.submission.inputId,
    callId,
    tool: 'web_search',
    effect: 'read',
    repeatable: false,
    source: { policy: 'ask-changes', searchEndpoint: f.endpoint },
  })
  expect(JSON.parse(item.argumentsJson)).toEqual(args)
  return item
}

it.skipIf(!runtime).each(['deny', 'allow'])(
  'previews web_search under ask-changes, honors %s once and reopens without resending',
  async (decision) => {
    const allowed = decision === 'allow'
    const f = await fixture('ask-changes', { askAgain: allowed })
    expect(f.catalog).toMatchObject({ items: [{ name: 'web_search' }], total: 1 })
    expect(f.offered).toContain('web_search')
    const item = await preview(f, 'lookup')
    const { token } = item
    await expect(
      f.request('approval/decide', { token, decision: 'allow', repeat: 'session' }),
    ).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
    expect(f.requests).toEqual([])
    await f.request('approval/decide', { token, decision, repeat: 'once' })
    expect(await f.next('tool/approval')).toMatchObject({ callId: 'lookup', decision })
    if (allowed) {
      await f.next('search')
      expect(f.requests).toMatchObject([{ method: 'GET', endpoint: item.source.searchEndpoint }])
      expect(f.requests[0].params).toEqual([
        ['categories', 'general'],
        ['format', 'json'],
        ['pageno', String(args.page)],
        ['q', args.query],
      ])
    }
    const { result } = await f.next('model')
    expect(result.id).toBe('lookup')
    if (allowed) {
      expect(JSON.parse(result.content)).toMatchObject({
        page: args.page,
        results: [
          {
            title: hit.title,
            url: hit.url,
            snippet: hit.content,
            source: 'atlas.example.test',
            engines: [hit.engine],
            trust: 'untrusted-web-content',
          },
        ],
      })

      // The same arguments in the same turn still require a fresh decision.
      const again = await preview(f, 'repeat')
      expect(again.token).not.toBe(token)
      expect(f.requests).toHaveLength(1)
      await f.request('approval/decide', { token: again.token, decision: 'deny' })
      expect(await f.next('tool/approval')).toMatchObject({ callId: 'repeat', decision: 'deny' })
      expect((await f.next('model')).result.id).toBe('repeat')
    } else {
      expect(result.content).not.toContain(hit.content)
      expect(f.requests).toEqual([])
    }
    await f.next('turn/end')
    expect(await f.request('approval/grants')).toEqual([])
    expect(f.requests).toHaveLength(allowed ? 1 : 0)

    const saved = await f.open()
    expect(saved).toMatchObject({ live: null, approval: null, pending: [], completedCount: 1 })
    const history = (id) => saved.events.map((e) => e.fact).filter((fact) => fact.callId === id)
    const facts = history('lookup')
    expect(facts).toMatchObject([{ type: 'tool/approval', decision }, { type: 'tool/result' }])
    if (decision === 'deny') expect(facts[1].errorCode).toBe('TOOL_APPROVAL_DENIED')
    else {
      expect(facts[1].errorCode).toBeUndefined()
      expect(facts[1].outputPreview).toBe(result.content)
      expect(history('repeat')).toMatchObject([
        { type: 'tool/approval', decision: 'deny' },
        { type: 'tool/result', errorCode: 'TOOL_APPROVAL_DENIED' },
      ])
    }
    await expect(f.request('submit', f.submission)).resolves.toMatchObject({ status: 'completed' })
    expect(f.peer.calls).toHaveLength(allowed ? 4 : 3)
    expect(f.requests).toHaveLength(allowed ? 1 : 0)
  },
  30000,
)
