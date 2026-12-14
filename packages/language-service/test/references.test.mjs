import { describe, expect, it } from 'vitest'
import { document, file, peer, point, revision, root, span } from './peer.mjs'

const method = 'textDocument/references'
const options = { includeDeclaration: false }
const target = root + '/lib/target.lang'
const location = { uri: target, range: span(7, 2, 5) }

describe('references', () => {
  it.each([{}, { referencesProvider: false }])(
    'keeps the legacy capability shape with %j',
    async (provider) => {
      const p = peer({ capabilities: { textDocumentSync: 2, definitionProvider: true, ...provider } })
      const client = await p.start()
      expect(client.capabilities).toEqual({
        positionEncoding: 'utf-16',
        synchronization: 'incremental',
        definition: true,
      })
      expect((await p.received('initialize')).capabilities.textDocument.references).toEqual({
        dynamicRegistration: false,
      })
      await expect(
        p.server.sendRequest('client/registerCapability', {
          registrations: [{ id: 'fixture', method }],
        }),
      ).rejects.toMatchObject({ code: -32601 })
      await expect(client.references(revision(1), point(0, 0), options)).rejects.toMatchObject({
        code: 'LSP_UNSUPPORTED',
      })
      expect(p.trace.some((entry) => entry.method === method)).toBe(false)
      await client.close()
    },
  )

  it.each([true, {}, { workDoneProgress: true }])(
    'negotiates static support from %j',
    async (referencesProvider) => {
      const p = peer({ capabilities: { textDocumentSync: 2, referencesProvider } })
      const client = await p.start()
      expect(client.capabilities).toEqual({
        positionEncoding: 'utf-16',
        synchronization: 'incremental',
        definition: false,
        references: true,
      })
      await client.openDocument(document(1))
      await expect(client.references(revision(1), point(0, 0), options)).resolves.toEqual([])
      await client.close()
    },
  )

  it.each([[null], ['true'], [1], [[]]])('rejects malformed provider %j', async (referencesProvider) => {
    const p = peer({ capabilities: { textDocumentSync: 2, referencesProvider } })
    await expect(p.start()).rejects.toMatchObject({ code: 'LSP_INVALID_RESPONSE' })
    expect(p.trace.map((entry) => entry.method)).toEqual(['initialize'])
  })

  it('orders preceding writes and sends canonical URI, UTF-16 position, and the submitted context', async () => {
    const p = peer({ capabilities: { textDocumentSync: 2, referencesProvider: true } })
    const client = await p.start()
    const opening = client.openDocument(document(1, 'a'))
    const changing = client.changeDocument(revision(2), [{ text: '🙂word\r\n次' }])
    const withDeclaration = { includeDeclaration: true }
    const lookup = client.references(revision(2, root + '/%64raft.lang'), point(0, 6), withDeclaration)
    withDeclaration.includeDeclaration = false
    await Promise.all([opening, changing, lookup])
    expect(await p.received(method)).toEqual({
      textDocument: { uri: file },
      position: point(0, 6),
      context: { includeDeclaration: true },
    })
    await client.references(revision(2), point(1, 1), options)
    expect(await p.received(method, 2)).toEqual({
      textDocument: { uri: file },
      position: point(1, 1),
      context: { includeDeclaration: false },
    })
    await expect(client.references(revision(2), point(0, 7), options)).rejects.toThrow(RangeError)
    await expect(client.references(revision(2), point(0, 0), {})).rejects.toThrow(TypeError)
    await expect(client.references(revision(1), point(0, 0), options)).rejects.toMatchObject({
      code: 'LSP_DOCUMENT_VERSION',
    })
    await expect(
      client.references(revision(2, root + '-other/hidden'), point(0, 0), options),
    ).rejects.toMatchObject({
      code: 'LSP_SCOPE_DENIED',
    })
    await client.closeDocument(revision(2))
    await expect(client.references(revision(2), point(0, 0), options)).rejects.toMatchObject({
      code: 'LSP_DOCUMENT_STATE',
    })
    await p.received('textDocument/didClose')
    expect(p.trace.map((entry) => entry.method).slice(2)).toEqual([
      'textDocument/didOpen',
      'textDocument/didChange',
      method,
      method,
      'textDocument/didClose',
    ])
    await client.close()
  })

  it('returns authorized locations from multiple files once per canonical URI and range in server order', async () => {
    const denied = root + '/linked/hidden.lang'
    const outside = root + '-other/private.lang'
    const here = { uri: file, range: location.range }
    const later = { uri: target, range: span(7, 2, 9) }
    const p = peer({
      capabilities: { textDocumentSync: 2, referencesProvider: true },
      authorize: (uri) => uri !== denied,
      references: () => [
        location,
        { ...location, uri: root + '/lib/%74arget.lang' },
        { ...location, uri: outside },
        { ...location, uri: 'https://example.invalid/private' },
        { ...location, uri: denied },
        here,
        later,
        location,
      ],
    })
    const client = await p.start()
    await client.openDocument(document(1))
    const result = await client.references(revision(1), point(0, 0), options)
    expect(result).toEqual([location, here, later])
    expect(Object.isFrozen(result)).toBe(true)
    expect(p.checks).toContain(denied)
    expect(p.checks).not.toContain(outside)
    expect(p.checks.at(-1)).toBe(file)
    await client.close()
  })

  it('accepts null and empty results and rejects malformed responses before checking any targets', async () => {
    const link = { targetUri: target, targetRange: location.range, targetSelectionRange: location.range }
    let response
    const p = peer({
      capabilities: { textDocumentSync: 2, definitionProvider: true, referencesProvider: true },
      definition: () => [link],
      references: () => response,
    })
    const client = await p.start()
    await client.openDocument(document(1))
    for (const empty of [null, []]) {
      response = empty
      await expect(client.references(revision(1), point(0, 0), options)).resolves.toEqual([])
    }
    for (const malformed of [
      location,
      0,
      {},
      [null],
      [link],
      [{ ...link, ...location }],
      [location, { uri: target }],
      [{ ...location, uri: 7 }],
      [{ ...location, range: span(7, 5, 2) }],
      [{ ...location, range: span(7, 2.5, 5) }],
      [{ ...location, range: span(7, 2, 2_147_483_648) }],
    ]) {
      response = malformed
      await expect(client.references(revision(1), point(0, 0), options)).rejects.toMatchObject({
        code: 'LSP_INVALID_RESPONSE',
        message: 'Invalid LSP references result.',
      })
    }
    expect(p.checks.every((uri) => uri === file)).toBe(true)
    await expect(client.definition(revision(1), point(0, 0))).resolves.toEqual([location])
    await client.close()
  })

  it.each(['caller abort', 'superseding edit', 'service close'])(
    'cancels a pending RPC on %s',
    async (action) => {
      const reply = Promise.withResolvers()
      const cancelled = Promise.withResolvers()
      const p = peer({
        capabilities: { textDocumentSync: 2, referencesProvider: true },
        references: (_params, token) => {
          token.onCancellationRequested(cancelled.resolve)
          return reply.promise
        },
      })
      const client = await p.start()
      await client.openDocument(document(1))
      const controller = new AbortController()
      const lookup = client.references(revision(1), point(0, 0), options, controller.signal)
      const reason = new Error('Selection changed')
      const rejected =
        action === 'caller abort'
          ? expect(lookup).rejects.toBe(reason)
          : expect(lookup).rejects.toMatchObject({
              code: action === 'superseding edit' ? 'LSP_DOCUMENT_VERSION' : 'LSP_CLOSED',
            })
      await p.received(method)
      if (action === 'caller abort') controller.abort(reason)
      if (action === 'superseding edit') await client.changeDocument(revision(2), [{ text: 'edited' }])
      const closing = action === 'service close' ? client.close() : undefined
      await rejected
      await cancelled.promise
      reply.resolve([location])
      await (closing ?? client.close())
    },
  )

  it.each(['revoked', 'changed', 'closed'])(
    'withholds results when the source is %s during a target check',
    async (action) => {
      const entered = Promise.withResolvers()
      const gate = Promise.withResolvers()
      let sourceAllowed = true
      const p = peer({
        capabilities: { textDocumentSync: 2, referencesProvider: true },
        authorize: (uri, signal) => {
          if (uri === file) return sourceAllowed
          entered.resolve(signal)
          return gate.promise
        },
        references: () => [location],
      })
      const client = await p.start()
      await client.openDocument(document(1))
      const rejected = expect(client.references(revision(1), point(0, 0), options)).rejects.toMatchObject({
        code: action === 'revoked' ? 'LSP_SCOPE_DENIED' : 'LSP_DOCUMENT_VERSION',
      })
      const checking = await entered.promise
      if (action === 'revoked') {
        sourceAllowed = false
        gate.resolve(true)
      } else {
        if (action === 'changed') await client.changeDocument(revision(2), [{ text: 'edited' }])
        else await client.closeDocument(revision(1))
        expect(checking.aborted).toBe(true)
      }
      await rejected
      gate.resolve(true)
      if (action === 'revoked') {
        await expect(client.references(revision(1), point(0, 0), options)).rejects.toMatchObject({
          code: 'LSP_SCOPE_DENIED',
        })
        expect(p.trace.filter((entry) => entry.method === method)).toHaveLength(1)
      }
      await client.close()
    },
  )
})
