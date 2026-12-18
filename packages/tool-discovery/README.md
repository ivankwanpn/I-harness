# @ih-neo/tool-discovery

A protocol-neutral catalog for deferred tools. The host supplies public metadata and the canonical names eligible for discovery in the current capability scope. The catalog lets the host keep a fixed baseline tool list, look up deferred tools on demand, and inspect one authorized tool's sanitized public definition without reading its handler.

```ts
import { createToolCatalog, toolDiscoveryNames } from '@ih-neo/tool-discovery'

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

toolDiscoveryNames() // { search: 'tool_search', details: 'get_tool_details', inputAliases: ['find_tools'] }
toolDiscoveryNames('mcp') // { search: 'search_tools', details: 'get_tool_details', inputAliases: ['find_tools'] }
```

## Scope and selection

- `createToolCatalog({ tools, allowedNames })` returns an immutable snapshot of the intersection. `allowedNames` is an array or readonly set of exact canonical names. Unknown allowlist names are omitted. Duplicate eligible names fail construction because one selection must identify one tool. The host supplies nonempty canonical names without surrounding whitespace and public descriptions, which may be empty.
- The host can create a catalog per turn and reuse it across requests that share that capability scope. Build a fresh catalog when eligibility or metadata changes. Supply only deferred metadata or restrict `allowedNames` to tools that belong in deferred discovery.
- `read(name)` obtains the selected `{ name, description }` by exact, case-sensitive name. Unknown and unavailable names both yield `undefined`. The host resolves the canonical name against its current capabilities and applies its normal authorization when binding and invoking it. Selection has no side effects. Handlers stay with the host.
- `inspect(name)` returns `{ name, description, inputSchema?, effect?, availability? }` for one allowed tool, or `undefined` for both unknown and unauthorized names. Only those allowed public fields are copied. The schema is deep-sanitized as plain JSON data and frozen; accessors, cycles, prototypes, functions and non-finite numbers are refused. Plain public fields are snapshotted at construction. An entry whose public fields use accessors stays lazy until `inspect` is explicitly called. Handlers, unknown metadata and denied entries are never read. `inspect` never selects, authorizes or executes a tool. Entries without schema fields still return metadata, so existing metadata-only callers remain valid.

## Host fallback names

`toolDiscoveryNames(profile)` is the shared naming table for host-fallback meta-tools. Use the returned `search` name for metadata search and `details` for schema inspection. Select the profile once from injected host/model adapter capability, not mutable global environment state:

- `canonical` (default): advertise `tool_search` and `get_tool_details`.
- `mcp`: advertise `search_tools` and `get_tool_details`; this is the MCP client-guidance example alias, selecting the same argument and result contract.

Never advertise both search names together. `inputAliases` lists historical input-only names (`find_tools`); the host maps those names to the selected search handler without offering another tool definition. These are model-facing host fallback tools. They do not claim OpenAI or Anthropic provider-native tool-search wire support.

## Search and paging

`search(query, { offset?, limit? })` returns `{ items, total, nextOffset? }`. The offset defaults to zero and must be a nonnegative safe integer. The limit defaults to 10 and must be a positive safe integer. `total` counts only eligible matches. Use `nextOffset` with the same query and catalog to continue. A blank query browses eligible entries by canonical name. The page size limits the response and callers can page through the full catalog.

Search uses Unicode NFKC normalization, lowercase matching, and letter and number tokens with combining marks. Case transitions and punctuation split words in names such as `issueLookup`, `http.v2_search`, or `HTTPExport`. Every distinct query term must match a full name token, a name token prefix, or a full description token. Entire canonical names also match directly, including names with punctuation. Priority groups are:

1. Exact canonical name as entered after trimming.
2. Whole name matching after normalization.
3. All terms match complete name tokens.
4. All terms match name tokens, with prefix matches.
5. Terms match a mix of name and description tokens.
6. All terms match description tokens.

Within each group, results sort by canonical name using JavaScript code-unit order. Search uses only public name and description text. It tokenizes metadata once per snapshot and calculates relevance without persistent state or a network lookup. A whitespace-only query browses like an empty query. Search never invokes or activates a handler itself.

## Upstream decisions

- Pi queries metadata for tools outside the active set and keeps the discovery definition stable. Neo uses the metadata lookup pattern with explicit selection and simple term precedence. [Pi tool search](https://github.com/earendil-works/pi/blob/06a466935536f8c9bcacb2d5efc0fc021be1bdff/packages/coding-agent/src/extensions/tool-search/tool.ts)
- DSH separates deferred declarations from activation and applies additions by stable name. Neo keeps the public catalog separate from host binding. [DSH deferred tool projection](https://github.com/deepseek-ai/deepseek-harness/blob/f3803c96974ad4a94195fb97e5c637e9c2a3afe3/packages/llm/llm/src/content.ts#L379-L462)
- OpenCode filters hidden and denied tools before constructing a reusable discovery inventory. Neo uses a host-supplied allowlist to produce its snapshot. [OpenCode tool snapshot](https://github.com/anomalyco/opencode/blob/fc31a485317970bcf6be7b431a9830aaef875731/packages/core/src/tool.ts#L301-L369)
- ZCode distinguishes canonical names from aliases and exposes explicit metadata lookup. Neo uses exact canonical names for reading and leaves alias policy to the host. [ZCode tool registry](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/tool/registry.ts)

## Build

Run `pnpm build` and `pnpm test` in the package after installing development dependencies. The source ESM entry is `src/index.ts`. The packed export uses `dist/index.js` and `dist/index.d.ts`. The package has no production dependencies.
