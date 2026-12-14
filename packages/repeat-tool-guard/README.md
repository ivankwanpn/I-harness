# @ih-neo/repeat-tool-guard

Detect consecutive identical tool result batches within one turn. The host creates a guard per turn, supplies candidate batches with trusted tool effects, and decides how to present or act on a notice.

```ts
import { createRepeatToolGuard } from '@ih-neo/repeat-tool-guard'

const guard = createRepeatToolGuard({ mode: 'pause', restartOnSuccess: ['wait_for_job'] })
const preview = guard.prepare({
  request: 42,
  results: [{
    name: 'workspace.read',
    argumentsJson: '{"path":"README.md"}',
    content: 'Repository overview',
    effect: 'read',
  }],
})

// After the host accepts the corresponding result batch:
if (preview.commit() && preview.notice) {
  handleRepeatNotice(preview.notice)
}
```

`prepare({ request, results })` uses the positive safe-integer revision of the original request. Revisions can have gaps and must increase within an instance. Pass the entire result batch in its original order. Each result includes the full public tool name, JSON arguments, exact output string, optional nonempty error code, and a host-classified effect of `read`, `write`, `execute`, or `unclassified`. An omitted error code represents success.

The preview leaves the guard unchanged. Its `commit()` returns `true` once if no other preview has committed and no reset has occurred since preparation. Discard a preview when the host discards the batch. An invalid, already committed, or older request revision yields no notice and `commit()` returns `false`. A competing preview becomes stale once another preview commits. Re-prepare a still-current batch against the new state if needed. `reset()` clears the streak and invalidates outstanding previews while preserving the committed revision so replays stay rejected.

Matching uses canonical JSON arguments, full public names, exact output strings, error codes, trusted effects, and batch length and order. Canonical arguments ignore object key order and JSON formatting, preserve array order, and normalize equivalent decimal spellings without rounding. Duplicate object keys follow Node's JSON parsing semantics. A changed batch begins a new streak at count 1. Empty or malformed batches, arguments that exceed Node's capacity to canonicalize, unclassified effects, and batches containing a successful `restartOnSuccess` tool clear the streak when committed. Restart names match exactly, and failed results from those tools can still form streaks.

- `remind` is the default mode. Reminders occur at counts 3, 5, and 8 by default.
- `pause` emits a pause at exactly `pauseAt` (default 5) when every result has trusted effect `read`. A lower configured reminder threshold must precede it. At advisory thresholds, batches containing writes or executions receive reminders. `pauseAt` can be configured independently of the advisory thresholds.
- `off` emits no notices. Valid fresh previews can still be committed.

Advisory thresholds must be a nonempty list of distinct safe integers of at least 2. `pauseAt` must also be a safe integer of at least 2.

A notice contains `kind: 'repeat-tool'`, `level`, `count`, `firstRequest`, `request`, `batchSize`, `tools`, and `readOnly`. The tool list shows the first four distinct public names in batch order, each limited to 128 UTF-16 code units. Matching uses the full name. Arguments and outputs are hashed during preparation and never retained in the guard state or returned in notices. The guard keeps the last committed revision and at most one streak. The host owns tool approval, budget, and delivery of any notice.

The package builds to ESM and TypeScript declarations with Node 24 and has no npm runtime dependencies. Run `npm run build` and `npm test` with the pinned development tools already available.
