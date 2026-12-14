# Keyed model-input baselines

Import the baseline functions and types from `@ih-neo/model-usage`.

| Export | Contract |
| --- | --- |
| `prepareInputBaseline(route, request)` | Synchronously captures the selected public Neo input. Returns a `PreparedInputBaseline`, or `undefined` for invalid input. |
| `PreparedInputBaseline` | Carries the detached `coordinate`, `sessionId`, `purpose`, and the `messages` and `tools` counts. Call `materialize(key, namespace)` to produce an `InputBaseline`. |
| `InputBaseline` | Versioned JSON data with `coordinate`, `messageCount`, `toolCount`, `seriesTag`, and opaque keyed digests. |
| `readInputBaseline(value)` | Validates a decoded JSON value and returns a detached baseline, or `undefined` for invalid or unsupported data. |
| `compareInputBaselines(previous, current, purpose)` | Compares baselines and returns an `InputComparisonWitness` with the v1 `comparison` and an `advance` flag. Pass the purpose from the prepared current input. |
| `ComparisonRoute`, `InputCoordinate`, `InputComparisonPurpose` | The public route input, dispatch coordinate, and purpose types. |
| `InputComparison`, `InputComparisonCheckpoint`, `readInputComparison(value)` | The v1 observation contract and its validating reader. |

Call `prepareInputBaseline` at dispatch, before starting asynchronous work.
Its materializer retains the coordinate and series metadata plus intermediate
digests. The digests cover ordered messages and their role-specific public
fields, image references and metadata, instructions, ordered tool schemas, and
the caller's public route labels and fingerprint. The projection follows the
legacy tracker's normalization of empty instructions, absent tools, and unknown
route fields.

Use a secret random byte key of at least 32 bytes and a stable namespace for
each storage scope. Materialization derives a key for the namespace, session,
and purpose. The resulting series tag and content digests are specific to that
keyed series. The baseline includes the dispatch coordinate and counts. Store
the key independently of the JSON. The packed message digests use 32 bytes per
message before standard padded Base64 encoding.

```ts
const prepared = prepareInputBaseline(route, selectedRequest)
if (prepared) {
  const current = prepared.materialize(key, namespace)
  const previous = readInputBaseline(storedValue)
  const { comparison, advance } = compareInputBaselines(previous, current, prepared.purpose)
  // Use comparison in the observation and advance to screen an eventual write.
}
```

An absent predecessor produces `first` and permits advancement. A matching,
ordered predecessor produces `continued` with the common message prefix and
independent instruction, tool, and route comparisons. A different series tag
produces `unconfirmed`. A duplicate or stale coordinate in the same series
produces `out-of-order`. Both return counts only and set `advance` to false.
Turn order follows the start and step across input IDs. Other purposes apply
the same order check when the input ID matches.

The host supplies storage, confirmation, and timing. Use the reader on JSON
from the host's trusted store. It validates structure and canonical Base64
encoding. The host is responsible for baseline provenance and for checking
advancement against the latest confirmed checkpoint when concurrent calls can
finish out of order.

The optional `checkpoint` field in a v1 observation may use `restored` when
the host confirms a persisted predecessor, and `unavailable` when it cannot
obtain a baseline. `continued` and `restored` require the previous coordinate
and its associated comparison fields. They may include `elapsedMs` as a
nonnegative safe integer. `first`, `unconfirmed`, `out-of-order`, and
`unavailable` carry counts only. The reader rejects checkpoint metadata that
does not fit the observation. The memory-only `createInputComparisonTracker`
continues to emit v1 observations without checkpoint metadata.
