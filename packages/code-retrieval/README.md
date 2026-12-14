# @ih-neo/code-retrieval

An in-memory, offline index for finding relevant source code by identifier, path, or caller-supplied vector. Requires Node.js 24 or newer. The ESM entry point and TypeScript declarations ship with zero runtime dependencies.

## Setup

From this package directory, run `pnpm pack`. In your consumer, install the resulting tarball with `npm install --offline /path/to/ih-neo-code-retrieval-0.1.0-dev.0.tgz`.

```js
import { createHash } from 'node:crypto'
import { createCodeIndex } from '@ih-neo/code-retrieval'

const index = createCodeIndex()
const bytes = Buffer.from('export function scheduleBackoff(task) { return task.retry() }\n')
const version = createHash('sha256').update(bytes).digest('hex')
const { snapshot } = await index.upsert({ path: 'src/worker.mjs', version, bytes })

const { hits } = index.search({ text: 'worker backoff retry', expectedSnapshot: snapshot, limit: 5 })
for (const hit of hits) {
  console.log(hit.path, hit.version, hit.startLine, hit.endLine, hit.text)
}

index.remove('src/worker.mjs', { expectedVersion: version })
```

## Public API

| Operation | Contract |
| --- | --- |
| `createCodeIndex(options?)` | Creates one index. Defaults are 2 MiB per source, 4,096 bytes and 48 lines per chunk. The configurable bounds are 1 byte–64 MiB per source, 4–65,536 bytes and 1–1,024 lines per chunk, and optional `vectorDimensions` from 1–4,096. |
| `index.snapshot` | Frozen, opaque token for the current state. Compare by object identity. Its `revision` is diagnostic and starts at zero per index. Passing an older or foreign token as `expectedSnapshot` raises `STALE_SNAPSHOT`. |
| `await index.upsert({ path, version, bytes }, { signal?, expectedSnapshot? }?)` | Accepts a `Uint8Array` or asynchronous iterable of byte blocks. Returns `{ status, chunks, snapshot }`. A complete valid source publishes atomically as `indexed`. Invalid UTF-8 or binary control bytes publish as `excluded` with zero chunks. Repeating the active version with identical bytes returns `unchanged` and preserves its attachments and snapshot. |
| `index.remove(path, { expectedVersion?, expectedSnapshot? }?)` | Deletes the source, postings and vectors and returns whether a published source was present. A mismatched expected version raises `STALE_SOURCE`. An accepted removal invalidates a pending upsert for that path. |
| `index.search({ text?, vector?, limit?, expectedSnapshot?, signal? }?)` | Returns `{ snapshot, hits }`. Text accepts up to 1,024 UTF-16 code units. Limit defaults to 10 and accepts 1–100. An empty query returns no hits. |
| `index.setVectors({ path, version, vectors }, { expectedSnapshot? }?)` | Replaces the vector attachments for one current source and returns a snapshot. Use an empty list to clear them. Each entry is `{ startByte, values }` and must address a distinct chunk returned by `upsert`. |

Each snippet has `path`, `version`, `startByte`, `endByte`, `startLine`, `endLine`, `text`, and an optional-valued `symbol`. Byte intervals are zero-based and half-open. Line numbers are one-based and inclusive, with newline bytes assigned to the line they terminate. CRLF, LF and lone CR are preserved. A leading BOM counts toward offsets and is preserved when its bytes are in the snippet. Encoding `text` as UTF-8 reproduces the original byte slice. Snippets use nonoverlapping spans, prefer declaration boundaries, and split oversized lines at UTF-8 character boundaries. Recognized leading copyright or license banners and whitespace-only chunks are skipped.

Hits also include a `score`, optional `lexical: { score, terms }`, and optional `vector: { cosine }`. Lexical search uses Okapi BM25 over source terms, with field boosts for declarations and relative paths. It matches full identifier spellings and case-insensitive camel, acronym and snake subtokens. Any matching query term can contribute. Vector fields report positive cosine similarity. Hybrid search combines the two ranked lists with equal-weight reciprocal rank fusion. Scores are specific to the query and snapshot. Ties are broken by relative path, then byte offset.

## Local vectors

Enable vectors with one dimension count per index. Supply arrays of finite numbers, `Float32Array`, or `Float64Array`. All vectors must have the configured dimension and nonzero norm. The index copies and normalizes inputs. Feed it document and query vectors from the same locally chosen model and preprocessing pipeline. This example uses illustrative vectors.

```js
const index = createCodeIndex({ vectorDimensions: 2 })
const path = 'worker.mjs'
const version = 'immutable-worker-blob'
const { chunks } = await index.upsert({
  path, version, bytes: Buffer.from('function scheduleBackoff() {}'),
})
index.setVectors({ path, version, vectors: [{ startByte: chunks[0].startByte, values: [1, 0] }] })
const { hits } = index.search({ text: 'delay failed work', vector: [1, 0] })
```

## Source ownership and limits

- Use one index per workspace or source view. The host supplies canonical, slash-separated relative paths and authorizes any source I/O. Paths are case-sensitive keys. Supply bytes from the immutable version you name, such as a Git blob or a digest of the exact bytes. The index detects different bytes for a reused **active** path/version through SHA-256 and raises `VERSION_CONFLICT`. The host maintains historical version identity and checks results before opening or applying edits to a live file.
- Stream one file at a time or bound ingestion concurrency. Each update buffers at most one capped file before publishing. Stream failures, cancellation and size-limit violations preserve the published version. If the host chooses to exclude an oversized replacement from its view, it should explicitly remove the prior version. Pass the same abort signal to a cancelable producer for prompt resource cleanup.
- Concurrent writes to different paths can proceed independently. A second pending write to one path raises `UPDATE_IN_PROGRESS`. An accepted removal aborts that path's pending write with `SUPERSEDED_UPDATE`. Use `expectedSnapshot` for compare-and-swap against any index change. Moves consist of separate remove and upsert operations. For an atomic whole-workspace switch, prepare a separate index and publish it at the host boundary.
- The index lives in memory and can be rebuilt from host-owned sources. Lexical queries visit matching postings, with broad queries visiting more candidates. Vector queries scan the attached vectors exactly. Search is synchronous, so same-thread abort delivery during a large query requires the host to run searches in a worker.
- Declaration recognition is heuristic and language-agnostic. Imports and alias spellings can contribute lexical evidence where they occur. Cross-file binding resolution, type-aware parsing and synonym discovery require separate host capabilities or caller-supplied vectors. UTF-8 files that happen to contain no rejected control bytes are eligible as text. The host controls ignore rules, generated-file exclusion, retention, and package lifecycle.

## Reference implementations

- DSH caps and formats ripgrep regex matches. [DSH source grep](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/fs/tool-fs-search/src/grep.ts)
- OpenCode uses ripgrep for literal and regex source matching. Its separate session index searches conversation records. [OpenCode source grep](https://github.com/anomalyco/opencode/blob/045e9e3a23ff18c0026b1c504d83403e80d6f64a/packages/core/src/tool/plugin/grep.ts) · [OpenCode session index](https://github.com/anomalyco/opencode/blob/045e9e3a23ff18c0026b1c504d83403e80d6f64a/packages/core/src/session/search.ts)
- ZCode delegates source matching and context to a filesystem search port. [ZCode source grep handler](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/tool/handlers/grep.ts)
- Pi uses ripgrep for source matching and Okapi BM25 over separate fields for tool discovery. The latter informs the use of ranked fields for source retrieval here. [Pi source grep](https://github.com/earendil-works/pi/blob/f2b1a589b0139e2d50bc1c99a1c2d44da393611a/packages/coding-agent/src/core/tools/grep.ts) · [Pi tool discovery](https://github.com/earendil-works/pi/blob/f2b1a589b0139e2d50bc1c99a1c2d44da393611a/packages/coding-agent/src/extensions/tool-search/tool.ts)

## Verification

Run `node --test` for the public-contract tests and `node bench.mjs` for the 1,000-file synthetic benchmark. Set `CODE_RETRIEVAL_TMPDIR` to an existing scratch directory to place generated fixtures there.
