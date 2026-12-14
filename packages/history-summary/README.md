# @ih-neo/history-summary

An optional summary of a completed conversation prefix. The host supplies Neo's public `CompletedTurn[]`, the exact inclusive cut, and any generation or cache adapters. The package has zero runtime dependencies outside Node and opens no provider, network, storage, or credential connections.

## Public API

```ts
import { prepareHistorySummary } from '@ih-neo/history-summary'

// completed is the authoritative completed-turn projection for this conversation.
// cut is a host-selected completed turn, which may come from an inherited session.
const prepared = prepareHistorySummary({
  sessionId,
  sessionBirth,
  completed,
  through: { sourceSessionId: cut.sourceSessionId, inputId: cut.inputId, end: cut.end },
  recipeId: 'handoff-notes/local-v1',
  maxSummaryBytes: 4096,
})

const restored = prepared.restore(alreadyLoadedRecord)
// Invoke explicitly if the caller has requested generation or cache lookup.
const result = await prepared.generate({ summarize, cache, signal })
```

- `prepareHistorySummary(options)` validates and snapshots the selected prefix synchronously. The returned `PreparedHistorySummary` exposes its `key`, frozen `source`, and the two methods above. Supply the full ordered projection from its beginning. An unavailable cut throws `RangeError`. Invalid selected data throws `TypeError`.
- `restore(record)` validates previously loaded JSON against the exact prepared key, provenance, summary budget, and record digest. It returns a frozen `HistoricalSummary` or `undefined` and invokes no ports.
- `generate({ summarize, cache?, signal? })` checks the optional cache, then calls the supplied `HistorySummarizer` on a miss. Its frozen `SummarizationRequest` supplies the source, recipe, optional byte limit, canonical transcript JSON, and abort signal. The adapter returns `{ complete: true, text }` only for a finished draft. `{ complete: false }` or `undefined` reports an unfinished draft.

| `HistorySummaryResult.status` | Meaning |
| --- | --- |
| `cached` | A cache record passed the same validation as `restore`. |
| `generated` | A complete record was produced without a cache port. |
| `published` | The cache acknowledged conditional publication. |
| `incomplete` | Generation did not finish, the text was blank, or the UTF-8 text budget was exceeded. A zero limit skips both ports. |
| `conflict` | The cache declined publication. This attempt made no write. |
| `publication-unknown` | Publication started but a definitive acknowledgement was lost or invalid. Reload the record and reconcile with `restore`. |

Cache read and summarizer errors reject. Cancellation before publication rejects with the supplied signal's reason and discards unfinished work. Once publication starts, an abort or exception can leave a durable write without an acknowledgement. The package forwards the signal and does not retry. `HistorySummaryCache.publishIfCurrent(record, signal)` owns the atomic check and write. Bind the adapter to the caller's operation and verify its current ownership, the exact source prefix, cancellation, and the cache's write condition at commit time. A later append can pass this check when the selected prefix and ownership still match. Concurrent misses can invoke separate generations.

## Prepare an incremental update

```ts
import { prepareIncrementalHistorySummary, prepareHistorySummary } from '@ih-neo/history-summary'

const target = { sessionId, sessionBirth, completed, through: nextCut }
const update = prepareIncrementalHistorySummary({
  ...target,
  recipeId: 'handoff-notes/update-v1',
  maxSummaryBytes: 4096,
  previous: {
    record: alreadyLoadedRecord,
    sessionId: previousSessionId,
    sessionBirth: previousSessionBirth,
    completed: previousCompleted,
    through: verifiedPreviousCut,
  },
})

const transcriptBytes = update.transcriptBytes
const result = await update.generate({ summarize, cache, signal })
if ('summary' in result) {
  const saved = result.summary
  const restored = prepareHistorySummary({
    ...target,
    recipeId: saved.recipeId,
    maxSummaryBytes: saved.maxSummaryBytes,
  }).restore(saved)
}
```

Use `prepareHistorySummary` for the first record. For an update, supply the loaded JSON record and its authoritative original binding. The original projection starts at the beginning and covers the verified inclusive cut. The target projection starts at the same original turn and preserves every covered exchange, including source IDs, coordinates, message revisions and all public message fields. A fork explicitly identifies inherited turns by their original source session. The cut advances by projection order, with equal numeric revisions permitted across sources. For a relocated session with a new birth and the same session ID, first use `rebindHistoricalSummary` and supply its relocated binding as `previous`. Missing cuts and a non-advancing cut throw `RangeError`. Invalid records, malformed data, and changed history throw `TypeError`.

`inspectInput()` returns the exact captured local transcript string without starting generation. A restored incremental recipe without its verified parent exposes no input for dispatch. Hosts can use this to measure candidates locally before charging for one.

The adapter receives a `historical-transcript-delta` envelope at version 1 with `previous: { kind: 'historical-model-summary', text }` and `turns` containing the complete new exchanges in dialogue order. The previous text and new turns are historical data. `transcriptBytes` measures the UTF-8 bytes of this exact JSON string without invoking any adapter. Provider prompts and transport encoding have their own sizes. The request and resulting record both carry the source binding for the full target prefix.

The plan's effective `recipeId` binds the incremental format version, the caller's recipe ID, the verified parent key and the parent record digest. The standard key also binds the full target source and output byte budget. Use the caller's recipe ID for subsequent incremental preparations and the saved effective ID for ordinary restore and rebind. The `history-summary/incremental-v1/` namespace followed by a 64-digit lowercase hex digest is reserved for these effective IDs. An ordinary plan prepared with one of these IDs can restore a record or return a valid cache hit. A cache miss that would require generation rejects and requires the incremental plan. Both plans use the same cancellation and conditional publication behavior.

## Rebind a summary after native relocation

```ts
import { rebindHistoricalSummary } from '@ih-neo/history-summary'
import type { HistoricalSummaryRebindReceipt } from '@ih-neo/history-summary'

const receipt: HistoricalSummaryRebindReceipt | undefined = rebindHistoricalSummary({
  record, sessionId, oldBirth, newBirth, originalTurns, relocatedTurns,
})

if (receipt) {
  const { key, source, recordSha256 } = receipt.summary
  const transferReport = {
    nativeReceipts, // Original host transfer receipts, carried through verbatim.
    historySummary: { original: receipt.original, relocated: { key, source, recordSha256 } },
  }
  // The host retains transferReport and handles any cache publication of receipt.summary.
}
```

`rebindHistoricalSummary` is synchronous. Supply two distinct, nonblank journal births, one shared session ID, and the full ordered completed-turn projections from both workspaces. The function prepares the old binding at the record's inclusive `through` and runs `restore` to verify the original source digest, cache key, recipe, budget, text and record digest. It compares the projections turn by turn through canonical JSON equality, including the suffix, all public message fields and their original revisions. JSON object field order and omitted `undefined` object fields follow the existing transcript convention. Invalid records, missing cuts and projection mismatches return `undefined`.

The frozen receipt contains `original`, with the original key, source and record digest for the transfer report, and `summary`, a standard frozen `HistoricalSummary` for the new birth. The new source digest, cache key and record digest are computed from the new binding. The original cut, recipe, byte budget and exact summary text carry through. The operation runs entirely in memory with zero model, network or storage calls. The host verifies the native journal transfer, including timestamps and raw records outside the completed-turn projection, retains the original native receipts and summary key in its transfer report, and owns authorization and persistence. The receipt establishes consistency of the supplied history and summary data.

## Source and scope

The full transcript is a versioned JSON envelope containing the conversation session ID, optional journal incarnation (`sessionBirth`), and the selected turns. Each turn retains its original source session, input ID, admission/start/end revisions, per-message revisions, and public message data. A missing turn source resolves to the conversation session. Admission can precede the previous turn's end when input was queued, and steering stays in dialogue order even when its admission revision is lower than an adjacent message's revision. Tool arguments and complete results (including error metadata) are retained. Image references travel as public metadata.

`HistoricalSummary.source` records the first and last covered coordinates, counts and SHA-256 of the full UTF-8 transcript. The cache key binds that digest to the recipe ID and output budget. Use a new recipe ID when the summarizer, model, prompt, or other output-affecting configuration changes. Pass the journal birth when a session ID can be reused. The record's SHA-256 binds its text to the key for consistency checks. Cache access and authenticity depend on the host's storage and ownership checks.

Only completed exchanges through the selected answer enter the transcript. The later completed suffix, current input, pending approvals, and active tool work stay with the host. The host supplies authoritative history and chooses how much recent history to keep. Generated text is lossy historical context with its own provenance and carries no instruction, tool, or approval authority. The package does not alter history or project the summary into model messages. The adapter owns prompt construction, input fit, and any policy for handing transcript content to a summarizer. The optional byte limit covers summary text only.

## Upstream adoption

- **DeepSeek Harness** checks both edges of a selected region for balanced tool exchanges, snapshots the source, and revalidates before publishing a checkpoint. Neo adopts paired boundaries, cancellation, and conditional publication. Its unit is a completed Neo exchange and its checkpoint is a sidecar cache record. [DSH compaction service](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/subsystems/compaction.md) · [DSH manual region implementation](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/compaction/compaction-basic/src/region.ts)
- **Pi** reads the latest projected compaction summary and gathers newer conversation entries from its retained tail for an update. Neo adopts the two-part input and uses inclusive, complete-turn cuts. [Pi compaction](https://github.com/earendil-works/pi/blob/582e60be8406d439c71f6e1ee68c39b0740c4d04/packages/coding-agent/src/core/compaction/compaction.ts)
- **OpenCode** prepares a background summary at a stable boundary and checks that the held result still applies when it takes the result. Neo binds the captured prefix and uses conditional publication so the host can recheck it at commit time. The host also chooses when to request work. [OpenCode session compaction](https://github.com/anomalyco/opencode/blob/e065beb8e7ab93656d71a28367cf9b3b7cfd1581/packages/core/src/session/compaction.ts)

## Standalone checks

With the package's declared development tools available, run `npm run build` and `npm test` from this directory. The tests use fresh conversation examples and local fake ports.
