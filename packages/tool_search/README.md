# @ih-neo/tool_search

A protocol-neutral catalog for deferred tools. The host supplies public metadata and the canonical names eligible for discovery in the current capability scope. The catalog lets the host keep a fixed baseline tool list, look up deferred tools on demand, and inspect one authorized tool's sanitized public definition without reading its handler.

```ts
import { createToolCatalog, toolSearchNames } from '@ih-neo/tool_search'

const catalog = createToolCatalog({
  tools: [
    {
      name: 'issue_lookup',
      description: 'Read a project issue by its ID.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      effect: 'read',
      availability: 'deferred',
    },
    { name: 'issue_list', description: 'List issues for a project.' },
  ],
  allowedNames: new Set(['issue_lookup']),
})

const page = catalog.search('issue', { limit: 10 })
const selected = catalog.read('issue_lookup')
const details = catalog.inspect('issue_lookup')

toolSearchNames // { search: 'tool_search', details: 'get_tool_details' }
```

## Scope and selection

- `createToolCatalog({ tools, allowedNames })` returns an immutable snapshot of the intersection. `allowedNames` is an array or readonly set of exact canonical names. Unknown allowlist names are omitted. Duplicate eligible names fail construction because one selection must identify one tool. The host supplies nonempty canonical names without surrounding whitespace and public descriptions, which may be empty.
- The host can create a catalog per turn and reuse it across requests that share that capability scope. Build a fresh catalog when eligibility or metadata changes. Supply only deferred metadata or restrict `allowedNames` to tools that belong in deferred discovery.
- `read(name)` obtains the selected `{ name, description }` by exact, case-sensitive name. Unknown and unavailable names both yield `undefined`. The host resolves the canonical name against its current capabilities and applies its normal authorization when binding and invoking it. Selection has no side effects. Handlers stay with the host.
- `inspect(name)` returns `{ name, description, inputSchema?, effect?, availability? }` for one allowed tool, or `undefined` for both unknown and unauthorized names. Only those allowed public fields are copied. The schema is deep-sanitized as plain JSON data and frozen; accessors, cycles, prototypes, functions and non-finite numbers are refused. Plain public fields are snapshotted at construction. An entry whose public fields use accessors stays lazy until `inspect` is explicitly called. Handlers, unknown metadata and denied entries are never read. `inspect` never selects, authorizes or executes a tool. Entries without schema fields still return metadata, so existing metadata-only callers remain valid.

## Model tools

The host advertises `tool_search` for discovery and `get_tool_details` for schema inspection. The search description contains a bounded list of currently eligible names. The session binds selected tools on the next request. Previously used selections are checked against current permissions and routes before reuse. Searching never runs the selected tool.

## Search and paging

`search(query, { offset?, limit?, lexicalFallback? })` returns `{ items, total, nextOffset? }`. The offset defaults to zero and must be a nonnegative safe integer. The limit defaults to 10 and must be a positive safe integer. `total` counts only eligible matches. Use `nextOffset` with the same query, catalog and search mode to continue. A blank query browses eligible entries by canonical name.

Search uses Unicode NFKC normalization, lowercase matching, and letter and number tokens with combining marks. Case transitions and punctuation split words in names such as `issueLookup`, `http.v2_search`, or `HTTPExport`. Every distinct query term must match a full name token, a name token prefix, or a full description token. Entire canonical names also match directly, including names with punctuation. Priority groups are:

1. Exact canonical name as entered after trimming.
2. Whole name matching after normalization.
3. All terms match complete name tokens.
4. All terms match name tokens, with prefix matches.
5. Terms match a mix of name and description tokens.
6. All terms match description tokens.

Within each group, results sort by canonical name using JavaScript code-unit order. This strict search is the default.

### Optional BM25 ranking

`catalog.search('how do I read a project issue?', { lexicalFallback: true, limit: 5 })` first runs the same strict search. If the whole catalog has no matches, it can rank free-text candidates using BM25. A page beyond the end of strict results stays empty. Compound identifiers such as `unknown_tool` and `missing.action` do not trigger approximate ranking. Use `read(name)` for strict canonical selection.

The catalog builds this index lazily, following the [Codex 0.179 search handler](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/core/src/tools/handlers/tool_search.rs#L185-L203). Each document contains one authorized public name and description. Search excludes schemas, handlers, private fields and denied metadata. It uses word segmentation for Chinese text through `Intl.Segmenter`. A candidate needs at least two distinct matching words. Rare terms contribute more, repeated occurrences give diminishing returns, and document length is normalized. Ties use canonical name order.

Ranking can find a tool despite an extra or misspelled word when others still match. It does not translate queries, correct identifiers, grant access or invoke tools. Hosts must check the selected tool and arguments under their live policy.

## Build

Run `pnpm build` and `pnpm test` in the package after installing development dependencies. The source ESM entry is `src/index.ts`. The packed export uses `dist/index.js` and `dist/index.d.ts`. The package has no production dependencies.
