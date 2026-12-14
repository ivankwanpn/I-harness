import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const [trace, delay, initializationDelay] = process.argv.slice(2)
const waitMs = Number(delay)
const initializeMs = Number(initializationDelay ?? 0)
assert.ok(trace && Number.isSafeInteger(waitMs) && waitMs > 0)
assert.ok(Number.isSafeInteger(initializeMs) && initializeMs >= 0)
const pending = new Map()
const known = new Map()
const note = (value) =>
  appendFileSync(trace, JSON.stringify({ pid: process.pid, at: Date.now(), ...value }) + '\n')
function send(frame) {
  const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...frame }))
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${bytes.length}\r\n\r\n`), bytes]))
}
function respond(id, name, event) {
  const uri = pathToFileURL(path.join(process.cwd(), `${name}.ts`)).href
  const result = [{ uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } }]
  pending.delete(id)
  note({ direction: 'send', event, id, result })
  send({ id, result })
}
function handle(frame) {
  const { method, id, params } = frame
  note({ direction: 'receive', method, id, params })
  if (method === 'initialize') {
    setTimeout(() => {
      note({ direction: 'send', event: 'initialize-response', id })
      send({ id, result: { capabilities: { definitionProvider: true, textDocumentSync: 1 } } })
    }, initializeMs)
  } else if (method === 'textDocument/definition') {
    const position = params.position.character
    known.set(id, position)
    if (position === 3) return respond(id, 'normal', 'normal-response')
    if (position === 4) {
      return void setTimeout(() => respond(id, 'delayed', 'delayed-response'), waitMs)
    }
    assert.ok([0, 1, 2].includes(position))
    pending.set(id, position)
  } else if (method === '$/cancelRequest') {
    const requested = params.id
    const position = known.get(requested)
    if (!pending.has(requested) || (position !== 0 && position !== 2)) return
    // The timed-out request gets a usable-looking but deliberately different location.
    respond(requested, 'late', 'late-response')
    for (const [otherId, otherPosition] of [...pending]) {
      if (otherPosition === 1) respond(otherId, 'overlap', 'unrelated-response')
    }
  } else if (method === 'shutdown') {
    send({ id, result: null })
  } else if (method === 'exit') {
    process.exit(0)
  }
}

let buffered = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  buffered = Buffer.concat([buffered, chunk])
  for (;;) {
    const end = buffered.indexOf('\r\n\r\n')
    if (end < 0) return
    const length = Number(/(?:^|\r\n)Content-Length: (\d+)/i.exec(buffered.subarray(0, end).toString())?.[1])
    assert.ok(Number.isSafeInteger(length) && length >= 0)
    if (buffered.length < end + 4 + length) return
    const frame = JSON.parse(buffered.subarray(end + 4, end + 4 + length).toString())
    buffered = buffered.subarray(end + 4 + length)
    handle(frame)
  }
})
