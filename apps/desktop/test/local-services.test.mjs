import { it, expect, vi, onTestFinished } from 'vitest'
import { watch } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
const program = fileURLToPath(new URL('./fixtures/accounting-service.mjs', import.meta.url))
it.skipIf(!runtime)(
  'edits workspace service settings without a conversation and starts nothing until the operator selects a session',
  async () => {
    const f = await fixture(),
      host = await f.start()
    try {
      const profile = {
        id: 'ledger',
        kind: 'mcp',
        label: 'Ledger',
        executable: process.execPath,
        args: [program, 'mcp', f.log],
      }
      expect(await host.request('settings/service-profiles')).toMatchObject({ revision: 0, profiles: [] })
      expect(await host.request('settings/save-service-profile', { revision: 0, profile })).toMatchObject({
        revision: 1,
      })
      await expect(
        host.request('settings/save-service-profile', { revision: 0, profile }),
      ).rejects.toMatchObject({ code: 'SERVICE_PROFILES_CHANGED' })
      await host.request('open', { sessionId: 'april' })
      expect(await host.request('services/list', { sessionId: 'april' })).toMatchObject({
        revision: 1,
        profiles: [{ id: 'ledger' }],
        instances: [],
        calls: [],
      })
      await expect(readFile(f.log)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await host.close()
    }
  },
)
it.skipIf(!runtime)(
  'requires one committed confirmation for exact MCP arguments before dispatch, then reports an independent job',
  async () => {
    const f = await fixture(),
      events = [],
      listeners = new Set()
    const observe = (predicate) =>
      events.some(predicate)
        ? Promise.resolve(events.find(predicate))
        : new Promise((resolve) => {
            const check = (e) => {
              if (predicate(e)) {
                listeners.delete(check)
                resolve(e)
              }
            }
            listeners.add(check)
          })
    const git = (...args) => execFileSync('git', args, { cwd: f.workspace, windowsHide: true })
    git('init', '-q')
    await writeFile(path.join(f.workspace, 'README.md'), 'Quarterly accounts')
    git('add', '.')
    git('-c', 'user.name=Neo Fixture', '-c', 'user.email=fixture@invalid.test', 'commit', '-qm', 'accounting')
    let instance
    const peer = await startLocalModels({
      handleTool({ result }) {
        if (!result) return { tool: 'tool_search', id: 'select', args: { names: ['start_mcp_call'] } }
        if (result.id === 'select')
          return JSON.parse(result.content).items.length
            ? {
                tool: 'start_mcp_call',
                id: 'period-request',
                args: { instanceId: instance, name: 'period', arguments: { year: 2026 } },
              }
            : { text: 'The external action is outside the current approval scope.' }
        return { text: 'Tool request handled.' }
      },
    })
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_MODEL', 'fixture')
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_API_KEY', 'fixture')
    let host
    try {
      host = await createDesktopHost(f.config, (e) => {
        events.push(e)
        for (const fn of [...listeners]) fn(e)
      })
      const { sessionId } = await host.request('create', { mode: 'proposal' })
      const req = (k, p = {}) => host.request(k, { sessionId, ...p })
      await req('open')
      await req('services/save', {
        revision: 0,
        profile: {
          id: 'mcp',
          kind: 'mcp',
          label: 'Ledger',
          executable: process.execPath,
          args: [program, 'mcp', f.log],
        },
      })
      instance = (await req('services/start', { profileId: 'mcp', revision: 1 })).id
      await req('submit', {
        inputId: 'scoped',
        text: 'Check available local service capabilities.',
        mode: 'proposal',
        approval: 'scoped',
      })
      await observe((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === 'scoped')
      expect(events.some((e) => e.type === 'approval/pending' && e.item)).toBe(false)
      for (const [inputId, decision] of [
        ['decline', 'deny'],
        ['allow', 'allow'],
      ]) {
        await req('submit', {
          inputId,
          text: 'Check ledger ' + inputId,
          mode: 'proposal',
          approval: 'ask-changes',
        })
        const { item } = await observe((e) => e.type === 'approval/pending' && e.item?.inputId === inputId)
        expect(item.source.service).toMatchObject({ label: 'Ledger', tool: 'period', instance })
        expect(JSON.parse(item.argumentsJson).arguments).toEqual({ year: 2026 })
        await expect(readFile(f.log)).rejects.toMatchObject({ code: 'ENOENT' })
        await req('approval/decide', { token: item.token, decision })
        await observe((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === inputId)
      }
      const finished = await observe(
        (e) => e.type === 'job' && e.job.kind === 'mcp_call' && e.job.status === 'completed',
      )
      const receipt = await req('job', { id: finished.job.id })
      expect(receipt.result).toMatchObject({
        name: 'period',
        status: 'completed',
        structuredContent: { period: 4 },
      })
      expect(
        events.filter((e) => e.record?.fact.type === 'tool/approval').map((e) => e.record.fact.decision),
      ).toEqual(['deny', 'allow'])
      expect(await readFile(f.log, 'utf8')).toBe('period\n')
    } finally {
      await host?.close()
      await peer.close()
      vi.unstubAllEnvs()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'closes an owned process while its discovery reply is still pending',
  async () => {
    const f = await fixture(),
      host = await f.start()
    const req = (k, p = {}) => host.request(k, { sessionId: 'pending', ...p })
    const watcher = watch(path.dirname(f.log))
    const received = new Promise((resolve) =>
      watcher.on('change', (_kind, file) => {
        if (file === path.basename(f.log)) resolve()
      }),
    )
    let started
    try {
      await req('open')
      await req('services/save', {
        revision: 0,
        profile: {
          id: 'wait',
          kind: 'mcp',
          label: 'Delayed discovery',
          executable: process.execPath,
          args: [program, 'await-startup', f.log],
        },
      })
      started = req('services/start', { profileId: 'wait', revision: 1 })
      const observed = started.then(
        () => ({ succeeded: true }),
        (cause) => ({ succeeded: false, cause }),
      )
      await Promise.race([
        received,
        observed.then(() => {
          throw Error('The pending discovery exited early')
        }),
      ])
      await host.close()
      expect((await observed).succeeded).toBe(false)
      const pid = Number(await readFile(f.log, 'utf8'))
      expect(pid).toBeGreaterThan(0)
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      watcher.close()
      await host.close()
      await started?.catch(() => {})
    }
  },
  12000,
)
async function fixture() {
  const folder = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-services-'))
  onTestFinished(async () => {
    if (
      path.dirname(path.resolve(folder)) !== path.resolve(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT) ||
      !(await lstat(folder)).isDirectory()
    )
      throw Error('Unexpected service fixture location')
    await rm(folder, { recursive: true, maxRetries: 3 })
  })
  const workspace = path.join(folder, 'books'),
    log = path.join(folder, 'calls.txt'),
    home = path.join(folder, 'state')
  await mkdir(workspace)
  const config = { workspace, home, runtime }
  const start = () => createDesktopHost(config, () => {})
  return { workspace, log, start, config }
}
it.skipIf(!runtime)(
  'keeps MCP resource URIs on the original stdio connection, out of the history and other sessions',
  async () => {
    const f = await fixture(),
      host = await f.start()
    const req = (k, p = {}) => host.request(k, { sessionId: 'april', ...p })
    try {
      await req('open')
      await req('services/save', {
        revision: 0,
        profile: {
          id: 'ledger',
          kind: 'mcp',
          label: 'Ledger',
          executable: process.execPath,
          args: [program, 'mcp', f.log],
        },
      })
      const service = await req('services/start', { profileId: 'ledger', revision: 1 })
      expect(service.resources).toBe(true)
      const target = { instanceId: service.id }
      const read = (resourceId) => req('services/read-resource', { ...target, resourceId })
      await expect(read('ledger://april/current')).rejects.toMatchObject({ code: 'MCP_RESOURCE_UNKNOWN' })
      const items = await req('services/resources', target)
      expect(items).toMatchObject([{ name: 'April ledger' }])
      const result = await read(items[0].id)
      expect(result).toMatchObject({
        trust: 'untrusted-mcp-content',
        contents: [{ text: '結餘 💸', bytes: 11 }],
      })
      expect(JSON.stringify([result, items])).not.toMatch(/private-location|ignored|ledger:\/\//)
      await req('services/resources', target)
      await expect(read(items[0].id)).rejects.toMatchObject({ code: 'MCP_RESOURCE_UNKNOWN' })
      await req('open', { sessionId: 'june' })
      await expect(req('services/resources', { ...target, sessionId: 'june' })).rejects.toMatchObject({
        code: 'SERVICE_NOT_RUNNING',
      })
      await expect(readFile(f.log)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await host.close()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'sends the temporary MCP token only to the selected HTTPS endpoint on explicit connection',
  async () => {
    const f = await fixture(),
      host = await f.start()
    const req = (k, p = {}) => host.request(k, { sessionId: 'ledger', ...p })
    const endpoint = 'https://ledger.example.test/mcp',
      token = 'test-only-access-748331'
    const calls = []
    const mock = vi.fn(async (url, init) => {
      const { method, id, params } = JSON.parse(init.body)
      calls.push({
        url,
        method,
        auth: new Headers(init.headers).get('authorization'),
        credentials: init.credentials,
        redirect: init.redirect,
      })
      const source = 'ledger://quarter/1'
      const value = {
        'server/discover': { supportedVersions: ['2026-07-28'], capabilities: { resources: {} } },
        'resources/list': { resources: [{ uri: source, name: 'Quarter' }] },
        'resources/read': {
          contents: [{ uri: params?.uri, blob: 'YWI=', mimeType: 'application/octet-stream' }],
        },
      }[method]
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: { resultType: 'complete', ttlMs: 0, cacheScope: 'private', ...value },
      })
    })
    vi.stubGlobal('fetch', mock)
    try {
      await req('open')
      const profile = { id: 'books', kind: 'mcp', label: 'Quarter', transport: 'http', endpoint }
      for (const invalid of [
        { token },
        { endpoint: 'http://ledger.example.test' },
        { endpoint: endpoint + '?token=test' },
        { endpoint: 'https://user@host.test/' },
        { args: [] },
        { endpoint: endpoint + '/../other' },
      ])
        await expect(
          req('services/save', { revision: 0, profile: { ...profile, ...invalid } }),
        ).rejects.toMatchObject({ code: 'SERVICE_PROFILE_INVALID' })
      await req('services/save', { revision: 0, profile })
      const connect = (access) => req('services/start', { revision: 1, profileId: 'books', access })
      await expect(connect({ endpoint: endpoint + '/other', token })).rejects.toMatchObject({
        code: 'SERVICE_ACCESS_INVALID',
      })
      expect(calls).toHaveLength(0)
      const access = { endpoint, token }
      const pending = connect(access)
      // A connection form can be reused while the profile or protocol loads.
      access.endpoint = 'https://other.example.test/mcp'
      access.token = 'other-request-only'
      const started = await pending
      expect(calls.map((c) => c.method)).toEqual(['server/discover'])
      const target = { instanceId: started.id }
      const [item] = await req('services/resources', target)
      const read = await req('services/read-resource', { ...target, resourceId: item.id })
      expect(read.contents).toMatchObject([{ bytes: 2, binary: true }])
      expect(JSON.stringify([started, read, await req('services/list')])).not.toContain(token)
      expect(calls.map((c) => c.method)).toEqual(['server/discover', 'resources/list', 'resources/read'])
      expect(
        calls.every(
          (c) =>
            c.url === endpoint &&
            c.auth === 'Bearer ' + token &&
            c.redirect === 'error' &&
            c.credentials === 'omit',
        ),
      ).toBe(true)
      expect(mock.mock.calls.every(([, init]) => !init.body.includes(token))).toBe(true)
      await req('services/stop', target)
      const next = await connect({ endpoint })
      expect(calls.at(-1).auth).toBeNull()
      await expect(
        req('services/read-resource', { instanceId: next.id, resourceId: item.id }),
      ).rejects.toMatchObject({ code: 'MCP_RESOURCE_UNKNOWN' })
      const custom = 'https://other.example.test/mcp/private-endpoint-path'
      const changed = await req('services/save', { revision: 1, profile: { ...profile, endpoint: custom } })
      expect(JSON.stringify(changed)).not.toContain('private-endpoint-path')
      const select = (address) =>
        req('services/start', { revision: 2, profileId: 'books', access: { endpoint: address, token } })
      await expect(select(custom)).rejects.toMatchObject({ code: 'SERVICE_RECONNECT_REQUIRED' })
      await expect(req('services/resources', { instanceId: next.id })).rejects.toMatchObject({
        code: 'SERVICE_RECONNECT_REQUIRED',
      })
      await req('services/stop', { instanceId: next.id })
      const before = calls.length
      await expect(select('https://other.example.test/mcp/bad')).rejects.toMatchObject({
        code: 'SERVICE_ACCESS_INVALID',
      })
      expect(calls.length).toBe(before)
      const actual = await select(custom)
      expect(calls.at(-1).url).toBe(custom)
      expect(JSON.stringify([actual, await req('services/list')])).not.toContain('private-endpoint-path')
      for (const file of await readdir(f.config.home, { recursive: true, withFileTypes: true }))
        if (file.isFile())
          expect((await readFile(path.join(file.parentPath, file.name))).toString()).not.toMatch(
            /private-endpoint-path|test-only-access-748331/,
          )
    } finally {
      await host.close()
      vi.unstubAllGlobals()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'closes the service on remote loss and when both discovery and session cleanup fail',
  async () => {
    const f = await fixture(),
      host = await f.start()
    const req = (k, p = {}) => host.request(k, { sessionId: 'ledger', ...p })
    const endpoint = 'https://test.invalid/mcp'
    let broken = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        if (init.method === 'DELETE') return new Response(null, { status: 500 })
        const { method, id } = JSON.parse(init.body)
        if (method === 'initialize')
          return Response.json(
            {
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: '2025-11-25',
                capabilities: { tools: {}, resources: {} },
                serverInfo: { name: 'ledger', version: '1' },
              },
            },
            { headers: { 'Mcp-Session-Id': 'secret-session-11' } },
          )
        if (method === 'notifications/initialized') return new Response(null, { status: 202 })
        if (method === 'tools/list' && !broken)
          return Response.json({ jsonrpc: '2.0', id, result: { tools: [] } })
        return new Response(null, { status: broken ? 500 : 404 })
      }),
    )
    try {
      await req('open')
      await req('services/save', {
        revision: 0,
        profile: { id: 'book', label: 'Books', kind: 'mcp', mode: 'legacy', transport: 'http', endpoint },
      })
      const connect = () =>
        req('services/start', {
          revision: 1,
          profileId: 'book',
          access: { endpoint, token: 'synthetic-credential' },
        })
      const instance = await connect()
      await expect(req('services/resources', { instanceId: instance.id })).rejects.toThrow()
      expect((await req('services/status')).instances[0].state).toBe('closed')
      broken = true
      await expect(connect()).rejects.toMatchObject({ code: 'MCP_CLEANUP_UNCONFIRMED' })
      expect((await req('services/status')).instances[0].state).toBe('closed')
      expect((await req('services/list')).instances[0].error).toBe('MCP_CLEANUP_UNCONFIRMED')
      expect(fetch.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(1)
    } finally {
      await host.close()
      vi.unstubAllGlobals()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'binds callers, callees and sites to the correct working file over live stdio',
  async () => {
    const f = await fixture(),
      host = await f.start()
    const tax = '// 稅額 😄\nexport function net(){return 12}\n'
    const bill = 'export function pay(){/* 😄 */    net() }\n'
    await writeFile(path.join(f.workspace, 'tax.ts'), tax)
    await writeFile(path.join(f.workspace, 'bill.ts'), bill)
    const req = (k, p = {}) => host.request(k, { sessionId: 'ledger', ...p })
    try {
      await req('open')
      await req('services/save', {
        revision: 0,
        profile: {
          id: 'ts',
          kind: 'lsp',
          label: 'Accounts',
          executable: process.execPath,
          args: [program, 'lsp'],
          languageId: 'typescript',
        },
      })
      const started = await req('services/start', { profileId: 'ts', revision: 1 })
      const query = (options) =>
        req('services/calls', {
          query: {
            instanceId: started.id,
            path: 'tax.ts',
            line: 2,
            column: 17,
            direction: 'incoming',
            ...options,
          },
        })
      expect((await req('services/status')).instances).toMatchObject([{ callHierarchy: true }])
      const from = await query({})
      expect(from.roots[0]).toMatchObject({ name: 'net', location: { path: 'tax.ts', line: 2, column: 17 } })
      expect(from.calls).toMatchObject([
        {
          name: 'pay',
          location: { path: 'bill.ts', line: 1, column: 17 },
          sites: [{ path: 'bill.ts', column: 35 }],
        },
      ])
      const to = await query({ path: 'bill.ts', line: 1, column: 17, direction: 'outgoing' })
      expect(to.calls).toMatchObject([
        { name: 'net', location: { path: 'tax.ts', line: 2, column: 17 }, sites: from.calls[0].sites },
      ])
      const site = to.calls[0].sites[0]
      expect(
        Buffer.from(bill)
          .subarray(site.offset, site.offset + site.matchBytes)
          .toString(),
      ).toBe('net')
      expect(JSON.stringify([from, to])).not.toContain('server-only')
      const multiple = await query({ line: 1, column: 1 })
      expect(multiple.calls).toHaveLength(0)
      expect(multiple.roots).toHaveLength(2)
      expect((await query({ line: 1, column: 1, rootKey: multiple.roots[0].key })).calls).toEqual(from.calls)
      await expect(query({ rootKey: multiple.roots[0].key })).rejects.toMatchObject({
        code: 'LSP_CALLS_CHANGED',
      })
      const overloaded = await query({ line: 1, column: 2 })
      expect(overloaded.roots.map((r) => r.name)).toEqual(['net', 'net'])
      expect((await query({ line: 1, column: 2, rootKey: overloaded.roots[0].key })).calls).toEqual(
        from.calls,
      )
      expect((await query({ line: 1, column: 2, rootKey: overloaded.roots[1].key })).calls).toEqual([])
      await writeFile(path.join(f.workspace, 'bill.ts'), bill + '// edited while connected\n')
      await expect(query({})).rejects.toMatchObject({ code: 'LSP_CALLS_CHANGED' })
      expect((await query({})).calls[0].location.version).not.toBe(from.calls[0].location.version)
      await writeFile(path.join(f.workspace, 'tax.ts'), tax + '// changed\n')
      await expect(query({ version: from.sourceVersion })).rejects.toMatchObject({
        code: 'LSP_CALLS_CHANGED',
      })
      await req('services/stop', { instanceId: started.id })
      await expect(query({})).rejects.toMatchObject({ code: 'SERVICE_NOT_RUNNING' })
    } finally {
      await host.close()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'runs a manually selected MCP service, records one operation, and recovers a lost reply without dispatching again',
  async () => {
    const f = await fixture(),
      host = await f.start()
    let cold
    const req = (h, k, p = {}) => h.request(k, { sessionId: 'ledger', ...p })
    try {
      await req(host, 'open')
      expect((await req(host, 'services/list')).profiles).toEqual([])
      await req(host, 'services/save', {
        revision: 0,
        profile: {
          id: 'ledger',
          kind: 'mcp',
          label: 'Ledger',
          executable: process.execPath,
          args: [program, 'mcp', f.log],
        },
      })
      const started = await req(host, 'services/start', { profileId: 'ledger', revision: 1 })
      expect(started).toMatchObject({ state: 'ready', protocol: '2026-07-28' })
      expect(started.tools.map((t) => t.name)).toEqual(['period', 'lost'])
      const call = { instanceId: started.id, operationId: 'one', name: 'period', args: { year: 2026 } }
      const first = await req(host, 'services/call', call)
      expect(first).toEqual({
        status: 'completed',
        name: 'period',
        content: [{ type: 'text', text: 'April' }],
        structuredContent: { period: 4 },
      })
      expect(await req(host, 'services/call', call)).toEqual(first)
      await expect(req(host, 'services/call', { ...call, args: { year: 2027 } })).rejects.toMatchObject({
        code: 'MCP_CALL_CONFLICT',
      })
      const lost = { ...call, operationId: 'two', name: 'lost' }
      expect(await req(host, 'services/call', lost)).toMatchObject({
        status: 'unconfirmed',
        code: 'MCP_OUTCOME_UNKNOWN',
      })
      await host.close()
      cold = await f.start()
      await req(cold, 'open')
      const saved = await req(cold, 'services/list')
      expect(saved.instances).toEqual([])
      expect(saved.calls.map((c) => c.status)).toEqual(['unconfirmed', 'completed'])
      expect(await req(cold, 'services/call', call)).toEqual(first)
      expect(await req(cold, 'services/call', lost)).toMatchObject({ status: 'unconfirmed' })
      expect(await readFile(f.log, 'utf8')).toBe('period\nlost\n')
    } finally {
      await cold?.close()
      await host.close()
    }
  },
  20000,
)
it.skipIf(!runtime)(
  'opens a working file over real LSP stdio and locates the UTF-8 bytes for the returned UTF-16 definition',
  async () => {
    const f = await fixture(),
      host = await f.start()
    const source = '// 四月 😀\nexport const net = 5\n'
    await writeFile(path.join(f.workspace, 'tax.ts'), source)
    await writeFile(path.join(f.workspace, 'calc.ts'), "import {net} from './tax.js'\n")
    const req = (k, p = {}) => host.request(k, { sessionId: 'ledger', ...p })
    try {
      await req('open')
      await req('services/save', {
        revision: 0,
        profile: {
          id: 'ts',
          kind: 'lsp',
          label: 'Accounts',
          executable: process.execPath,
          args: [program, 'lsp'],
          languageId: 'typescript',
        },
      })
      const started = await req('services/start', { profileId: 'ts', revision: 1 })
      expect(started.capabilities.definition).toBe(true)
      const result = await req('services/definition', {
        instanceId: started.id,
        path: 'calc.ts',
        line: 1,
        column: 9,
      })
      expect(result.locations).toMatchObject([{ path: 'tax.ts', line: 2, column: 14 }])
      const hit = await req('services/location', { instanceId: started.id, location: result.locations[0] })
      expect(
        Buffer.from(source)
          .subarray(hit.offset, hit.offset + hit.matchBytes)
          .toString(),
      ).toBe('net')
      const listing = await req('services/list')
      expect(listing.instances[0].diagnostics[0].items[0].message).toBe('Review period boundary.')
      await writeFile(path.join(f.workspace, 'tax.ts'), 'export const changed = 6')
      await expect(
        req('services/location', { instanceId: started.id, location: result.locations[0] }),
      ).rejects.toThrow()
      expect((await req('services/stop', { instanceId: started.id })).state).toBe('closed')
    } finally {
      await host.close()
    }
  },
  20000,
)
