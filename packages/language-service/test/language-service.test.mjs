import { describe, expect, it } from 'vitest'
import { document, file, peer, point, revision, root, span } from './peer.mjs'

describe('live language service', () => {
  it('negotiates the workspace, orders editor edits, and performs a balanced graceful shutdown', async () => {
    const p = peer({
      capabilities: {
        positionEncoding: 'utf-16',
        textDocumentSync: { openClose: true, change: 2 },
        definitionProvider: {},
      },
    })
    const client = await p.start()
    expect(client.capabilities).toEqual({
      positionEncoding: 'utf-16',
      synchronization: 'incremental',
      definition: true,
    })
    expect(await p.received('initialize')).toMatchObject({
      processId: null,
      rootUri: root,
      workspaceFolders: [{ uri: root, name: 'workspace' }],
      capabilities: {
        general: { positionEncodings: ['utf-16'] },
        textDocument: { publishDiagnostics: { versionSupport: true } },
      },
    })
    expect(await p.server.sendRequest('workspace/workspaceFolders')).toEqual([
      { uri: root, name: 'workspace' },
    ])
    await expect(p.server.sendRequest('workspace/applyEdit', { edit: {} })).rejects.toMatchObject({
      code: -32601,
    })

    const opening = client.openDocument(document(3, '🙂x\r\nz'))
    const changes = [
      { range: span(0, 2, 3), text: 'word' },
      { range: span(0, 4, 6), text: '!' },
    ]
    const changing = client.changeDocument(revision(7), changes)
    changes[0].text = 'mutated after submission'
    await Promise.all([opening, changing])
    expect((await p.received('textDocument/didChange')).contentChanges).toEqual([
      { range: span(0, 2, 3), text: 'word' },
      { range: span(0, 4, 6), text: '!' },
    ])
    await client.changeDocument(revision(8), [{ text: 'new buffer' }])
    expect((await p.received('textDocument/didChange', 2)).contentChanges).toEqual([
      {
        range: { start: point(0, 0), end: point(1, 1) },
        text: 'new buffer',
      },
    ])
    await expect(client.definition(revision(8), point(0, 10))).resolves.toEqual([])
    expect(await p.received('textDocument/definition')).toEqual({
      textDocument: { uri: file },
      position: point(0, 10),
    })

    const firstClose = client.close()
    expect(client.close()).toBe(firstClose)
    await firstClose
    await p.received('exit')
    expect(await client.closed).toEqual({ kind: 'closed' })
    expect(p.trace.map(({ method }) => method)).toEqual([
      'initialize',
      'initialized',
      'textDocument/didOpen',
      'textDocument/didChange',
      'textDocument/didChange',
      'textDocument/definition',
      'textDocument/didClose',
      'shutdown',
      'exit',
    ])
    expect(await p.received('textDocument/didClose')).toEqual({ textDocument: { uri: file } })
  })

  it('converts sequential UTF-16 ranges into a full snapshot and rejects stale or invalid edits atomically', async () => {
    const p = peer({ capabilities: { textDocumentSync: 1 } })
    const client = await p.start()
    await client.openDocument(document(1, 'a🙂\r\nbc\rd\n'))
    await expect(client.openDocument(document(2))).rejects.toMatchObject({ code: 'LSP_DOCUMENT_STATE' })
    await expect(
      client.changeDocument(revision(2), [
        { range: span(1, 0, 1), text: 'wrong' },
        { range: span(2, 0, 9), text: '' },
      ]),
    ).rejects.toThrow(RangeError)
    await client.changeDocument(revision(2), [
      { range: { start: point(0, 1), end: point(1, 1) }, rangeLength: 5, text: '界' },
      { range: span(0, 2, 3), text: 'C' },
    ])
    expect(await p.received('textDocument/didChange')).toEqual({
      textDocument: revision(2),
      contentChanges: [{ text: 'a界C\rd\n' }],
    })
    await expect(client.changeDocument(revision(2), [{ text: 'late' }])).rejects.toMatchObject({
      code: 'LSP_DOCUMENT_VERSION',
    })
    await expect(client.definition(revision(2), point(0, 0))).rejects.toMatchObject({
      code: 'LSP_UNSUPPORTED',
    })
    await expect(client.closeDocument(revision(1))).rejects.toMatchObject({ code: 'LSP_DOCUMENT_VERSION' })
    await client.closeDocument(revision(2))
    await expect(client.openDocument(document(2))).rejects.toMatchObject({ code: 'LSP_DOCUMENT_VERSION' })
    await client.openDocument(document(3))
    await client.close()
    await p.received('exit')
    expect(p.trace.filter(({ method }) => method === 'textDocument/didChange')).toHaveLength(1)
  })

  it('checks local scope and actual host authorization for buffers and definition locations', async () => {
    const target = root + '/lib/type.lang'
    const denied = root + '/linked/elsewhere.lang'
    const outside = root + '-other/private.lang'
    const selection = span(2, 3, 7)
    const invalid = [
      outside,
      root,
      'https://example.invalid/a',
      'file://remote/share/a',
      root + '/%2e%2e/other',
      root + '/a%2Fb',
      root + '/a%5Cb',
      root + '/a?key',
      root + '/a#part',
      root + '/%00',
    ]
    if (process.platform === 'win32') invalid.push(root + '/NUL.txt', root + '/a:stream')
    let revoked = false
    const p = peer({
      authorize: (uri) => uri !== denied && !(revoked && uri === file),
      definition: () => [
        { targetUri: target, targetRange: span(2, 0, 10), targetSelectionRange: selection },
        ...[outside, denied, 'untitled:private'].map((uri) => ({ uri, range: selection })),
      ],
    })
    const client = await p.start()
    for (const uri of invalid)
      await expect(client.openDocument(document(1, 'buffer', uri))).rejects.toMatchObject({
        code: 'LSP_SCOPE_DENIED',
      })
    expect(p.checks).toEqual([])
    await expect(client.openDocument(document(1, 'buffer', denied))).rejects.toMatchObject({
      code: 'LSP_SCOPE_DENIED',
    })
    await client.openDocument(document(8, '🙂x'))
    await expect(client.definition(revision(8), point(0, 4))).rejects.toThrow(RangeError)
    expect(await client.definition(revision(8), point(0, 2))).toEqual([{ uri: target, range: selection }])
    expect(p.checks).toEqual([denied, file, file, target, denied, file])
    revoked = true
    await expect(client.changeDocument(revision(9), [{ text: 'withheld' }])).rejects.toMatchObject({
      code: 'LSP_SCOPE_DENIED',
    })
    await expect(client.definition(revision(8), point(0, 0))).rejects.toMatchObject({
      code: 'LSP_SCOPE_DENIED',
    })
    await client.closeDocument(revision(8))
    await client.close()
  })

  it('publishes only current authorized diagnostics and clears them across edits and close', async () => {
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    let holdNext = false
    const p = peer({
      authorize: () => {
        if (!holdNext) return true
        holdNext = false
        entered.resolve()
        return release.promise
      },
    })
    const client = await p.start()
    const updates = []
    client.onDiagnostics((update) => updates.push(update))
    function nextUpdate() {
      return new Promise((resolve) => {
        const subscription = client.onDiagnostics((update) => {
          subscription.dispose()
          resolve(update)
        })
      })
    }
    const message = (text) => ({
      range: span(0, 2, 90),
      message: text,
      severity: 2,
      code: 0,
      relatedInformation: [
        { location: { uri: 'file://remote/share/private', range: span(0, 0, 0) }, message: 'withheld' },
      ],
      codeDescription: { href: 'https://example.invalid/' },
      data: { private: true },
    })
    await client.openDocument(document(4, '🙂x\n'))
    for (const params of [
      revision(3),
      revision(5),
      { uri: file },
      revision(4, root + '-else/other'),
      revision(4, root + '/unopened'),
    ]) {
      await p.publish({ ...params, diagnostics: [message('discard')] })
    }
    holdNext = true
    await p.publish({ ...revision(4), diagnostics: [message('superseded')] })
    await entered.promise
    const fresh = nextUpdate()
    await p.publish({ ...revision(4), diagnostics: [message('fresh')] })
    expect(await fresh).toEqual({
      ...revision(4),
      diagnostics: [{ range: span(0, 2, 3), message: 'fresh', severity: 2, code: 0 }],
    })
    release.resolve(true)
    await client.changeDocument(revision(6), [{ text: 'new' }])
    expect(updates.at(-1)).toEqual({ ...revision(6), diagnostics: [] })
    await p.publish({ ...revision(4), diagnostics: [message('old after change')] })
    const cleared = nextUpdate()
    await p.publish({ ...revision(6), diagnostics: [] })
    expect(await cleared).toEqual({ ...revision(6), diagnostics: [] })
    await client.closeDocument(revision(6))
    await client.openDocument(document(7))
    await p.publish({ ...revision(6), diagnostics: [message('old incarnation')] })
    const reopened = nextUpdate()
    await p.publish({ ...revision(7), diagnostics: [message('reopened')] })
    await reopened
    await client.close()
    expect(updates.map(({ diagnostics }) => diagnostics.map(({ message }) => message))).toEqual([
      ['fresh'],
      [],
      [],
      ['reopened'],
      [],
    ])
  })

  it('cancels in-flight lookups on abort and on superseding edits, leaving the new buffer usable', async () => {
    const cancellations = []
    const replies = []
    const p = peer({
      definition: (_params, token) => {
        if (replies.length === 2) return null
        const reply = Promise.withResolvers()
        const cancellation = Promise.withResolvers()
        token.onCancellationRequested(cancellation.resolve)
        replies.push(reply)
        cancellations.push(cancellation.promise)
        return reply.promise
      },
    })
    const client = await p.start()
    await client.openDocument(document(1))

    const controller = new AbortController()
    const reason = Error('Editor selection changed')
    const first = expect(client.definition(revision(1), point(0, 0), controller.signal)).rejects.toBe(reason)
    await p.received('textDocument/definition')
    controller.abort(reason)
    await first
    await cancellations[0]
    replies[0].resolve(null)

    const old = expect(client.definition(revision(1), point(0, 0))).rejects.toMatchObject({
      code: 'LSP_DOCUMENT_VERSION',
    })
    await p.received('textDocument/definition', 2)
    await client.changeDocument(revision(2), [{ text: 'edited' }])
    await old
    await cancellations[1]
    replies[1].resolve([{ uri: file, range: span(0, 0, 1) }])
    await expect(client.definition(revision(2), point(0, 1))).resolves.toEqual([])
    await client.close()
  })

  it('refuses incompatible handshakes before initialized and releases an aborted startup', async () => {
    for (const capabilities of [
      { positionEncoding: 'utf-8', textDocumentSync: 2 },
      { textDocumentSync: { change: 1 } },
    ]) {
      const p = peer({ capabilities })
      await expect(p.start()).rejects.toMatchObject({ code: 'LSP_UNSUPPORTED' })
      expect(p.trace.map(({ method }) => method)).toEqual(['initialize'])
    }
    const waiting = Promise.withResolvers()
    const p = peer({ initialize: () => waiting.promise })
    const reason = Error('Workspace closed during startup')
    const start = expect(p.start()).rejects.toBe(reason)
    await p.received('initialize')
    p.lifetime.abort(reason)
    await start

    const silent = peer({ initialize: () => new Promise(() => {}) })
    await expect(silent.start({ lifecycleTimeoutMs: 40 })).rejects.toMatchObject({ name: 'TimeoutError' })
  })

  it('cancels a queued edit without sending it and retires an instance after an uncertain write', async () => {
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const p = peer({
      authorize: () => {
        entered.resolve()
        return gate.promise
      },
    })
    const service = await p.start()
    const opening = service.openDocument(document(1))
    await entered.promise
    const controller = new AbortController()
    const skipped = expect(
      service.changeDocument(revision(2), [{ text: 'cancelled' }], controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await skipped
    gate.resolve(true)
    await opening

    const failure = Error('Transport lost the write confirmation')
    const send = p.client.sendNotification.bind(p.client)
    p.client.sendNotification = async (type, params) => {
      await send(type, params)
      if (type.method === 'textDocument/didChange') throw failure
    }
    await expect(service.changeDocument(revision(2), [{ text: 'replacement' }])).rejects.toBe(failure)
    expect(await service.closed).toEqual({ kind: 'failed', cause: failure })
    expect((await p.received('textDocument/didChange')).contentChanges[0].text).toBe('replacement')
    await expect(service.openDocument(document(3))).rejects.toMatchObject({ code: 'LSP_CLOSED' })
  })

  it('settles pending requests on transport exit and bounds graceful shutdown', async () => {
    const p = peer({ definition: () => new Promise(() => {}) })
    const client = await p.start()
    await client.openDocument(document(1))
    const pending = expect(client.definition(revision(1), point(0, 0))).rejects.toMatchObject({
      code: 'LSP_CLOSED',
    })
    await p.received('textDocument/definition')
    p.disconnect()
    await pending
    expect(await client.closed).toMatchObject({ kind: 'transport-exit' })
    await expect(client.openDocument(document(2))).rejects.toMatchObject({ code: 'LSP_CLOSED' })

    const stalled = peer({ shutdown: () => new Promise(() => {}) })
    const second = await stalled.start()
    const controller = new AbortController()
    const reason = Error('Host cancelled shutdown')
    const closing = expect(second.close(controller.signal)).rejects.toBe(reason)
    await stalled.received('shutdown')
    controller.abort(reason)
    await closing
    expect(await second.closed).toEqual({ kind: 'failed', cause: reason })
  })
})
