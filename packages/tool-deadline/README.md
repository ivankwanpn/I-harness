# Foreground tool deadlines

`@ih-neo/tool-deadline` handles one admitted foreground call. The host chooses a tool's optional deadline and calls `startToolCall` when the operation starts, after approval and admission. The producer receives a new, scoped `AbortSignal`.

```js
import { startToolCall } from '@ih-neo/tool-deadline'

const call = startToolCall(
  (signal) => service.lookup(key, { signal }),
  { signal: turnSignal, timeoutMs: toolDeadlineMs },
)

const outcome = await call.outcome
if (outcome.kind === 'completed') useResult(outcome.value)
else reportCallOutcome(outcome)

void call.settlement.then(recordProducerSettlement)
```

`outcome` and `settlement` are separate observations.

| Observation | Meaning |
| --- | --- |
| `outcome.kind === 'completed'` | The producer fulfilled. The value retains whatever meaning the producer assigns to it. |
| `outcome.kind === 'failed'` | The producer threw or rejected before cancellation or expiry won. |
| `outcome.kind === 'cancelled'` | The parent signal won. The child receives the parent's reason. A pre-aborted call skips invocation. |
| `outcome.kind === 'timed-out'` | The configured deadline won. The child receives the same `ToolDeadlineError` carried by the outcome. |
| `settlement` | Resolves to `fulfilled`, `rejected`, or `not-started`. It carries no result or error payload. It can remain pending if the producer never settles. |

Cancellation and expiry request that the producer stop. Confirming termination or cleanup of an external action requires evidence from the service, process, or sandbox that owns it. The host must use that evidence when deciding whether the operation can safely be retried. Late fulfillment and rejection update only `settlement`.

An omitted `timeoutMs` creates no timer. Use `isToolDeadlineMs(value)` to validate a configured duration before passing it to `startToolCall`. The range of 1 through 2,147,483,647 ms comes from the Node timer used for opted-in calls. The timer and parent abort listener are removed when the caller outcome settles. Expiry follows the Node event loop, so a synchronously blocked event loop can delay it. The package has no registry, persistent state, or runtime dependencies.

Run `npm test` with Node 24 or newer. Neo's workspace Vitest run also discovers and runs the same nine cases.
