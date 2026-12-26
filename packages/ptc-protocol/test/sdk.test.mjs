import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PtcRunBroker,
  PtcHostToolError,
  parseGuestFrame,
  parseHostFrame,
  PtcToolCallError,
  generateGuestSdk,
  parseToolDescriptor,
} from '../src/index.ts'
import { canonicalTools, deferred, echoTool, expectCode, flush, plain, readFileTool, writeFileTool } from './fixtures.mjs'

function loadSdk(tools) {
  const sdk = generateGuestSdk(tools)
  const createPtcTools = new Function('return (' + sdk.javascript + ')')()
  assert.equal(typeof createPtcTools, 'function')
  return { sdk, createPtcTools }
}

function resultFor(request, value) {
  return { protocol: 1, type: 'call-result', callId: request.callId, status: 'success', value }
}

test('preserves explicit host codes on call errors without trusting arbitrary exceptions or guest frames', async () => {
  const broker = new PtcRunBroker({
    runId: 'host-errors', tools: [readFileTool], authorize: () => 'allow',
    execute({ args }) {
      if (args.path === 'held') throw new PtcHostToolError('TOOL_EFFECT_UNRESOLVED', 'Check prior state')
      if (args.path === 'denied') throw new PtcHostToolError('TOOL_APPROVAL_DENIED', 'Denied', true)
      throw Object.assign(Error('TOOL_EFFECT_UNRESOLVED: untrusted'), { code: 'TOOL_EFFECT_UNRESOLVED' })
    },
  })
  const tools = loadSdk([readFileTool]).createPtcTools(async q => {
    const receipt = broker.receiveGuestFrame({ protocol: 1, type: 'call', ...q })
    return parseHostFrame(await receipt.response)
  })
  await assert.rejects(tools.read_file({ path: 'held' }), { code: 'tool-error', toolCode: 'TOOL_EFFECT_UNRESOLVED' })
  await assert.rejects(tools.read_file({ path: 'denied' }), { code: 'denied', toolCode: 'TOOL_APPROVAL_DENIED' })
  await assert.rejects(tools.read_file({ path: 'thrown' }), e => e.code === 'tool-error' && e.toolCode === undefined)
  const error = { code: 'tool-error', toolCode: 'TOOL_EFFECT_UNRESOLVED', message: 'failure' }
  assert.throws(() => parseGuestFrame({ protocol: 1, type: 'fail', error }))
  assert.throws(() => parseHostFrame({ protocol: 1, type: 'call-result', callId: 'c1',
    status: 'error', error: { ...error, toolCode: 'invalid code' } }))
})

test('short method names share the canonical SDK function and never shadow another tool', async () => {
  const read = { ...readFileTool, guestAlias: 'read' }
  const { sdk, createPtcTools } = loadSdk([read])
  const tools = createPtcTools(async (request) => {
    assert.equal(request.tool, 'read_file')
    return resultFor(request, 7)
  })
  assert.equal(tools.read, tools.read_file)
  assert.equal(await tools.read({ path: 'notes' }), 7)
  assert.deepEqual(Object.keys(tools), ['read_file'])
  assert.match(sdk.typescript, /"read": PtcTools\["read_file"\]/)
  assert.throws(() => generateGuestSdk([read, { ...readFileTool, name: 'read' }]))
  assert.throws(() => generateGuestSdk([{ ...readFileTool, name: 'read' }, read]))
  assert.throws(() => generateGuestSdk([{ ...read, guestAlias: 'constructor' }]))
})

test('generated SDK source is descriptor-driven and escapes documentation and names', () => {
  const hostile = parseToolDescriptor({
    ...readFileTool,
    description: 'Read it */ globalThis.__sdkInjected = true; /* \n next line',
  })
  const sdk = generateGuestSdk([hostile, writeFileTool])
  assert.doesNotThrow(() => new Function('return (' + sdk.javascript + ')'))
  assert.ok(!sdk.javascript.includes('__sdkInjected'))
  assert.ok(!sdk.javascript.includes(hostile.description))
  assert.ok(sdk.typescript.includes('Read it *\\/ globalThis.__sdkInjected = true; /*   next line'))
  assert.ok(sdk.typescript.includes('"read_file"(args: { readonly "path": string; readonly "limit"?: number; }): Promise<{ readonly "content": string; readonly "lines"?: number; }>;'))
  assert.ok(sdk.typescript.includes('"write_file"(args: { readonly "path": string; readonly "text": string; }): Promise<PtcJsonValue>;'))
  assert.ok(sdk.typescript.includes('sendCall(request: { readonly callId: string; readonly tool: string; readonly args: PtcJsonValue }): Promise<PtcCallResultFrame>;'))
  assert.ok(!sdk.typescript.includes('concurrencySafe'), 'host-only metadata is not documented into guest declarations')
  assert.equal(globalThis.__sdkInjected, undefined)

  const { createPtcTools } = loadSdk(canonicalTools)
  const tools = createPtcTools(async (request) => resultFor(request, { content: 'x' }))
  assert.equal(Object.getPrototypeOf(tools), null)
  assert.ok(Object.isFrozen(tools))
  assert.equal(typeof tools.read_file, 'function')
  assert.equal(typeof tools.write_file, 'function')
  assert.equal(Object.hasOwn(tools, 'constructor'), false)
  assert.equal(Object.hasOwn(tools, 'toString'), false)
  assert.throws(() => createPtcTools({}), /sendCall/)

  for (const badName of ['constructor', 'prototype', '__proto__', 'read-file', 'Read_file']) {
    assert.throws(() => generateGuestSdk([{ ...readFileTool, name: badName }]))
  }
  assert.throws(() =>
    generateGuestSdk([
      { ...readFileTool, inputSchema: { type: 'object', properties: { 'bad-name': { type: 'string' } } } },
    ]),
  )
  assert.throws(() =>
    generateGuestSdk([
      { ...readFileTool, inputSchema: { type: 'object', properties: { constructor: { type: 'string' } } } },
    ]),
  )
})

test('SDK copies inputs and results as strict guest JSON and invokes only the injected callback', async () => {
  const { createPtcTools } = loadSdk(canonicalTools)
  let observed
  let returned
  const tools = createPtcTools(async (request) => {
    observed = request
    returned = { content: 'result text', nested: { list: [1, 2, 3] } }
    return resultFor(request, returned)
  })
  const args = { path: 'notes.txt', limit: 3, nested: { label: '🦊' } }
  const pending = tools.read_file(args)
  // sendCall is entered synchronously before the first await.
  assert.ok(observed)
  assert.equal(observed.tool, 'read_file')
  assert.equal(observed.callId, 'c1')
  assert.equal(Object.getPrototypeOf(observed.args), null)
  assert.equal(Object.getPrototypeOf(observed.args.nested), null)
  assert.deepEqual(plain(observed.args), args)
  args.path = 'mutated.txt'
  args.nested.label = 'mutated'
  assert.equal(observed.args.path, 'notes.txt')
  assert.equal(observed.args.nested.label, '🦊')

  const result = await pending
  assert.deepEqual(plain(result), { content: 'result text', nested: { list: [1, 2, 3] } })
  assert.notEqual(result, returned)
  assert.notEqual(result.nested, returned.nested)
  assert.notEqual(result.nested.list, returned.nested.list)
  assert.equal(Object.getPrototypeOf(result), null)
  result.nested.list.push(4)
  assert.deepEqual(returned.nested.list, [1, 2, 3])

  // Omitted args become a fresh empty object, not inherited state.
  const empty = createPtcTools(async (request) => {
    observed = request
    return resultFor(request, null)
  })
  assert.equal(await empty.read_file(), null)
  assert.deepEqual(plain(observed.args), {})
  assert.equal(Object.getPrototypeOf(observed.args), null)
})

test('SDK maps host errors and malformed call-results without leaking raw objects', async () => {
  const { createPtcTools } = loadSdk(canonicalTools)
  const denied = createPtcTools(async (request) => ({
    protocol: 1,
    type: 'call-result',
    callId: request.callId,
    status: 'error',
    error: { code: 'denied', message: 'Policy denied this read.' },
  }))
  await assert.rejects(denied.read_file({ path: 'a' }), (error) => {
    assert.ok(error instanceof Error)
    assert.equal(error.name, 'PtcToolCallError')
    assert.equal(error.code, 'denied')
    assert.equal(error.message, 'Policy denied this read.')
    assert.equal(error.tool, 'read_file')
    assert.equal(error.callId, 'c1')
    return true
  })
  assert.ok(new PtcToolCallError('denied', 'x', 'read_file', null) instanceof Error)

  const mismatched = createPtcTools(async () => ({ protocol: 1, type: 'call-result', callId: 'other', status: 'success', value: 1 }))
  await assert.rejects(mismatched.read_file({ path: 'a' }), (error) => error.code === 'protocol-error')
  const badStatus = createPtcTools(async (request) => ({ protocol: 1, type: 'call-result', callId: request.callId, status: 'pending' }))
  await assert.rejects(badStatus.read_file({ path: 'a' }), (error) => error.code === 'protocol-error')
  const noValue = createPtcTools(async (request) => ({ protocol: 1, type: 'call-result', callId: request.callId, status: 'success' }))
  await assert.rejects(noValue.read_file({ path: 'a' }), (error) => error.code === 'protocol-error')
  const badError = createPtcTools(async (request) => ({ protocol: 1, type: 'call-result', callId: request.callId, status: 'error', error: { code: 'denied', message: '' } }))
  await assert.rejects(badError.read_file({ path: 'a' }), (error) => error.code === 'protocol-error')
  const nonObject = createPtcTools(async () => null)
  await assert.rejects(nonObject.read_file({ path: 'a' }), (error) => error.code === 'protocol-error')

  const bridgeRejects = createPtcTools(async () => {
    throw new Error('transport down')
  })
  await assert.rejects(bridgeRejects.read_file({ path: 'a' }), (error) => error.code === 'bridge-error')
  const cancelled = createPtcTools(async () => {
    throw Object.assign(new Error('cancelled by host'), { code: 'cancelled' })
  })
  await assert.rejects(cancelled.read_file({ path: 'a' }), (error) => error.code === 'cancelled' && /cancelled by host/.test(error.message))

  const cyclic = {}
  cyclic.self = cyclic
  const invalidResults = [undefined, Number.NaN, Number.POSITIVE_INFINITY, 1n, () => 1, cyclic, new Date(), { bad: undefined }, { bad: Number.NaN }]
  for (const value of invalidResults) {
    const tools = createPtcTools(async (request) => resultFor(request, value))
    await assert.rejects(tools.write_file({ path: 'a', text: 'b' }), (error) => error.code === 'invalid-result')
  }
  const protoResult = createPtcTools(async (request) => resultFor(request, JSON.parse('{"__proto__":{"polluted":true}}')))
  await assert.rejects(protoResult.write_file({ path: 'a', text: 'b' }), (error) => error.code === 'invalid-result')
  const loneSurrogate = createPtcTools(async (request) => resultFor(request, 'bad\uD800'))
  await assert.rejects(loneSurrogate.write_file({ path: 'a', text: 'b' }), (error) => error.code === 'invalid-result')
})

test('SDK rejects non-JSON or dangerous arguments before invoking sendCall', async () => {
  const { createPtcTools } = loadSdk(canonicalTools)
  let calls = 0
  const tools = createPtcTools(async (request) => {
    calls += 1
    return resultFor(request, 1)
  })
  const cyclic = {}
  cyclic.self = cyclic
  const ownProto = {}
  Object.defineProperty(ownProto, '__proto__', { enumerable: true, value: { polluted: true } })
  const sparse = new Array(2)
  sparse[0] = 'x'
  const getter = { get path() { return 'x' } }
  const invalid = [
    null,
    [],
    'path',
    1,
    { path: 'a', bad: Number.NaN },
    { path: 'a', bad: Number.POSITIVE_INFINITY },
    { path: 'a', bad: undefined },
    { path: 'a', bad: () => 1 },
    { path: 'a', bad: 1n },
    { path: 'a', bad: Symbol('x') },
    { path: 'a', bad: new Date() },
    { path: 'a', bad: cyclic },
    { path: 'a', constructor: { x: 1 } },
    { path: 'a', prototype: 'x' },
    ownProto,
    { path: 'a', bad: 'x\uD800' },
    { path: 'a', bad: sparse },
    getter,
  ]
  for (const args of invalid) {
    await assert.rejects(tools.read_file(args), (error) => error.name === 'PtcToolCallError' && error.code === 'invalid-argument')
  }
  assert.equal(calls, 0)
  assert.equal(await tools.read_file({ path: 'ok', emoji: '🦊', list: [1, null, true] }), 1)
  assert.equal(await tools.read_file({ path: 'unknown-extra-is-host-validated', extra: 1 }), 1)
  assert.equal(calls, 2, 'SDK copies guest JSON; descriptor schema enforcement is authoritative on the host')
})

test('concurrent SDK calls get distinct ids and results map to the right promise', async () => {
  const { createPtcTools } = loadSdk(canonicalTools)
  const pending = new Map()
  const seen = []
  const tools = createPtcTools((request) => {
    seen.push(request)
    const entry = deferred()
    pending.set(request.callId, entry)
    return entry.promise
  })
  const first = tools.read_file({ path: 'first.txt' })
  const second = tools.read_file({ path: 'second.txt' })
  const third = tools.read_file({ path: 'third.txt' })
  assert.equal(seen.length, 3)
  assert.deepEqual(seen.map((request) => request.callId), ['c1', 'c2', 'c3'])
  assert.deepEqual(seen.map((request) => request.args.path), ['first.txt', 'second.txt', 'third.txt'])
  pending.get('c3').resolve(resultFor(seen[2], { content: 'third' }))
  pending.get('c1').resolve(resultFor(seen[0], { content: 'first' }))
  pending.get('c2').resolve({ protocol: 1, type: 'call-result', callId: 'c2', status: 'error', error: { code: 'tool-error', message: 'second failed' } })
  assert.deepEqual(plain(await first), { content: 'first' })
  await assert.rejects(second, (error) => error.code === 'tool-error' && error.callId === 'c2')
  assert.deepEqual(plain(await third), { content: 'third' })
})

test('generated SDK and pure broker interoperate end-to-end through a mock bridge', async () => {
  const { createPtcTools } = loadSdk([...canonicalTools, echoTool])
  const events = []
  const broker = new PtcRunBroker({
    runId: 'run-sdk',
    tools: [...canonicalTools, echoTool],
    authorize: (request) => {
      events.push('authorize:' + request.tool + ':' + request.callId)
      return request.tool === 'write_file' ? 'deny' : 'allow'
    },
    execute: async (request) => {
      events.push('execute:' + request.tool + ':' + request.callId)
      if (request.tool === 'echo') return request.args.value
      return { content: `read ${request.args.path}`, lines: 1 }
    },
  })
  const tools = createPtcTools(async (request) => {
    const receipt = broker.receiveGuestFrame({
      protocol: 1,
      type: 'call',
      callId: request.callId,
      tool: request.tool,
      args: request.args,
    })
    assert.equal(receipt.kind, 'call-accepted')
    return receipt.response
  })
  const [file, echoed, denied] = await Promise.allSettled([
    tools.read_file({ path: 'readme.md' }),
    tools.echo({ value: { nested: ['🦊', 2, null], ok: true } }),
    tools.write_file({ path: 'x', text: 'y' }),
  ])
  assert.equal(file.status, 'fulfilled')
  assert.deepEqual(plain(file.value), { content: 'read readme.md', lines: 1 })
  assert.equal(echoed.status, 'fulfilled')
  assert.deepEqual(plain(echoed.value), { nested: ['🦊', 2, null], ok: true })
  assert.equal(denied.status, 'rejected')
  assert.equal(denied.reason.code, 'denied')
  const completion = broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: { file: file.value, echoed: echoed.value } })
  assert.equal(completion.kind, 'complete')
  const result = await completion.result
  assert.equal(result.status, 'completed')
  assert.deepEqual(plain(result.value), { file: { content: 'read readme.md', lines: 1 }, echoed: { nested: ['🦊', 2, null], ok: true } })
  assert.deepEqual(result.calls.map((record) => record.outcome.kind), ['success', 'success', 'denied'])
  assert.deepEqual(events, [
    'authorize:read_file:c1',
    'authorize:echo:c2',
    'authorize:write_file:c3',
    'execute:read_file:c1',
    'execute:echo:c2',
  ])
  await flush()
})
