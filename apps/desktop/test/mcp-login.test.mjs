import { once } from 'node:events'
import { mkdir, mkdtempDisposable, realpath } from 'node:fs/promises'
import { get } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const test = it.skipIf(!runtime)
const endpoint = 'https://books.example.test/mcp'
const profile = { id: 'books', label: 'Books', kind: 'mcp', transport: 'http', endpoint }
const issuer = 'https://login.example.test'
const authorizationEndpoint = issuer + '/authorize'
const tokenEndpoint = issuer + '/token'
const resourceMetadata = 'https://books.example.test/.well-known/oauth-protected-resource/mcp'
const serverMetadata = issuer + '/.well-known/oauth-authorization-server'
const code = 'synthetic+book-code'
const token = 'synthetic-books-access'
const refreshToken = 'synthetic-books-refresh'
const renewedToken = 'synthetic-books-renewed'
const grant = { token_type: 'Bearer', access_token: token, expires_in: 60, scope: 'catalogue' }
const renewed = { ...grant, access_token: renewedToken }
const tool = { name: 'find_book', description: 'Find a book.', inputSchema: { type: 'object' } }
const discovery = [
  ['GET', resourceMetadata],
  ['GET', serverMetadata],
]
const loginRequests = [...discovery, ['POST', tokenEndpoint], ['POST', endpoint], ['POST', endpoint]]

function requests(calls) {
  return calls.map(([url, init]) => [init.method, url])
}

// Keep private values out of assertion diffs, even for a failing synthetic exchange.
function expectPublic(data, ...privateValues) {
  const json = JSON.stringify(data)
  for (const value of [code, encodeURIComponent(code), token, refreshToken, renewedToken, ...privateValues]) {
    expect(typeof value).toBe('string')
    expect(json.includes(value), 'Private login data reached public output').toBe(false)
  }
}

function expectAuthorization(init, access) {
  const header = new Headers(init.headers).get('authorization')
  expect(header === (access ? 'Bearer ' + access : null), 'Unexpected request authorization').toBe(true)
}

function expectRenewal([url, init], registration) {
  expect([init.method, url]).toEqual(['POST', tokenEndpoint])
  expect([init.credentials, init.redirect]).toEqual(['omit', 'error'])
  expectAuthorization(init, null)
  expect(new Headers(init.headers).get('content-type')).toBe('application/x-www-form-urlencoded')
  const form = new URLSearchParams(init.body)
  expect(form.size).toBe(4)
  expect(form.get('grant_type')).toBe('refresh_token')
  expect(form.get('client_id')).toBe(registration.clientId)
  expect(form.get('resource')).toBe(endpoint)
  expect(form.get('refresh_token') === refreshToken).toBe(true)
}

function reply(url, data, status = 200) {
  return Object.defineProperty(Response.json(data, { status }), 'url', { value: url })
}

async function remote(url, { method, body, signal }, { issueRefresh, renew, denyTool, firstPage }) {
  if (method === 'GET' && url === resourceMetadata)
    return reply(url, { resource: endpoint, authorization_servers: [issuer], scopes_supported: ['catalogue'] })
  if (method === 'GET' && url === serverMetadata)
    return reply(url, {
      issuer,
      authorization_endpoint: authorizationEndpoint,
      token_endpoint: tokenEndpoint,
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    })
  if (method === 'POST' && url === tokenEndpoint) {
    const type = new URLSearchParams(body).get('grant_type')
    if (type === 'authorization_code')
      return reply(url, issueRefresh ? { ...grant, refresh_token: refreshToken } : grant)
    if (type === 'refresh_token') return renew ? renew(signal) : reply(url, renewed)
  }
  if (method === 'POST' && url === endpoint) {
    const { id, method: rpc, params } = JSON.parse(body)
    if (rpc === 'tools/call' && denyTool) return reply(url, { error: 'invalid_token' }, 401)
    const payload = {
      'server/discover': { supportedVersions: ['2026-07-28'], capabilities: { tools: {}, resources: {} } },
      'tools/list': { tools: [tool] },
      'tools/call': { content: [{ type: 'text', text: 'Found' }] },
      'resources/list': { resources: [{ name: 'Index', uri: 'books://catalogue/index' }] },
    }[rpc]
    if (rpc === 'resources/list' && firstPage) {
      if (params?.cursor === undefined) {
        await firstPage(signal)
        payload.nextCursor = 'next-page'
      } else if (params.cursor === 'next-page') {
        payload.resources = [{ name: 'Authors', uri: 'books://catalogue/authors' }]
      } else throw new Error('Unexpected synthetic resource cursor')
    }
    if (payload)
      return reply(url, {
        jsonrpc: '2.0',
        id,
        result: { resultType: 'complete', ttlMs: 0, cacheScope: 'private', ...payload },
      })
  }
  throw new Error('Unexpected synthetic MCP request')
}

async function listen(port) {
  const probe = createServer()
  probe.listen(port, '127.0.0.1')
  await once(probe, 'listening')
  return probe
}

// The OS picks a port for registration. Binding it again also checks listener teardown.
async function bindPort(port = 0) {
  const probe = await listen(port)
  const bound = probe.address().port
  await probe[Symbol.asyncDispose]()
  return bound
}

async function fixture(options = {}) {
  const scratch = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-mcp-login-'))
  onTestFinished(async () => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await scratch.remove()
  })
  const workspace = path.join(scratch.path, 'project')
  const home = path.join(scratch.path, 'state')
  await mkdir(workspace)
  vi.stubEnv('IH_CONFIG_DIR', path.join(scratch.path, 'config'))
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_API_KEY', '')
  const fetch = vi.fn((url, init) => remote(url, init, options))
  vi.stubGlobal('fetch', fetch)
  const events = []
  const host = await createDesktopHost({ workspace, home, runtime }, (event) => events.push(event))
  onTestFinished(() => expectPublic(events))
  onTestFinished(() => host.close())
  const request = (kind, params) => host.request(kind, { sessionId: 'books', ...params })
  await request('open')
  await request('services/save', { revision: 0, profile })
  const port = await bindPort()
  const redirectUri = 'http://127.0.0.1:' + port + '/return'
  const registration = { issuer, clientId: 'book-reader', redirectUri }
  const prepare = (revision, selection) =>
    request('services/login-prepare', { profileId: profile.id, revision, endpoint, registration, ...selection })
  const openExternal = vi.fn(async (url) => {
    const params = new URL(url).searchParams
    // Always dial the fixture's own loopback address. Never follow a URL supplied by the host.
    const query = new URLSearchParams({ state: params.get('state'), code })
    const callback = get(redirectUri + '?' + query, { agent: false, signal: AbortSignal.timeout(3000) })
    const [response] = await once(callback, 'response')
    response.resume()
    await once(response, 'end')
    expect(response.statusCode).toBe(200)
  })
  return { request, prepare, registration, port, openExternal, calls: fetch.mock.calls }
}

test('approves one MCP login, discovers tools and consumes the ticket even after stop', async () => {
  const { request, prepare, registration, port, openExternal, calls } = await fixture()
  const { ticket, approval } = await prepare(1)
  expect(ticket).toMatch(/\S/)
  expect(approval).toEqual({ ...registration, authorizationEndpoint, tokenEndpoint, scopes: ['catalogue'] })
  expect(requests(calls)).toEqual(discovery)
  expect((await request('services/list')).instances).toEqual([])
  await expect(bindPort(port)).resolves.toBe(port)

  const service = await request('services/login', { ticket, openExternal })
  expect(openExternal).toHaveBeenCalledTimes(1)
  const url = new URL(openExternal.mock.calls[0][0])
  expect(url.origin + url.pathname).toBe(authorizationEndpoint)
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    client_id: registration.clientId,
    redirect_uri: registration.redirectUri,
    resource: endpoint,
    scope: 'catalogue',
    state: expect.stringMatching(/.+/),
  })
  await expect(bindPort(port)).resolves.toBe(port)
  expect(requests(calls)).toEqual(loginRequests)
  const form = new URLSearchParams(calls[2][1].body)
  expect(form.getAll('code').length).toBe(1)
  expect(form.get('code') === code).toBe(true)
  expect(form.getAll('resource')).toEqual([endpoint])
  expect(form.getAll('client_id')).toEqual([registration.clientId])
  expect(form.getAll('redirect_uri')).toEqual([registration.redirectUri])
  for (const [target, init] of calls) {
    expect([init.credentials, init.redirect]).toEqual(['omit', 'error'])
    expectAuthorization(init, target === endpoint ? token : null)
  }
  const methods = calls.slice(3).map(([, init]) => JSON.parse(init.body).method)
  expect(methods).toEqual(['server/discover', 'tools/list'])
  expect(service).toMatchObject({
    state: 'ready', kind: 'mcp', profileId: profile.id, protocol: '2026-07-28', endpoint, tools: [tool],
  })
  const listing = await request('services/list')
  expect(listing.instances).toMatchObject([{ id: service.id, state: 'ready', tools: [tool] }])
  expectPublic([service, listing], ticket, url.searchParams.get('state'), form.get('code_verifier'))

  expect(await request('services/stop', { instanceId: service.id })).toMatchObject({ state: 'closed' })
  await expect(request('services/login', { ticket, openExternal })).rejects.toMatchObject({
    code: 'MCP_LOGIN_CLOSED',
  })
  expect(openExternal).toHaveBeenCalledTimes(1)
  expect(calls.length).toBe(5)
}, 20000)

test('cancels a pending loopback login and releases its port without any POST', async () => {
  const { request, prepare, port, openExternal, calls } = await fixture()
  const { ticket } = await prepare(1)
  const opened = Promise.withResolvers()
  const pending = request('services/login', { ticket, openExternal: async () => opened.resolve() })
  await Promise.race([opened.promise, pending])
  await expect(request('services/login', { ticket, openExternal })).rejects.toMatchObject({
    code: 'MCP_LOGIN_CLOSED',
  })
  expect(openExternal).not.toHaveBeenCalled()
  await expect(bindPort(port)).rejects.toMatchObject({ code: 'EADDRINUSE' })
  await expect(request('services/login-cancel', { ticket })).resolves.toBe(true)
  await expect(bindPort(port)).resolves.toBe(port)
  await expect(pending).rejects.toMatchObject({ code: 'MCP_LOGIN_CLOSED' })
  expect(requests(calls)).toEqual(discovery)
  expect((await request('services/list')).instances).toEqual([])
}, 20000)

test('fails before opening the authorization URL when the registered port is busy', async () => {
  const { request, prepare, port, openExternal, calls } = await fixture()
  const { ticket } = await prepare(1)
  const occupied = await listen(port)
  onTestFinished(() => occupied[Symbol.asyncDispose]())
  await expect(request('services/login', { ticket, openExternal })).rejects.toMatchObject({
    code: 'MCP_LOGIN_FAILED',
  })
  expect(openExternal).not.toHaveBeenCalled()
  expect(requests(calls)).toEqual(discovery)
  expect((await request('services/list')).instances).toEqual([])
}, 20000)

function localClock() {
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  onTestFinished(() => clock.mockRestore())
  return (ms) => clock.mockReturnValue(now + ms)
}

test('shows renewal in the browser login review only after the operator checks it', async () => {
  const { request, registration, openExternal, calls } = await fixture({ issueRefresh: true })
  const { JSDOM } = await import('jsdom')
  const { act, createElement } = await import('react')
  const { window } = new JSDOM('<div id="app"></div>')
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  const { ConnectRemote } = await import('../src/McpResources.jsx')
  const root = createRoot(document.getElementById('app'))
  onTestFinished(async () => {
    await act(async () => root.unmount())
    window.close()
  })

  // Inject the fixture callback at the worker boundary. The form only submits the ticket.
  const send = vi.fn((kind, params) =>
    request(kind, kind === 'services/login' ? { ...params, openExternal } : params),
  )
  await act(async () => root.render(createElement(ConnectRemote, { profile, revision: 1, request: send })))
  async function click(label) {
    const button = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === label)
    expect(button?.disabled, label).toBe(false)
    await act(async () => {
      button.click()
      await send.mock.results.at(-1)?.value
    })
    return send.mock.results.at(-1)?.value
  }
  await click('瀏覽器登入')
  const choice = document.querySelector('input[type="checkbox"]')
  expect(choice).not.toBeNull()
  expect(choice.checked).toBe(false)
  const fields = [...document.querySelectorAll('input[type="text"]')]
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    for (const [i, value] of [issuer, registration.clientId, registration.redirectUri].entries()) {
      setValue.call(fields[i], value)
      fields[i].dispatchEvent(new window.Event('input', { bubbles: true }))
    }
  })
  const first = await click('查看授權範圍')
  expect(send.mock.calls[0][1]).not.toHaveProperty('allowRefresh')
  expect(first.approval).not.toHaveProperty('allowRefresh')
  expectPublic(document.body.innerHTML, first.ticket)
  expect(document.body.textContent).not.toContain('向同一服務續期')
  expect(choice.disabled).toBe(true)
  await click('取消')
  expect(choice.disabled).toBe(false)
  await act(async () => choice.click())
  const plan = await click('查看授權範圍')
  expect(send.mock.calls[2][1].allowRefresh).toBe(true)
  expect(plan.approval.allowRefresh).toBe(true)
  expect(choice.disabled).toBe(true)
  expectPublic(document.body.innerHTML, first.ticket, plan.ticket)
  expect(document.body.textContent).toContain('向同一服務續期')
  expect(openExternal).not.toHaveBeenCalled()
  expect(requests(calls)).toEqual([...discovery, ...discovery])

  const at = localClock()
  const { id } = await click('開啟瀏覽器登入')
  expect(send.mock.calls.map(([kind]) => kind)).toEqual([
    'services/login-prepare', 'services/login-cancel', 'services/login-prepare', 'services/login',
  ])
  expect(Object.keys(send.mock.calls[3][1])).toEqual(['ticket'])
  expect(send.mock.calls[3][1].ticket === plan.ticket).toBe(true)
  at(60_000)
  expect(await request('services/resources', { instanceId: id })).toMatchObject([{ name: 'Index' }])
  expect(requests(calls)).toEqual([...discovery, ...loginRequests, ['POST', tokenEndpoint], ['POST', endpoint]])
  expectRenewal(calls.at(-2), registration)
  expectAuthorization(calls.at(-1)[1], renewedToken)
  expectPublic(document.body.innerHTML, first.ticket, plan.ticket)
}, 20000)

async function timedLogin({ selection = { allowRefresh: true }, issueRefresh = true, ...options } = {}) {
  const { request, prepare, registration, openExternal, calls } = await fixture({ issueRefresh, ...options })
  const { ticket, approval } = await prepare(1, selection)
  expectPublic(approval, ticket)
  expect(approval).toStrictEqual({
    ...registration,
    authorizationEndpoint,
    tokenEndpoint,
    scopes: ['catalogue'],
    ...(selection.allowRefresh === true ? { allowRefresh: true } : {}),
  })
  const at = localClock()
  const service = await request('services/login', { ticket, openExternal })
  expect(requests(calls)).toEqual(loginRequests)
  onTestFinished(() => expect(openExternal).toHaveBeenCalledTimes(1))
  const params = new URL(openExternal.mock.calls[0][0]).searchParams
  expect(params.get('scope')).toBe('catalogue')
  expect(params.get('resource')).toBe(endpoint)
  const verifier = new URLSearchParams(calls[2][1].body).get('code_verifier')
  const checkPublic = (data) => expectPublic(data, ticket, params.get('state'), verifier)
  checkPublic(service)
  expect(service).toMatchObject({ state: 'ready', profileId: profile.id, endpoint, tools: [tool] })
  const { id } = service
  const resources = () => request('services/resources', { instanceId: id })
  const call = () => request('services/call', { instanceId: id, operationId: 'find', name: tool.name, args: {} })
  const afterLogin = () => calls.slice(loginRequests.length)
  const expectSignIn = async () => {
    const listing = await request('services/list')
    checkPublic(listing)
    expect(listing.instances).toMatchObject([{ id, state: 'closed', error: 'MCP_SIGN_IN_REQUIRED' }])
    await expect(resources()).rejects.toMatchObject({ code: 'SERVICE_NOT_RUNNING' })
  }
  return { request, registration, id, at, resources, call, afterLogin, checkPublic, expectSignIn }
}

test('stops at grant expiry before posting another resource request', async () => {
  const { at, resources, afterLogin, expectSignIn } = await timedLogin({ selection: {}, issueRefresh: false })
  at(59_999)
  expect(await resources()).toMatchObject([{ name: 'Index' }])
  expect(requests(afterLogin())).toEqual([['POST', endpoint]])
  expect(JSON.parse(afterLogin()[0][1].body).method).toBe('resources/list')
  expectAuthorization(afterLogin()[0][1], token)
  at(60_000)
  await expect(resources()).rejects.toThrow()
  await expectSignIn()
  expect(afterLogin().length).toBe(1)
}, 20000)

test('renews once at local expiry for the approved service and never after stop', async () => {
  const { request, registration, id, at, resources, call, afterLogin, checkPublic } = await timedLogin()
  at(59_999)
  expect(await resources()).toMatchObject([{ name: 'Index' }])
  expectAuthorization(afterLogin()[0][1], token)
  at(60_000)
  expect((await request('services/list')).instances).toMatchObject([{ id, state: 'ready' }])
  expect(requests(afterLogin())).toEqual([['POST', endpoint]])

  // Distinct operations can overlap without one resource listing replacing another.
  const [items, result] = await Promise.all([resources(), call()])
  checkPublic([items, result, await request('services/list')])
  expect(items).toMatchObject([{ name: 'Index' }])
  expect(result).toMatchObject({
    status: 'completed',
    name: tool.name,
    content: [{ type: 'text', text: 'Found' }],
  })
  at(119_999)
  expect(await resources()).toMatchObject([{ name: 'Index' }])
  const [, renewal, ...posts] = afterLogin()
  expectRenewal(renewal, registration)
  expect(requests(posts)).toEqual([['POST', endpoint], ['POST', endpoint], ['POST', endpoint]])
  const methods = posts.map(([, init]) => JSON.parse(init.body).method)
  expect(methods.slice(0, 2).sort()).toEqual(['resources/list', 'tools/call'])
  expect(methods[2]).toBe('resources/list')
  for (const [, init] of posts) expectAuthorization(init, renewedToken)

  at(120_000)
  expect(await request('services/stop', { instanceId: id })).toMatchObject({ state: 'closed' })
  await expect(resources()).rejects.toMatchObject({ code: 'SERVICE_NOT_RUNNING' })
  expect(afterLogin().length).toBe(5)
}, 20000)

test.each([
  { reason: 'consent omitted', selection: {}, issueRefresh: true },
  { reason: 'consent declined', selection: { allowRefresh: false }, issueRefresh: true },
  { reason: 'server issued no refresh token', selection: { allowRefresh: true }, issueRefresh: false },
])('requires sign-in at expiry without attempting renewal ($reason)', async ({ selection, issueRefresh }) => {
  const { at, resources, afterLogin, expectSignIn } = await timedLogin({ selection, issueRefresh })
  at(60_000)
  await expect(resources()).rejects.toThrow()
  await expectSignIn()
  expect(afterLogin().length).toBe(0)
}, 20000)

test('rejects a non-boolean renewal choice before discovery', async () => {
  const { prepare, calls } = await fixture()
  await expect(prepare(1, { allowRefresh: 'true' }).then(() => undefined)).rejects.toMatchObject({
    code: 'MCP_LOGIN_FAILED',
  })
  expect(calls.length).toBe(0)
}, 20000)

const renewalFailures = [
  { reason: 'changed scope', renew: () => reply(tokenEndpoint, { ...renewed, scope: 'catalogue edit' }) },
  { reason: 'rejected renewal', renew: () => reply(tokenEndpoint, { error: 'invalid_grant' }, 400) },
]

test.each(renewalFailures)(
  'requires sign-in without sending the pending request after $reason',
  async ({ renew }) => {
    const { registration, at, resources, afterLogin, expectSignIn } = await timedLogin({ renew })
    at(60_000)
    await expect(resources()).rejects.toThrow()
    await expectSignIn()
    expect(afterLogin().length).toBe(1)
    expectRenewal(afterLogin()[0], registration)
  },
  20000,
)

test.each([
  ...renewalFailures,
  { reason: 'expiry without consent', selection: {}, issueRefresh: false },
])('records a failed tool before dispatch on $reason', async ({ renew, selection, issueRefresh }) => {
  const { request, registration, at, call, afterLogin, checkPublic, expectSignIn } =
    await timedLogin({ renew, selection, issueRefresh })
  at(60_000)
  const result = await call()
  const receipt = await request('services/receipt', { operationId: 'find' })
  checkPublic([result, receipt])
  await expectSignIn()
  expect(await call()).toEqual(result)
  expect(requests(afterLogin())).toEqual(renew ? [['POST', tokenEndpoint]] : [])
  if (renew) expectRenewal(afterLogin()[0], registration)
  expect(result).toMatchObject({ status: 'failed', code: 'MCP_SIGN_IN_REQUIRED', name: tool.name })
  expect(receipt).toMatchObject({ status: 'failed', outcome: result })
}, 20000)

test.each([0, 60_000])('never replays a tool refused with HTTP 401 at %i ms', async (elapsed) => {
  const { request, registration, at, call, afterLogin, checkPublic, expectSignIn } =
    await timedLogin({ denyTool: true })
  at(elapsed)
  const result = await call()
  const receipt = await request('services/receipt', { operationId: 'find' })
  checkPublic([result, receipt])
  expect(result).toMatchObject({ status: 'unconfirmed', code: 'MCP_OUTCOME_UNKNOWN', name: tool.name })
  expect(receipt).toMatchObject({ status: 'unconfirmed', outcome: result })
  await expectSignIn()
  expect(await call()).toEqual(result)
  const sent = afterLogin()
  expect(requests(sent)).toEqual(elapsed ? [['POST', tokenEndpoint], ['POST', endpoint]] : [['POST', endpoint]])
  if (elapsed) expectRenewal(sent[0], registration)
  const [, post] = sent.at(-1)
  const { method, params } = JSON.parse(post.body)
  expect([method, params.name]).toEqual(['tools/call', tool.name])
  expectAuthorization(post, elapsed ? renewedToken : token)
}, 20000)

function delayedResponse() {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  return {
    hold(signal) {
      started.resolve(signal)
      return pending.promise
    },
    async waitForStart(operation) {
      const signal = await Promise.race([started.promise, operation])
      expect(signal).toBeInstanceOf(AbortSignal)
      expect(signal.aborted).toBe(false)
      return signal
    },
    release: pending.resolve,
  }
}

test('stopping during renewal cancels it and a late reply cannot restart the request', async () => {
  const renewal = delayedResponse()
  const { request, id, registration, at, resources, afterLogin } = await timedLogin({ renew: renewal.hold })
  at(60_000)
  const listing = resources()
  try {
    const signal = await renewal.waitForStart(listing)
    expect(await request('services/stop', { instanceId: id })).toMatchObject({ state: 'closed' })
    expect(signal.aborted).toBe(true)
  } finally {
    renewal.release(reply(tokenEndpoint, renewed))
  }
  await expect(listing).rejects.toThrow()
  await expect(resources()).rejects.toMatchObject({ code: 'SERVICE_NOT_RUNNING' })
  expect(afterLogin().length).toBe(1)
  expectRenewal(afterLogin()[0], registration)
}, 20000)

test.each([
  { change: 'edited', edit: { profile: { ...profile, endpoint: endpoint + '/other' } } },
  { change: 'removed', edit: { remove: true, id: profile.id } },
])('does not dispatch a tool when its profile is $change during renewal', async ({ edit }) => {
  const renewal = delayedResponse()
  const { request, registration, at, call, afterLogin, checkPublic } = await timedLogin({ renew: renewal.hold })
  at(60_000)
  const pending = call()
  try {
    await renewal.waitForStart(pending)
    await request('services/save', { revision: 1, ...edit })
  } finally {
    renewal.release(reply(tokenEndpoint, renewed))
  }
  const result = await pending
  const receipt = await request('services/receipt', { operationId: 'find' })
  checkPublic([result, receipt])
  expect(await call()).toEqual(result)
  expect(requests(afterLogin())).toEqual([['POST', tokenEndpoint]])
  expectRenewal(afterLogin()[0], registration)
  expect(result).toMatchObject({ status: 'failed', code: 'SERVICE_RECONNECT_REQUIRED', name: tool.name })
  expect(receipt).toMatchObject({ status: 'failed', outcome: result })
}, 20000)

test.each(['removed', 'unchanged'])('checks the service before renewing for page two (%s)', async (state) => {
  const page = delayedResponse()
  const { request, registration, at, resources, afterLogin } = await timedLogin({ firstPage: page.hold })
  at(59_999)
  const listing = resources()
  try {
    await page.waitForStart(listing)
    if (state === 'removed') await request('services/save', { revision: 1, remove: true, id: profile.id })
    at(60_000)
  } finally {
    page.release()
  }
  const [, first] = afterLogin()[0]
  expect(JSON.parse(first.body).method).toBe('resources/list')
  expectAuthorization(first, token)
  if (state === 'removed') {
    const failure = await listing.then(() => null, (error) => error)
    expect(requests(afterLogin())).toEqual([['POST', endpoint]])
    expect(failure).toMatchObject({ code: 'SERVICE_RECONNECT_REQUIRED' })
  } else {
    expect(await listing).toMatchObject([{ name: 'Index' }, { name: 'Authors' }])
    expect(requests(afterLogin())).toEqual([['POST', endpoint], ['POST', tokenEndpoint], ['POST', endpoint]])
    const [, renewal, [, second]] = afterLogin()
    expectRenewal(renewal, registration)
    expectAuthorization(second, renewedToken)
    expect(JSON.parse(second.body)).toMatchObject({ method: 'resources/list', params: { cursor: 'next-page' } })
  }
}, 20000)

test('cancelling the resource view leaves renewal available to a queued tool', async () => {
  const renewal = delayedResponse()
  const { request, registration, id, at, resources, call, afterLogin, checkPublic } =
    await timedLogin({ renew: renewal.hold })
  at(60_000)
  const listing = resources()
  const signal = await renewal.waitForStart(listing)
  const pending = call()
  let interrupted
  try {
    const toolStatus = async () => (await request('services/list')).calls.find((c) => c.id === 'find')?.status
    await expect.poll(toolStatus, { timeout: 3000 }).toBe('running')
    // Reopening replaces only the view's reads. The tool belongs to the live host.
    await request('open')
    await expect(listing).rejects.toMatchObject({ code: 'cancelled' })
    interrupted = signal.aborted
  } finally {
    renewal.release(reply(tokenEndpoint, renewed))
  }
  const result = await pending
  const services = await request('services/list')
  checkPublic([services, result])
  expect(interrupted).toBe(false)
  expect(result).toMatchObject({ status: 'completed', name: tool.name })
  expect(services.instances).toMatchObject([{ id, state: 'ready' }])
  expect(services.calls).toMatchObject([{ id: 'find', status: 'completed' }])
  expect(requests(afterLogin())).toEqual([['POST', tokenEndpoint], ['POST', endpoint]])
  const [exchange, [, post]] = afterLogin()
  expectRenewal(exchange, registration)
  expect(JSON.parse(post.body).method).toBe('tools/call')
  expectAuthorization(post, renewedToken)
}, 20000)

test('does not renew for a changed service endpoint', async () => {
  const { request, at, resources, afterLogin } = await timedLogin()
  await request('services/save', { revision: 1, profile: { ...profile, endpoint: endpoint + '/other' } })
  at(60_000)
  await expect(resources()).rejects.toMatchObject({ code: 'SERVICE_RECONNECT_REQUIRED' })
  expect(afterLogin().length).toBe(0)
}, 20000)

test('requires fresh approval after the service profile changes even at the same endpoint', async () => {
  const { request, prepare, openExternal, calls } = await fixture()
  const { ticket } = await prepare(1)
  await request('services/save', { revision: 1, profile: { ...profile, label: 'New catalogue' } })
  await expect(request('services/login', { ticket, openExternal })).rejects.toMatchObject({
    code: 'SERVICE_PROFILES_CHANGED',
  })
  expect(openExternal).not.toHaveBeenCalled()
  expect(requests(calls)).toEqual(discovery)
  const fresh = await prepare(2)
  expect(fresh.ticket).not.toBe(ticket)
  expect(requests(calls)).toEqual([...discovery, ...discovery])
  await expect(request('services/login', { ticket: fresh.ticket, openExternal })).resolves.toMatchObject({
    state: 'ready',
    label: 'New catalogue',
    tools: [tool],
  })
}, 20000)
