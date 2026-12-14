import { EventEmitter } from 'node:events'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { onTestFinished } from 'vitest'
import { createProtocolConnection } from 'vscode-languageserver-protocol/node'
import { startLanguageService } from '../src/index.ts'

export const root = pathToFileURL(path.resolve('synthetic workspace')).href
export const file = root + '/draft.lang'
export const point = (line, character) => ({ line, character })
export const span = (line, start, end) => ({ start: point(line, start), end: point(line, end) })
export const document = (version, text = 'one', uri = file) => ({ uri, version, languageId: 'fixture', text })
export const revision = (version, uri = file) => ({ uri, version })

/** Two actual LSP connections over process-local streams. Only synthetic editor buffers exist. */
export function peer(options = {}) {
  const toClient = new PassThrough()
  const toServer = new PassThrough()
  const client = createProtocolConnection(toClient, toServer)
  const server = createProtocolConnection(toServer, toClient)
  const lifetime = new AbortController()
  const events = new EventEmitter()
  const trace = []
  const checks = []

  function record(method, params) {
    trace.push({ method, params })
    events.emit(method)
  }
  function received(method, count = 1) {
    return new Promise((resolve) => {
      const inspect = () => {
        const item = trace.filter((entry) => entry.method === method)[count - 1]
        if (!item) return
        events.off(method, inspect)
        resolve(item.params)
      }
      events.on(method, inspect)
      inspect()
    })
  }
  for (const method of [
    'initialized',
    'textDocument/didOpen',
    'textDocument/didChange',
    'textDocument/didClose',
    'exit',
  ]) {
    server.onNotification(method, (params) => record(method, params))
  }
  server.onRequest('initialize', (params) => {
    record('initialize', params)
    return options.initialize
      ? options.initialize(params)
      : {
          capabilities: options.capabilities ?? { textDocumentSync: 2, definitionProvider: true },
        }
  })
  server.onRequest('shutdown', () => {
    record('shutdown')
    return options.shutdown ? options.shutdown() : null
  })
  server.onRequest('textDocument/definition', (params, token) => {
    record('textDocument/definition', params)
    return options.definition ? options.definition(params, token) : null
  })
  server.onRequest('textDocument/references', (params, token) => {
    record('textDocument/references', params)
    return options.references ? options.references(params, token) : null
  })
  server.listen()
  function disconnect() {
    toClient.destroy()
    toServer.destroy()
  }
  onTestFinished(() => {
    lifetime.abort()
    server.dispose()
    client.dispose()
    disconnect()
  })
  return {
    trace,
    checks,
    received,
    client,
    server,
    lifetime,
    disconnect,
    start: (extra = {}) =>
      startLanguageService({
        transport: client,
        signal: lifetime.signal,
        workspace: {
          rootUri: root,
          authorizeDocument(uri, signal) {
            checks.push(uri)
            return options.authorize ? options.authorize(uri, signal) : true
          },
        },
        ...extra,
      }),
    publish: (params) => server.sendNotification('textDocument/publishDiagnostics', params),
  }
}
