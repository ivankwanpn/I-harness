# @ih-neo/mcp-client

Discover and call tools or explicitly select and read resources on one host-selected MCP transport. Supply a message transport such as stdio or use the Streamable HTTP factory with a restricted fetch. The default mode speaks revision `2026-07-28`. The host can explicitly select a legacy handshake for an older server. The package has zero production dependencies.

## Consumer example

```js
import { connectMcpClient } from '@ih-neo/mcp-client'

export async function inspectLabel(transport, label, signal) {
  const session = await connectMcpClient(transport, { clientInfo: { name: 'review-host', version: '1' }, signal })
  try {
    const tools = await session.listTools({ signal })
    const tool = tools.find((item) => item.name === 'inspect_label')
    if (!tool) return { available: false }
    const result = await session.callTool(tool.name, { label }, { signal })
    if (result.resultType === 'input_required') return { incomplete: true, requestState: result.requestState }
    return { isError: result.isError, content: result.content, structuredContent: result.structuredContent }
  } finally {
    await session.close()
  }
}
```

## API and wire behavior

| Public operation | Behavior |
| --- | --- |
| `connectMcpClient(transport, options?) → Promise<McpSession & McpResourceClient>` | Takes ownership of one connection. Returns `session.server` with the selected protocol version and advertised capabilities. `session.closed` reflects terminal closure. |
| `session.listTools({ signal?, timeoutMs?, maxPages? }?) → Promise<readonly McpTool[]>` | Returns an empty list locally when tools are unadvertised. Follows opaque cursors, including an empty string, through every page. Equal definitions with the same name coalesce in first-seen order. Conflicting definitions, repeated cursors and page-limit exhaustion reject the entire traversal. The default limit is 256 pages. |
| `session.callTool(name, args?, { signal?, timeoutMs? }?) → Promise<McpToolResult>` | Sends one ordinary call with named JSON arguments. An unadvertised tools capability or a legacy tool already discovered as task-only fails locally. The host selects and admits the tool. |
| `session.listResources({ signal?, timeoutMs?, maxPages? }?) → Promise<readonly McpResource[]>` | Requests a fresh catalogue only when the server advertises `resources`. Otherwise returns an empty list locally. Follows opaque cursors with the same deadline, page limit and overlap rules as tools, keyed by exact URI. |
| `session.readResource(uri, { signal?, timeoutMs? }?) → Promise<McpReadResourceResult>` | Sends one `resources/read` request for a listed URI. Missing capability fails locally with `unsupported-capability`. An unlisted URI fails locally with `invalid-argument`. |
| `session.close() → Promise<void>` | Immediately closes local admission and rejects outstanding calls. Detaches the receiver and awaits transport cleanup once. Repeat calls share the same promise and cleanup outcome. |

`McpClientOptions` accepts `clientInfo`, `signal`, and `timeoutMs`. The connection signal covers setup. Pass a signal to each later operation that should be cancellable. The default deadline is 60 seconds, configurable for the connection and individual operations. The list deadline covers the full traversal. Transport cleanup gets its own wait bounded by the connection timeout.

- **Current mode** uses `server/discover` first, checks `supportedVersions` for `2026-07-28`, and reads optional identity from `result._meta['io.modelcontextprotocol/serverInfo']`. Every discovery, list page, tool call and resource read carries the protocol version, client information, and empty client capabilities in `params._meta`. Complete discovery, list and resource read responses require `resultType`, `ttlMs` and `cacheScope`. Resource pages may have different TTLs and must agree on scope. Each `listTools()` reads a fresh catalogue. Use one connection per host-selected authorization context.
- **Legacy mode** is selected with `{ mode: 'legacy' }`. It offers `2025-11-25`, accepts a compatible counteroffer from `2025-06-18`, `2025-03-26`, or `2024-11-05`, and sends `notifications/initialized` before exposing the session. `protocolVersions` can restrict the allowed legacy revisions in preference order. March 2025 accepts incoming batches. Legacy peer pings receive an empty result and unsupported server requests receive `-32601`.
- **Version failures** end discovery or reject the individual request. A peer’s `-32022` response retains its supported-version data on message transports. The HTTP adapter removes peer-supplied error details. Mode selection, reconnecting, and any subsequent intentional invocation belong to the host. The client never resends an issued tool call.

## Explicit resource selection

Connecting, listing tools and calling tools never start resource requests. A resource-only server works without tools. A host can pass just the two bound methods to a consumer of `McpResourceClient`, keeping control of tool calls and session cleanup.

```ts
import type { McpResource, McpResourceClient } from '@ih-neo/mcp-client'

export async function pickResource(
  client: McpResourceClient,
  chooseAndApprove: (items: readonly McpResource[]) => Promise<string | undefined>,
  signal: AbortSignal,
) {
  const items = await client.listResources({ signal })
  if (!items.length) return
  const uri = await chooseAndApprove(items)
  if (uri === undefined) return
  const result = await client.readResource(uri, { signal })
  if (result.resultType === 'input_required') return { incomplete: true, requestState: result.requestState }
  return result.contents
}
```

Neo limits reads to exact URI strings from a completed `listResources()` on this connection. Starting another traversal or receiving `notifications/resources/list_changed` clears the selection. Only the latest traversal can enable reads, after all pages validate. Cancellation, failure and stale replies cannot grant access. Refresh explicitly if necessary. The server enforces access controls and the host approves the selection.

A complete result preserves the ordered `McpResourceContents[]`, metadata and extra fields. Each entry carries a URI and either `text` or a Base64 `blob`. Legacy reads without a result tag become `complete`. The client retains no content cache. Treat all returned data as untrusted. URI strings, including `file:` and `https:`, stay on the supplied transport. The client never opens paths, fetches icons, follows links or inserts content into a model context. Tool links and URIs in returned contents cannot authorize another read.

## Results and cancellation

`McpToolResult` is discriminated by `resultType`. A `complete` result preserves ordered text, image, audio, resource-link, and embedded-resource blocks, extra fields, `_meta`, and structured content. An absent `isError` becomes `false`. A tool reporting `isError: true` resolves normally. Modern structured content can be any JSON value. Legacy structured content is an object.

A modern state-only `input_required` result retains the peer’s opaque `requestState`. This client leaves the exchange incomplete and performs no follow-up. It advertises no roots, sampling, or elicitation. A peer requesting any of those inputs is rejected. An unknown result tag is a protocol error.

JSON-RPC error replies reject with `McpRequestError`, including `method`, `requestId`, numeric `code`, and optional `data`. Local failures reject with `McpClientError`. Its `outcomeUnknown` flag is true when a dispatched tool call loses its usable result, including a timeout, disconnect, or cancellation. Cancellation cannot establish whether the peer performed the action. A pre-aborted call sends nothing. Late replies are discarded by request ID.

## Streamable HTTP

`createMcpStreamableHttpTransport(options: McpStreamableHttpOptions): McpTransport` creates a single-use adapter without performing I/O. Give it to `connectMcpClient` with the same setup and operation options used by message transports.

```ts
import { connectMcpClient, createMcpStreamableHttpTransport } from '@ih-neo/mcp-client'
import type { McpStreamableHttpOptions } from '@ih-neo/mcp-client'

export async function inspectRemote(
  approvedEndpoint: string,
  restrictedFetch: McpStreamableHttpOptions['fetch'],
  getAuthorization: McpStreamableHttpOptions['getAuthorization'],
  signal: AbortSignal,
) {
  const transport = createMcpStreamableHttpTransport({
    endpoint: approvedEndpoint,
    fetch: restrictedFetch,
    getAuthorization,
  })
  const session = await connectMcpClient(transport, { signal })
  try {
    return await session.listTools({ signal })
  } finally {
    await session.close()
  }
}
```

| Option | Contract |
| --- | --- |
| `endpoint: string` | A single operator-approved HTTPS URL, passed unchanged on every request. Use a canonical path and only non-secret query parameters. Userinfo, fragments, ambiguous paths and whitespace are rejected. |
| `fetch: (url: string, init: RequestInit) => Promise<Response>` | Required. The host must enforce endpoint, DNS, IP and network policy and honor the supplied options, including `redirect: 'error'`, `credentials: 'omit'`, `cache: 'no-store'` and the abort signal. Never follow redirects or retry inside this function. There is no global fetch fallback. |
| `getAuthorization?: (signal: AbortSignal) => string \| undefined \| Promise<string \| undefined>` | Supplies a complete Authorization value or omits it, separately for every POST and DELETE. Keep the same authorization context throughout a session. The adapter never saves a credential for reuse, follows a challenge or performs login, OAuth or endpoint discovery. |
| `maxResponseBytes?: number` | Defaults to 8 MiB per response. Counts bytes read from the body stream, including SSE framing. |
| `maxEventBytes?: number` | Defaults to 4 MiB per SSE event. Counts field and comment bytes across all lines, including an unfinished line, excluding CR and LF. |
| `maxEvents?: number` | Defaults to 256 nonempty SSE blocks per response, including ignored event types and keep-alive blocks. All limits are positive safe integers. |

The adapter accepts JSON and UTF-8 SSE. It handles split code points and CR, LF or CRLF separators, joins multiple data lines and stops at the matching final response. EOF before an SSE blank line discards the unfinished event. An unrelated response ID, broken stream or limit violation fails the request. A signal or deadline aborts the reader and fetch. Closing the session cancels pending operations and releases the transport once.

- **2026-07-28** uses POST with version and method headers, a name header for tool calls and resource reads, and no session ID. Explicitly call `listTools()` before using tools with mirrored arguments. The adapter derives `Mcp-Param-*` from the last complete catalogue, filters out invalid `x-mcp-header` definitions and encodes unsafe values with the Base64 sentinel. Direct calls without a prior catalogue have only standard headers. Aborting closes the individual stream.
- **2025-11-25, 2025-06-18 and 2025-03-26** use `{ mode: 'legacy' }`. The adapter binds the optional session ID from successful initialization. June and November carry the negotiated protocol version on subsequent requests. March predates that header. Cancellation sends a notification for an issued request. Close attempts one bounded DELETE for a bound session, accepting 404 or 405. A 404 on a session-bound POST or a changed session ID terminates the connection. Reconnect explicitly with a fresh transport.
- **Unsupported HTTP features** include the 2024-11-05 dual-endpoint transport, standalone GET streams, automatic fallback and stream resumption. The existing stdio revisions are unchanged.

`McpHttpError` extends `McpClientError` with an optional numeric `status`. HTTP 401 and 403 return control to the host. HTTP JSON-RPC errors retain the numeric code, method and request ID, with a fixed message and no peer error data. Response bodies, status text and fetch exceptions are excluded from diagnostics. Treat successful results as untrusted. When `outcomeUnknown` is true, reconcile the original operation before deciding whether to issue another call.

Before delivery, the HTTP adapter checks decoded JSON and SSE messages for literal echoes of the current request's Bearer token and MCP session ID, including an ID issued during initialization. A string value equal to the Bearer token is rejected at any length, including in text, nested metadata and structured output. For credentials of at least eight characters, Neo also checks case-sensitive substrings and object keys. Shorter substrings and short session IDs require an explicit credential label. A match rejects the entire reply with a fixed `protocol` error and marks a dispatched tool call `outcomeUnknown`. The check does not track previous tokens or detect transformed or split secrets.

Check `session.closed` after failure. A session-bound 404 or an endpoint 404 without a usable JSON-RPC error sets it before the host receives the error. The dispatched tool call retains `outcomeUnknown: true` through cleanup. Subsequent calls fail locally with `outcomeUnknown: false`. A correlated stateless method-not-found reply (HTTP 404 with RPC code `-32601`), an isolated failed POST or ordinary request cancellation leaves the session available.

## Transport contract

- `subscribe({ message, disconnect })` installs listeners synchronously and returns a disposer. Deliver decoded JSON to `message`, including error replies from HTTP response bodies. Use `disconnect(cause?)` for terminal loss of the connection.
- `send(frame, version, signal)` writes each frame once in invocation order. It may return a promise for transport acceptance. `version` is set from the first modern request, or after the legacy handshake response. The signal lets the adapter release I/O for an interrupted write or response stream.
- On shared message transports, aborting an issued request sends `notifications/cancelled` for that ID. Abandoning legacy initialization closes the transport. A modern Streamable HTTP adapter sets `cancellation: 'stream'`. The optional `prepareTools(tools)` hook receives the complete modern catalogue for transport-specific filtering and header bindings. [Current cancellation rules](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation) · [Streamable HTTP binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http#request-metadata-headers)
- `close()` releases the host adapter’s resources. A failed setup also attempts cleanup. If setup and cleanup both fail, `connectMcpClient` rejects with an `AggregateError` containing both causes. A cleanup timeout leaves the session locally closed and the physical transport closure unconfirmed.

Processes, endpoint and network policy, credentials, OAuth, admission and context selection belong to the host. Resource templates, prompt catalogues, tasks, subscriptions, multi-round input fulfillment, and full JSON Schema evaluation are outside this package. Media and embedded references are returned as data.

## Primary references and verification

- [HTTP tests](test/http.test.mjs) use injected fetch functions and synthetic Web Streams. They cover [current HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [legacy sessions](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), the [March 2025 transport](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports) and [SSE framing](https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream). Relevant implementations include [Pi's byte limits](https://github.com/earendil-works/pi/blob/8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2/packages/mcp/src/transports/streamable-http.ts#L47-L147), [DSH's fetch injection](https://github.com/deepseek-ai/deepseek-harness/blob/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/packages/mcp/mcp-client/src/transport.ts#L33-L48), [OpenCode's session handling](https://github.com/anomalyco/opencode/blob/7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385/packages/core/src/mcp/client.ts#L534-L570) and [ZCode's HTTP errors](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/adapters/src/mcp/transport-errors.ts#L25-L69).

- [Resource tests](test/resources.test.mjs) exercise the public entry on a synthetic transport for all five versions. Run `pnpm test --maxWorkers=1 --no-cache` from this package. The [current resource schema](https://modelcontextprotocol.io/specification/2026-07-28/schema#readresourceresult), [pagination](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/pagination), [cache rules](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching) and [legacy resources](https://modelcontextprotocol.io/specification/2025-11-25/server/resources) define the wire formats. The listed-URI restriction is a Neo client policy.
- [DSH](https://github.com/deepseek-ai/deepseek-harness/blob/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/packages/mcp/mcp-client/src/connection.ts#L501-L524) checks capabilities and combines cancellation signals. [Pi](https://github.com/earendil-works/pi/blob/8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2/packages/mcp/src/client.ts#L514-L591) bounds cursor traversal. [OpenCode](https://github.com/anomalyco/opencode/blob/7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385/packages/core/src/mcp/client.ts#L944-L961) gates both operations on the server capability. [ZCode](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/adapters/src/mcp/index.ts#L1271-L1303) forwards text, blobs and metadata.

- The current spec defines per-request metadata, discovery cache fields, tagged replies and arbitrary JSON structured output. The legacy spec defines initialization and capability negotiation. Neo selects the era explicitly, shares request correlation and pagination across both, and surfaces version mismatches to the host. [Current versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) · [Current tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) · [Legacy lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)
- DSH checks `getServerCapabilities().tools` before listing, rejects duplicate bindings, and combines connection and execution cancellation. Its adapter also owns registry entries, output validation and attachment projection. Neo retains the capability gate and cancellation scopes, merges identical overlapping definitions, and returns content to the host. [DSH tool binding](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/mcp/mcp-client/src/tools.ts#L196-L254) · [DSH connection lifetime](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/mcp/mcp-client/src/generation.ts#L35-L106)
- OpenCode configures SDK era negotiation, gates catalogue requests, and treats a modern header mismatch as a specific reason to refresh a definition and call again. Neo leaves transport selection to the host and reports every tool request refusal directly. [OpenCode connection options](https://github.com/anomalyco/opencode/blob/a29a8102675217a409d779891014c3cf83bb6016/packages/core/src/mcp/client.ts#L418-L435) · [Catalogue gate](https://github.com/anomalyco/opencode/blob/a29a8102675217a409d779891014c3cf83bb6016/packages/core/src/mcp/client.ts#L636-L646) · [Call policy](https://github.com/anomalyco/opencode/blob/a29a8102675217a409d779891014c3cf83bb6016/packages/core/src/mcp/client.ts#L933-L970)
- A previous check of the compiled ESM for tools captured 14 current and 13 legacy frames, including discovery, pagination, calls and cancellation. All 27 passed validation against the official JSON-RPC envelope and corresponding method schema. [Pinned current schema](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/2bbace557bbf2cb5d03d6f9b48905415cd7607b0/schema/2026-07-28/schema.json) · [Pinned legacy schema](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/2bbace557bbf2cb5d03d6f9b48905415cd7607b0/schema/2025-11-25/schema.json)
