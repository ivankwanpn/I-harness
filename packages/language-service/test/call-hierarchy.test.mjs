import { describe, expect, it } from 'vitest'
import { ResponseError } from 'vscode-languageserver-protocol'
import { CallHierarchyDocumentsRequired, LanguageServiceError } from '@ih-neo/language-service'
import { document, file, peer, point, revision, root, span } from './peer.mjs'

const methods = {
  prepare: 'textDocument/prepareCallHierarchy',
  incoming: 'callHierarchy/incomingCalls',
  outgoing: 'callHierarchy/outgoingCalls',
}
const at = point(0, 2)
const text = '🙂f: g()'
const symbol = {
  uri: file,
  name: 'f',
  kind: 12,
  range: span(0, 2, 8),
  selectionRange: span(0, 2, 3),
}
const implementation = root + '/lib/implementation.lang'
const caller = {
  uri: root + '/caller.lang',
  name: 'invoke',
  kind: 12,
  range: span(2, 0, 10),
  selectionRange: span(2, 0, 6),
}
const callee = {
  uri: root + '/g.lang',
  name: 'g',
  kind: 12,
  range: span(0, 0, 1),
  selectionRange: span(0, 0, 1),
}
const incoming = { from: caller, fromRanges: [span(2, 7, 8)] }
const outgoing = { to: callee, fromRanges: [span(0, 5, 6)] }

function hierarchy(handlers = {}, provider = { callHierarchyProvider: true }) {
  const p = peer({
    capabilities: { textDocumentSync: 2, ...provider },
    authorize: handlers.authorize,
  })
  const calls = []
  for (const [kind, method] of Object.entries(methods)) {
    p.server.onRequest(method, (params, token) => {
      calls.push({ kind, params })
      return handlers[kind] ? handlers[kind](params, token) : null
    })
  }
  return { ...p, calls }
}

async function prepare(client) {
  await client.openDocument(document(1, text))
  return client.prepareCallHierarchy(revision(1), at)
}

describe('call hierarchy', () => {
  it.each([{}, { callHierarchyProvider: false }])('skips unsupported requests with %j', async (caps) => {
    const p = hierarchy({}, caps)
    const client = await p.start()
    expect(client.capabilities).not.toHaveProperty('callHierarchy')
    expect((await p.received('initialize')).capabilities.textDocument.callHierarchy).toEqual({
      dynamicRegistration: false,
    })
    for (const attempt of [
      () => client.prepareCallHierarchy(revision(1), at),
      () => client.incomingCalls(symbol),
      () => client.outgoingCalls(symbol),
    ])
      await expect(attempt()).rejects.toMatchObject({ code: 'LSP_UNSUPPORTED' })
    expect(p.calls).toEqual([])
    await client.close()
  })

  it('rejects malformed items, invalid selections and sites outside the caller snapshot', async () => {
    let answer = [symbol]
    const reply = () => answer
    const p = hierarchy({ prepare: reply, incoming: reply, outgoing: reply })
    const client = await p.start()
    const [item] = await prepare(client)
    await client.openDocument(document(2, 'g', callee.uri))
    await client.openDocument(document(3, 'top\n\ninvoke f()', caller.uri))
    for (const invalid of [
      symbol,
      {},
      [null],
      [{ ...symbol, uri: 7 }],
      [{ ...symbol, name: {} }],
      [{ ...symbol, kind: 0 }],
      [{ ...symbol, kind: 1.2 }],
      [{ ...symbol, kind: 27 }],
      [{ ...symbol, tags: [{}] }],
      [{ ...symbol, detail: {} }],
      [{ ...symbol, range: span(0, 8, 2) }],
      [{ ...symbol, range: span(0, 2, 9) }],
      [{ ...symbol, selectionRange: span(0, 1, 3) }],
      [{ ...symbol, selectionRange: null }],
      [{ ...symbol, range: span(0, 0, 8), selectionRange: span(0, 1, 3) }], // inside the emoji
      [{ ...symbol, range: span(0, 2, 4), selectionRange: span(0, 2, 5) }],
      [symbol, { ...callee, range: span(0, 0, 2) }],
    ]) {
      answer = invalid
      await expect(client.prepareCallHierarchy(revision(1), at)).rejects.toMatchObject({
        code: 'LSP_INVALID_RESPONSE',
      })
    }
    for (const invalid of [
      incoming,
      [outgoing],
      [{ from: caller }],
      [{ ...incoming, fromRanges: [null] }],
      [{ ...incoming, fromRanges: [span(2, 9, 8)] }],
      [{ ...incoming, fromRanges: [span(2, 9.5, 10)] }],
      [{ ...incoming, fromRanges: [span(0, 5, 6)] }], // fits the root, outside caller line 0
    ]) {
      answer = invalid
      await expect(client.incomingCalls(item)).rejects.toMatchObject({ code: 'LSP_INVALID_RESPONSE' })
    }
    for (const invalid of [
      [incoming],
      [{ to: null, fromRanges: [] }],
      [{ ...outgoing, fromRanges: [span(0, 0, 9)] }],
      [{ ...outgoing, fromRanges: [span(0, 1, 2)] }],
      [{ to: caller, fromRanges: incoming.fromRanges }], // fits caller.lang, outside the selected root
      [{ ...outgoing, to: { ...callee, selectionRange: span(0, 0, 2) } }],
    ]) {
      answer = invalid
      await expect(client.outgoingCalls(item)).rejects.toMatchObject({ code: 'LSP_INVALID_RESPONSE' })
    }
    await client.close()
  })

  it.each(['source', 'root', 'descendant'])('rechecks every %s on each expansion', async (which) => {
    const uri = { source: file, root: implementation, descendant: callee.uri }[which]
    let revoked = false
    const p = hierarchy({
      prepare: () => [{ ...symbol, uri: implementation }],
      outgoing: () => [outgoing],
      authorize: (target) => !(revoked && target === uri),
    })
    const client = await p.start()
    await client.openDocument(document(1, text, implementation))
    await client.openDocument(document(1, 'g', callee.uri))
    const [item] = await prepare(client)
    const [{ to }] = await client.outgoingCalls(item)
    revoked = true
    await expect(client.incomingCalls(to)).rejects.toMatchObject({ code: 'LSP_SCOPE_DENIED' })
    revoked = false
    const close = client.closeDocument(revision(1, uri))
    const reopen = client.openDocument(document(2, 'new', uri))
    await expect(client.outgoingCalls(to)).rejects.toMatchObject({ code: 'LSP_DOCUMENT_VERSION' })
    await Promise.all([close, reopen])
    await expect(client.incomingCalls(to)).rejects.toMatchObject({ code: 'LSP_DOCUMENT_VERSION' })
    expect(p.calls.map(({ kind }) => kind)).toEqual(['prepare', 'outgoing'])
    await client.close()
  })

  it.each(['prepare', 'incoming', 'outgoing'])('cancels %s and keeps the session', async (kind) => {
    const entered = Promise.withResolvers()
    const cancelled = Promise.withResolvers()
    const reply = Promise.withResolvers()
    const p = hierarchy({
      prepare: () => [symbol],
      [kind]: (_, token) => {
        token.onCancellationRequested(cancelled.resolve)
        entered.resolve()
        return reply.promise
      },
    })
    const client = await p.start()
    await client.openDocument(document(1, text))
    const item = kind === 'prepare' ? undefined : (await client.prepareCallHierarchy(revision(1), at))[0]
    const run = (signal) =>
      kind === 'prepare'
        ? client.prepareCallHierarchy(revision(1), at, signal)
        : client[kind + 'Calls'](item, signal)
    const controller = new AbortController()
    const reason = new Error('Changed selection')
    const pending = expect(run(controller.signal)).rejects.toBe(reason)
    await entered.promise
    controller.abort(reason)
    await pending
    await cancelled.promise
    reply.resolve(null)
    await expect(run(controller.signal)).rejects.toBe(reason)
    expect(p.calls.filter((call) => call.kind === kind)).toHaveLength(1)
    await expect(run()).resolves.toEqual([])
    await client.close()
  })

  it.each(['edit', 'shutdown'])('cancels an active expansion on %s', async (action) => {
    const entered = Promise.withResolvers()
    const cancelled = Promise.withResolvers()
    const reply = Promise.withResolvers()
    const p = hierarchy({
      prepare: () => [{ ...symbol, uri: implementation }],
      incoming: (_, token) => {
        token.onCancellationRequested(cancelled.resolve)
        entered.resolve()
        return reply.promise
      },
    })
    const client = await p.start()
    await client.openDocument(document(3, text, implementation))
    const [item] = await prepare(client)
    const pending = expect(client.incomingCalls(item)).rejects.toMatchObject({
      code: action === 'edit' ? 'LSP_DOCUMENT_VERSION' : 'LSP_CLOSED',
    })
    await entered.promise
    if (action === 'edit') await client.changeDocument(revision(2), [{ text }])
    const closing = action === 'shutdown' ? client.close() : undefined
    await pending
    await cancelled.promise
    reply.resolve(null)
    await (closing ?? client.close())
    expect(await client.closed).toEqual({ kind: 'closed' })
  })

  it('omits unsafe targets and reports only authorized missing URIs for a retry', async () => {
    const denied = root + '/linked.lang'
    const outside = [
      root + '-other/a',
      'https://example.invalid/file',
      'file://remote/share/file',
      root + '/%2e%2e/other',
      root + '/a%2Fb',
      root + '/a%5Cb',
      root + '/a#b',
      root + '/a?b',
    ]
    const hidden = [...outside, denied].map((uri) => ({ ...symbol, uri, data: 'hidden' }))
    const p = hierarchy({
      authorize: (uri) => uri !== denied,
      prepare: () => [...hidden, symbol],
      incoming: () =>
        [...hidden, caller, { ...caller, uri: root + '/%63aller.lang' }, callee].map((from) => ({
          from,
          fromRanges: [],
        })),
      outgoing: () => hidden.map((to) => ({ to, fromRanges: [] })),
    })
    const client = await p.start()
    const roots = await prepare(client)
    expect(roots).toEqual([{ ...symbol, version: 1 }])
    const missing = await client.incomingCalls(roots[0]).catch((error) => error)
    expect(missing).toBeInstanceOf(LanguageServiceError)
    expect(missing).toBeInstanceOf(CallHierarchyDocumentsRequired)
    expect(missing.uris).toEqual([caller.uri, callee.uri])
    expect(JSON.stringify(missing)).not.toContain('hidden')
    await expect(client.outgoingCalls(roots[0])).resolves.toEqual([])
    expect(p.checks.filter((uri) => uri === denied)).toHaveLength(3)
    for (const uri of outside) expect(p.checks).not.toContain(uri)
    await client.openDocument(document(5, 'top\n\ninvoke f()', caller.uri))
    await client.openDocument(document(8, 'g', callee.uri))
    const results = await client.incomingCalls(roots[0])
    expect(results.map(({ from }) => from.version)).toEqual([5, 5, 8])
    expect(p.calls.filter((call) => call.kind === 'incoming')).toHaveLength(2)
    await client.close()
  })

  it.each([[null], [1], ['true'], [[]]])('rejects malformed provider %j', async (callHierarchyProvider) => {
    const p = hierarchy({}, { callHierarchyProvider })
    await expect(p.start()).rejects.toMatchObject({ code: 'LSP_INVALID_RESPONSE' })
    expect(p.trace.map(({ method }) => method)).toEqual(['initialize'])
  })

  it.each([true, {}, { workDoneProgress: true }])('distinguishes empty results with %j', async (provider) => {
    let result = [symbol]
    const reply = () => result
    const p = hierarchy(
      { prepare: reply, incoming: reply, outgoing: reply },
      { callHierarchyProvider: provider },
    )
    const client = await p.start()
    expect(client.capabilities.callHierarchy).toBe(true)
    const [item] = await prepare(client)
    for (const empty of [null, []]) {
      result = empty
      await expect(client.prepareCallHierarchy(revision(1), at)).resolves.toEqual([])
      await expect(client.incomingCalls(item)).resolves.toEqual([])
      await expect(client.outgoingCalls(item)).resolves.toEqual([])
    }
    await client.close()
  })

  it('keeps distinct roots and private data across files and further expansion', async () => {
    const visible = { ...symbol, uri: implementation, detail: 'f()', tags: [1] }
    const first = { ...visible, data: { overload: 1 } }
    const second = { ...visible, data: { overload: 2, nested: [false, null] } }
    const p = hierarchy({
      prepare: () => [first, { ...second, uri: root + '/lib/%69mplementation.lang', command: 'withheld' }],
      incoming: () => [{ ...incoming, from: { ...caller, data: 'private' }, extra: 'withheld' }],
      outgoing: ({ item }) =>
        item.uri === implementation ? [{ ...outgoing, to: { ...callee, data: 0 } }] : [],
    })
    const client = await p.start()
    const opening = client.openDocument(document(1, ''))
    const changing = client.changeDocument(revision(2), [{ text }])
    const openingRoot = client.openDocument(document(6, text, implementation))
    const cursor = { ...at }
    const lookup = client.prepareCallHierarchy(revision(2, root + '/%64raft.lang'), cursor)
    cursor.character = 99
    const [roots] = await Promise.all([lookup, opening, changing, openingRoot])
    expect(roots).toEqual([
      { ...visible, version: 6 },
      { ...visible, version: 6 },
    ])
    expect(roots[0]).not.toBe(roots[1])
    expect(p.calls[0]).toEqual({ kind: 'prepare', params: { textDocument: { uri: file }, position: at } })
    await client.openDocument(document(7, 'top\r\n\ninvoke f()', caller.uri))
    await client.openDocument(document(3, 'g', callee.uri))
    const callers = await client.incomingCalls(roots[1])
    const callees = await client.outgoingCalls(roots[0])
    expect(callers).toEqual([{ ...incoming, from: { ...caller, version: 7 } }])
    expect(callees).toEqual([{ ...outgoing, to: { ...callee, version: 3 } }])
    for (const value of [
      roots,
      roots[1],
      roots[1].tags,
      roots[1].range.start,
      callers[0],
      callers[0].fromRanges,
      callers[0].fromRanges[0].end,
      callees[0].to,
    ])
      expect(Object.isFrozen(value)).toBe(true)
    await client.outgoingCalls(callers[0].from)
    await client.outgoingCalls(callees[0].to)
    expect(p.calls.slice(1)).toEqual([
      { kind: 'incoming', params: { item: second } },
      { kind: 'outgoing', params: { item: first } },
      { kind: 'outgoing', params: { item: { ...caller, data: 'private' } } },
      { kind: 'outgoing', params: { item: { ...callee, data: 0 } } },
    ])
    await client.close()
  })

  it('rejects copies, forgeries and foreign items for the same workspace and version', async () => {
    const p = hierarchy({ prepare: () => [{ ...symbol, data: 'private' }] })
    const q = hierarchy({ prepare: () => [symbol] })
    const client = await p.start()
    const other = await q.start()
    const [item] = await prepare(client)
    const [foreign] = await prepare(other)
    for (const invalid of [null, symbol, structuredClone(item), { ...item, data: 'forged' }, foreign]) {
      await expect(client.incomingCalls(invalid)).rejects.toMatchObject({ code: 'LSP_SCOPE_DENIED' })
      await expect(client.outgoingCalls(invalid)).rejects.toMatchObject({ code: 'LSP_SCOPE_DENIED' })
    }
    expect(p.calls).toHaveLength(1)
    await client.close()
    await expect(client.incomingCalls(item)).rejects.toMatchObject({ code: 'LSP_CLOSED' })
    await other.close()
  })

  it('rejects invalid source coordinates, scope and versions before sending', async () => {
    const p = hierarchy()
    const client = await p.start()
    await client.openDocument(document(1, text))
    await expect(client.prepareCallHierarchy(revision(1, root + '/../a'), at)).rejects.toMatchObject({
      code: 'LSP_SCOPE_DENIED',
    })
    await expect(client.prepareCallHierarchy(revision(2), at)).rejects.toMatchObject({
      code: 'LSP_DOCUMENT_VERSION',
    })
    for (const invalid of [point(0, -1), point(0, 1), point(0, 9), point(1, 0), point(0.5, 0)])
      await expect(client.prepareCallHierarchy(revision(1), invalid)).rejects.toThrow(RangeError)
    await client.closeDocument(revision(1))
    await expect(client.prepareCallHierarchy(revision(1), at)).rejects.toMatchObject({
      code: 'LSP_DOCUMENT_STATE',
    })
    expect(p.calls).toEqual([])
    await client.close()
  })

  it.each(['open', 'edit', 'close'])('rejects a target %s while the server is computing', async (action) => {
    const entered = Promise.withResolvers()
    const reply = Promise.withResolvers()
    const p = hierarchy({
      prepare: () => [symbol],
      outgoing: () => {
        entered.resolve()
        return reply.promise
      },
    })
    const client = await p.start()
    if (action !== 'open') await client.openDocument(document(1, 'g', callee.uri))
    const [item] = await prepare(client)
    const pending = expect(client.outgoingCalls(item)).rejects.toMatchObject({ code: 'LSP_DOCUMENT_VERSION' })
    await entered.promise
    if (action === 'edit') await client.changeDocument(revision(2, callee.uri), [{ text: 'g' }])
    if (action === 'open') await client.openDocument(document(1, 'g', callee.uri))
    if (action === 'close') await client.closeDocument(revision(1, callee.uri))
    reply.resolve([outgoing])
    await pending
    await client.close()
  })

  it.each(['revoke source', 'close target', 'abort'])('detects %s during authorization', async (action) => {
    const checking = Promise.withResolvers()
    const gate = Promise.withResolvers()
    let wait = false
    let revoked = false
    const p = hierarchy({
      prepare: () => [symbol],
      outgoing: () => [outgoing],
      authorize: (uri, signal) => {
        if (uri === file) return !revoked
        if (!wait) return true
        checking.resolve(signal)
        return gate.promise
      },
    })
    const client = await p.start()
    await client.openDocument(document(1, 'g', callee.uri))
    const [item] = await prepare(client)
    wait = true
    const controller = new AbortController()
    const lookup = client.outgoingCalls(item, controller.signal)
    const pending = expect(lookup).rejects.toMatchObject(
      action === 'abort'
        ? { name: 'AbortError' }
        : { code: action === 'revoke source' ? 'LSP_SCOPE_DENIED' : 'LSP_DOCUMENT_VERSION' },
    )
    const signal = await checking.promise
    if (action === 'abort') controller.abort()
    if (action === 'close target') await client.closeDocument(revision(1, callee.uri))
    if (action === 'revoke source') {
      revoked = true
      gate.resolve(true)
    } else expect(signal.aborted).toBe(true)
    await pending
    gate.resolve(true)
    await client.close()
  })

  it('distinguishes server errors without returning private data', async () => {
    let code
    const p = hierarchy({ prepare: () => new ResponseError(code, 'private message', { secret: true }) })
    const client = await p.start()
    await client.openDocument(document(1, text))
    for (const [status, expected] of [
      [-32601, { code: 'LSP_UNSUPPORTED' }],
      [-32801, { code: 'LSP_DOCUMENT_VERSION' }],
      [-32800, { name: 'AbortError' }],
      [-32802, { name: 'AbortError' }],
      [-32603, { code: -32603 }],
    ]) {
      code = status
      const error = await client.prepareCallHierarchy(revision(1), at).catch((cause) => cause)
      expect(error).toMatchObject(expected)
      expect(error.message).not.toContain('private')
      expect(error.data).toBeUndefined()
    }
    await client.close()
  })

  it('shares the existing document, diagnostics and close lifecycle with both location lookups', async () => {
    const p = hierarchy(
      { prepare: () => [symbol] },
      { callHierarchyProvider: true, definitionProvider: true, referencesProvider: true },
    )
    const client = await p.start()
    const published = Promise.withResolvers()
    const updates = []
    const subscription = client.onDiagnostics((update) => {
      updates.push(update)
      published.resolve()
    })
    const [item] = await prepare(client)
    const diagnostic = { range: symbol.selectionRange, message: 'fixture' }
    await p.publish({ ...revision(1), diagnostics: [diagnostic] })
    await published.promise
    await client.incomingCalls(item)
    await expect(client.definition(revision(1), at)).resolves.toEqual([])
    await expect(client.references(revision(1), at, { includeDeclaration: true })).resolves.toEqual([])
    await client.outgoingCalls(item)
    await client.close()
    await p.received('exit')
    subscription.dispose()
    expect(updates).toEqual([
      { ...revision(1), diagnostics: [diagnostic] },
      { ...revision(1), diagnostics: [] },
    ])
    expect(p.trace.map(({ method }) => method)).toEqual([
      'initialize',
      'initialized',
      'textDocument/didOpen',
      'textDocument/definition',
      'textDocument/references',
      'textDocument/didClose',
      'shutdown',
      'exit',
    ])
    expect(p.calls.map(({ kind }) => kind)).toEqual(['prepare', 'incoming', 'outgoing'])
  })
})
