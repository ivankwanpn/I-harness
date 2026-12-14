import { appendFile } from 'node:fs/promises'
const [, , kind, logFile] = process.argv
let data = Buffer.alloc(0),
  root,
  reverse = false
function send(value) {
  const body = Buffer.from(JSON.stringify(value))
  if (kind === 'lsp') process.stdout.write('Content-Length: ' + body.length + '\r\n\r\n')
  process.stdout.write(body)
  if (kind !== 'lsp') process.stdout.write('\n')
}
async function handle(frame) {
  const result = (value) => send({ jsonrpc: '2.0', id: frame.id, result: value })
  if (kind === 'await-startup') {
    await appendFile(logFile, String(process.pid))
    return
  }
  if (kind === 'lsp') {
    if (frame.method === 'initialize') {
      root = frame.params.rootUri ?? frame.params.workspaceFolders[0].uri
      return result({
        capabilities: {
          textDocumentSync: { openClose: true, change: 1 },
          definitionProvider: true,
          callHierarchyProvider: true,
          positionEncoding: 'utf-16',
        },
      })
    }
    if (frame.method === 'textDocument/didOpen' || frame.method === 'textDocument/didChange') {
      const doc = frame.params.textDocument
      return send({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: {
          uri: doc.uri,
          version: doc.version,
          diagnostics: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              severity: 3,
              message: 'Review period boundary.',
            },
          ],
        },
      })
    }
    if (frame.method === 'textDocument/definition')
      return result({
        uri: new URL('tax.ts', root.replace(/\/?$/, '/')).href,
        range: { start: { line: 1, character: 13 }, end: { line: 1, character: 16 } },
      })
    const place = (line, start, width = 3) => ({
      start: { line, character: start },
      end: { line, character: start + width },
    })
    const symbol = (name, file, at) => ({
      name,
      uri: new URL(file, root.replace(/\/?$/, '/')).href,
      kind: 12,
      range: at,
      selectionRange: at,
      data: { private: 'server-only' },
    })
    const net = symbol('net', 'tax.ts', place(1, 16))
    const pay = symbol('pay', 'bill.ts', place(0, 16))
    if (frame.method === 'textDocument/prepareCallHierarchy') {
      if (frame.params.position.line === 0 && frame.params.position.character === 1) {
        const other = { ...net, data: { private: 'overload-two' } }
        reverse = !reverse
        return result(reverse ? [net, other] : [other, net])
      }
      if (frame.params.position.line === 0 && frame.params.position.character === 0) return result([net, pay])
      return result(frame.params.textDocument.uri.endsWith('bill.ts') ? [pay] : [net])
    }
    if (frame.method === 'callHierarchy/incomingCalls' || frame.method === 'callHierarchy/outgoingCalls') {
      if (frame.params.item.data?.private !== 'server-only') return result(null)
      const site = place(0, 34)
      return result(
        frame.method === 'callHierarchy/incomingCalls'
          ? [{ from: pay, fromRanges: [site] }]
          : [{ to: net, fromRanges: [site] }],
      )
    }
    if (frame.method === 'shutdown') return result(null)
    if (frame.method === 'exit') process.exit(0)
    return
  }
  const cache = { resultType: 'complete', cacheScope: 'private', ttlMs: 0 }
  if (frame.method === 'server/discover')
    return result({ ...cache, supportedVersions: ['2026-07-28'], capabilities: { tools: {}, resources: {} } })
  if (frame.method === 'resources/list')
    return result({
      ...cache,
      resources: [
        {
          uri: 'ledger://april/current?key=private-location',
          name: 'April ledger',
          mimeType: 'text/plain',
          _meta: { private: 'ignored' },
        },
      ],
    })
  if (frame.method === 'resources/read')
    return result({
      ...cache,
      contents: [{ uri: frame.params.uri, text: '結餘 💸', _meta: { private: 'ignored' } }],
    })
  if (frame.method === 'tools/list')
    return result({
      ...cache,
      tools: ['period', 'lost'].map((name) => ({
        name,
        description: 'Inspect a synthetic ledger.',
        inputSchema: { type: 'object' },
      })),
    })
  if (frame.method === 'tools/call') {
    await appendFile(logFile, frame.params.name + '\n')
    if (frame.params.name === 'lost') process.exit(19)
    return result({
      resultType: 'complete',
      isError: false,
      content: [{ type: 'text', text: 'April' }],
      structuredContent: { period: 4 },
      _meta: { operatorOnly: 'private transport field' },
    })
  }
}
process.stdin.on('data', (chunk) => {
  data = Buffer.concat([data, chunk])
  while (true) {
    let message
    if (kind === 'lsp') {
      const at = data.indexOf('\r\n\r\n')
      if (at < 0) break
      const size = Number(/content-length:\s*(\d+)/i.exec(data.subarray(0, at).toString())[1])
      if (data.length < at + 4 + size) break
      message = data.subarray(at + 4, at + 4 + size).toString()
      data = data.subarray(at + 4 + size)
    } else {
      const at = data.indexOf(10)
      if (at < 0) break
      message = data.subarray(0, at).toString()
      data = data.subarray(at + 1)
    }
    if (message.trim()) void handle(JSON.parse(message))
  }
})
