# @ih-neo/session-diagnostics

Create a local, shareable report for an admitted queue or a stalled session. Pass coarse observations already collected by the Desktop or CLI. The package does no collection and has no runtime dependencies.

```js
import { serializeSessionDiagnostics } from '@ih-neo/session-diagnostics'

const json = serializeSessionDiagnostics({
  observer: 'live',
  queuedCount: 1,
  active: 'started',
  composer: 'attempted',
  draftReceipt: 'matched',
  modelStage: 'receiving',
})
```

```json
{
  "schema": 1,
  "observer": "live",
  "queuedCount": 1,
  "active": "started",
  "queueDormant": null,
  "hold": "unknown",
  "composer": "attempted",
  "draftReceipt": "matched",
  "modelStage": "receiving",
  "fault": "unknown",
  "completedWork": "not-checked"
}
```

Use `projectSessionDiagnostics(evidence)` for the same fields as a frozen object. The consumer can localize the enum labels. Use `serializeSessionDiagnostics(evidence)` for the copyable JSON with fixed key order and a final newline. Both functions also accept an existing report, including one transferred as JSON, and apply the same field allowlist. Reprojection preserves `unknown` and produces the same JSON.

## Evidence boundary

| Field | Consumer supplies |
| --- | --- |
| `observer` | `live` when the scoped owner can be observed, `journal-only` when only the scoped journal is available, or `unavailable` when neither can be checked. |
| `queuedCount` | The count of durable admissions with no start or cancellation. Supply zero only if observed. The report uses 99 for 99 or more. |
| `active` | An observed `idle`, `started`, `tool-result-pending`, or `outcome-unconfirmed`. A pending result records a tool request with no corresponding result. Its execution status is unknown. |
| `queueDormant`, `hold` | Explicit evidence of a dormant queue or a hold. Use `held`, `approval`, `question`, or observed `none` for the hold. |
| `composer` | Local renderer evidence. `empty` means no composer draft, `editing` means an unsent edit, and `attempted` means a locally marked send, steer, or aside attempt. Omit it when the caller has no composer evidence. |
| `draftReceipt` | `matched`, `mismatch`, or `no-admission-observed` for the exact draft in the selected session scope. |
| `modelStage` | A phase correlated to the current live turn and model step. A requesting or quiet phase describes local observation. Provider receipt or progress may be unknown. |
| `fault` | A trusted category from the exported type. Supply `unclassified` for an observed fault outside that vocabulary. A tool timeout and an unconfirmed external effect require their respective explicit evidence. |

The report always sets `completedWork` to `not-checked`. An empty queue and an idle session describe current state. Verification of past work, billing, and external effects is outside this report’s scope.

Omit unavailable observations. They become `unknown` or `null`. An `unavailable` observer leaves session evidence unknown. Local `composer` evidence can still be supplied. A local attempt leaves host admission unknown until independently observed. An explicit host, journal, observer, or unclassified observation fault can still explain why the snapshot was unavailable. Journal-only evidence can report explicit queue or hold observations. Live model phases are emitted only for a live observer with a started turn.

The projection selects a fixed set of own data properties from a plain record and copies only recognized literals, booleans, and capped integers. Supply the coarse contract directly. Session IDs, timestamps, paths, configuration, transcripts, tool arguments, and errors stay with the caller.

Run `node --test` in this package or `pnpm exec vitest run packages/session-diagnostics` from the full workspace.
