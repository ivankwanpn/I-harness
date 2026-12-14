import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const { test } =
  process.env.VITEST === 'true' && process.env.VITEST_WORKER_ID !== undefined
    ? await import('vitest')
    : await import('node:test')
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runWithToolRetry } from '@ih-neo/tool-retry'

const identity = Object.freeze({
  operation: 'read-editor-source',
  source: 'fixture:example.ts',
  version: 'snapshot-1',
})
const transient = { kind: 'transient' }

function errno(code) {
  return Object.assign(new Error(code), { code })
}

function fixture(operation, policyOverrides = {}, options = {}) {
  const controller = new AbortController()
  const attempts = []
  const delays = []
  const invoke = () =>
    runWithToolRetry({
      operation(context) {
        attempts.push(context)
        return operation(context)
      },
      signal: controller.signal,
      policy: {
        scope: 'read-only',
        identity,
        getCurrentIdentity: () => identity,
        maxRetries: 2,
        classify: (error) => {
          return ['EBUSY', 'EAGAIN'].includes(error?.code) ? transient : { kind: 'terminal' }
        },
        initialDelayMs: 10,
        maxDelayMs: 25,
        ...policyOverrides,
      },
      delay: (ms, signal) => {
        assert.equal(signal, controller.signal)
        delays.push(ms)
      },
      ...options,
    })
  return { invoke, controller, attempts, delays }
}

async function sourceFixture(t) {
  const directory = await mkdtemp(join(process.env.TOOL_RETRY_TEST_TMP ?? tmpdir(), 'tool-retry-'))
  const path = join(directory, 'example.ts')
  await writeFile(path, 'export const answer = 42\n')
  ;(t.after ?? t.onTestFinished).call(t, async () => {
    await unlink(path)
    await rmdir(directory)
  })
  return { directory, path }
}

test('Windows-style EBUSY and EAGAIN recover against one synthetic source', async (t) => {
  const { path } = await sourceFixture(t)
  const busy = errno('EBUSY')
  const again = errno('EAGAIN')
  const seen = []
  const { invoke, attempts, delays, controller } = fixture(
    ({ attempt, signal }) => {
      if (attempt === 1) throw busy
      if (attempt === 2) return Promise.reject(again)
      return readFile(path, { encoding: 'utf8', signal })
    },
    {},
    {
      onAttemptSettled: (settlement) => {
        seen.push(settlement)
      },
    },
  )

  const result = await invoke()
  assert.equal(result.status, 'succeeded')
  assert.equal(result.value, 'export const answer = 42\n')
  assert.equal(result.attempts, 3)
  assert.equal(result.lastFailure.attempt, 2)
  assert.equal(result.lastFailure.error, again)
  assert.deepEqual(delays, [10, 20])
  assert.deepEqual(
    attempts.map((context) => context.attempt),
    [1, 2, 3],
  )
  for (const context of attempts) {
    assert.equal(context.identity, result.identity)
    assert.deepEqual(context.identity, identity)
    assert.equal(context.signal, controller.signal)
    assert.ok(Object.isFrozen(context.identity))
  }
  assert.deepEqual(
    seen.map((entry) => entry.status),
    ['failed', 'failed', 'succeeded'],
  )
  assert.equal(seen[0].error, busy)
  assert.equal(seen[2].value, result.value)
})

test('caller-selected retry count bounds a custom idempotent classifier and preserves the final error', async () => {
  const errors = [Symbol('first'), Symbol('second'), Symbol('third'), Symbol('last')]
  const classified = []
  const { invoke, delays } = fixture(
    ({ attempt }) => {
      throw errors[attempt - 1]
    },
    {
      scope: 'idempotent',
      maxRetries: 3,
      classify: (error, { attempt }) => {
        classified.push([error, attempt])
        return transient
      },
    },
  )
  const result = await invoke()
  assert.equal(result.status, 'failed')
  assert.equal(result.reason, 'operation-error')
  assert.equal(result.attempts, 4)
  assert.equal(result.lastFailure.error, errors[3])
  assert.deepEqual(classified, [
    [errors[0], 1],
    [errors[1], 2],
    [errors[2], 3],
  ])
  assert.deepEqual(delays, [10, 20, 25])
})

test('zero retries bypasses classification and preserves even a thrown undefined', async () => {
  const { invoke, delays } = fixture(
    () => {
      throw undefined
    },
    {
      maxRetries: 0,
      classify: () => assert.fail('classification after exhausted budget'),
    },
  )
  const result = await invoke()
  assert.equal(result.status, 'failed')
  assert.equal(result.attempts, 1)
  assert.deepEqual(result.lastFailure, { attempt: 1, error: undefined })
  assert.deepEqual(delays, [])
})

test('a genuine missing source and a permission-denied read remain terminal with an eager classifier', async (t) => {
  const { path, directory } = await sourceFixture(t)
  const missing = join(directory, 'missing.ts')
  let original
  const { invoke, delays } = fixture(
    async () => {
      try {
        return await readFile(missing)
      } catch (error) {
        original = error
        throw error
      }
    },
    { classify: () => assert.fail('ENOENT reached classifier') },
  )
  const result = await invoke()
  assert.equal(result.reason, 'operation-error')
  assert.equal(result.attempts, 1)
  assert.equal(result.lastFailure.error, original)
  assert.equal(original.code, 'ENOENT')
  assert.deepEqual(delays, [])

  // Restrict the child process to the package entry so the synthetic source is genuinely unreadable.
  const entry = pathToFileURL(createRequire(import.meta.url).resolve('@ih-neo/tool-retry')).href
  const script = `
    import assert from 'node:assert/strict'
    import { readFile } from 'node:fs/promises'
    import { runWithToolRetry } from ${JSON.stringify(entry)}
    const identity = { operation: 'read', source: 'fixture', version: 'one' }
    let original
    const result = await runWithToolRetry({
      operation: () => readFile(${JSON.stringify(path)}).catch((error) => {
        original = error
        throw error
      }),
      signal: new AbortController().signal,
      policy: {
        scope: 'read-only', identity, getCurrentIdentity: () => identity,
        maxRetries: 2, initialDelayMs: 1, maxDelayMs: 2,
        classify: () => assert.fail('permission denial reached classifier'),
      },
      delay: () => assert.fail('unexpected delay'),
    })
    assert.equal(result.reason, 'operation-error')
    assert.equal(result.attempts, 1)
    assert.equal(result.lastFailure.error, original)
    assert.equal(original.code, 'ERR_ACCESS_DENIED')
  `
  execFileSync(
    process.execPath,
    ['--permission', '--allow-fs-read=' + fileURLToPath(entry), '--input-type=module', '--eval', script],
    { cwd: directory, timeout: 5000 },
  )
})

test('known invalid-input, permission and abort errors cannot be overridden', async () => {
  for (const error of [
    errno('EACCES'),
    errno('EPERM'),
    errno('ESTALE'),
    errno('ERR_INVALID_ARG_TYPE'),
    new TypeError('invalid'),
    new DOMException('cancelled', 'AbortError'),
  ]) {
    const { invoke, delays } = fixture(
      () => {
        throw error
      },
      {
        classify: () => assert.fail('terminal error reached classifier'),
      },
    )
    const result = await invoke()
    assert.equal(result.reason, 'operation-error')
    assert.equal(result.lastFailure.error, error)
    assert.equal(result.attempts, 1)
    assert.deepEqual(delays, [])
  }
})

test('every non-transient classification stops on the original failure', async () => {
  const failure = errno('EBUSY')
  for (const kind of [
    'terminal',
    'authority',
    'invalid-input',
    'stale',
    'dispatch-unknown',
    'side-effects',
    'provider-retry',
    'unrecognized',
  ]) {
    const { invoke, delays } = fixture(
      () => {
        throw failure
      },
      { classify: () => ({ kind }) },
    )
    const result = await invoke()
    assert.equal(result.reason, 'operation-error')
    assert.equal(result.attempts, 1)
    assert.equal(result.lastFailure.error, failure)
    assert.deepEqual(delays, [])
  }
})

test('supplied relative and absolute backoff are minimums on one classified failure', async () => {
  let now = 1000
  const { invoke, delays } = fixture(
    ({ attempt }) => {
      if (attempt < 3) throw errno('EBUSY')
      return 'read'
    },
    {
      maxDelayMs: 50,
      classify: (_, { attempt }) =>
        attempt === 1
          ? { kind: 'transient', retryAfterMs: 12.5, retryAtMs: 1017 }
          : { kind: 'transient', retryAfterMs: 24.5, retryAtMs: 1010 },
    },
    { now: () => now++ },
  )
  assert.equal((await invoke()).status, 'succeeded')
  assert.deepEqual(delays, [17, 25])
  assert.equal(now, 1002)
})

test('a supplied delay beyond the cap ends the run without waiting early or losing the error', async () => {
  const failure = errno('EBUSY')
  const { invoke, delays } = fixture(
    () => {
      throw failure
    },
    {
      classify: () => ({ kind: 'transient', retryAfterMs: 25.01 }),
    },
  )
  const result = await invoke()
  assert.equal(result.reason, 'retry-delay-exceeds-limit')
  assert.equal(result.lastFailure.error, failure)
  assert.equal(result.attempts, 1)
  assert.deepEqual(delays, [])
})

test('a changed operation, source, version or revoked scope prevents replay', async () => {
  for (const changed of [
    { ...identity, operation: 'another-operation' },
    { ...identity, source: 'another-source' },
    { ...identity, version: 'snapshot-2' },
    undefined,
  ]) {
    let current = { ...identity }
    const originalIdentity = current
    const failure = errno('EBUSY')
    const { invoke } = fixture(
      () => {
        throw failure
      },
      {
        identity: originalIdentity,
        getCurrentIdentity: () => current,
      },
      {
        delay: () => {
          Object.assign(originalIdentity, changed)
          current = changed
        },
      },
    )
    const result = await invoke()
    assert.equal(result.reason, 'identity-changed')
    assert.equal(result.attempts, 1)
    assert.equal(result.lastFailure.error, failure)
    assert.deepEqual(result.identity, identity)
  }
})

test('a stale initial binding prevents the first attempt', async () => {
  const { invoke } = fixture(() => assert.fail('unexpected dispatch'), {
    getCurrentIdentity: () => undefined,
  })
  const result = await invoke()
  assert.equal(result.reason, 'identity-changed')
  assert.equal(result.attempts, 0)
  assert.equal(result.lastFailure, undefined)
})

test('pre-cancellation skips identity and operation checks', async () => {
  const { invoke, controller } = fixture(() => assert.fail('unexpected dispatch'), {
    getCurrentIdentity: () => assert.fail('unexpected identity check'),
  })
  const reason = new Error('already cancelled')
  controller.abort(reason)
  const result = await invoke()
  assert.equal(result.status, 'cancelled')
  assert.equal(result.reason, reason)
  assert.equal(result.attempts, 0)
})

test(
  'abort during an injected backoff stops promptly and preserves the previous failure',
  { timeout: 1000 },
  async () => {
    const abort = new AbortController()
    const reason = new Error('editor closed')
    const failure = errno('EAGAIN')
    const entered = Promise.withResolvers()
    const { invoke } = fixture(
      () => {
        throw failure
      },
      {},
      {
        signal: abort.signal,
        delay: (_, signal) => {
          assert.equal(signal, abort.signal)
          entered.resolve()
          return new Promise(() => {})
        },
      },
    )
    const run = invoke()
    await entered.promise
    abort.abort(reason)
    const result = await run
    assert.equal(result.status, 'cancelled')
    assert.equal(result.reason, reason)
    assert.equal(result.attempts, 1)
    assert.equal(result.lastFailure.error, failure)
  },
)

test(
  'abort cancels the built-in timer and stale waits cannot start an attempt',
  { timeout: 1000 },
  async () => {
    const classified = Promise.withResolvers()
    const failure = errno('EBUSY')
    const { invoke, controller } = fixture(
      () => {
        throw failure
      },
      {
        initialDelayMs: 60_000,
        maxDelayMs: 60_000,
        classify: () => {
          classified.resolve()
          return transient
        },
      },
      { delay: undefined },
    )
    const run = invoke()
    await classified.promise
    await new Promise((resolve) => setImmediate(resolve))
    controller.abort('closed')
    const result = await run
    assert.equal(result.status, 'cancelled')
    assert.equal(result.reason, 'closed')
    assert.equal(result.attempts, 1)
    assert.equal(result.lastFailure.error, failure)
  },
)

test('cancellation during execution waits for settlement and suppresses classification of a failure', async () => {
  const started = Promise.withResolvers()
  const settlement = Promise.withResolvers()
  const { invoke, controller } = fixture(
    () => {
      started.resolve()
      return settlement.promise
    },
    { classify: () => assert.fail('cancelled operation was classified') },
  )
  const failure = errno('EBUSY')
  const run = invoke()
  await started.promise
  controller.abort('cancelled')
  settlement.reject(failure)
  const result = await run
  assert.equal(result.status, 'cancelled')
  assert.equal(result.reason, 'cancelled')
  assert.equal(result.attempts, 1)
  assert.equal(result.lastFailure.error, failure)
})

test('any resolved result is kept by reference even if the caller aborts and its observer fails', async () => {
  const value = { isError: true }
  const observerError = new Error('observer rejected')
  const { invoke, controller, delays } = fixture(
    () => {
      controller.abort('closed during operation')
      return value
    },
    { classify: () => assert.fail('resolved result was classified') },
    {
      onAttemptSettled: async (settlement) => {
        assert.equal(settlement.status, 'succeeded')
        assert.equal(settlement.value, value)
        throw observerError
      },
    },
  )
  const result = await invoke()
  assert.equal(result.status, 'succeeded')
  assert.equal(result.value, value)
  assert.equal(result.attempts, 1)
  assert.equal(result.lastFailure, undefined)
  assert.equal(result.observerFailure.error, observerError)
  assert.deepEqual(delays, [])
})

test('observer failure after a failed attempt remains separate and prevents another start', async () => {
  const failure = errno('EBUSY')
  const observerError = new Error('observer threw')
  const { invoke, delays } = fixture(
    () => {
      throw failure
    },
    {
      classify: () => assert.fail('attempt was classified after observer failure'),
    },
    {
      onAttemptSettled: () => {
        throw observerError
      },
    },
  )
  const result = await invoke()
  assert.equal(result.status, 'failed')
  assert.equal(result.reason, 'observer-error')
  assert.equal(result.attempts, 1)
  assert.equal(result.lastFailure.error, failure)
  assert.equal(result.observerFailure.error, observerError)
  assert.deepEqual(delays, [])
})

test('broken policy hooks, malformed hints and delay rejections are control failures', async () => {
  const failure = errno('EBUSY')
  const controlError = new Error('hook failed')
  for (const [policy, options, stage, expectedError = controlError] of [
    [
      {
        classify: () => {
          throw controlError
        },
      },
      {},
      'classify',
    ],
    [{}, { delay: () => Promise.reject(controlError) }, 'backoff'],
    [
      { classify: () => ({ kind: 'transient', retryAtMs: 123 }) },
      {
        now: () => {
          throw controlError
        },
      },
      'backoff',
    ],
    [{ classify: () => ({ kind: 'transient', retryAfterMs: -1 }) }, {}, 'backoff', RangeError],
  ]) {
    const { invoke } = fixture(
      () => {
        throw failure
      },
      policy,
      options,
    )
    const result = await invoke()
    assert.equal(result.reason, 'control-error')
    assert.equal(result.attempts, 1)
    assert.equal(result.stage, stage)
    assert.equal(result.lastFailure.error, failure)
    if (expectedError === RangeError) {
      assert.ok(result.error instanceof RangeError)
    } else {
      assert.equal(result.error, expectedError)
    }
  }

  let checks = 0
  const { invoke } = fixture(
    () => {
      throw failure
    },
    {
      getCurrentIdentity: () => {
        if (checks++ === 0) return identity
        throw controlError
      },
    },
  )
  const result = await invoke()
  assert.equal(result.reason, 'control-error')
  assert.equal(result.stage, 'identity')
  assert.equal(result.attempts, 1)
  assert.equal(result.error, controlError)
  assert.equal(result.lastFailure.error, failure)
})

test('invalid retry admission rejects before the operation can start', async () => {
  for (const overrides of [
    { scope: 'write' },
    { scope: undefined },
    { identity: { ...identity, version: '' } },
    { classify: undefined },
    { maxRetries: Infinity },
    { maxRetries: -1 },
    { maxRetries: 1.5 },
    { maxDelayMs: 2_147_483_648 },
    { initialDelayMs: 26 },
  ]) {
    const { invoke, attempts } = fixture(() => assert.fail('invalid setup ran operation'), overrides)
    await assert.rejects(invoke, { name: /^(TypeError|RangeError)$/ })
    assert.equal(attempts.length, 0)
  }
})
