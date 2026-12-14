# @ih-neo/tool-retry

An opt-in retry guard for one explicitly replay-safe tool operation. Requires Node 24 or later and has zero runtime dependencies.

## Setup

From the package directory, run `npm pack`. In a separate project, run `npm install /path/to/ih-neo-tool-retry-0.1.0-dev.0.tgz` and import `runWithToolRetry` from `@ih-neo/tool-retry`. The package includes TypeScript declarations. Run `npm test` from the package directory to run the built-in Node tests.

## Example

Wrap a read of one admitted editor source. Here `source` identifies the admitted path and `version` is an opaque generation supplied by the editor or workspace. The caller owns the abort controller and provides the current admission.

```js
import { readFile } from 'node:fs/promises'
import { runWithToolRetry } from '@ih-neo/tool-retry'

export function readEditorSource({ path, source, version, getCurrentAdmission, signal }) {
  const identity = { operation: 'read-editor-source', source, version }

  return runWithToolRetry({
    operation: ({ signal }) => readFile(path, { encoding: 'utf8', signal }),
    signal,
    policy: {
      scope: 'read-only',
      identity,
      getCurrentIdentity: () => {
        const current = getCurrentAdmission()
        return current?.path === path
          ? { operation: 'read-editor-source', source: current.source, version: current.version }
          : undefined
      },
      maxRetries: 2,
      initialDelayMs: 10,
      maxDelayMs: 100,
      classify: (error) => {
        // These codes describe temporary contention in this specific filesystem read.
        if (error?.code === 'EBUSY' || error?.code === 'EAGAIN') return { kind: 'transient' }
        return { kind: 'terminal' }
      },
    },
  })
}
```

## Contract

- `policy.scope` admits a specific `read-only` or `idempotent` operation. Use `idempotent` for work that is safe to repeat and has no external side effects or ambiguous dispatch. Pin the same implementation, input, admitted source and version across attempts. Choose a version that changes when the binding, contents, input or authority changes and avoid reusing generations. `getCurrentIdentity()` checks the live admission synchronously just before each attempt, including the first. Return `undefined` when admission is revoked. The runner snapshots the supplied identity and compares all three fields exactly.
- `operation({ identity, attempt, signal })` receives the frozen identity, the one-based attempt number and the original caller signal. The operation can return a value or a promise. It should settle only after any per-attempt work has stopped. The guard awaits settlement before making another attempt. Every resolved value ends the run and is preserved by reference, including a structured tool error.
- `classify(error, attempt)` is synchronous and receives the exact thrown value. Only `{ kind: 'transient' }` admits a reattempt. Return that decision only after confirming a temporary condition, settled execution and no side effects. Terminal, authority, invalid input, stale binding, unknown dispatch outcome, side effects and provider retry classifications stop. Common abort, permission, missing-path, stale and invalid-argument errors are terminal even if a classifier would admit them. An arbitrary timeout or transport rejection alone establishes neither settlement nor replay safety.
- `maxRetries` counts additional attempts. Zero runs the operation at most once. Delays double from `initialDelayMs` and stop growing at `maxDelayMs`. A transient decision may include `retryAfterMs` for a remaining relative backoff or `retryAtMs` for an absolute epoch-millisecond timestamp supplied by the operation source. The delay is the largest of the local delay and supplied minimums, rounded up to whole milliseconds. The guard stops if the minimum exceeds the configured per-delay cap. Supply `now` to replace `Date.now` or `delay(ms, signal)` to replace the abortable timer in deterministic tests. An injected delay should release its own resources on abort.
- `onAttemptSettled(event)` is an optional observer that receives the original result or error with its attempt context. The runner awaits it. An observer failure after a returned value leaves that value in the result and sets `observerFailure`. An observer failure after a thrown operation error also stops further execution, with both errors reported separately.
- A cancellation before an attempt or during backoff prevents further dispatch. Cancellation during an operation is cooperative. If the operation resolves, its value is returned even when the caller has since cancelled. If it throws after cancellation, the outcome records the cancellation reason and the original thrown value. An observer must settle before the runner can report its outcome.

### Outcomes

All outcomes include the pinned `identity`, the number of actual `attempts` and, when applicable, `lastFailure: { attempt, error }` and `observerFailure: { attempt, error }`. Error payloads are the original values, including non-`Error` thrown values.

| Status | Fields and meaning |
| --- | --- |
| `succeeded` | `value` is the exact resolved value. `lastFailure` can record an earlier attempt. |
| `failed` | `reason` is `operation-error`, `observer-error`, `identity-changed`, or `retry-delay-exceeds-limit`. A refusal at initial admission has zero attempts. |
| `failed` | `reason: 'control-error'` carries the original control `error` and a `stage` of `identity`, `classify` or `backoff`. `lastFailure` still identifies any prior operation error. |
| `cancelled` | `reason` is the original caller signal reason. |

Invalid setup rejects the promise before dispatch.

## Integration boundaries

Apply the guard inside a trusted tool adapter after validating the input and authorizing the concrete read. The caller owns the source version, authority check and any atomic binding or version validation needed within the operation. A raw `readFile` against a mutable path does not pin filesystem content across an OS-level race. For exact snapshot semantics, read from an immutable snapshot or have the adapter validate the revision before exposing the result.

Leave provider transport retries with the provider adapter and its usage accounting. A tool adapter may pass an already-normalized delay hint for its own eligible operation. Keep host publication, persistence and other callbacks outside the operation closure so a downstream observer error cannot replay the call. This package does not provide authorization, operation timeouts, rollback, tool dispatch or a turn-level retry budget.
