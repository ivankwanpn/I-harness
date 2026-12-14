// Benign synthetic peer. The harness releases an outstanding read via stdin protocol or a temporary file.
import fs from 'node:fs/promises'
import { watch } from 'node:fs'
import path from 'node:path'
const [dir] = process.argv.slice(2)
let root,
  doc,
  buf = Buffer.alloc(0),
  waiting = false
const send = (v) => {
  const b = Buffer.from(JSON.stringify(v))
  process.stdout.write('Content-Length: ' + b.length + '\r\n\r\n')
  process.stdout.write(b)
}
async function handle(m) {
  const reply = (result) => send({ jsonrpc: '2.0', id: m.id, result })
  if (m.method === 'initialize') {
    root = m.params.rootUri + '/'
    return reply({ capabilities: { textDocumentSync: 1, referencesProvider: true } })
  }
  if (m.method === 'textDocument/didOpen') {
    doc = m.params.textDocument
    return
  }
  if (m.method === 'textDocument/references') {
    if (!waiting) {
      waiting = true
      const release = Promise.withResolvers(),
        watcher = watch(dir, (_, name) => {
          if (name === 'release') release.resolve()
        })
      try {
        await fs.writeFile(path.join(dir, 'ready'), String(process.pid))
        await release.promise
      } finally {
        watcher.close()
      }
    }
    const name = new URL('book.ts', root).href
    return reply([
      { uri: name, range: { start: { line: 0, character: 13 }, end: { line: 0, character: 18 } } },
    ])
  }
  if (m.method === 'shutdown') return reply(null)
  if (m.method === 'exit') process.exit(0)
}
process.stdin.on('data', (c) => {
  buf = Buffer.concat([buf, c])
  for (;;) {
    const n = buf.indexOf('\r\n\r\n')
    if (n < 0) return
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, n).toString())[1])
    if (buf.length < n + 4 + len) return
    const m = JSON.parse(buf.subarray(n + 4, n + 4 + len).toString())
    buf = buf.subarray(n + 4 + len)
    void handle(m)
  }
})
