import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PtcRunBroker,
  createRunBroker,
  parseHostFrame,
  projectReplay,
} from '../src/index.ts'
import { canonicalTools, deferred, expectCode, flush, plain, readFileTool, writeFileTool } from './fixtures.mjs'

function callFrame(callId, tool, args) {
  return { protocol: 1, type: 'call', callId, tool, ...(args === undefined ? {} : { args }) }
}

function readArgs(path, extra = {}) {
  return { path, ...extra }
}

function readResult(path) {
  return { content: `content:${path}`, lines: 1 }
}

test('broker validates each concrete call, authorizes per call and handles concurrent calls independently', async () => {
  const authorized = []
  const executed = []
  const broker = createRunBroker({
    runId: 'run-calls',
    tools: canonicalTools,
    authorize: async (request, signal) => {
      authorized.push({ callId: request.callId, tool: request.tool, path: request.args.path, effect: request.descriptor.effect, cs: request.descriptor.concurrencySafe, aborted: signal.aborted })
      await Promise.resolve()
      return request.args.path === 'secret.txt' ? 'deny' : 'allow'
    },
    execute: (request) => {
      executed.push({ callId: request.callId, tool: request.tool, args: plain(request.args), frozen: Object.isFrozen(request.args) })
      return request.tool === 'read_file' ? readResult(request.args.path) : { written: request.args.path }
    },
  })
  assert.equal(broker.state, 'open')
  assert.equal(broker.receiveGuestFrame({ protocol: 1, type: 'ready' }).kind, 'ready')
  const duplicateReady = broker.receiveGuestFrame({ protocol: 1, type: 'ready' })
  assert.equal(duplicateReady.kind, 'rejected')
  assert.equal(duplicateReady.code, 'already-ready')

  const malformed = broker.receiveGuestFrame({ protocol: 1, type: 'call', callId: 'bad', tool: 'read_file', args: { path: 'a' }, extra: 1 })
  assert.equal(malformed.kind, 'rejected')
  assert.equal(malformed.code, 'invalid-frame')
  assert.equal(malformed.reply, null)
  const missing = broker.receiveGuestFrame(callFrame('bad-args', 'read_file', {}))
  assert.equal(missing.kind, 'rejected')
  assert.equal(missing.code, 'invalid-arguments')
  assert.equal(missing.reply.status, 'error')
  assert.equal(missing.reply.error.code, 'invalid-arguments')
  const excess = broker.receiveGuestFrame(callFrame('bad-extra', 'read_file', { path: 'a', extra: true }))
  assert.equal(excess.kind, 'rejected')
  assert.equal(excess.code, 'invalid-arguments')
  const unknown = broker.receiveGuestFrame(callFrame('bad-tool', 'delete_everything', {}))
  assert.equal(unknown.kind, 'rejected')
  assert.equal(unknown.code, 'unknown-tool')
  assert.equal(unknown.reply.error.code, 'unknown-tool')
  assert.equal(authorized.length, 0)
  assert.equal(executed.length, 0)

  const c1 = broker.receiveGuestFrame(callFrame('c1', 'read_file', readArgs('one.txt')))
  assert.equal(c1.kind, 'call-accepted')
  const duplicate = broker.receiveGuestFrame(callFrame('c1', 'read_file', readArgs('again.txt')))
  assert.equal(duplicate.kind, 'rejected')
  assert.equal(duplicate.code, 'duplicate-call-id')
  const c2 = broker.receiveGuestFrame(callFrame('c2', 'read_file', readArgs('secret.txt')))
  const c3 = broker.receiveGuestFrame(callFrame('c3', 'read_file', readArgs('three.txt', { limit: 4 })))
  const c4 = broker.receiveGuestFrame(callFrame('c4', 'write_file', { path: 'out.txt', text: 'hello' }))
  assert.deepEqual([c1, c2, c3, c4].map((receipt) => receipt.callId), ['c1', 'c2', 'c3', 'c4'])
  const frames = await Promise.all([c1.response, c2.response, c3.response, c4.response])
  for (const frame of frames) assert.equal(parseHostFrame(frame).type, 'call-result')
  assert.deepEqual(plain(frames[0]), { protocol: 1, type: 'call-result', callId: 'c1', status: 'success', value: { content: 'content:one.txt', lines: 1 } })
  assert.equal(frames[1].status, 'error')
  assert.equal(frames[1].error.code, 'denied')
  assert.equal(frames[2].status, 'success')
  assert.deepEqual(plain(frames[3].value), { written: 'out.txt' })
  assert.deepEqual(executed.map((entry) => entry.callId), ['c1', 'c3', 'c4'])
  assert.ok(executed.every((entry) => entry.frozen))
  assert.deepEqual(authorized.map((entry) => entry.callId), ['c1', 'c2', 'c3', 'c4'])
  assert.deepEqual(authorized[0], { callId: 'c1', tool: 'read_file', path: 'one.txt', effect: 'read', cs: true, aborted: false })
  assert.equal(authorized[3].effect, 'write')
  assert.equal(authorized[3].cs, false)

  const completion = broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: { answer: 42 } })
  assert.equal(completion.kind, 'complete')
  const result = await completion.result
  assert.equal(result.status, 'completed')
  assert.deepEqual(plain(result.value), { answer: 42 })
  assert.equal(result.partial, false)
  assert.deepEqual(result.calls.map((record) => [record.callId, record.status, record.outcome.kind, record.dispatched]), [
    ['c1', 'settled', 'success', true],
    ['c2', 'settled', 'denied', false],
    ['c3', 'settled', 'success', true],
    ['c4', 'settled', 'success', true],
  ])
  assert.equal(result.calls[1].effect, 'read')
  assert.equal(result.calls[3].concurrencySafe, false)
  assert.equal(broker.state, 'closed')

  const snapshot = broker.records()
  snapshot[0].args.path = 'mutated'
  assert.equal(broker.records()[0].args.path, 'one.txt')
  assert.equal((await broker.result()).calls[0].args.path, 'one.txt')
})

test('authorization exceptions and invalid decisions fail only that call', async () => {
  const executed = []
  const broker = new PtcRunBroker({
    runId: 'run-auth',
    tools: canonicalTools,
    authorize: async (request) => {
      await Promise.resolve()
      if (request.args.path === 'throw.txt') throw new Error('policy backend unavailable')
      if (request.args.path === 'invalid.txt') return 'yes'
      return 'allow'
    },
    execute: (request) => {
      executed.push(request.args.path)
      return readResult(request.args.path)
    },
  })
  const calls = ['throw.txt', 'invalid.txt', 'good.txt'].map((path, index) => broker.receiveGuestFrame(callFrame(`c${index + 1}`, 'read_file', readArgs(path))))
  const [thrown, invalid, good] = await Promise.all(calls.map((receipt) => receipt.response))
  assert.equal(thrown.status, 'error')
  assert.equal(thrown.error.code, 'authorization-failed')
  assert.match(thrown.error.message, /policy backend unavailable/)
  assert.equal(invalid.status, 'error')
  assert.equal(invalid.error.code, 'authorization-failed')
  assert.equal(good.status, 'success')
  assert.deepEqual(executed, ['good.txt'])
  broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: null })
  const result = await broker.result()
  assert.equal(result.status, 'completed')
  assert.equal(result.value, null)
  assert.deepEqual(result.calls.map((record) => [record.status, record.outcome.kind, record.dispatched]), [
    ['settled', 'error', false],
    ['settled', 'error', false],
    ['settled', 'success', true],
  ])
})

test('guest completion closes admission immediately, rejects late frames and waits for unawaited calls to drain', async () => {
  const gate = deferred()
  const authorized = []
  const executed = []
  const broker = new PtcRunBroker({
    runId: 'run-drain',
    tools: canonicalTools,
    authorize: (request) => {
      authorized.push(request.callId)
      return 'allow'
    },
    execute: (request) => {
      executed.push(request.callId)
      return gate.promise
    },
  })
  const admitted = broker.receiveGuestFrame(callFrame('slow', 'read_file', readArgs('slow.txt')))
  assert.equal(admitted.kind, 'call-accepted')
  await flush()
  assert.deepEqual(executed, ['slow'])
  assert.equal(broker.records()[0].status, 'submitted')
  assert.equal(broker.records()[0].dispatched, true)

  const completion = broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: { final: 'value' } })
  assert.equal(completion.kind, 'complete')
  assert.equal(broker.state, 'closing')
  let settled = false
  completion.result.then(() => {
    settled = true
  })
  await flush()
  assert.equal(settled, false, 'structured completion must not resolve before admitted calls drain')

  for (const [frame, expectedCode] of [
    [callFrame('late', 'read_file', readArgs('late.txt')), 'run-closed'],
    [callFrame('slow', 'read_file', readArgs('duplicate.txt')), 'run-closed'],
    [{ protocol: 1, type: 'complete', value: 2 }, 'run-closed'],
    [{ protocol: 1, type: 'fail', error: { code: 'guest-failed', message: 'late' } }, 'run-closed'],
    [{ protocol: 1, type: 'ready' }, 'run-closed'],
  ]) {
    const receipt = broker.receiveGuestFrame(frame)
    assert.equal(receipt.kind, 'rejected')
    assert.equal(receipt.code, expectedCode)
    if (receipt.reply !== null) {
      assert.equal(parseHostFrame(receipt.reply).status, 'error')
      assert.equal(receipt.reply.error.code, expectedCode)
    }
  }
  assert.deepEqual(authorized, ['slow'])
  assert.deepEqual(executed, ['slow'])
  assert.equal(broker.records().length, 1)

  gate.resolve(readResult('slow.txt'))
  const result = await completion.result
  assert.equal(result.status, 'completed')
  assert.deepEqual(plain(result.value), { final: 'value' })
  assert.equal(result.partial, false)
  assert.equal(result.calls.length, 1)
  assert.equal(result.calls[0].status, 'settled')
  assert.deepEqual(plain(result.calls[0].outcome), { kind: 'success', value: readResult('slow.txt') })
  const afterClosed = broker.receiveGuestFrame(callFrame('after', 'read_file', readArgs('after.txt')))
  assert.equal(afterClosed.kind, 'rejected')
  assert.equal(afterClosed.code, 'run-closed')
  assert.deepEqual(executed, ['slow'])
  assert.equal(broker.state, 'closed')
})

test('guest failure closes admission, drains in-flight calls and returns the structured failure', async () => {
  const gate = deferred()
  let executeCount = 0
  const broker = new PtcRunBroker({
    runId: 'run-fail',
    tools: canonicalTools,
    authorize: () => 'allow',
    execute: () => {
      executeCount += 1
      return gate.promise
    },
  })
  broker.receiveGuestFrame(callFrame('c1', 'read_file', readArgs('a.txt')))
  await flush()
  const failure = broker.receiveGuestFrame({ protocol: 1, type: 'fail', error: { code: 'type-error', message: 'guest threw' } })
  assert.equal(failure.kind, 'fail')
  assert.equal(broker.state, 'closing')
  assert.equal(broker.receiveGuestFrame(callFrame('c2', 'read_file', readArgs('b.txt'))).code, 'run-closed')
  let settled = false
  failure.result.then(() => {
    settled = true
  })
  await flush()
  assert.equal(settled, false)
  gate.resolve(readResult('a.txt'))
  const result = await failure.result
  assert.equal(result.status, 'failed')
  assert.deepEqual(plain(result.error), { code: 'type-error', message: 'guest threw' })
  assert.equal(result.partial, false)
  assert.equal(result.calls[0].status, 'settled')
  assert.equal(executeCount, 1)
})

test('invalid completion payloads are rejected without closing or truncating', async () => {
  const broker = new PtcRunBroker({
    runId: 'run-complete',
    tools: canonicalTools,
    limits: { maxOutputBytes: 80, maxFrameBytes: 512 },
    authorize: () => 'allow',
    execute: () => readResult('ok.txt'),
  })
  const cyclic = {}
  cyclic.self = cyclic
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, cyclic, { tooLong: 'x'.repeat(100) }, undefined]) {
    const receipt = broker.receiveGuestFrame({ protocol: 1, type: 'complete', value })
    assert.equal(receipt.kind, 'rejected')
    assert.equal(receipt.code, 'invalid-frame')
    assert.equal(broker.state, 'open')
  }
  const accepted = broker.receiveGuestFrame(callFrame('c1', 'read_file', readArgs('ok.txt')))
  assert.equal(accepted.kind, 'call-accepted')
  assert.equal((await accepted.response).status, 'success')
  const completion = broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: { ok: true } })
  assert.equal(completion.kind, 'complete')
  const result = await completion.result
  assert.equal(result.status, 'completed')
  assert.deepEqual(plain(result.value), { ok: true })
  const empty = new PtcRunBroker({ runId: 'run-empty', tools: [], authorize: () => 'allow', execute: () => null })
  const done = empty.receiveGuestFrame({ protocol: 1, type: 'complete', value: [] })
  assert.equal((await done.result).status, 'completed')
  assert.equal((await done.result).calls.length, 0)
})

test('maxCalls counts admitted calls including denied ones and rejected calls consume nothing', async () => {
  const authorized = []
  const executed = []
  const broker = new PtcRunBroker({
    runId: 'run-limit',
    tools: canonicalTools,
    limits: { maxCalls: 2 },
    authorize: (request) => {
      authorized.push(request.callId)
      return request.args.path === 'deny.txt' ? 'deny' : 'allow'
    },
    execute: (request) => {
      executed.push(request.callId)
      return readResult(request.args.path)
    },
  })
  const c1 = broker.receiveGuestFrame(callFrame('c1', 'read_file', readArgs('deny.txt')))
  assert.equal((await c1.response).error.code, 'denied')
  const bad = broker.receiveGuestFrame(callFrame('bad', 'read_file', { path: 'x', extra: 1 }))
  assert.equal(bad.code, 'invalid-arguments')
  const unknown = broker.receiveGuestFrame(callFrame('unknown', 'missing', {}))
  assert.equal(unknown.code, 'unknown-tool')
  const c2 = broker.receiveGuestFrame(callFrame('c2', 'read_file', readArgs('allow.txt')))
  assert.equal(c2.kind, 'call-accepted')
  const c3 = broker.receiveGuestFrame(callFrame('c3', 'read_file', readArgs('third.txt')))
  assert.equal(c3.kind, 'rejected')
  assert.equal(c3.code, 'call-limit')
  assert.equal(c3.callId, 'c3')
  assert.equal(c3.reply.error.code, 'call-limit')
  assert.equal((await c2.response).status, 'success')
  assert.deepEqual(authorized, ['c1', 'c2'])
  assert.deepEqual(executed, ['c2'])
  broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: 'done' })
  const result = await broker.result()
  assert.equal(result.status, 'completed')
  assert.equal(result.calls.length, 2)
  assert.deepEqual(result.calls.map((record) => record.outcome.kind), ['denied', 'success'])
})

test('handler failures and invalid results settle that call as typed errors', async () => {
  const broker = new PtcRunBroker({
    runId: 'run-results',
    tools: canonicalTools,
    limits: { maxOutputBytes: 96, maxFrameBytes: 2048, maxStructuredStringLength: 64 },
    authorize: () => 'allow',
    execute: async (request) => {
      await Promise.resolve()
      switch (request.args.path) {
        case 'extra.txt':
          return { content: 'ok', extra: true }
        case 'nan.txt':
          return Number.NaN
        case 'type.txt':
          return { content: 7 }
        case 'long.txt':
          return { content: 'x'.repeat(90) }
        case 'throw.txt':
          throw new Error('disk exploded')
        case 'throw-long.txt':
          throw new Error('e'.repeat(100))
        case 'throw-empty.txt':
          throw new Error('')
        default:
          return readResult(request.args.path)
      }
    },
  })
  const paths = ['extra.txt', 'nan.txt', 'type.txt', 'long.txt', 'throw.txt', 'throw-long.txt', 'throw-empty.txt', 'ok.txt']
  const receipts = paths.map((path, index) => broker.receiveGuestFrame(callFrame(`c${index + 1}`, 'read_file', readArgs(path))))
  const frames = await Promise.all(receipts.map((receipt) => receipt.response))
  for (let index = 0; index < paths.length - 1; index += 1) {
    assert.equal(frames[index].status, 'error', paths[index])
    assert.equal(frames[index].error.code, paths[index].startsWith('throw') ? 'tool-error' : 'invalid-result', paths[index])
  }
  assert.match(frames[4].error.message, /disk exploded/)
  assert.equal(frames[4].error.code, 'tool-error')
  assert.equal(frames[5].error.message, 'Tool execution failed.', 'an over-limit message is replaced, not truncated')
  assert.equal(frames[6].error.message, 'Tool execution failed.')
  assert.equal(frames[7].status, 'success')
  assert.ok(frames.every((frame) => frame.error === undefined || frame.error.message.length <= 64))
  broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: 'finished' })
  const result = await broker.result()
  assert.equal(result.status, 'completed')
  assert.equal(result.value, 'finished')
  assert.deepEqual(result.calls.map((record) => record.outcome.kind), ['error', 'error', 'error', 'error', 'error', 'error', 'error', 'success'])
  assert.ok(result.calls.slice(0, 7).every((record) => record.dispatched && record.status === 'settled'))
  assert.equal(result.calls[0].outcome.error.code, 'invalid-result')
  assert.equal(result.calls[4].outcome.error.code, 'tool-error')
})

test('cancellation of pending calls never dispatches; cancellation of submitted calls reports the real outcome', async () => {
  const authGate = deferred()
  const resolveGate = deferred()
  const executed = []
  const signals = []
  let sideEffects = 0
  const broker = new PtcRunBroker({
    runId: 'run-cancel',
    tools: canonicalTools,
    authorize: (request) => (request.args.path === 'authorize.txt' ? authGate.promise : 'allow'),
    execute: (request, signal) => {
      executed.push(request.args.path)
      signals.push(signal)
      sideEffects += 1
      if (request.args.path === 'reject.txt') {
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted by signal')), { once: true })
        })
      }
      if (request.args.path === 'resolve.txt') return resolveGate.promise
      return readResult(request.args.path)
    },
  })
  const pending = broker.receiveGuestFrame(callFrame('c1', 'read_file', readArgs('authorize.txt')))
  await flush()
  assert.equal(broker.records()[0].status, 'pending')
  const cancelFrame = broker.cancelCall('c1', 'cancelled')
  assert.deepEqual(plain(parseHostFrame(cancelFrame)), { protocol: 1, type: 'cancel', callId: 'c1', reason: 'cancelled' })
  assert.equal(await pending.response, null)
  assert.deepEqual(plain(broker.records()[0].outcome), { kind: 'abandoned', dispatched: false, reason: 'cancelled' })
  assert.equal(broker.records()[0].status, 'abandoned')
  assert.equal(broker.records()[0].dispatched, false)
  assert.equal(signals.length, 0)
  authGate.resolve('allow')
  await flush()
  assert.deepEqual(executed, [], 'an abandoned pending call cannot dispatch later')
  assert.equal(broker.records()[0].outcome.dispatched, false)
  assert.equal(broker.cancelCall('c1'), null)
  assert.equal(broker.cancelCall('missing'), null)

  const rejecting = broker.receiveGuestFrame(callFrame('c2', 'read_file', readArgs('reject.txt')))
  await flush()
  assert.equal(broker.cancelCall('c2', 'timeout').reason, 'timeout')
  const rejectedFrame = await rejecting.response
  assert.equal(rejectedFrame.status, 'error')
  assert.equal(rejectedFrame.error.code, 'cancelled')
  assert.equal(signals[0].aborted, true)
  assert.deepEqual(plain(broker.records()[1].outcome), { kind: 'cancelled', reason: 'timeout' })
  assert.equal(broker.records()[1].status, 'settled')
  assert.equal(broker.records()[1].dispatched, true)
  assert.equal(sideEffects, 1, 'cancellation does not roll back a dispatched side effect')
  assert.equal(broker.cancelCall('c2'), null)

  const resolving = broker.receiveGuestFrame(callFrame('c3', 'read_file', readArgs('resolve.txt')))
  await flush()
  assert.equal(broker.cancelCall('c3', 'cancelled').reason, 'cancelled')
  assert.equal(signals[1].aborted, true)
  assert.equal(broker.records()[2].status, 'submitted', 'a submitted handler that ignores abort is still running')
  resolveGate.resolve(readResult('resolve.txt'))
  const successFrame = await resolving.response
  assert.equal(successFrame.status, 'success')
  assert.deepEqual(plain(broker.records()[2].outcome), { kind: 'success', value: readResult('resolve.txt') })
  assert.equal(broker.records()[2].status, 'settled')
  assert.equal(broker.records()[2].outcome.kind, 'success', 'a handler that resolved after abort is reported as success, not cancelled')
  assert.equal(sideEffects, 2)

  const completion = broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: 'cancellation checked' })
  const result = await completion.result
  assert.equal(result.status, 'completed')
  assert.equal(result.partial, false)
  assert.deepEqual(result.calls.map((record) => [record.callId, record.status, record.outcome.kind, record.dispatched]), [
    ['c1', 'abandoned', 'abandoned', false],
    ['c2', 'settled', 'cancelled', true],
    ['c3', 'settled', 'success', true],
  ])
})

test('host revoke closes admission, aborts and drains by default, and reports explicit partial outcomes on force abandon', async () => {
  const gate = deferred()
  let sideEffects = 0
  let observedAbort = false
  const broker = new PtcRunBroker({
    runId: 'run-revoke',
    tools: canonicalTools,
    authorize: () => 'allow',
    execute: (request, signal) => {
      sideEffects += 1
      signal.addEventListener('abort', () => {
        observedAbort = true
      }, { once: true })
      if (request.args.path === 'honour.txt') {
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
        })
      }
      return gate.promise
    },
  })
  const honour = broker.receiveGuestFrame(callFrame('c1', 'read_file', readArgs('honour.txt')))
  await flush()
  const revokeFrame = broker.revoke('cancelled')
  assert.deepEqual(plain(parseHostFrame(revokeFrame)), { protocol: 1, type: 'revoke', reason: 'cancelled' })
  assert.equal(broker.state, 'closing')
  assert.equal(broker.receiveGuestFrame(callFrame('late', 'read_file', readArgs('late.txt'))).code, 'run-closed')
  assert.equal(observedAbort, true)
  const stopped = await honour.response
  assert.equal(stopped.error.code, 'cancelled')
  let result = await broker.result()
  assert.equal(result.status, 'cancelled')
  assert.equal(result.reason, 'cancelled')
  assert.equal(result.partial, false)
  assert.deepEqual(result.calls.map((record) => [record.status, record.outcome.kind, record.dispatched]), [
    ['settled', 'cancelled', true],
  ])
  assert.equal(sideEffects, 1, 'revocation cannot undo a side effect that already occurred')

  const gate2 = deferred()
  const broker2 = new PtcRunBroker({
    runId: 'run-force',
    tools: canonicalTools,
    authorize: () => 'allow',
    execute: () => {
      sideEffects += 1
      return gate2.promise
    },
  })
  const stuck = broker2.receiveGuestFrame(callFrame('c1', 'read_file', readArgs('stuck.txt')))
  await flush()
  broker2.revoke('shutdown')
  let early = false
  broker2.result().then(() => {
    early = true
  })
  await flush()
  assert.equal(early, false, 'drain is the default even when the handler ignores abort')
  assert.equal(broker2.records()[0].status, 'submitted')
  broker2.revoke('shutdown', { abandonInFlight: true })
  assert.equal(await stuck.response, null)
  result = await broker2.result()
  assert.equal(result.status, 'cancelled')
  assert.equal(result.reason, 'shutdown')
  assert.equal(result.partial, true)
  assert.deepEqual(plain(result.calls[0].outcome), { kind: 'abandoned', dispatched: true, reason: 'shutdown' })
  assert.equal(result.calls[0].status, 'abandoned')
  assert.equal(result.calls[0].dispatched, true)
  gate2.resolve(readResult('stuck.txt'))
  await flush()
  assert.equal(result.calls[0].status, 'abandoned', 'late settlement never rewrites the result snapshot')
  const after = await broker2.result()
  assert.equal(after, result)
  assert.equal(after.calls[0].ignoredSettlement, false, 'the already-resolved result is an immutable snapshot from before the late settlement')
  assert.equal(broker2.records()[0].ignoredSettlement, true)
  assert.equal(broker2.records()[0].status, 'abandoned')
  assert.equal(broker2.records()[0].outcome.kind, 'abandoned')
  assert.equal(sideEffects, 2)
  assert.equal(broker2.revoke('again').type, 'revoke')
  assert.equal(broker2.state, 'closed')
})

test('a guest completion accepted before force abandon keeps completed status with partial outcomes flagged', async () => {
  const gate = deferred()
  const broker = new PtcRunBroker({
    runId: 'run-partial',
    tools: canonicalTools,
    authorize: () => 'allow',
    execute: () => gate.promise,
  })
  broker.receiveGuestFrame(callFrame('c1', 'read_file', readArgs('slow.txt')))
  await flush()
  const completion = broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: { guest: 'finished' } })
  assert.equal(completion.kind, 'complete')
  let done = false
  completion.result.then(() => {
    done = true
  })
  await flush()
  assert.equal(done, false)
  broker.revoke('timeout', { abandonInFlight: true })
  const result = await completion.result
  assert.equal(result.status, 'completed')
  assert.deepEqual(plain(result.value), { guest: 'finished' })
  assert.equal(result.partial, true)
  assert.equal(result.calls[0].status, 'abandoned')
  assert.equal(result.calls[0].dispatched, true)
  assert.equal(result.calls[0].outcome.kind, 'abandoned')
  gate.resolve(readResult('slow.txt'))
  await flush()
  assert.equal(broker.records()[0].ignoredSettlement, true)
  assert.equal((await completion.result).calls[0].status, 'abandoned')
})

test('replay projection is pure, clones its input and never executes callbacks', async () => {
  let authorizeCalls = 0
  let executeCalls = 0
  const broker = new PtcRunBroker({
    runId: 'run-replay',
    tools: canonicalTools,
    authorize: (request) => {
      authorizeCalls += 1
      return request.args.path === 'deny.txt' ? 'deny' : 'allow'
    },
    execute: async (request) => {
      executeCalls += 1
      if (request.args.path === 'bad.txt') return { content: 'x', extra: true }
      if (request.args.path === 'throw.txt') throw new Error('failed')
      return readResult(request.args.path)
    },
  })
  const paths = ['ok.txt', 'deny.txt', 'bad.txt', 'throw.txt']
  const receipts = paths.map((path, index) => broker.receiveGuestFrame(callFrame(`c${index + 1}`, 'read_file', readArgs(path))))
  await Promise.all(receipts.map((receipt) => receipt.response))
  broker.receiveGuestFrame(callFrame('c5', 'write_file', { path: 'out.txt', text: 'x' }))
  await flush()
  broker.receiveGuestFrame({ protocol: 1, type: 'complete', value: { ok: true } })
  const result = await broker.result()
  assert.equal(authorizeCalls, 5)
  assert.equal(executeCalls, 4)
  const before = JSON.stringify(plain(result))
  const projection = projectReplay(result)
  assert.equal(authorizeCalls, 5, 'replay does not authorize')
  assert.equal(executeCalls, 4, 'replay does not execute')
  assert.equal(projection.runId, 'run-replay')
  assert.equal(projection.status, 'completed')
  assert.equal(projection.partial, false)
  assert.deepEqual(projection.entries.map((entry) => [entry.callId, entry.tool, entry.effect, entry.concurrencySafe, entry.dispatched, entry.status]), [
    ['c1', 'read_file', 'read', true, true, 'success'],
    ['c2', 'read_file', 'read', true, false, 'denied'],
    ['c3', 'read_file', 'read', true, true, 'error'],
    ['c4', 'read_file', 'read', true, true, 'error'],
    ['c5', 'write_file', 'write', false, true, 'success'],
  ])
  assert.deepEqual(plain(projection.entries[0].value), readResult('ok.txt'))
  assert.equal(projection.entries[1].value, undefined)
  assert.deepEqual(plain(projection.entries[2].error), { code: 'invalid-result', message: 'unexpected property: extra at $.value.extra' })
  assert.deepEqual(plain(projection.entries[3].error), { code: 'tool-error', message: 'failed' })
  const projectionBefore = JSON.stringify(plain(projection))
  projection.entries[0].value.content = 'mutated projection'
  const second = projectReplay(result)
  assert.equal(JSON.stringify(plain(second)), projectionBefore, 'replaying the same result again yields a fresh equal projection')
  assert.deepEqual(plain(second.entries[0].value), readResult('ok.txt'))
  assert.equal(JSON.stringify(plain(result)), before, 'result and call records are unchanged by replay')
  assert.equal(authorizeCalls, 5)
  assert.equal(executeCalls, 4)
})

test('broker constructor validates run id, callbacks, limits and descriptors', () => {
  const callbacks = { authorize: () => 'allow', execute: () => null }
  expectCode(() => new PtcRunBroker({ runId: '../run', tools: canonicalTools, ...callbacks }), 'INVALID_NAME')
  expectCode(() => new PtcRunBroker({ runId: 'run', tools: canonicalTools, authorize: null, execute: () => null }), 'INVALID_FRAME')
  expectCode(() => new PtcRunBroker({ runId: 'run', tools: canonicalTools, authorize: () => 'allow', execute: null }), 'INVALID_FRAME')
  expectCode(() => new PtcRunBroker({ runId: 'run', tools: [readFileTool, writeFileTool], ...callbacks, limits: { maxCalls: 0 } }), 'INVALID_LIMIT')
  expectCode(() => new PtcRunBroker({ runId: 'run', tools: [{ ...readFileTool, concurrencySafe: undefined }], ...callbacks }), 'INVALID_DESCRIPTOR')
  expectCode(() => new PtcRunBroker({ runId: 'run', tools: canonicalTools, ...callbacks }).cancelCall('bad id'), 'INVALID_NAME')
  const broker = new PtcRunBroker({ runId: 'run', tools: canonicalTools, ...callbacks })
  expectCode(() => broker.cancelCall('c1', 'Bad Reason'), 'INVALID_NAME')
  expectCode(() => broker.revoke('Bad Reason'), 'INVALID_NAME')
  expectCode(() => broker.revoke('ok', { extra: true }), 'INVALID_VALUE')
  expectCode(() => broker.revoke('ok', { abandonInFlight: 'yes' }), 'INVALID_VALUE')
})
