import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_PTC_LIMITS,
  PTC_PROTOCOL_VERSION,
  PtcValidationError,
  decodeFrame,
  encodeFrame,
  mergeLimits,
  parseGuestFrame,
  parseHostFrame,
  parseJsonValue,
  parseProtocolFrame,
} from '../src/index.ts'
import { expectCode, plain, readFileTool } from './fixtures.mjs'

const call = (overrides = {}) => ({
  protocol: 1,
  type: 'call',
  callId: 'c1',
  tool: 'read_file',
  args: { path: 'notes.txt' },
  ...overrides,
})

test('versioned guest and host frames validate, copy and roundtrip', () => {
  assert.equal(PTC_PROTOCOL_VERSION, 1)
  assert.deepEqual(DEFAULT_PTC_LIMITS, {
    maxCalls: 32,
    maxFrameBytes: 262144,
    maxOutputBytes: 131072,
    maxStructuredDepth: 32,
    maxStructuredKeys: 2048,
    maxStructuredStringLength: 32768,
  })
  const input = call()
  const frame = parseGuestFrame(input)
  assert.deepEqual(plain(frame), input)
  assert.ok(Object.isFrozen(frame))
  assert.equal(Object.getPrototypeOf(frame.args), null, 'copied args must have no prototype')
  assert.notEqual(frame.args, input.args)
  assert.equal(decodeFrame(encodeFrame(frame), { direction: 'guest-to-host' }).type, 'call')
  assert.equal(decodeFrame(new TextEncoder().encode(encodeFrame(frame))).type, 'call')

  assert.deepEqual(plain(parseGuestFrame({ protocol: 1, type: 'ready' })), { protocol: 1, type: 'ready' })
  assert.deepEqual(plain(parseGuestFrame({ protocol: 1, type: 'call', callId: 'c2', tool: 'read_file' })), {
    protocol: 1,
    type: 'call',
    callId: 'c2',
    tool: 'read_file',
  })
  assert.deepEqual(plain(parseGuestFrame({ protocol: 1, type: 'complete', value: [1, 'two', null, true] })), {
    protocol: 1,
    type: 'complete',
    value: [1, 'two', null, true],
  })
  assert.deepEqual(plain(parseGuestFrame({ protocol: 1, type: 'fail', error: { code: 'type-error', message: 'bad' } })).error, {
    code: 'type-error',
    message: 'bad',
  })
  assert.deepEqual(plain(parseHostFrame({ protocol: 1, type: 'start', runId: 'run-1' })), {
    protocol: 1,
    type: 'start',
    runId: 'run-1',
  })
  assert.equal(
    parseHostFrame({ protocol: 1, type: 'call-result', callId: 'c1', status: 'success', value: { ok: true } }).status,
    'success',
  )
  assert.deepEqual(
    plain(parseHostFrame({ protocol: 1, type: 'call-result', callId: 'c1', status: 'error', error: { code: 'denied', message: 'no' } }).error),
    { code: 'denied', message: 'no' },
  )
  assert.deepEqual(plain(parseHostFrame({ protocol: 1, type: 'cancel', callId: 'c1', reason: 'timeout' })), {
    protocol: 1,
    type: 'cancel',
    callId: 'c1',
    reason: 'timeout',
  })
  assert.deepEqual(plain(parseHostFrame({ protocol: 1, type: 'revoke', reason: 'revoked' })), {
    protocol: 1,
    type: 'revoke',
    reason: 'revoked',
  })
})

test('unknown fields, wrong versions, wrong directions and malformed values are rejected', () => {
  expectCode(() => parseGuestFrame(call({ extra: true })), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame(call({ protocol: 2 })), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame(call({ protocol: '1' })), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame({ ...call(), type: 'start', runId: 'r' }), 'INVALID_FRAME')
  expectCode(() => parseHostFrame(call()), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame({ protocol: 1, type: 'unknown' }), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame(call({ callId: '../bad' })), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame(call({ callId: '' })), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame(call({ tool: 'Read_file' })), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame(call({ tool: 'constructor' })), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame(call({ args: [] })), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame(call({ args: null })), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame({ protocol: 1, type: 'complete' }), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame({ protocol: 1, type: 'fail', error: { code: 'Bad Code', message: 'x' } }), 'INVALID_FRAME')
  expectCode(() => parseGuestFrame({ protocol: 1, type: 'fail', error: { code: 'bad', message: '' } }), 'INVALID_FRAME')
  expectCode(
    () => parseGuestFrame({ protocol: 1, type: 'fail', error: { code: 'bad', message: 'x', stack: 'leak' } }),
    'INVALID_FRAME',
  )
  expectCode(
    () => parseHostFrame({ protocol: 1, type: 'call-result', callId: 'c1', status: 'error', error: { code: 'not-a-code', message: 'x' } }),
    'INVALID_FRAME',
  )
  expectCode(
    () => parseHostFrame({ protocol: 1, type: 'call-result', callId: 'c1', status: 'success', value: 1, error: { code: 'denied', message: 'x' } }),
    'INVALID_FRAME',
  )
  expectCode(
    () => parseHostFrame({ protocol: 1, type: 'call-result', callId: 'c1', status: 'error', value: 1, error: { code: 'denied', message: 'x' } }),
    'INVALID_FRAME',
  )
  expectCode(() => parseHostFrame({ protocol: 1, type: 'call-result', callId: 'c1', status: 'pending', value: 1 }), 'INVALID_FRAME')
  expectCode(() => parseHostFrame({ protocol: 1, type: 'cancel', callId: 'c1', reason: 'Not Valid' }), 'INVALID_FRAME')
  expectCode(() => parseProtocolFrame(null), 'INVALID_FRAME')
  expectCode(() => decodeFrame('{not json'), 'INVALID_JSON')
  expectCode(() => decodeFrame('{"protocol":1,"type":"ready"} trailing'), 'INVALID_JSON')
  expectCode(() => decodeFrame(new Uint8Array([0xff, 0xfe])), 'INVALID_JSON')
  expectCode(() => decodeFrame(42), 'INVALID_JSON')
})

test('frame and output byte limits reject oversize data without truncation', () => {
  const limits = { maxFrameBytes: 180, maxOutputBytes: 24, maxStructuredStringLength: 80 }
  assert.ok(encodeFrame(call({ args: { path: 'ok' } }), { limits }).length > 0)
  expectCode(() => encodeFrame(call({ args: { path: 'x'.repeat(60) } }), { limits }), 'LIMIT_EXCEEDED')
  expectCode(() => decodeFrame(JSON.stringify(call({ args: { path: 'x'.repeat(200) } })), { limits }), 'LIMIT_EXCEEDED')
  expectCode(() => decodeFrame(' '.repeat(181), { limits }), 'LIMIT_EXCEEDED')
  expectCode(() => decodeFrame(new Uint8Array(181), { limits }), 'LIMIT_EXCEEDED')
  // Output limit applies to args even when the whole frame still fits.
  expectCode(() => parseGuestFrame(call({ args: { path: '12345678901234567890' } }), { limits }), 'LIMIT_EXCEEDED')
  expectCode(
    () => parseGuestFrame({ protocol: 1, type: 'complete', value: 'y'.repeat(30) }, { limits }),
    'LIMIT_EXCEEDED',
  )
  expectCode(
    () => parseHostFrame({ protocol: 1, type: 'call-result', callId: 'c1', status: 'success', value: 'y'.repeat(30) }, { limits: { maxOutputBytes: 30 } }),
    'LIMIT_EXCEEDED',
  )
  const raw = call({ args: { path: 'x'.repeat(60) } })
  const error = expectCode(() => encodeFrame(raw, { limits }), 'LIMIT_EXCEEDED')
  assert.match(error.message, /maxFrameBytes|maxOutputBytes/)
  assert.equal(raw.args.path.length, 60, 'input is not truncated')
  expectCode(() => mergeLimits({ maxCalls: 0 }), 'INVALID_LIMIT')
  expectCode(() => mergeLimits({ maxFrameBytes: 1.5 }), 'INVALID_LIMIT')
  expectCode(() => mergeLimits({ maxStructuredDepth: -1 }), 'INVALID_LIMIT')
  expectCode(() => mergeLimits({ maxOutputBytes: Number.NaN }), 'INVALID_LIMIT')
  expectCode(() => mergeLimits({ maxBogus: 1 }), 'INVALID_LIMIT')
})

test('structured JSON rejects cycles, non-finite numbers, accessors, exotic objects and lone surrogates', () => {
  const json = parseJsonValue({ text: 'plain', emoji: '🦊', list: [1, true, null], zero: -0 })
  assert.equal(json.emoji, '🦊')
  assert.ok(Object.is(json.zero, 0))
  assert.equal(Object.getPrototypeOf(json), null)
  assert.equal(Object.getPrototypeOf(json.list), Array.prototype)
  expectCode(() => parseJsonValue(Number.NaN), 'INVALID_VALUE')
  expectCode(() => parseJsonValue(Number.POSITIVE_INFINITY), 'INVALID_VALUE')
  expectCode(() => parseJsonValue(1n), 'INVALID_VALUE')
  expectCode(() => parseJsonValue(undefined), 'INVALID_VALUE')
  expectCode(() => parseJsonValue(() => 1), 'INVALID_VALUE')
  expectCode(() => parseJsonValue(Symbol('x')), 'INVALID_VALUE')
  expectCode(() => parseJsonValue(new Date()), 'INVALID_VALUE')
  expectCode(() => parseJsonValue(new Map()), 'INVALID_VALUE')
  const cyclic = { a: 1 }
  cyclic.self = cyclic
  expectCode(() => parseJsonValue(cyclic), 'INVALID_VALUE')
  const shared = { x: 1 }
  assert.deepEqual(plain(parseJsonValue({ a: shared, b: shared })), { a: { x: 1 }, b: { x: 1 } })
  const getter = {}
  Object.defineProperty(getter, 'x', { enumerable: true, get: () => 1 })
  expectCode(() => parseJsonValue(getter), 'INVALID_VALUE')
  const hidden = {}
  Object.defineProperty(hidden, 'x', { enumerable: false, value: 1 })
  expectCode(() => parseJsonValue(hidden), 'INVALID_VALUE')
  expectCode(() => parseJsonValue({ [Symbol('x')]: 1 }), 'INVALID_VALUE')
  expectCode(() => parseJsonValue({ 'bad\uD800': 1 }), 'INVALID_VALUE')
  expectCode(() => parseJsonValue({ nested: { bad: '\uDC00' } }), 'INVALID_VALUE')
  const sparse = new Array(2)
  sparse[0] = 1
  expectCode(() => parseJsonValue(sparse), 'INVALID_VALUE')
  const extra = [1]
  extra.note = 'x'
  expectCode(() => parseJsonValue(extra), 'INVALID_VALUE')
  const symbolArray = [1]
  symbolArray[Symbol('x')] = 1
  expectCode(() => parseJsonValue(symbolArray), 'INVALID_VALUE')
  expectCode(() => parseGuestFrame(call({ args: { bad: Number.NaN } })), 'INVALID_VALUE')
  expectCode(() => parseGuestFrame({ protocol: 1, type: 'complete', value: { bad: Number.POSITIVE_INFINITY } }), 'INVALID_VALUE')
})

test('prototype pollution payloads are rejected and accepted objects stay prototype-free', () => {
  const wire = '{"protocol":1,"type":"call","callId":"c1","tool":"read_file","args":{"path":"ok","__proto__":{"polluted":true}}}'
  expectCode(() => decodeFrame(wire), 'INVALID_VALUE')
  expectCode(() => parseGuestFrame(call({ args: { constructor: { polluted: true } } })), 'INVALID_VALUE')
  expectCode(() => parseGuestFrame(call({ args: { prototype: 'x' } })), 'INVALID_VALUE')
  const ownProto = {}
  Object.defineProperty(ownProto, '__proto__', { enumerable: true, value: { polluted: true } })
  expectCode(() => parseGuestFrame(call({ args: ownProto })), 'INVALID_VALUE')
  const crafted = JSON.parse('{"nested":{"constructor":{"prototype":{"polluted":true}}}}')
  expectCode(() => parseJsonValue(crafted), 'INVALID_VALUE')
  const result = decodeFrame('{"protocol":1,"type":"complete","value":{"safe":{"ok":true}}}')
  assert.equal(Object.getPrototypeOf(result.value), null)
  assert.equal(Object.getPrototypeOf(result.value.safe), null)
  assert.equal({}.polluted, undefined)
  assert.equal(typeof parseGuestFrame, 'function')
  assert.ok(readFileTool.inputSchema.properties.path)
  assert.ok(PtcValidationError)
})

test('depth, member count and string limits reject instead of trimming', () => {
  const limits = {
    maxStructuredDepth: 2,
    maxStructuredKeys: 3,
    maxStructuredStringLength: 4,
    maxOutputBytes: 1024,
  }
  assert.deepEqual(plain(parseJsonValue({ a: { b: 1 } }, limits)), { a: { b: 1 } })
  expectCode(() => parseJsonValue({ a: { b: { c: 1 } } }, limits), 'LIMIT_EXCEEDED')
  assert.deepEqual(plain(parseJsonValue([1, 2, 3], limits)), [1, 2, 3])
  expectCode(() => parseJsonValue([1, 2, 3, 4], limits), 'LIMIT_EXCEEDED')
  expectCode(() => parseJsonValue({ a: 1, b: 2, c: 3, d: 4 }, limits), 'LIMIT_EXCEEDED')
  assert.deepEqual(plain(parseJsonValue(['abc', { x: 1 }], limits)), ['abc', { x: 1 }])
  expectCode(() => parseJsonValue({ a: 'abcde' }, limits), 'LIMIT_EXCEEDED')
  expectCode(() => parseJsonValue({ abcde: 1 }, limits), 'LIMIT_EXCEEDED')
  assert.deepEqual(plain(parseJsonValue({ abc: 'abcd' }, limits)), { abc: 'abcd' })
  expectCode(() => parseJsonValue({ a: 'abcde' }, limits), 'LIMIT_EXCEEDED')
  expectCode(() => parseJsonValue({ abcde: 1 }, limits), 'LIMIT_EXCEEDED')
  const frameLimits = { maxStructuredDepth: 2, maxStructuredKeys: 32, maxStructuredStringLength: 16, maxOutputBytes: 1024 }
  assert.equal(parseGuestFrame(call({ args: { path: 'abc' } }), { limits: frameLimits }).args.path, 'abc')
  expectCode(() => parseGuestFrame(call({ args: { path: { deep: 'x' } } }), { limits: frameLimits }), 'LIMIT_EXCEEDED')
})
