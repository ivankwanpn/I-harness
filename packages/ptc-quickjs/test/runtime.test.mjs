import { afterEach, describe, expect, test } from 'vitest'
import { createQuickJsPtcRuntime } from '../src/index.ts'

const TEST_TOOLS = [
  {
    name: 'add',
    description: 'Add two integers.',
    effect: 'read',
    concurrencySafe: true,
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'integer' }, b: { type: 'integer' } },
      required: ['a', 'b'],
    },
    outputSchema: {
      type: 'object',
      properties: { sum: { type: 'integer' } },
      required: ['sum'],
    },
  },
  {
    name: 'echo',
    description: 'Echo text.',
    effect: 'read',
    concurrencySafe: true,
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    outputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
  {
    name: 'hold',
    description: 'Wait for a host-controlled release.',
    effect: 'read',
    concurrencySafe: true,
    inputSchema: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
    },
  },
  {
    name: 'read_file',
    description: 'Read a named test file.',
    effect: 'read',
    concurrencySafe: true,
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    outputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'explode',
    description: 'Throw a host error.',
    effect: 'read',
    concurrencySafe: true,
    inputSchema: { type: 'object', additionalProperties: true },
  },
]

function defaultHandlers(overrides = {}) {
  return {
    add: async ({ args }) => ({ sum: args.a + args.b }),
    echo: async ({ args }) => ({ text: args.text }),
    hold: async ({ args }) => ({ label: args.label }),
    read_file: async ({ args }) => ({ path: args.path, content: `content:${args.path}` }),
    explode: async () => {
      throw new Error('host exploded')
    },
    ...overrides,
  }
}

const runtimes = []
function makeRuntime(overrides = {}) {
  const runtime = createQuickJsPtcRuntime({
    tools: TEST_TOOLS,
    handlers: defaultHandlers(overrides.handlers),
    authorize: overrides.authorize ?? (() => 'allow'),
    ...(overrides.limits ? { limits: overrides.limits } : {}),
    ...(overrides.execution ? { execution: overrides.execution } : {}),
    ...(overrides.scheduler ? { scheduler: overrides.scheduler } : {}),
  })
  runtimes.push(runtime)
  return runtime
}

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    try {
      await runtime.dispose()
    } catch {
      // test cleanup only
    }
  }
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitFor(predicate, label, timeoutMs = 4000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

describe('real QuickJS guest execution through generated SDK', () => {
  test('only successful results posted in this run count as delivered', async () => {
    const observed = []
    const runtime = makeRuntime({ handlers: {
      echo: ({ callId, args }, _signal, sentResult) => {
        observed.push([sentResult('c1'), sentResult('c2'), sentResult(callId)])
        return args.text === 'reject' ? { text: 42 } : args
      },
    } })
    const result = await runtime.run({ code: `
      await tools.echo({ text: "first" })
      try { await tools.echo({ text: "reject" }) } catch {}
      return await tools.echo({ text: "last" })
    ` })
    expect(result.status).toBe('completed')
    expect(result.calls[1].outcome).toMatchObject({ kind: 'error', error: { code: 'invalid-result' } })
    expect((await runtime.run({ code: 'return await tools.echo({ text: "fresh" })' })).status).toBe('completed')
    expect(observed).toEqual([
      [false, false, false], [true, false, false], [true, false, false], [false, false, false],
    ])
  })

  test('erases types in the worker, captures snapshots and never revisits a tool on a syntax error', async () => {
    const seen = []
    const runtime = makeRuntime({ execution: { timeoutMs: 5000 }, authorize: (r) => {
      seen.push(r.tool)
      return 'allow'
    } })
    const typed = (code) => runtime.run({ language: 'typescript', code })
    const result = await typed([
      "type RecordRow = { sum: number }",
      "const answer: RecordRow = await tools.add({a:3,b:4})",
      "inspect(answer); answer.sum++",
      "console.log(answer.sum, typeof process, typeof require, typeof fetch)",
    ].join('\n'))
    expect(result).toMatchObject({ status: 'completed', value: [{ sum: 7 }, 8, 'undefined', 'undefined', 'undefined'] })
    expect(await typed('return 8 as number')).toMatchObject({ status: 'completed', value: 8 })
    expect(await typed('await tools.add({a:1,b:1}); enum Bad { Unexpected }'))
      .toMatchObject({ status: 'failed', error: { code: 'compile-error' } })
    expect(seen).toEqual(['add'])
    expect(await typed('inspect(typeof answer)')).toMatchObject({ status: 'completed', value: 'undefined' })
    await expect(runtime.run({ language: 'node', code: 'return 1' })).rejects.toThrow()
  })
  test('computes with conditionals and loops, calls tools.*, and returns a structured result', async () => {
    const seen = []
    const handled = []
    const runtime = makeRuntime({
      authorize: (request, signal) => {
        expect(signal).toBeInstanceOf(AbortSignal)
        seen.push({ tool: request.tool, args: request.args, callId: request.callId })
        return 'allow'
      },
      handlers: {
        add: async ({ args, tool, runId, callId }) => {
          expect(Object.isFrozen(args)).toBe(true)
          handled.push({ tool, runId, callId, args })
          return { sum: args.a + args.b }
        },
      },
    })
    const result = await runtime.run({
      description: 'arithmetic and loops',
      code: `
        const a = 17, b = 25;
        let total = 0;
        for (let i = 1; i <= 5; i++) total += i;
        if (a + b === 42) {
          const first = await tools.add({ a, b });
          let secondArgs = { a: first.sum, b: total };
          const second = await tools.add(secondArgs);
          return {
            sum: first.sum,
            double: second.sum,
            parity: first.sum % 2 === 0 ? 'even' : 'odd',
            list: [1, 2, 3].map((x) => x * 3),
          };
        }
        return { failed: true };
      `,
    })
    expect(result.protocol).toBe(1)
    expect(result.status).toBe('completed')
    expect(result.partial).toBe(false)
    expect(result.value).toEqual({ sum: 42, double: 57, parity: 'even', list: [3, 6, 9] })
    expect(result.calls).toHaveLength(2)
    expect(result.calls.map((call) => call.tool)).toEqual(['add', 'add'])
    expect(result.calls.map((call) => call.args)).toEqual([
      { a: 17, b: 25 },
      { a: 42, b: 15 },
    ])
    expect(result.calls.map((call) => call.status)).toEqual(['settled', 'settled'])
    expect(result.calls.map((call) => call.outcome)).toEqual([
      { kind: 'success', value: { sum: 42 } },
      { kind: 'success', value: { sum: 57 } },
    ])
    expect(seen.map((entry) => entry.tool)).toEqual(['add', 'add'])
    expect(seen[0].args).toEqual({ a: 17, b: 25 })
    expect(seen[1].args).toEqual({ a: 42, b: 15 })
    expect(handled.map((entry) => entry.args)).toEqual([
      { a: 17, b: 25 },
      { a: 42, b: 15 },
    ])
    expect(handled[0].runId).toBe(result.runId)
    expect(result.calls[0].callId).toBe(seen[0].callId)
  })

  test('Promise.all starts independent host calls together and maps replies back correctly', async () => {
    const started = []
    const releases = new Map()
    const allStarted = deferred()
    let active = 0
    let maxActive = 0
    const runtime = makeRuntime({
      handlers: {
        hold: async ({ args }, signal) => {
          active += 1
          maxActive = Math.max(maxActive, active)
          started.push(args.label)
          if (started.length === 3) allStarted.resolve()
          try {
            return await new Promise((resolve, reject) => {
              releases.set(args.label, resolve)
              signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            })
          } finally {
            active -= 1
          }
        },
      },
    })
    const runPromise = runtime.run({
      code: `
        const results = await Promise.all([
          tools.hold({ label: 'a' }),
          tools.hold({ label: 'b' }),
          tools.hold({ label: 'c' }),
        ]);
        return results.map((entry) => entry.label).concat(['done']);
      `,
    })
    await Promise.race([allStarted.promise, delay(4000).then(() => { throw new Error('host calls did not start concurrently') })])
    expect(started.slice().sort()).toEqual(['a', 'b', 'c'])
    expect(maxActive).toBe(3)
    let settled = false
    void runPromise.then(() => {
      settled = true
    })
    await delay(20)
    expect(settled).toBe(false)
    releases.get('c')({ label: 'c', order: 3 })
    releases.get('b')({ label: 'b', order: 2 })
    releases.get('a')({ label: 'a', order: 1 })
    const result = await runPromise
    expect(result.status).toBe('completed')
    expect(result.value).toEqual(['a', 'b', 'c', 'done'])
    expect(result.calls.map((call) => call.args.label)).toEqual(['a', 'b', 'c'])
    expect(result.calls.map((call) => call.outcome.value.order)).toEqual([1, 2, 3])
    expect(result.partial).toBe(false)
  })

  test('per-call denial, handler errors and schema-invalid arguments are enforced and catchable in guest', async () => {
    const authorized = []
    const executed = []
    const runtime = makeRuntime({
      authorize: (request) => {
        authorized.push({ tool: request.tool, args: request.args })
        if (request.tool === 'read_file' && request.args.path === 'secret') return 'deny'
        return 'allow'
      },
      handlers: {
        read_file: async ({ args }) => {
          executed.push(args.path)
          return { path: args.path, content: `content:${args.path}` }
        },
        explode: async () => {
          executed.push('explode')
          throw new Error('host exploded')
        },
      },
    })
    const result = await runtime.run({
      code: `
        const out = {};
        try {
          await tools.read_file({ path: 'secret' });
          out.denied = 'no-error';
        } catch (error) {
          out.denied = { code: error.code, tool: error.tool, name: error.name };
        }
        try {
          await tools.explode({});
          out.exploded = 'no-error';
        } catch (error) {
          out.exploded = { code: error.code, tool: error.tool, message: error.message };
        }
        try {
          await tools.add({ a: 'not-an-int', b: 1 });
          out.invalid = 'no-error';
        } catch (error) {
          out.invalid = error.code;
        }
        try {
          await tools.add({ a: 1, b: 2, extra: 3 });
          out.extra = 'no-error';
        } catch (error) {
          out.extra = error.code;
        }
        out.ok = await tools.read_file({ path: 'public' });
        return out;
      `,
    })
    expect(result.status).toBe('completed')
    expect(result.value).toEqual({
      denied: { code: 'denied', tool: 'read_file', name: 'PtcToolCallError' },
      exploded: { code: 'tool-error', tool: 'explode', message: 'host exploded' },
      invalid: 'invalid-arguments',
      extra: 'invalid-arguments',
      ok: { path: 'public', content: 'content:public' },
    })
    expect(executed).toEqual(['explode', 'public'])
    expect(authorized.map((entry) => entry.tool)).toEqual(['read_file', 'explode', 'read_file'])
    expect(result.calls).toHaveLength(3)
    expect(result.calls[0]).toMatchObject({ tool: 'read_file', status: 'settled', dispatched: false, outcome: { kind: 'denied' } })
    expect(result.calls[1]).toMatchObject({
      tool: 'explode',
      status: 'settled',
      dispatched: true,
      outcome: { kind: 'error', error: { code: 'tool-error', message: 'host exploded' } },
    })
    expect(result.calls[2]).toMatchObject({ tool: 'read_file', status: 'settled', dispatched: true, outcome: { kind: 'success' } })
    expect(result.partial).toBe(false)
  })

  test('maxCalls admits only the configured number and reports call-limit without running more handlers', async () => {
    let authorizeCount = 0
    let handlerCount = 0
    const runtime = makeRuntime({
      limits: { maxCalls: 2 },
      authorize: () => {
        authorizeCount += 1
        return 'allow'
      },
      handlers: {
        echo: async ({ args }) => {
          handlerCount += 1
          return { text: args.text }
        },
      },
    })
    const result = await runtime.run({
      code: `
        const seen = [];
        for (let i = 0; i < 4; i++) {
          try {
            const reply = await tools.echo({ text: 'x' + i });
            seen.push('ok:' + reply.text);
          } catch (error) {
            seen.push('err:' + error.code);
          }
        }
        return seen;
      `,
    })
    expect(result.status).toBe('completed')
    expect(result.value).toEqual(['ok:x0', 'ok:x1', 'err:call-limit', 'err:call-limit'])
    expect(authorizeCount).toBe(2)
    expect(handlerCount).toBe(2)
    expect(result.calls).toHaveLength(2)
  })

  test('authorization exceptions fail closed without dispatching the handler', async () => {
    let executed = 0
    const runtime = makeRuntime({
      authorize: (request) => {
        if (request.args.path === 'policy-secret') throw new Error('policy service unavailable')
        return 'allow'
      },
      handlers: {
        read_file: async ({ args }) => {
          executed += 1
          return { path: args.path, content: 'content' }
        },
      },
    })
    const result = await runtime.run({
      code: `
        const out = {};
        try {
          await tools.read_file({ path: 'policy-secret' });
          out.denied = 'no-error';
        } catch (error) {
          out.denied = error.code;
        }
        out.ok = await tools.read_file({ path: 'public' });
        return out;
      `,
    })
    expect(result.status).toBe('completed')
    expect(result.value).toEqual({
      denied: 'authorization-failed',
      ok: { path: 'public', content: 'content' },
    })
    expect(executed).toBe(1)
    expect(result.calls).toHaveLength(2)
    expect(result.calls[0]).toMatchObject({ tool: 'read_file', dispatched: false, outcome: { kind: 'error', error: { code: 'authorization-failed' } } })
    expect(result.calls[1]).toMatchObject({ tool: 'read_file', dispatched: true, outcome: { kind: 'success' } })
  })

  test('optional host scheduler can serialize otherwise overlapping calls', async () => {
    let tail = Promise.resolve()
    let active = 0
    let maxActive = 0
    const scheduler = {
      schedule(_request, _signal, task) {
        const run = tail.then(task)
        tail = run.then(
          () => undefined,
          () => undefined,
        )
        return run
      },
    }
    const runtime = makeRuntime({
      scheduler,
      handlers: {
        echo: async ({ args }) => {
          active += 1
          maxActive = Math.max(maxActive, active)
          await delay(15)
          active -= 1
          return { text: args.text }
        },
      },
    })
    const result = await runtime.run({
      code: `
        const replies = await Promise.all([
          tools.echo({ text: 'one' }),
          tools.echo({ text: 'two' }),
          tools.echo({ text: 'three' }),
        ]);
        return replies.map((reply) => reply.text);
      `,
    })
    expect(result.status).toBe('completed')
    expect(result.value).toEqual(['one', 'two', 'three'])
    expect(maxActive).toBe(1)
  })

  test('undefined return becomes null; description and unknown globals are not passed to the guest', async () => {
    const runtime = makeRuntime()
    const empty = await runtime.run({ code: `const x = 1 + 1;` })
    expect(empty.status).toBe('completed')
    expect(empty.value).toBeNull()
    expect(empty.calls).toEqual([])
    const described = await runtime.run({
      description: 'HOST_ONLY_DESCRIPTION_MARKER',
      code: `return { hasDescriptionGlobal: typeof globalThis.description, hasMarker: typeof HOST_ONLY_DESCRIPTION_MARKER };`,
    })
    expect(described.status).toBe('completed')
    expect(described.value).toEqual({ hasDescriptionGlobal: 'undefined', hasMarker: 'undefined' })
  })
})

describe('capability confinement and isolation', () => {
  test('guest global exposes ECMAScript builtins and timers without Node/Bun/Deno APIs or secrets', async () => {
    const secret = 'ptc-quickjs-host-secret-9f813b2c'
    process.env.PTC_QUICKJS_TEST_SECRET = secret
    try {
      let received = null
      const runtime = makeRuntime({
        handlers: {
          echo: async (request) => {
            received = request.args
            return { text: request.args.text }
          },
        },
      })
      const result = await runtime.run({
        code: [
          `const probes = {};`,
          `for (const name of ['process','require','module','exports','Bun','Deno','fetch','XMLHttpRequest','WebSocket','Worker','setImmediate','queueMicrotask','console','Buffer','TextDecoder','TextEncoder','URL','URLSearchParams','fs','path','os','child_process','__dirname','__filename','global','window','document','navigator']) {`,
          `  probes[name] = typeof globalThis[name];`,
          `}`,
          `const attempts = {};`,
          `const attempt = (name, fn) => {`,
          `  try { const value = fn(); attempts[name] = { ok: true, type: typeof value, value: String(value).slice(0, 120) }; }`,
          `  catch (error) { attempts[name] = { ok: false, name: error && error.name }; }`,
          `};`,
          `attempt('Function-process', () => Function('return typeof process')());`,
          `attempt('constructor-process', () => ({}).constructor.constructor('return typeof process')());`,
          `attempt('eval-process', () => eval('typeof process'));`,
          `attempt('process-env', () => globalThis.process.env.PTC_QUICKJS_TEST_SECRET);`,
          `attempt('require-fs', () => globalThis.require('fs').readFileSync('package.json', 'utf8'));`,
          `attempt('tools-sendCall', () => tools.sendCall);`,
          `attempt('tools-constructor', () => tools.constructor);`,
          `try {`,
          `  const asyncCtor = tools.echo.constructor;`,
          `  const fn = asyncCtor('return typeof process');`,
          `  attempts['tool-function-constructor'] = { ok: true, type: typeof fn, value: await fn() };`,
          `  const envFn = asyncCtor('return typeof process');`,
          `  attempts['Function-env'] = { ok: true, type: 'string', value: await envFn() };`,
          `} catch (error) { attempts['tool-function-constructor'] = { ok: false, name: error && error.name }; }`,
          `try { const fs = await import('fs'); attempts.dynamicImportFs = { ok: true, keys: Object.keys(fs) }; } catch (error) { attempts.dynamicImportFs = { ok: false, name: error && error.name, message: String(error && error.message).slice(0, 80) }; }`,
          `try { const fs = await import('node:fs'); attempts.dynamicImportNodeFs = { ok: true, keys: Object.keys(fs) }; } catch (error) { attempts.dynamicImportNodeFs = { ok: false, name: error && error.name, message: String(error && error.message).slice(0, 80) }; }`,
          `const ownGlobals = Object.getOwnPropertyNames(globalThis).sort();`,
          `const keys = Object.getOwnPropertyNames(tools).sort();`,
          `const proto = Object.getPrototypeOf(tools);`,
          `await tools.echo({ text: 'hello' });`,
          `return { probes, attempts, ownGlobals, keys, protoIsNull: proto === null };`,
        ].join('\n'),
      })
      expect(result.status, JSON.stringify(result)).toBe('completed')
      const value = result.value
      for (const [name, type] of Object.entries(value.probes)) {
        expect(type, `globalThis.${name}`).toBe('undefined')
      }
      expect(value.attempts['Function-process']).toMatchObject({ ok: true, type: 'string', value: 'undefined' })
      expect(value.attempts['Function-env']).toMatchObject({ ok: true, type: 'string', value: 'undefined' })
      expect(value.attempts['constructor-process']).toMatchObject({ ok: true, type: 'string', value: 'undefined' })
      expect(value.attempts['eval-process']).toMatchObject({ ok: true, type: 'string', value: 'undefined' })
      expect(value.attempts['process-env'].ok).toBe(false)
      expect(value.attempts['require-fs'].ok).toBe(false)
      expect(value.attempts['tools-sendCall']).toMatchObject({ ok: true, type: 'undefined', value: 'undefined' })
      expect(value.attempts['tools-constructor']).toMatchObject({ ok: true, type: 'undefined', value: 'undefined' })
      expect(value.attempts['tool-function-constructor']).toMatchObject({ ok: true, type: 'function', value: 'undefined' })
      expect(value.attempts.dynamicImportFs.ok).toBe(false)
      expect(value.attempts.dynamicImportNodeFs.ok).toBe(false)
      expect(value.keys).toEqual(['add', 'echo', 'explode', 'hold', 'read_file'])
      expect(value.protoIsNull).toBe(true)
      for (const expected of ['Object', 'Array', 'Promise', 'JSON', 'Math', 'Map', 'Set', 'Symbol', 'Function', 'eval', 'globalThis',
        'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']) {
        expect(value.ownGlobals).toContain(expected)
      }
      for (const forbidden of ['process', 'require', 'Bun', 'Deno', 'fs', 'Buffer', 'console', 'schedule', 'cancel', 'fetch', 'module', 'exports', 'sendCall']) {
        expect(value.ownGlobals).not.toContain(forbidden)
      }
      expect(JSON.stringify(value)).not.toContain(secret)
      expect(JSON.stringify(result)).not.toContain(secret)
      expect(received).toEqual({ text: 'hello' })
    } finally {
      delete process.env.PTC_QUICKJS_TEST_SECRET
    }
  })

  test('timer handles are numeric and callbacks run in the guest with their original arguments', async () => {
    const runtime = makeRuntime()
    const result = await runtime.run({ code: `
      const log = []
      const cancel = setTimeout(() => log.push('cancelled'), 1)
      clearTimeout(cancel)
      clearTimeout(cancel)
      const id = await new Promise(resolve => {
        const timer = setInterval((value) => {
          log.push(value)
          if (log.length === 2) { clearInterval(timer); resolve(timer) }
        }, 2, 42)
      })
      const echo = await new Promise(resolve =>
        setTimeout((s) => resolve(tools.echo({text: s})), 5, 'awake'))
      return [typeof cancel, typeof id, log, echo.text, setTimeout.constructor("return typeof process")()]
    ` })
    expect(result).toMatchObject({ status: 'completed', value: ['number', 'number', [42, 42], 'awake', 'undefined'] })
    expect(result.calls.map(c => c.tool)).toEqual(['echo'])
  })

  test('timer registration is bounded, rejects nonfunctions and releases cleared slots', async () => {
    const result = await makeRuntime().run({ code: `
      const ids = []
      const rejected = []
      for (const invalid of [() => setTimeout('code'), () => setTimeout(()=>{}, Infinity)]) {
        try { invalid() } catch { rejected.push(true) }
      }
      try {
        for (let i = 0; i < 257; i++) ids.push(setTimeout(()=>{}, 60000))
      } catch (e) { rejected.push(e.message) }
      ids.forEach(clearTimeout)
      await new Promise(r => setTimeout(r))
      return [ids.length, rejected]
    ` })
    expect(result).toMatchObject({ status: 'completed', value: [256, [true, true, 'Too many pending timers.']] })
  })

  test('a synchronous timer exception fails the active program', async () => {
    const result = await makeRuntime().run({ code: `
      await new Promise(() => setTimeout(() => { throw Error("timer failed") }, 1))
    ` })
    expect(result).toMatchObject({ status: 'failed', error: { code: 'guest-error', message: expect.stringContaining('timer failed') } })
  })

  test('timers count toward the deadline and cancellation still stops a waiting guest', async () => {
    const entered = deferred()
    const runtime = makeRuntime({
      execution: { timeoutMs: 1500 },
      handlers: { echo: async r => { entered.resolve(); return r.args } },
    })
    const code = 'await new Promise(resolve => setTimeout(resolve, 60000))'
    const signal = new AbortController()
    const waiting = runtime.run({ code: 'await tools.echo({text:"ready"});' + code, signal: signal.signal })
    await entered.promise
    signal.abort()
    expect(await waiting).toMatchObject({ status: 'cancelled', reason: 'cancelled' })
    expect(await runtime.run({ code })).toMatchObject({ status: 'cancelled', reason: 'timeout' })
  }, 10000)

  test('clears pending timers before a retained scope can be used by a later program', async () => {
    const { createQuickJsPtcScope } = await import('../src/index.ts')
    const scope = createQuickJsPtcScope()
    const runtime = makeRuntime()
    const run = code => runtime.run({ language: 'typescript', scope, code })
    try {
      expect(await run(`
        const box = {count: 0}
        const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
        setTimeout(() => { box.count++ }, 2)
        setInterval(() => { box.count++ }, 2)
        inspect(box.count)
      `)).toMatchObject({ status: 'completed', value: 0 })
      expect(await run('await delay(25); inspect(box.count)')).toMatchObject({ status: 'completed', value: 0 })
    } finally { await scope.dispose() }
  })

  test('guest prototype pollution and forbidden keys stay contained and never reach host handlers', async () => {
    const calls = []
    const runtime = makeRuntime({
      handlers: {
        echo: async ({ args }) => {
          calls.push(args)
          return { text: args.text }
        },
      },
    })
    expect({}.pollutedByGuest).toBeUndefined()
    expect([].pollutedArray).toBeUndefined()
    const result = await runtime.run({
      code: [
        `Object.prototype.pollutedByGuest = 'yes';`,
        `Array.prototype.pollutedArray = 'yes';`,
        `const before = ({}).pollutedByGuest;`,
        `const outcomes = {};`,
        `try { await tools.echo({ text: 'x', ['__proto__']: { polluted: true } }); outcomes.protoKey = 'accepted'; } catch (error) { outcomes.protoKey = error.code; }`,
        `try { await tools.echo(JSON.parse('{"__proto__":{"polluted":true},"text":"y"}')); outcomes.jsonProto = 'accepted'; } catch (error) { outcomes.jsonProto = error.code; }`,
        `try { await tools.echo({ text: 'z', constructor: 'x' }); outcomes.constructorKey = 'accepted'; } catch (error) { outcomes.constructorKey = error.code; }`,
        `try { await tools.echo({ text: 'w', prototype: 'x' }); outcomes.prototypeKey = 'accepted'; } catch (error) { outcomes.prototypeKey = error.code; }`,
        `const safe = await tools.echo({ text: 'safe' });`,
        `return { before, outcomes, safe, guestRealmPolluted: ({}).pollutedByGuest === 'yes' };`,
      ].join('\n'),
    })
    expect(result.status).toBe('completed')
    expect(result.value.before).toBe('yes')
    expect(result.value.guestRealmPolluted).toBe(true)
    expect(result.value.safe).toEqual({ text: 'safe' })
    expect(result.value.outcomes).toEqual({
      protoKey: 'invalid-argument',
      jsonProto: 'invalid-argument',
      constructorKey: 'invalid-argument',
      prototypeKey: 'invalid-argument',
    })
    expect(calls).toEqual([{ text: 'safe' }])
    expect(result.calls).toHaveLength(1)
    expect({}.pollutedByGuest).toBeUndefined()
    expect([].pollutedArray).toBeUndefined()
    expect(Object.prototype.polluted).toBeUndefined()
    expect(Object.keys(calls[0])).toEqual(['text'])
  })
})

describe('limits, failures and lifecycle', () => {
  test('parent wall timeout stops an infinite loop, settles once and leaves no worker behind', async () => {
    const runtime = makeRuntime({ execution: { timeoutMs: 700 } })
    const start = Date.now()
    const result = await runtime.run({ code: `for (;;) {}` })
    const elapsed = Date.now() - start
    expect(result.status).toBe('cancelled')
    expect(result.reason).toBe('timeout')
    expect(result.calls).toEqual([])
    expect(result.partial).toBe(false)
    expect(elapsed).toBeLessThan(5000)
    const resources = process.getActiveResourcesInfo()
    expect(resources.filter((name) => /worker/i.test(name))).toEqual([])
    // The runtime remains usable after a forced worker termination.
    const next = await runtime.run({ code: `return 6 * 7;` })
    expect(next.status).toBe('completed')
    expect(next.value).toBe(42)
  })

  test('host wait pause lets a nested call outlast the original deadline, then CPU timeout still applies', async () => {
    // The active budget includes starting the worker and loading the WASM
    // runtime. The host wait still exceeds that entire budget.
    const budget = 1000
    const wait = budget + 250
    const runtime = makeRuntime({
      execution: { timeoutMs: budget },
      handlers: {
        hold: async ({ args }) => {
          const resume = runtime.pauseTimeout()
          try {
            await delay(wait)
            return { label: args.label }
          } finally {
            resume()
          }
        },
      },
    })
    const started = Date.now()
    const result = await runtime.run({
      code: `const value = await tools.hold({ label: 'approval' }); return { value };`,
    })
    expect(Date.now() - started).toBeGreaterThanOrEqual(budget)
    expect(result).toMatchObject({
      status: 'completed',
      partial: false,
      value: { value: { label: 'approval' } },
      calls: [
        {
          tool: 'hold',
          status: 'settled',
          dispatched: true,
          outcome: { kind: 'success', value: { label: 'approval' } },
        },
      ],
    })

    // The pause extends the backup interrupt deadline too: CPU work after a
    // long approval still receives its remaining budget and is bounded.
    const loopRuntime = makeRuntime({
      execution: { timeoutMs: budget },
      handlers: {
        hold: async () => {
          const resume = loopRuntime.pauseTimeout()
          try {
            await delay(wait)
            return { label: 'allowed' }
          } finally {
            resume()
          }
        },
      },
    })
    const loopStart = Date.now()
    const looped = await loopRuntime.run({
      code: `await tools.hold({ label: 'allowed' }); for (;;) {}`,
    })
    expect(Date.now() - loopStart).toBeLessThan(wait + budget + 1500)
    expect(looped).toMatchObject({ status: 'cancelled', reason: 'timeout', partial: false })
    expect(looped.calls[0]).toMatchObject({ tool: 'hold', status: 'settled' })
  })

  test('an awaited pause propagates a policy denial without host side effects', async () => {
    let wrote = false
    const budget = 1000
    const runtime = makeRuntime({
      execution: { timeoutMs: budget },
      handlers: {
        echo: ({ args }) => {
          wrote = true
          return { text: args.text }
        },
        hold: async () => {
          const resume = runtime.pauseTimeout()
          try {
            await delay(budget + 250)
            const denied = new Error('The user declined this tool call.')
            denied.ptcPolicyDenied = true
            throw denied
          } finally {
            resume()
          }
        },
      },
    })
    const result = await runtime.run({
      code: `
        try {
          await tools.hold({ label: 'write' });
          await tools.echo({ text: 'should never reach the host' });
          return { ok: true };
        } catch (error) {
          return { ok: false, code: error.code, message: error.message };
        }
      `,
    })
    expect(wrote).toBe(false)
    expect(result).toMatchObject({
      status: 'completed',
      partial: false,
      value: { ok: false, code: 'denied', message: 'Tool call was denied by host policy.' },
      calls: [{ tool: 'hold', status: 'settled', dispatched: true, outcome: { kind: 'denied' } }],
    })
  })

  test('cancel and dispose still settle and clean up while a host wait is paused', async () => {
    const release = deferred()
    const started = deferred()
    let aborted = false
    const runtime = makeRuntime({
      execution: { timeoutMs: 5000 },
      handlers: {
        hold: async (_request, signal) => {
          started.resolve()
          const resume = runtime.pauseTimeout()
          signal.addEventListener('abort', () => {
            aborted = true
            release.resolve()
          }, { once: true })
          try {
            await Promise.race([release.promise, delay(4000)])
            return { label: 'late' }
          } finally {
            resume()
          }
        },
      },
    })
    const controller = new AbortController()
    const pending = runtime.run({
      code: `return await tools.hold({ label: 'cancel' });`,
      signal: controller.signal,
    })
    await started.promise
    controller.abort()
    const cancelled = await pending
    expect(aborted).toBe(true)
    expect(cancelled).toMatchObject({ status: 'cancelled', reason: 'cancelled', partial: true })
    expect(cancelled.calls[0]).toMatchObject({
      tool: 'hold',
      status: 'abandoned',
      dispatched: true,
      outcome: { kind: 'abandoned', dispatched: true, reason: 'cancelled' },
    })
    // A second paused wait is cleaned by dispose, not left owning a timer.
    const secondRelease = deferred()
    const secondStarted = deferred()
    const second = makeRuntime({
      execution: { timeoutMs: 5000 },
      handlers: {
        hold: async () => {
          secondStarted.resolve()
          const resume = second.pauseTimeout()
          try {
            await Promise.race([secondRelease.promise, delay(4000)])
            return { label: 'late' }
          } finally {
            resume()
          }
        },
      },
    })
    const disposedRun = second.run({ code: `return await tools.hold({ label: 'dispose' });` })
    await secondStarted.promise
    await second.dispose()
    const disposed = await disposedRun
    expect(disposed).toMatchObject({ status: 'cancelled', reason: 'runtime-closed', partial: true })
    secondRelease.resolve()
    await delay(10)
    await expect(second.run({ code: 'return 1;' })).rejects.toThrow(/disposed/i)
  })

  test('the QuickJS memory limit rejects an oversized array and a fresh run remains usable', async () => {
    const runtime = makeRuntime({ execution: { timeoutMs: 5000, memoryLimitBytes: 4 * 1024 * 1024 } })
    // Bound both probes. Small separate allocations may exceed the configured
    // aggregate value in this WASM build. Exercise one oversized backing store.
    const small = await runtime.run({ code: 'return Array(4096).fill(7).length' })
    expect(small).toMatchObject({ status: 'completed', value: 4096 })
    const result = await runtime.run({
      code: 'return Array(1024 * 1024).fill(7).length',
    })
    expect(result.status).toBe('failed')
    expect(result.error.code).toBe('memory-limit')
    expect(result.calls).toEqual([])
    expect(result.partial).toBe(false)
    const next = await runtime.run({ code: `return 'alive';` })
    expect(next.status).toBe('completed')
    expect(next.value).toBe('alive')
  }, 20000)

  test('huge output and oversized frames are rejected without truncation and without dispatch', async () => {
    const executed = []
    const runtime = makeRuntime({
      limits: {
        maxOutputBytes: 256,
        maxFrameBytes: 1024,
        maxStructuredStringLength: 32768,
        maxStructuredKeys: 2048,
        maxStructuredDepth: 32,
      },
      handlers: {
        echo: async ({ args }) => {
          executed.push(args)
          return { text: args.text }
        },
      },
    })
    const hugeOutput = await runtime.run({ code: `return { big: 'y'.repeat(4000) };` })
    expect(hugeOutput.status).toBe('failed')
    expect(hugeOutput.error.code).toBe('output-limit')
    expect(hugeOutput.calls).toEqual([])
    expect('value' in hugeOutput).toBe(false)

    const hugeCall = await runtime.run({
      code: `
        try {
          await tools.echo({ text: 'z'.repeat(4000) });
          return { accepted: true };
        } catch (error) {
          return { accepted: false, code: error.code };
        }
      `,
    })
    expect(hugeCall.status).toBe('completed')
    expect(hugeCall.value).toEqual({ accepted: false, code: 'invalid-arguments' })
    expect(hugeCall.calls).toEqual([])
    expect(executed).toEqual([])

    const frameRuntime = makeRuntime({
      limits: { maxOutputBytes: 100000, maxFrameBytes: 512, maxStructuredStringLength: 32768 },
      handlers: {
        echo: async ({ args }) => {
          executed.push(args)
          return { text: args.text }
        },
      },
    })
    const oversizedFrame = await frameRuntime.run({
      code: `
        try {
          await tools.echo({ text: 'w'.repeat(2000) });
          return { accepted: true };
        } catch (error) {
          return { accepted: false, code: error.code };
        }
      `,
    })
    expect(oversizedFrame.status).toBe('completed')
    expect(oversizedFrame.value).toEqual({ accepted: false, code: 'invalid-arguments' })
    expect(executed).toEqual([])

    const shapeRuntime = makeRuntime({
      limits: {
        maxOutputBytes: 100000,
        maxFrameBytes: 100000,
        maxStructuredDepth: 8,
        maxStructuredKeys: 50,
        maxStructuredStringLength: 32768,
      },
    })
    const tooDeep = await shapeRuntime.run({ code: `let value = 1; for (let i = 0; i < 12; i++) value = { next: value }; return value;` })
    expect(tooDeep.status).toBe('failed')
    expect(tooDeep.error.code).toBe('output-limit')
    const tooManyKeys = await shapeRuntime.run({ code: `const out = {}; for (let i = 0; i < 60; i++) out['k' + i] = i; return out;` })
    expect(tooManyKeys.status).toBe('failed')
    expect(tooManyKeys.error.code).toBe('output-limit')
  })

  test('compile errors, runtime throws and non-JSON results become structured failures', async () => {
    const runtime = makeRuntime()
    const syntax = await runtime.run({ code: `const broken = ;` })
    expect(syntax.status).toBe('failed')
    expect(syntax.error.code).toBe('compile-error')
    expect(syntax.calls).toEqual([])
    expect('value' in syntax).toBe(false)

    const runtimeThrow = await runtime.run({ code: `throw new Error('guest boom');` })
    expect(runtimeThrow.status).toBe('failed')
    expect(runtimeThrow.error.code).toBe('guest-error')
    expect(runtimeThrow.error.message).toContain('guest boom')

    const partial = await runtime.run({
      code: `await tools.echo({ text: 'before' }); const value = null; value.nope();`,
    })
    expect(partial.status).toBe('failed')
    expect(partial.error.code).toBe('guest-error')
    expect(partial.partial).toBe(false)
    expect(partial.calls).toHaveLength(1)
    expect(partial.calls[0].outcome).toEqual({ kind: 'success', value: { text: 'before' } })

    const cycle = await runtime.run({ code: `const a = {}; a.self = a; setInterval(() => a, 5000); return a;` })
    expect(cycle.status).toBe('failed')
    expect(cycle.error.code).toBe('invalid-result')

    const fn = await runtime.run({ code: `return function () {};` })
    expect(fn.status).toBe('failed')
    expect(fn.error.code).toBe('invalid-result')

    const stack = await runtime.run({ code: `function recurse(n) { return recurse(n + 1); } return recurse(0);` })
    expect(stack.status).toBe('failed')
    expect(stack.error.code).toBe('guest-error')
    expect(stack.error.message).toMatch(/stack/i)

    // The runtime still answers after guest failures.
    const next = await runtime.run({ code: `return 'still-here';` })
    expect(next.status).toBe('completed')
    expect(next.value).toBe('still-here')
  })

  test('wall timeout closes the guest and records a cooperative handler before the cleanup deadline', async () => {
    let starts = 0
    const runtime = makeRuntime({
      execution: { timeoutMs: 900 },
      handlers: {
        hold: async (_request, signal) => {
          starts++
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
          await delay(10)
          return { status: 'cancelled', exitCode: 1 }
        },
      },
    })
    const result = await runtime.run({
      code: 'await tools.hold({label:"first"}); await tools.hold({label:"must not run"})',
    })
    expect(starts).toBe(1)
    expect(result).toMatchObject({
      status: 'cancelled', reason: 'timeout', partial: false,
      calls: [{ status: 'settled', outcome: { kind: 'success', value: { status: 'cancelled', exitCode: 1 } } }],
    })
  })

  test('late handler settlement after wall timeout is ignored and the run settles exactly once', async () => {
    const handled = deferred()
    let signalSeen = null
    let handlerCalls = 0
    let authorizeCalls = 0
    let finish
    const finished = new Promise((resolve) => {
      finish = resolve
    })
    const runtime = makeRuntime({
      execution: { timeoutMs: 900 },
      authorize: () => {
        authorizeCalls += 1
        return 'allow'
      },
      handlers: {
        hold: async (_request, signal) => {
          handlerCalls += 1
          signalSeen = signal
          return await handled.promise
        },
      },
    })
    let settleCount = 0
    const runPromise = runtime.run({
      code: `const first = await tools.hold({ label: 'slow' }); return { first };`,
    })
    const tracked = runPromise.then((result) => {
      settleCount += 1
      finish(result)
      return result
    })
    await waitFor(() => signalSeen !== null, 'slow handler start')
    expect(signalSeen.aborted).toBe(false)
    const result = await tracked
    expect(settleCount).toBe(1)
    expect(result.status).toBe('cancelled')
    expect(result.reason).toBe('timeout')
    expect(result.partial).toBe(true)
    expect(result.calls).toHaveLength(1)
    expect(result.calls[0]).toMatchObject({ tool: 'hold', status: 'abandoned', dispatched: true })
    expect(result.calls[0].outcome).toEqual({ kind: 'abandoned', dispatched: true, reason: 'timeout' })
    expect(signalSeen.aborted).toBe(true)
    expect(handlerCalls).toBe(1)
    expect(authorizeCalls).toBe(1)
    const snapshot = JSON.stringify(result)

    // The host handler resolves after the parent already terminated the worker and returned.
    handled.resolve({ label: 'late' })
    await delay(60)
    expect(settleCount).toBe(1)
    expect(JSON.stringify(result)).toBe(snapshot)
    expect(await finished).toBe(result)
    expect(authorizeCalls).toBe(1)
    expect(handlerCalls).toBe(1)
    expect(result.calls[0].status).toBe('abandoned')

    const next = await runtime.run({ code: `return 'fresh-worker';` })
    expect(next.status).toBe('completed')
    expect(next.value).toBe('fresh-worker')
  })

  test('cancellation aborts in-flight calls, prevents further calls/admission and ignores late results', async () => {
    const first = deferred()
    const firstStarted = deferred()
    let authorizeCalls = 0
    let holdCalls = 0
    let echoCalls = 0
    let signalSeen = null
    const runtime = makeRuntime({
      authorize: (request) => {
        authorizeCalls += 1
        return 'allow'
      },
      handlers: {
        hold: async (_request, signal) => {
          holdCalls += 1
          signalSeen = signal
          firstStarted.resolve()
          return await first.promise
        },
        echo: async ({ args }) => {
          echoCalls += 1
          return { text: args.text }
        },
      },
    })
    const controller = new AbortController()
    const runPromise = runtime.run({
      signal: controller.signal,
      code: `
        const one = await tools.hold({ label: 'first' });
        const two = await tools.echo({ text: 'must-not-run' });
        return { one, two };
      `,
    })
    await firstStarted.promise
    expect(authorizeCalls).toBe(1)
    controller.abort()
    const result = await runPromise
    expect(result.status).toBe('cancelled')
    expect(result.reason).toBe('cancelled')
    expect(result.partial).toBe(true)
    expect(result.calls).toHaveLength(1)
    expect(result.calls[0].outcome).toEqual({ kind: 'abandoned', dispatched: true, reason: 'cancelled' })
    expect(signalSeen.aborted).toBe(true)
    first.resolve({ label: 'late-after-cancel' })
    await delay(80)
    expect(authorizeCalls).toBe(1)
    expect(holdCalls).toBe(1)
    expect(echoCalls).toBe(0)
    expect(result.calls).toHaveLength(1)

    const preAborted = new AbortController()
    preAborted.abort()
    const cancelledBeforeStart = await runtime.run({ signal: preAborted.signal, code: `await tools.echo({ text: 'never' }); return 1;` })
    expect(cancelledBeforeStart.status).toBe('cancelled')
    expect(cancelledBeforeStart.reason).toBe('cancelled')
    expect(cancelledBeforeStart.calls).toEqual([])
    expect(authorizeCalls).toBe(1)
    expect(echoCalls).toBe(0)
  })

  test('runtime.dispose cancels active runs, waits for cleanup and rejects new runs', async () => {
    const started = deferred()
    let signalSeen = null
    const runtime = makeRuntime({
      execution: { timeoutMs: 5000 },
      handlers: {
        hold: async (_request, signal) => {
          signalSeen = signal
          started.resolve()
          return await new Promise(() => {})
        },
      },
    })
    const runPromise = runtime.run({ code: `return await tools.hold({ label: 'pending' });` })
    await started.promise
    await runtime.dispose()
    const result = await runPromise
    expect(result.status).toBe('cancelled')
    expect(result.reason).toBe('runtime-closed')
    expect(result.partial).toBe(true)
    expect(result.calls[0].outcome).toEqual({ kind: 'abandoned', dispatched: true, reason: 'runtime-closed' })
    expect(signalSeen.aborted).toBe(true)
    expect(runtime.closed).toBe(true)
    await expect(runtime.run({ code: `return 1;` })).rejects.toThrow(/disposed/i)
    await runtime.dispose()
  })
})

describe('runtime configuration validation', () => {
  const descriptor = TEST_TOOLS[0]
  const validHandler = async ({ args }) => ({ sum: args.a + args.b })

  test('authorize and a handler for every descriptor are required; unknown handlers are rejected', () => {
    expect(() =>
      createQuickJsPtcRuntime({ tools: [descriptor], handlers: { add: validHandler } }),
    ).toThrow(/authorize/i)
    expect(() =>
      createQuickJsPtcRuntime({ tools: [descriptor], handlers: {}, authorize: () => 'allow' }),
    ).toThrow(/missing handler/i)
    expect(() =>
      createQuickJsPtcRuntime({
        tools: [descriptor],
        handlers: { add: validHandler, unknown_tool: validHandler },
        authorize: () => 'allow',
      }),
    ).toThrow(/unknown tool/i)
    expect(() =>
      createQuickJsPtcRuntime({
        tools: [descriptor],
        handlers: { add: validHandler },
        authorize: () => 'allow',
        limits: { unknownLimit: 1 },
      }),
    ).toThrow()
    expect(() =>
      createQuickJsPtcRuntime({
        tools: [descriptor],
        handlers: { add: validHandler },
        authorize: () => 'allow',
        execution: { timeoutMs: 0 },
      }),
    ).toThrow()
    expect(() =>
      createQuickJsPtcRuntime({
        tools: [],
        handlers: {},
        authorize: () => 'allow',
        scheduler: { notSchedule: true },
      }),
    ).toThrow(/scheduler/i)
  })

  test('run validates code, unknown fields and script size without spawning work', async () => {
    const runtime = makeRuntime({ execution: { maxScriptBytes: 64 } })
    await expect(runtime.run({ code: '' })).rejects.toThrow(/code/i)
    await expect(runtime.run({ code: 123 })).rejects.toThrow()
    await expect(runtime.run({ code: 'return 1;', extra: true })).rejects.toThrow(/unknown/i)
    await expect(runtime.run({ code: `return '${'x'.repeat(100)}';` })).rejects.toThrow(/maxScriptBytes/i)
    await expect(runtime.run({ code: 'return 1;', description: 'bad\uD800' })).rejects.toThrow(/description/i)
    await expect(runtime.run({ code: 'return 1;', signal: {} })).rejects.toThrow(/AbortSignal/)
  })
})

describe('agent-owned in-memory programs', () => {
  test('keeps bindings without replay, allows redeclaration and rebinds retained helpers to the current catalog', async () => {
    const { createQuickJsPtcScope } = await import('../src/index.ts')
    const scope = createQuickJsPtcScope()
    const log = []
    const run = async (code, tools, label) => {
      const runtime = createQuickJsPtcRuntime({
        tools: TEST_TOOLS.filter(t => tools.includes(t.name)),
        handlers: Object.fromEntries(tools.map(name => [name, async ({ args }) => {
          log.push([label, name])
          return name === 'echo' ? { text: label + args.text } : { sum: args.a + args.b }
        }])),
        authorize: () => 'allow',
        execution: { timeoutMs: 5000 },
      })
      try { return await runtime.run({ scope, language: 'typescript', code }) }
      finally { await runtime.dispose() }
    }
    try {
      expect(await run([
        'const { sum: original } = await tools.add({a:1,b:2})',
        'let counter: number = 4',
        'const lookup = async (n: number) => (await tools.echo({text:String(n)})).text',
        'function retained() { return original }',
        'if (true) { var branch = 9; let localValue = 2 }',
        'inspect(original)',
      ].join('\n'), ['add'], 'one')).toMatchObject({ status: 'completed', value: 3 })
      expect(await run([
        'const original = 7',
        'counter += 1',
        'inspect(original, retained(), counter, branch, typeof localValue, typeof tools.add, await lookup(6))',
      ].join('\n'), ['echo'], 'two')).toMatchObject({ status: 'completed', value: [7,3,5,9,'undefined','undefined','two6'] })
      const third = await run('return [counter, original, await lookup(8)]', ['echo'], 'three')
      expect(third.value).toEqual([5,7,'three8'])
      expect(log).toEqual([['one','add'],['two','echo'],['three','echo']])
      expect((await run('throw Error("stop here")', ['echo'], 'four')).status).toBe('failed')
      expect((await run('inspect(typeof counter)', ['echo'], 'five')).value).toBe('undefined')
    } finally { await scope.dispose() }
    await expect(run('inspect(77)', ['echo'], 'closed')).rejects.toThrow(/unavailable/)
  })

  test('a new scope never shares variables and a timed-out scope loses its state', async () => {
    const { createQuickJsPtcScope } = await import('../src/index.ts')
    const scope = createQuickJsPtcScope(), other = createQuickJsPtcScope()
    const normal = makeRuntime({execution:{timeoutMs:5000}})
    const short = makeRuntime({execution:{timeoutMs:350}})
    const run = (worker, scope, code) => worker.run({ scope, language:'typescript',code })
    try {
      expect((await run(normal,scope,'const memo = 7; inspect(memo)')).value).toBe(7)
      expect((await run(normal,other,'inspect(typeof memo)')).value).toBe('undefined')
      expect((await run(normal,scope,'inspect(memo)')).value).toBe(7)
      const stopped = await run(short,scope,'while(true){}')
      expect(['cancelled','failed']).toContain(stopped.status)
      expect((await run(normal,scope,'inspect(typeof memo)')).value).toBe('undefined')
    } finally {
      await scope.dispose()
      await other.dispose()
    }
  })
  test('invalid attempts count against the typed call budget and cannot run later actions', async () => {
    const dispatched = []
    const runtime = makeRuntime({ limits:{maxCalls:2}, execution:{timeoutMs:5000}, authorize: (r)=>{
      dispatched.push(r.tool)
      return 'allow'
    } })
    const result = await runtime.run({
      language:'typescript',
      code:'for(let i=0;i<3;i++){try{await tools.add({a:1})}catch{}}; await tools.add({a:1,b:2})',
    })
    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('call-limit')
    expect(dispatched).toEqual([])
  })
})
