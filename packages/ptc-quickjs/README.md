# @ih-neo/ptc-quickjs

Run JavaScript or type-erasable TypeScript in QuickJS-ng WebAssembly in a Node worker. The embedding host supplies descriptors, handlers and per-call authorization. The protocol broker validates the values crossing the worker boundary. The local-session package supplies the [Desktop adapter](../../docs/ptc-host-brokered.md).

The runtime uses pinned versions of QuickJS Emscripten and Acorn. Node strips TypeScript syntax inside the worker. Acorn identifies top-level bindings. Only QuickJS evaluates the program.

## Consecutive programs

The default call runs in a new worker. To preserve declarations on successful TypeScript calls, create a scope for a single owner and dispose it when that owner's turn ends.

```ts
import { createQuickJsPtcScope } from '@ih-neo/ptc-quickjs'

const scope = createQuickJsPtcScope()
try {
  await runtime.run({ scope, language: 'typescript', code: 'const prices: number[] = [7, 11]' })
  const total = await runtime.run({
    scope, language: 'typescript', code: 'inspect(prices.reduce((sum, n) => sum + n, 0))',
  })
  if (total.status === 'completed') console.log(total.value)
} finally {
  await scope.dispose()
}
```

A scope can be leased by one program at a time. Each invocation has a fresh broker and current tool bindings. Previous variable values and helper functions stay in the guest. A declaration may reuse a name and a closure retains its earlier lexical bindings. Never share the same scope across permission revisions or user inputs. An error, unresolved work, cancellation, timeout, worker loss or disposal may clear memory.

TypeScript programs can select output with `inspect(...values)` or the guest's `console.log`, `info`, `warn` and `error` functions. These write to the same result buffer. An explicit return value is used if nothing was inspected. Invalid calls count against the program's configured quota, and the host enforces an aggregate 16 MiB frame budget. The default JavaScript entry point keeps its original function-body semantics.

## Quick start

```ts
import { createQuickJsPtcRuntime } from '@ih-neo/ptc-quickjs'

const tools = [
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
] as const

const runtime = createQuickJsPtcRuntime({
  tools,
  handlers: {
    add: async ({ args }) => ({ sum: args.a + args.b }),
  },
  // Required. There is no implicit blanket approval; deny by default is yours to encode.
  authorize: (request, signal) => (request.tool === 'add' ? 'allow' : 'deny'),
  limits: { maxCalls: 8, maxOutputBytes: 16 * 1024, maxFrameBytes: 32 * 1024 },
  execution: { timeoutMs: 2000, memoryLimitBytes: 16 * 1024 * 1024 },
})

const result = await runtime.run({
  code: `
    const first = await tools.add({ a: 20, b: 22 });
    const second = await tools.add({ a: first.sum, b: 1 });
    return { first: first.sum, second: second.sum };
  `,
})

if (result.status === 'completed') {
  // { first: 42, second: 43 }
  console.log(result.value)
}
await runtime.dispose()
```

## Public surface

Everything is exported from the package root (`@ih-neo/ptc-quickjs`):

| Export | Description |
| --- | --- |
| `createQuickJsPtcRuntime(options)` | Creates a runtime with a new broker for every program. A caller can supply a scope to retain the guest. |
| `createQuickJsPtcScope()` | Creates an in-memory scope with an asynchronous `dispose()` method. |
| `QuickJsPtcRuntime` | `{ limits, execution, closed, run(options), pauseTimeout(), dispose(), [Symbol.asyncDispose]() }` |
| `QuickJsPtcRuntimeOptions` | `{ tools, handlers, authorize, limits?, execution?, scheduler? }` |
| `QuickJsPtcRunOptions` | `{ code, description?, signal?, language?, scope? }` |
| `QuickJsExecutionLimits` / `DEFAULT_QUICKJS_EXECUTION_LIMITS` | Wall, script, QuickJS memory/stack and worker resource limits |
| `QuickJsPtcToolHandler` | `(request: PtcCallRequest, signal: AbortSignal, sentResult: (callId: string) => boolean) => MaybePromise<PtcJsonValue>` |
| `QuickJsPtcScheduler` | Optional `{ schedule(request, signal, task) }` host concurrency policy |

The host can use `sentResult(id)` to check whether a successful result for
that call passed validation and was posted to this run's worker. It returns
false for pending and rejected results. This check is local to one run and
does not establish that the model inspected the value.

`run()` resolves to the protocol's `PtcRunResult` (`@ih-neo/ptc-protocol`):
`{ protocol: 1, runId, calls, partial, status, ... }`. Configuration mistakes
(missing handlers, missing `authorize`, unknown options, invalid limits) throw
`PtcValidationError`/`Error` before any worker starts; `run()` rejects for an
invalid call (empty/non-string code, unknown fields, bad `description`,
non-`AbortSignal` `signal`, script over `maxScriptBytes`, or a disposed runtime).
Guest syntax/runtime errors never reject `run()`; they are structured results.

### Default JavaScript program contract

`code` is the body of an async guest function with `tools` in lexical scope:

```js
const reply = await tools.add({ a: 1, b: 2 });
const [x, y] = await Promise.all([tools.echo({ text: 'a' }), tools.echo({ text: 'b' })]);
return { sum: reply.sum, x: x.text, y: y.text };
```

- Only tools declared in `tools` descriptors exist on `tools.*`.
- `return` supplies the result; falling off the end (or returning `undefined`)
  completes with `null`.
- Every tool call returns a Promise; rejection is a catchable
  `PtcToolCallError` with `code`, `message`, `tool` and `callId`.
- For a short wait, use `await new Promise(resolve => setTimeout(resolve, ms))`.
  `setTimeout` and `setInterval` accept a function, milliseconds and optional
  callback arguments. Both return a numeric id for `clearTimeout` or
  `clearInterval`. Up to 256 timers can be pending. The program's active
  deadline still applies. Outstanding timers are cleared at the end of each
  program, including when a later invocation reuses its scope.
- JavaScript guests have no console, modules, `require`, `process`, `fetch`,
  `TextEncoder`, `URL` or other host APIs.
- `import`/`export` syntax is a compile error; dynamic `import('fs')` rejects
  inside QuickJS because no module loader is registered.

### Result semantics

| Situation | `result.status` | Details |
| --- | --- | --- |
| Guest async function fulfills with JSON value | `completed` | `value` is strict validated JSON. Calls contain per-call records. |
| Host wall deadline expires | `cancelled` | `reason: 'timeout'`. The guest stops immediately. In-flight calls can report their results during cleanup. Any dispatched call still unresolved after the grace period makes the run partial. |
| `signal` aborted | `cancelled` | `reason: 'cancelled'` (or `'runtime-closed'` from `runtime.dispose()`). |
| Guest syntax/compile error | `failed` | `error.code: 'compile-error'`. |
| Guest throws / rejects / promise job fails | `failed` | `error.code: 'guest-error'` (or `'memory-limit'`, `'timeout'` from the soft interrupt backup). |
| QuickJS refuses an allocation for lack of memory | `failed` | `error.code: 'memory-limit'`. |
| Result not JSON-serializable (cycle, BigInt, function) | `failed` | `error.code: 'invalid-result'`. |
| Result exceeds output/frame/shape limits | `failed` | `error.code: 'output-limit'` (never truncated). |
| Worker error/crash or invalid worker envelope/frame | `failed` or `cancelled` | `error.code: 'runtime-error'`/`'guest-error'`/`'internal-error'` if a fail frame could reach the broker; otherwise broker revoke reason `'runtime-failed'` (or `'timeout'` if the parent deadline won). |
| Per-call policy denial / bad args / unknown tool / call limit / handler throw | inside a `completed` guest run | Each admitted call is a `calls` record (`denied`, `error` with protocol code, `success`); the guest sees a catchable `PtcToolCallError`. Invalid, unknown, duplicate and excess calls are rejected by the broker without running authorize/handler and (except admitted-limit errors) do not consume `maxCalls`. |

### Host waits and the wall deadline

`runtime.pauseTimeout()` excludes time spent waiting on the host from active
runs' wall deadline and returns an idempotent release; pauses nest. The elapsed
paused time is added to the parent-owned hard deadline on release, and the
worker receives a validated `deadline` envelope so the QuickJS soft interrupt
backup is moved by the same amount before a pending call result can resume the
guest. This is intended for waits while the guest is blocked on a host reply,
such as a human approval decision. It is not a general suspension of CPU
limits: already-spent time is not restored, a synchronous infinite loop still
hits the parent deadline/worker interrupt, and an approval-timeout bug cannot
be hidden by granting or bypassing approval. Cancellation, `dispose()` and
worker shutdown remain immediate and do not wait for paused work.

A guest runtime error after some successful calls still returns `failed` with
those call records preserved (`partial` is true only when a dispatched call was
abandoned without a known outcome). A host handler's side effects are never
rolled back.

### `Promise.all` overlap and the bridge

`quickjs-emscripten`'s Asyncify variant exposes `newAsyncifiedFunction`, which
suspends the entire WebAssembly module until one host promise resolves. That
serializes independent calls, so `Promise.all([tools.a(), tools.b()])` would
not overlap. This package therefore uses the release **sync** QuickJS-ng wasm
variant with a non-blocking host bridge:

1. The generated SDK's `sendCall` callback is a host function created with
   `context.newFunction` and passed only as an argument to the SDK factory
   closure. It is never installed on `globalThis`.
2. `sendCall` validates/encodes the request as a strict `call` frame, posts it
   to the parent worker channel, creates a guest Promise via `context.newPromise()`
   and returns its handle immediately. The guest continues to its next
   `Promise.all` call, so all independent call frames reach the parent.
3. The parent validates each frame, admits it through `PtcRunBroker` (concrete
   argument schema validation, per-call authorize, handler dispatch), and sends
   a validated `call-result` frame back.
4. The worker decodes the host frame, copies the result into the guest as JSON
   text (no live host object/proxy crosses the boundary), resolves the mapped
   guest Promise, and pumps `runtime.executePendingJobs()` until the guest
   settles. Replies are matched by `callId`; unknown or late replies are
   ignored.

An optional `scheduler` can deliberately restrict host-side concurrency; by
default independent calls overlap.

## Isolation and threat model

**Trusted:** the host process, runtime options (`tools`, `handlers`,
`authorize`, limits, scheduler), `@ih-neo/ptc-protocol`, and this package's
parent/worker code. **Untrusted:** guest source code, its arguments, thrown
values, computed results and any guest object inside QuickJS.

Protected boundaries:

- **Capability confinement.** Guest code runs only in the QuickJS wasm heap.
  QuickJS is not Node and has no WASI/host imports for files, network, process
  or environment. The worker's Node globals (`process`, `require`, `fs`,
  `fetch`, env, handlers, secrets) live in the worker JS realm and are never
  installed on the QuickJS global. Guest closures keep the tool and timer
  bridges private. Timer arguments and callbacks stay in the guest heap.
- **Every call is concrete and authorized.** Guest → host frames are encoded
  by the worker with `encodeFrame`, decoded again by the parent with
  `decodeFrame`, then passed to `PtcRunBroker.receiveGuestFrame`. The broker
  validates `args` against the trusted descriptor schema and protocol limits,
  calls `authorize(request, signal)` for that exact call, and only then invokes
  the host handler with frozen copied args. There is no blanket approval path
  and authorization errors/denials fail closed.
- **Data copied strictly.** Frames are JSON text only. Host results are copied
  into the guest via guest `JSON.parse` of host-generated text; guest
  requests/results are copied to host via host `JSON.parse` after byte-size
  checks and strict protocol validation. Forbidden keys (`__proto__`,
  `constructor`, `prototype`), accessors, symbols, cycles, non-finite numbers
  and lone surrogates are rejected at the protocol boundary.
- **Prototype pollution containment.** Guest builtins can be mutated by the
  guest, but only inside its own QuickJS realm. Host handlers and the parent
  process never receive guest prototypes; a guest polluting
  `Object.prototype`/`Array.prototype` does not affect host objects. Guest
  attempts to send forbidden keys or accessors are rejected before dispatch.
- **Memory/time denial-of-service.** Parent-owned wall timer terminates the
  worker on deadline even for a guest infinite loop or a wasm call that never
  returns. QuickJS enforces a stack limit and checks a backup interrupt deadline.
  The host also configures `setMemoryLimit`. In the 0.32.0 WASM build, a single
  oversized allocation can fail while multiple smaller allocations together
  exceed the configured size. Do not rely on this setting as a hard bound on
  total memory. Node worker `resourceLimits` apply to V8 heap and native stack.
  Protocol
  `maxCalls`, `maxFrameBytes`, `maxOutputBytes`, `maxStructuredDepth`,
  `maxStructuredKeys`, `maxStructuredStringLength` bound calls, frames and
  payloads; the worker also caps concurrently pending guest calls at
  `maxCalls` so a tight loop cannot queue unbounded host messages.
- **Settlement truthfulness.** Every run settles once. At the deadline the
  parent closes admission, aborts handlers and terminates the guest. The broker
  waits up to `terminateGraceMs` for handler results. A returned value can
  describe a failed command, so inspect the command status and exit code.
  Explicit cancellation and disposal abandon outstanding calls immediately.
  The broker marks the run partial if it abandoned a dispatched call.
- **Lifecycle.** A one-shot run releases its context and worker when the broker settles. A scope keeps the VM only after a completed program with no pending guest jobs or calls. Per-run handlers are detached before the worker can be reused. Disposing the scope terminates the idle worker. A hard timeout terminates the worker even if guest cleanup cannot run.

### Limits and defaults

`QuickJsExecutionLimits` defaults (overridable per runtime via `execution`):

| Limit | Default | Enforced by |
| --- | --- | --- |
| `timeoutMs` | 5000 | Parent active wall timer (excludes `pauseTimeout()` waits) + worker terminate; worker interrupt handler has a +75 ms soft deadline backup extended with each validated host deadline update |
| `maxScriptBytes` | 131072 | Parent `run()` validation |
| `memoryLimitBytes` | 33554432 (32 MiB) | QuickJS runtime `setMemoryLimit`. See the [aggregate memory caveat](#isolation-and-threat-model). |
| `maxStackSizeBytes` | 524288 (512 KiB) | QuickJS runtime `setMaxStackSize` |
| `workerMaxOldGenerationSizeMb` | 64 | Node worker `resourceLimits.maxOldGenerationSizeMb` |
| `workerMaxYoungGenerationSizeMb` | 16 | Node worker `resourceLimits.maxYoungGenerationSizeMb` |
| `workerStackSizeMb` | 4 | Node worker `resourceLimits.stackSizeMb` |
| `terminateGraceMs` | 1000 | Grace period for worker shutdown and for handler results on timeout |

Protocol limits (`limits`, merged with `DEFAULT_PTC_LIMITS`): `maxCalls: 32`,
`maxFrameBytes: 262144`, `maxOutputBytes: 131072`, `maxStructuredDepth: 32`,
`maxStructuredKeys: 2048`, `maxStructuredStringLength: 32768`.

Error codes in fail frames are canonical protocol codes: `compile-error`,
`guest-error`, `memory-limit`, `timeout`, `output-limit`, `invalid-result`,
`runtime-error`, `internal-error`. Tool-level errors use protocol
`TOOL_ERROR_CODES`.

## Known gaps and non-goals

- **Not a separate OS security boundary.** The worker thread shares the host
  process, address space and privileges. QuickJS/wasm is the memory-safety
  boundary against guest JS escape; a vulnerability in QuickJS, Emscripten or
  V8 could potentially escape to worker Node code and then host capabilities.
  Use OS-level sandboxing/least privilege if you need defense against engine
  exploits. The worker does inherit the parent process environment at the OS
  level, but that environment is never passed into the QuickJS context.
- **No core integration inside this package.** This package still exposes only
  the runtime primitive. The `run_code` entry point, per-call
  policy bridge, durable structured result and replay reader are composed by
  `@ih-neo/local-session` (`ptc` option); see
  [`docs/ptc-host-brokered.md`](../../docs/ptc-host-brokered.md). The Desktop setting belongs to the application.
- **No per-call cancel API or CPU-time accounting.** Run-level cancellation via
  `AbortSignal`/`dispose()` and wall timeout exist; the worker understands
  protocol `cancel`/`revoke` frames but the public API does not expose
  `cancelCall`. There is no separate CPU-time or instruction-count limit beyond
  wall timeout and QuickJS interrupt checks.
- **Cancellation and timeouts do not roll back side effects.** A handler
  may finish after the broker abandons it. A late result cannot change a
  settled record. Check the original operation before repeating it.
- **Guest APIs.** The guest has no module loader, host network, process APIs or shared-memory bridge. The optional TypeScript console captures values inside QuickJS.
  (QuickJS's `SharedArrayBuffer`/`Atomics` intrinsics can only share memory
  within the guest's own wasm realm and cannot block the parent thread.)
- **No determinism for Date/Math.random.** Guests may observe wall-clock time
  and timing side channels; host handlers receive real AbortSignals and run
  in real time.
- **Error-message disclosure.** A tool error's message and successful values
  are deliberately visible to the guest; host `authorize`/handlers must not
  put secrets into returned values or error messages. Host `description` and
  runtime configuration are never passed to the guest.
- **Bounded, not synchronous, hard kill.** On wall timeout the worker is
  assembled with normal termination; if `worker.terminate()` somehow exceeds
  `terminateGraceMs`, the parent stops waiting (and the worker is unref'd) so
  the run result stays bounded. The thread is expected to die immediately in
  normal Node operation.
- **Platform verification.** Tests were run on Windows with Node 24.22.3 and
  the pinned wasm package; no Linux/macOS-specific behavior is implemented,
  and source-mode tests require Node >= 24 (native TypeScript type stripping
  for the worker entry). Packed builds compile worker/runtime to `.js`.

## Testing and build

From this package directory (Node >= 24; use the repo's pinned pnpm):

```sh
pnpm test                    # vitest run test — real QuickJS + real worker threads, no mocks
pnpm run build               # tsc -p tsconfig.build.json -> dist/ (index.js, worker.js, envelopes.js)
```

From the repository root:

```sh
pnpm --filter @ih-neo/ptc-quickjs test
pnpm --filter @ih-neo/ptc-quickjs run build
pnpm typecheck
pnpm check:boundaries
pnpm check:packages
```

The suite uses real `quickjs-emscripten` wasm and real workers to cover:
generated `tools.*` calls, loops/conditionals, overlap and mapping under
`Promise.all`, per-call denial/authorization failure, schema-invalid args,
handler errors, `maxCalls`, optional scheduler, hostile global/prototype/
dynamic-import/forbidden-key attempts, wall-timeout of an infinite loop,
host-wait pause beyond the original deadline (allow, denial, post-wait CPU
timeout, cancel/dispose cleanup),
timer cleanup, oversized array rejection, huge output/frame/shape rejection, compile/runtime/
non-JSON/stack failures, late handler settlement after timeout, cancellation
before and during runs, disposal and configuration validation.

## Scope lifetime

The optional `scope.status()` snapshot is `retained`, `cleared` or `unknown`. It describes the host lease at the time of the call, not the presence of a particular binding. It never exports the heap or replays code. A model context projection alone does not dispose a scope.
