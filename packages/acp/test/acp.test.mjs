import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough, Readable, Writable } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startAcpStdio } from '@ih-neo/acp'

const workspace = import.meta.dirname
const other = resolve(workspace, '../src')
const init = { protocolVersion: 1, clientCapabilities: {} }
const newSession = { cwd: workspace, mcpServers: [] }
const text = text => ({ type: 'text', text })
const prompt = (sessionId, ...prompt) => ({ sessionId, prompt })
const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params })
const result = (id, result) => ({ jsonrpc: '2.0', id, result })
const error = (id, code, data) => ({
  jsonrpc: '2.0', id, error: { code, message: expect.any(String), ...(data && { data }) },
})
const update = (sessionId, chunk) => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: text(chunk) } },
})

function client(input, output) {
  const lines = createInterface({ input: output, crlfDelay: Infinity })
  const messages = lines[Symbol.asyncIterator]()
  onTestFinished(() => lines.close())
  const send = (...args) => input.write(JSON.stringify(rpc(...args)) + '\n')
  async function read() {
    const frame = await messages.next()
    expect(frame.done).toBe(false)
    return JSON.parse(frame.value)
  }
  async function request(...args) {
    send(...args)
    return read()
  }
  async function open(id = 1, params = newSession) {
    const response = await request(id, 'session/new', params)
    expect(response).toEqual(result(id, { sessionId: expect.any(String) }))
    return response.result.sessionId
  }
  return { send, request, open, read }
}

function connect(openSession, options = {}) {
  const input = new PassThrough()
  const output = new PassThrough()
  const peer = client(input, output)
  const connection = startAcpStdio({ workspace, input, output, openSession, ...options })
  onTestFinished(async () => {
    await connection.dispose()
    input.destroy()
    output.destroy()
  })
  return { ...peer, input, output, connection }
}

it('talks newline JSON-RPC to a Node subprocess over the actual process pipes', async () => {
  const agent = spawn(process.execPath, ['stdio-agent.mjs'], {
    cwd: workspace, windowsHide: true, stdio: 'pipe', env: { NO_COLOR: '1' },
  })
  const closed = once(agent, 'close')
  onTestFinished(() => { if (agent.exitCode === null) agent.kill() })
  const { send, request, open, read } = client(agent.stdin, agent.stdout)
  expect(await request(0, 'initialize', {
    protocolVersion: 2,
    clientInfo: { name: 'test-editor', version: '1.0' },
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
  })).toEqual(result(0, {
    protocolVersion: 1,
    agentInfo: { name: 'ih-neo-acp', version: expect.any(String) },
    agentCapabilities: {
      loadSession: false,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: { http: false, sse: false },
      sessionCapabilities: {},
    },
    authMethods: [],
  }))
  const id = await open()
  send('a', 'session/prompt', prompt(id, text('wait')))
  expect(await read()).toEqual(update(id, 'turn 1\n'))
  send(undefined, 'session/cancel', { sessionId: id })
  expect(await read()).toEqual(result('a', { stopReason: 'cancelled' }))

  send('b', 'session/prompt', prompt(id, text('hello '), text('世界\n!')))
  expect(await read()).toEqual(update(id, 'turn 2\n'))
  expect(await read()).toEqual(update(id, 'hello 世界\n!'))
  expect(await read()).toEqual(result('b', { stopReason: 'end_turn' }))
  agent.stdin.end()
  expect(await closed).toEqual([0, null])
})

it('recovers between frames, accepts split UTF-8 and keeps resource links inert', async () => {
  const driver = { prompt: vi.fn(() => 'max_tokens'), dispose() {} }
  const { input, read, open, request } = connect(() => driver)
  input.write(Buffer.from([0xff, 10]))
  input.write('{\nnull\n[]\n{"jsonrpc":"2.0","method":true}\n')
  for (const code of [-32700, -32700, -32600, -32600, -32600]) {
    expect(await read()).toEqual(error(null, code))
  }
  input.write(Buffer.alloc(1024 * 1024 + 1, 32))
  input.write('{"jsonrpc":"2.0","id":5,"method":"initialize"}\n')
  expect(await read()).toEqual(error(null, -32700))
  expect(await request(1, 'session/new', newSession)).toEqual(error(1, -32600))
  expect(await request(2, 'initialize', { protocolVersion: '1' })).toEqual(error(2, -32602))
  expect(await request(3, 'initialize', { protocolVersion: 1 })).toMatchObject({ result: { protocolVersion: 1 } })
  expect(await request(4, 'initialize', init)).toEqual(error(4, -32600))
  const id = await open(5)
  const link = { type: 'resource_link', name: 'a\nb', uri: 'file:///outside.txt', _meta: { ignore: 123 } }
  const raw = Buffer.from(JSON.stringify(rpc('p', 'session/prompt', prompt(id, text('前'), link, text('後')))) + '\r\n')
  const split = raw.indexOf('前') + 1
  input.write(raw.subarray(0, split))
  input.write(raw.subarray(split))
  expect(await read()).toEqual(result('p', { stopReason: 'max_tokens' }))
  expect(driver.prompt.mock.calls[0][0].text).toBe('前\n{"type":"resource_link","name":"a\\nb","uri":"file:///outside.txt"}\n後')
})

it('rejects unauthorized roots, MCP servers, system instructions and non-text input before calling the host', async () => {
  const driver = { prompt: vi.fn(), dispose() {} }
  const factory = vi.fn(() => driver)
  const { request, send, open } = connect(factory)
  await request(0, 'initialize', init)
  for (const params of [
    {}, { cwd: workspace }, { ...newSession, cwd: '.' }, { ...newSession, cwd: other },
    { ...newSession, cwd: workspace + '/../test' },
    { ...newSession, additionalDirectories: [other] },
    { ...newSession, mcpServers: [{ name: 'fake', command: 'fake', args: [], env: [] }] },
    { ...newSession, mcpServers: [{ type: 'http', url: 'https://example.invalid', name: 'fake', headers: [] }] },
    { ...newSession, systemPrompt: { mode: 'override', content: [text('override')] } },
  ]) {
    expect(await request(1, 'session/new', params)).toEqual(error(1, -32602))
  }
  send(undefined, 'session/new', newSession)
  expect(factory).not.toHaveBeenCalled()
  const id = await open()
  for (const blocks of [
    [], [text(' \n')], [text(5)], [null], [{ type: 'resource_link', name: 'missing uri' }],
    [text('first'), { type: 'image', data: 'AA==', mimeType: 'image/png' }],
    [{ type: 'audio', data: 'AA==', mimeType: 'audio/wav' }],
    [{ type: 'resource', resource: { uri: 'file:///a', text: 'embedded' } }],
  ]) {
    expect(await request(2, 'session/prompt', prompt(id, ...blocks))).toEqual(error(2, -32602))
  }
  send(undefined, 'session/prompt', prompt(id, text('invalid notification')))
  send(undefined, 'session/cancel', { sessionId: 'missing' })
  for (const method of ['session/load', 'session/close', 'authenticate', 'session/cancel', 'unknown']) {
    expect(await request(3, method, { sessionId: id })).toEqual(error(3, -32601))
  }
  expect(factory).toHaveBeenCalledTimes(1)
  expect(driver.prompt).not.toHaveBeenCalled()
})

it('only advertises and supplies selected additional roots pinned by the host', async () => {
  const factory = vi.fn(() => ({ prompt: () => 'end_turn', dispose() {} }))
  expect(() => startAcpStdio({ workspace: '.', openSession: factory })).toThrow()
  expect(() => startAcpStdio({ workspace: join(workspace, 'stdio-agent.mjs'), openSession: factory })).toThrow()
  expect(() => startAcpStdio({ workspace: join(workspace, 'absent'), openSession: factory })).toThrow()
  const allowed = [other]
  const { request, open } = connect(factory, { additionalWorkspaces: allowed })
  allowed.push(resolve(workspace, '..'))
  expect(await request(0, 'initialize', init)).toMatchObject({
    result: { agentCapabilities: { sessionCapabilities: { additionalDirectories: {} } } },
  })
  expect(await request(1, 'session/new', { ...newSession, additionalDirectories: allowed })).toEqual(error(1, -32602))
  expect(factory).not.toHaveBeenCalled()
  const sessionId = await open(2, { ...newSession, additionalDirectories: [other] })
  expect(factory.mock.calls[0][0]).toMatchObject({
    sessionId, workspace: realpathSync.native(workspace), additionalWorkspaces: [realpathSync.native(other)],
  })
})

it('isolates concurrent sessions and waits for cancelled work, ignoring late chunks', async () => {
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  const { send, read, open, request } = connect(() => ({
    async prompt(turn) {
      if (turn.text === 'block') {
        started.resolve(turn)
        await pending.promise
        await turn.emit('stale')
        throw new Error('aborted driver')
      }
      await turn.emit(turn.text)
      return 'end_turn'
    },
    dispose() {},
  }))
  await request(0, 'initialize', init)
  const first = await open()
  const second = await open(2)
  expect(first).not.toBe(second)
  send(3, 'session/prompt', prompt(first, text('block')))
  const active = await started.promise
  expect(await request(3, 'session/new', newSession)).toEqual(error(null, -32600))
  expect(await request(4, 'session/prompt', prompt(first, text('busy')))).toEqual(error(4, -32602))
  send(undefined, 'session/cancel', { sessionId: second })
  expect(active.signal.aborted).toBe(false)
  send(undefined, 'session/cancel', { sessionId: first })
  send(undefined, 'session/cancel', { sessionId: first })
  expect(active.signal.aborted).toBe(true)
  send(5, 'session/prompt', prompt(second, text('independent')))
  expect(await read()).toEqual(update(second, 'independent'))
  expect(await read()).toEqual(result(5, { stopReason: 'end_turn' }))
  pending.resolve()
  expect(await read()).toEqual(result(3, { stopReason: 'cancelled' }))
  send(6, 'session/prompt', prompt(first, text('next')))
  await active.emit('late')
  expect(await read()).toEqual(update(first, 'next'))
  expect(await read()).toEqual(result(6, { stopReason: 'end_turn' }))
})

it('distinguishes refusal, limits and private driver failures, then accepts a later turn', async () => {
  const failure = () => { throw new Error('synthetic confidential detail') }
  const driver = {
    prompt: vi.fn().mockImplementationOnce(failure).mockResolvedValueOnce('invalid')
      .mockResolvedValueOnce('refusal').mockResolvedValueOnce('max_turn_requests'),
    dispose() {},
  }
  const dispose = vi.fn()
  const { open, request } = connect(vi.fn(() => driver).mockImplementationOnce(failure)
    .mockResolvedValueOnce({ dispose }))
  await request(0, 'initialize', init)
  expect(await request(1, 'session/new', newSession)).toEqual({
    jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Internal error' },
  })
  expect(await request(1, 'session/new', newSession)).toEqual(error(1, -32603))
  expect(dispose).toHaveBeenCalledTimes(1)
  const id = await open()
  const turn = () => request('p', 'session/prompt', prompt(id, text('test')))
  expect(await turn()).toEqual({ jsonrpc: '2.0', id: 'p', error: { code: -32603, message: 'Internal error' } })
  expect(await turn()).toEqual(error('p', -32603))
  expect(await turn()).toEqual(result('p', { stopReason: 'refusal' }))
  expect(await turn()).toEqual(result('p', { stopReason: 'max_turn_requests' }))
})

it('on EOF aborts the turn, drains it, disposes once, and keeps old IDs out of the next connection', async () => {
  const started = Promise.withResolvers()
  const events = []
  const first = connect(({ signal }) => ({
    async prompt(turn) {
      started.resolve(turn)
      await once(turn.signal, 'abort')
      expect(signal.aborted).toBe(true)
      events.push('aborted')
      return 'cancelled'
    },
    dispose() { events.push('disposed') },
  }))
  await first.request(0, 'initialize', init)
  const old = await first.open()
  first.send(2, 'session/prompt', prompt(old, text('pending')))
  await started.promise
  first.input.end()
  await first.connection.done
  await first.connection.dispose()
  expect(events).toEqual(['aborted', 'disposed'])
  expect(first.output.writable).toBe(true)
  expect(first.input.listenerCount('data')).toBe(0)
  expect(first.input.listenerCount('error')).toBe(0)

  const next = connect(() => ({ prompt: () => 'end_turn', dispose() {} }))
  await next.request(0, 'initialize', init)
  expect(await next.request(1, 'session/prompt', prompt(old, text('stale'))))
    .toEqual(error(1, -32002, { sessionId: old }))
  const current = await next.open()
  expect(current).not.toBe(old)
  expect(await next.request(2, 'session/prompt', prompt(current, text('fresh'))))
    .toEqual(result(2, { stopReason: 'end_turn' }))
})

it('stops accepting requests during shutdown and releases a driver that opens late', async () => {
  const started = Promise.withResolvers()
  const opened = Promise.withResolvers()
  const dispose = vi.fn()
  const factory = vi.fn(({ signal }) => {
    started.resolve(signal)
    return opened.promise
  })
  const { input, output, connection, send, request } = connect(factory)
  await request(0, 'initialize', init)
  const frames = vi.fn()
  output.on('data', frames)
  send(1, 'session/new', newSession)
  const signal = await started.promise
  const stopping = connection.dispose()
  expect(signal.aborted).toBe(true)
  expect(connection.dispose()).toBe(stopping)
  send(2, 'session/new', newSession)
  opened.resolve({ prompt: () => 'end_turn', dispose })
  await stopping
  expect(factory).toHaveBeenCalledTimes(1)
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(frames).not.toHaveBeenCalled()
  expect(input.destroyed).toBe(false)
  expect(output.destroyed).toBe(false)
})

it('waits for a pending update before responding, even when the driver returned immediately', async () => {
  const input = new PassThrough()
  const sink = new PassThrough()
  const { request, open, send, read } = client(input, sink)
  const blocked = Promise.withResolvers()
  const output = new Writable({
    write(chunk, encoding, callback) {
      sink.write(chunk)
      if (JSON.parse(chunk).method === 'session/update') blocked.resolve(callback)
      else callback()
    },
  })
  const connection = startAcpStdio({
    workspace, input, output,
    openSession: () => ({
      prompt({ emit }) { void emit('partial'); return 'end_turn' },
      dispose() {},
    }),
  })
  await request(0, 'initialize', init)
  const id = await open()
  send(2, 'session/prompt', prompt(id, text('go')))
  const flush = await blocked.promise
  expect(await read()).toEqual(update(id, 'partial'))
  send(undefined, 'session/cancel', { sessionId: id })
  flush()
  expect(await read()).toEqual(result(2, { stopReason: 'cancelled' }))
  await connection.dispose()
})

it('propagates a broken stdout to the caller and aborts and releases its driver', async () => {
  const input = new PassThrough()
  const sink = new PassThrough()
  const { request, open, send } = client(input, sink)
  const broken = new Error('synthetic pipe error')
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (JSON.parse(chunk).method === 'session/update') callback(broken)
      else { sink.write(chunk); callback() }
    },
  })
  const dispose = vi.fn()
  let turn
  const connection = startAcpStdio({
    workspace, input, output,
    openSession: () => ({
      async prompt(value) {
        turn = value
        await value.emit('partial')
        return 'end_turn'
      },
      dispose,
    }),
  })
  await request(0, 'initialize', init)
  const id = await open()
  send(2, 'session/prompt', prompt(id, text('go')))
  await expect(connection.done).rejects.toBe(broken)
  expect(turn.signal.aborted).toBe(true)
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(output.listenerCount('error')).toBe(0)
})

it('releases every session even if one driver throws during disposal', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const { request, open } = client(input, output)
  const dispose = vi.fn().mockImplementationOnce(() => { throw new Error('synthetic disposal error') })
  const connection = startAcpStdio({
    workspace, input, output,
    openSession: () => ({ prompt: () => 'refusal', dispose }),
  })
  await request(0, 'initialize', init)
  await open(1)
  await open(2)
  await expect(connection.dispose()).rejects.toBeInstanceOf(AggregateError)
  expect(dispose).toHaveBeenCalledTimes(2)
})

it('flushes the initialization response for a single line piped into stdin', async () => {
  const input = Readable.from([JSON.stringify(rpc(0, 'initialize', init)) + '\n'])
  const output = new PassThrough()
  const messages = []
  output.on('data', frame => messages.push(JSON.parse(frame)))
  const connection = startAcpStdio({ workspace, input, output, openSession: vi.fn() })
  await connection.done
  expect(messages).toMatchObject([{ id: 0, jsonrpc: '2.0', result: { protocolVersion: 1 } }])
})

it('correlates $/cancel_request by typed ID, including same-frame delivery and ID reuse', async () => {
  const turns = []
  const { request, read, send, input, open } = connect(() => ({
    async prompt({ signal, text }) {
      turns.push(signal)
      if (text === 'hold') {
        await once(signal, 'abort')
        signal.throwIfAborted()
      }
      return 'end_turn'
    },
    dispose() {},
  }))
  await request(0, 'initialize', init)
  const first = await open()
  const second = await open(2)
  send(0, 'session/prompt', prompt(first, text('hold')))
  input.write([
    rpc('0', 'session/prompt', prompt(second, text('hold'))),
    rpc(undefined, '$/cancel_request', { requestId: '0' }),
    rpc(undefined, '$/cancel_request', { requestId: '0' }),
  ].map(value => JSON.stringify(value) + '\n').join(''))
  expect(await read()).toEqual(result('0', { stopReason: 'cancelled' }))
  send(undefined, '$/cancel_request', { requestId: '0' })
  send(undefined, '$/cancel_request', { id: 0 })
  send(undefined, '$/cancel_request', { requestId: false })
  expect(turns.map(signal => signal.aborted)).toEqual([false, true])
  expect(await request('0', 'session/prompt', prompt(second, text('again'))))
    .toEqual(result('0', { stopReason: 'end_turn' }))
  send(undefined, '$/cancel_request', { requestId: 0 })
  expect(await read()).toEqual(result(0, { stopReason: 'cancelled' }))
  expect(turns.map(signal => signal.aborted)).toEqual([true, true, false])
})

it('cancels a single opening session and disposes a late driver before returning -32800', async () => {
  const ready = Promise.withResolvers()
  const disposed = vi.fn()
  const opens = []
  const { request, read, send, open } = connect(options => {
    opens.push(options)
    return opens.length === 1 ? ready.promise : { prompt: () => 'end_turn', dispose() {} }
  })
  await request(0, 'initialize', init)
  send('new', 'session/new', newSession)
  const live = await open()
  send(undefined, '$/cancel_request', { requestId: 'new' })
  expect(opens.map(o => o.signal.aborted)).toEqual([true, false])
  ready.resolve({ prompt: () => 'end_turn', dispose: disposed })
  expect(await read()).toEqual(error('new', -32800))
  expect(disposed).toHaveBeenCalledTimes(1)
  const orphan = opens[0].sessionId
  expect(await request(2, 'session/prompt', prompt(orphan, text('no'))))
    .toEqual(error(2, -32002, { sessionId: orphan }))
  send(undefined, '$/cancel_request', { requestId: 1 })
  expect(opens[1].signal.aborted).toBe(false)
  expect(await request(3, 'session/prompt', prompt(live, text('yes'))))
    .toEqual(result(3, { stopReason: 'end_turn' }))
})

it('translates an aborted factory rejection into a request cancellation', async () => {
  const { request, send, read } = connect(async ({ signal }) => {
    await once(signal, 'abort')
    signal.throwIfAborted()
  })
  await request(0, 'initialize', init)
  send(null, 'session/new', newSession)
  send(undefined, '$/cancel_request', { requestId: null })
  expect(await read()).toEqual(error(null, -32800))
})

async function stalledAgent(withControl = false) {
  const agent = spawn(process.execPath, ['stdio-agent.mjs'], {
    cwd: workspace, windowsHide: true, env: { NO_COLOR: '1' },
    stdio: withControl ? ['pipe', 'pipe', 'pipe', 'ipc'] : 'pipe',
  })
  const exited = once(agent, 'exit')
  onTestFinished(() => {
    if (agent.exitCode === null) agent.kill()
    agent.stdout.resume()
  })
  const trace = []
  const events = createInterface({ input: agent.stderr })
  events.on('line', value => trace.push(value))
  const { send, read, request, open } = client(agent.stdin, agent.stdout)
  await request(0, 'initialize', init)
  const sessionId = await open()
  // Pause only after bytes from the real update have entered the pipe.
  const firstBytes = new Promise(resolve => agent.stdout.prependOnceListener('data', chunk => {
    agent.stdout.pause()
    resolve(chunk.length)
  }))
  send('bulk', 'session/prompt', prompt(sessionId, text('bulk')))
  expect(await firstBytes).toBeLessThan(4 * 1024 * 1024)
  return { agent, sessionId, send, read, trace, exited }
}

it.each(['session/cancel', '$/cancel_request'])('interrupts a stalled 4 MiB emit via %s and preserves frame order', async method => {
  const { agent, sessionId, send, read, trace, exited } = await stalledAgent()
  send(undefined, method, method === 'session/cancel' ? { sessionId } : { requestId: 'bulk' })
  await vi.waitFor(() => expect(trace).toEqual(['aborted', 'interrupted']), { timeout: 1800 })
  expect(agent.stdout.isPaused()).toBe(true)
  agent.stdout.resume()
  const frame = await read()
  expect(frame.method).toBe('session/update')
  expect(frame.params.sessionId).toBe(sessionId)
  expect(frame.params.update.content.text.length).toBe(4 * 1024 * 1024)
  expect(await read()).toEqual(result('bulk', { stopReason: 'cancelled' }))
  agent.stdin.end()
  expect(await exited).toEqual([0, null])
})

it.each(['EOF', 'dispose'])('releases and exits on %s without the editor draining a stalled 4 MiB update', async action => {
  const { agent, trace, exited } = await stalledAgent(action === 'dispose')
  if (action === 'EOF') agent.stdin.end()
  else agent.send('dispose')
  await vi.waitFor(() => expect(trace).toEqual(['aborted', 'interrupted', 'disposed', 'done']), { timeout: 2000 })
  expect(await exited).toEqual([0, null])
})

it('notifies the host and releases its driver if the editor closes a stalled output pipe', async () => {
  const { agent, trace, exited } = await stalledAgent()
  agent.stdout.destroy()
  await vi.waitFor(() => expect(trace).toEqual(['aborted', 'interrupted', 'disposed', 'failed']), { timeout: 2000 })
  expect(await exited).toEqual([2, null])
})

it('preserves the cancellation response and reports failed late cleanup to the host', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const { request, send, read } = client(input, output)
  const failed = new Error('synthetic cleanup failure')
  const connection = startAcpStdio({
    workspace, input, output,
    async openSession({ signal }) {
      await once(signal, 'abort')
      return { prompt: () => 'refusal', dispose() { throw failed } }
    },
  })
  await request(0, 'initialize', init)
  send(1, 'session/new', newSession)
  send(undefined, '$/cancel_request', { requestId: 1 })
  expect(await read()).toEqual(error(1, -32800))
  await expect(connection.dispose()).rejects.toMatchObject({ errors: [failed] })
})

it('bounds output queued by a producer ignoring backpressure and leaves the borrowed stream open', async () => {
  const input = new PassThrough()
  const sink = new PassThrough()
  const { request, send, open } = client(input, sink)
  let outstanding
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (chunk.length > 1024) {
        outstanding = callback
        return
      }
      sink.write(chunk)
      callback()
    },
  })
  let signal
  const dispose = vi.fn()
  const connection = startAcpStdio({
    workspace, input, output,
    openSession: () => ({
      prompt(turn) {
        signal = turn.signal
        const large = 'x'.repeat(4 * 1024 * 1024)
        void turn.emit(large)
        void turn.emit(large)
        return 'end_turn'
      },
      dispose,
    }),
  })
  await request(0, 'initialize', init)
  const id = await open()
  send(2, 'session/prompt', prompt(id, text('go')))
  await expect(connection.done).rejects.toThrow('ACP output queue limit exceeded')
  expect(signal.aborted).toBe(true)
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(output.writable).toBe(true)
  expect(output.listenerCount('error')).toBe(0)
  outstanding()
  expect(output.writableLength).toBe(0)
})
