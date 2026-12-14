# @ih-neo/language-service

A live LSP client for one authorized local workspace, one trusted server connection, and the editor's in-memory document versions. Definition, references and call hierarchy lookups use the open buffer. Published diagnostics arrive through a subscription.

```ts
import { startLanguageService, type AuthorizedWorkspace, type ProtocolConnection } from '@ih-neo/language-service'

async function inspectBuffer(
  workspace: AuthorizedWorkspace, transport: ProtocolConnection, signal: AbortSignal,
  uri: string, languageId: string, text: string,
) {
  const service = await startLanguageService({ workspace, transport, signal })
  const subscription = service.onDiagnostics(({ uri, version, diagnostics }) => {
    console.log(uri, version, diagnostics.length)
  })
  try {
    await service.openDocument({ uri, languageId, version: 1, text })
    if (service.capabilities.references) {
      return await service.references(
        { uri, version: 1 },
        { line: 0, character: 0 },
        { includeDeclaration: false },
        signal,
      )
    }
    return []
  } finally {
    subscription.dispose()
    await service.close()
  }
}
```

## Host contract

`startLanguageService({ workspace, transport, signal?, lifecycleTimeoutMs? })` resolves after `initialize` and `initialized`. Supply a fresh, dedicated `ProtocolConnection` from Microsoft's `vscode-languageserver-protocol/node` and the trusted server's transport. The client takes ownership of listening, ending, and disposing the connection after validating the workspace options. The host selects and supervises the installed server process, its executable, environment, plugins, and filesystem access.

`workspace` supplies `rootUri` and `authorizeDocument(uri, signal): boolean | Promise<boolean>`. The host must authorize and pin the real workspace root before startup. For each URI the host must verify the resolved physical target and current permission, including symlinks, junctions, case aliases, and the applicable parent for a new buffer. A `true` result admits the canonical spelling of that document. The client checks this hook before opening or changing text, before sending a lookup, for each local target, and before delivering diagnostics. After checking lookup targets, the client confirms the source still has the requested version and workspace access. Closing an already-open document releases its existing URI even after deletion or revocation.

The package checks native local `file:` URIs lexically first. Empty authority and `localhost` are accepted. It canonicalizes percent escapes and the Windows drive letter, and rejects remote authorities, UNC paths, query/fragment suffixes, traversal, encoded separators, and Windows device/stream names. Document URIs must resolve below the supplied directory. The host must check access again when following a returned location. These URI checks do not sandbox a server process.

## Editor API

| Call | Behavior |
| --- | --- |
| `openDocument({ uri, languageId, version, text }, signal?)` | Claim an editor buffer and send `didOpen`. A document can have one open owner in this service. |
| `changeDocument({ uri, version }, changes, signal?)` | Apply ordered LSP `TextDocumentContentChangeEvent` values to the previous buffer. The version identifies the resulting snapshot. |
| `closeDocument({ uri, version }, signal?)` | Require the currently open version, release the buffer, and send `didClose`. LSP carries only the URI on the wire for close. |
| `definition({ uri, version }, position, signal?)` | Return `readonly Location[]` in server order. Location links use their target selection range. Unavailable or nonlocal targets are omitted. |
| `references({ uri, version }, position, { includeDeclaration }, signal?)` | Return `readonly Location[]` in server order. The boolean controls whether the server should include the declaration. Unauthorized or nonlocal targets are omitted, and equal canonical URI and range pairs appear once. |
| `prepareCallHierarchy({ uri, version }, position, signal?)` | Return all authorized `CallHierarchyItem` roots in server order, including distinct overloads. |
| `incomingCalls(item, signal?)` | Return `CallHierarchyIncomingCall` entries. Each `fromRanges` array describes call sites in the returned `from` document. |
| `outgoingCalls(item, signal?)` | Return `CallHierarchyOutgoingCall` entries. Each `fromRanges` array describes call sites in the selected item's document. The returned `to` identifies the callee. |
| `onDiagnostics(listener)` | Subscribe to `{ uri, version, diagnostics }` and receive a `Disposable`. An empty array clears the displayed diagnostics for that document. |
| `close(signal?)` and `closed` | Gracefully close the remaining buffers, request `shutdown`, send `exit`, and release the transport. `closed` resolves with the terminal outcome. |

Document writes run in call order. Versions are signed LSP integers and must increase for each canonical URI throughout one connection, including reopen. Keeping the last version after close prevents a late publication from an earlier open from matching the new buffer. An invalid edit batch leaves the prior buffer and version available for retry.

The client negotiates UTF-16 and static capabilities. It accepts the legacy full/incremental synchronization enum or options with `openClose: true` and a supported `change` kind. For incremental servers it forwards ranged edits and expresses a whole replacement as the range of the previous snapshot. Full-sync servers receive one final text snapshot per batch. Range positions are zero-based UTF-16 code units, and CRLF, CR, and LF each count as one line break. Editor input positions must lie in the referenced snapshot.

`capabilities.references` is present as `true` when the server advertises `referencesProvider: true` or a references options object. Both lookups wait for preceding document writes. The source version selects the open editor snapshot locally, and the wire request sends its URI and position. References also sends `context.includeDeclaration`. References accepts a list of locations or `null`. A null or empty result returns an empty array, and malformed results, including location links, fail with `LSP_INVALID_RESPONSE`.

Subscribe before opening buffers. A publication must name an open, authorized URI and carry its exact current version. A newer valid publication supersedes an older pending path check. Unversioned, stale, future, closed-document, and malformed publications are discarded. Servers that omit diagnostic versions therefore produce no diagnostic events. Each diagnostic exposes the range, message, and optional severity, code, and source. Display ranges clamp to the editor buffer. Changes, document close, and service termination invalidate previously published nonempty diagnostics.

## Call hierarchy

Use one service per authorized session. Keep the returned objects in that session and pass the chosen object back to the same service. The host can display a copy of the fields and resolve a selection against its own current list. Never accept an item sent back by a UI as proof of permission.

```ts
import {
  CallHierarchyDocumentsRequired,
  type LanguageService,
  type Position,
  type VersionedTextDocumentIdentifier,
} from '@ih-neo/language-service'

async function inspectCalls(
  service: LanguageService, document: VersionedTextDocumentIdentifier, at: Position,
  choose: (labels: readonly string[]) => Promise<number>, signal: AbortSignal,
) {
  if (!service.capabilities.callHierarchy) return { status: 'unsupported' }
  try {
    const roots = await service.prepareCallHierarchy(document, at, signal)
    if (!roots.length) return { status: 'empty' }
    const labels = roots.map(({ name, detail, uri, selectionRange }) =>
      [name, detail, uri, selectionRange.start.line + 1].filter(Boolean).join(' '),
    )
    const index = await choose(labels)
    signal.throwIfAborted()
    if (!Number.isInteger(index)) throw new RangeError('Invalid selection')
    const selected = roots[index]
    if (!selected) throw new RangeError('Invalid selection')
    const incoming = await service.incomingCalls(selected, signal)
    const outgoing = await service.outgoingCalls(selected, signal)
    return { status: 'ready', incoming, outgoing }
  } catch (error) {
    if (error instanceof CallHierarchyDocumentsRequired)
      return { status: 'sync-required', uris: error.uris }
    throw error
  }
}
```

The client advertises static support. `capabilities.callHierarchy` is present as `true` for a server's `callHierarchyProvider: true` or options object. Each operation waits for preceding writes. A returned item contains the canonical URI, editor version, name, kind, range, selection range and optional detail and tags. It can be a root, `from` or `to`. Keep the selection index scoped to this particular list and service instance. Server `data` stays private to that connection. Copies, fabricated items and items from another service fail with `LSP_SCOPE_DENIED`.

Every expansion checks the original source and all selected documents along that path again. Each result requires a local, authorized document that was already open at request time. Nonlocal and denied targets are omitted. For authorized missing targets, `CallHierarchyDocumentsRequired` carries only the distinct canonical `uris` to synchronize. The host may open those buffers under its own permissions and repeat the operation. The client never opens a discovered file by itself. Hosts using on-disk versions must also recheck the physical file versions before displaying or following results.

| Outcome | Observable result |
| --- | --- |
| Unavailable provider or method | `LSP_UNSUPPORTED` |
| No visible roots or calls, including a null reply | Frozen empty array |
| Missing target buffers | `CallHierarchyDocumentsRequired` with code `LSP_DOCUMENT_STATE` |
| A pinned document changed or closed, or the server reported modified content | `LSP_DOCUMENT_VERSION`. Synchronize and prepare again. |
| Cancellation | The caller's abort reason or `AbortError` for server cancellation |
| Malformed response, coordinates outside the buffer or splitting a UTF-16 surrogate pair, or selection outside its symbol | `LSP_INVALID_RESPONSE` |

## Cancellation and exit

The startup `signal` covers the service lifetime. Each ordinary call also accepts a cancellation signal. Superseding a document cancels outstanding lookups on that version. Query cancellation sends `$/cancelRequest` on a live connection and releases the caller even if the server never answers. A failed or interrupted document write terminates the service because its server-side version is uncertain.

`lifecycleTimeoutMs` defaults to 30,000 ms for initialization and separately for graceful close. Concurrent `close()` calls share one teardown. `closed` reports `closed` after graceful release, `aborted` for host lifetime cancellation, `transport-exit` for an unexpected disconnect, or `failed` for a transport error or failed teardown. Abnormal outcomes carry `cause`. To restart, the host supplies a fresh trusted connection and reopens its current buffers.

Package precondition errors carry `LanguageServiceError.code` for scope, capability, document state/version, invalid wire results, or closed connections. Invalid editor coordinates and versions raise `RangeError`. Caller abort reasons propagate. Call hierarchy maps the server errors listed above and preserves other JSON-RPC codes while withholding the server's message and data. Other operations propagate JSON-RPC errors.

## Protocol and primary implementation references

- [LSP call hierarchy](https://github.com/microsoft/language-server-protocol/blob/gh-pages/_specifications/lsp/3.18/language/callHierarchy.md) defines the two-step lookup, opaque item data and caller-relative sites. [Microsoft's language client](https://github.com/microsoft/vscode-languageserver-node/blob/main/client/src/common/callHierarchy.ts) passes the selected item and cancellation token to each expansion. Neo binds that selection to the connection and live document versions.
- [OpenCode's LSP tool](https://github.com/anomalyco/opencode/blob/7dc1e4de4b8b99e6a12bfcaf43fca07f02c7f385/services/site/src/docs/v1/content/tools.mdx#lsp-experimental) lists the three operations. [DSH's instance](https://github.com/deepseek-ai/deepseek-harness/blob/741a7ae1a55f760398cf93ae3fd9dbd97cb07e90/packages/lsp/lsp-stdio/src/instance.ts) checks operation support and links cancellation to the pending RPC. Neo keeps editor snapshots open across selections.
- Microsoft specifies the initialization exchange and orderly shutdown. Neo advertises only the static features it implements and owns a single connection. [LSP initialize](https://github.com/microsoft/language-server-protocol/blob/78d0093f452920febabb3d50b89c00ce693f8c48/_specifications/lsp/3.17/general/initialize.md) · [LSP shutdown](https://github.com/microsoft/language-server-protocol/blob/78d0093f452920febabb3d50b89c00ce693f8c48/_includes/messages/3.17/shutdown.md) · [Microsoft ProtocolConnection](https://github.com/microsoft/vscode-languageserver-node/blob/5dc125786ebb9a8349c366a880cd201545efb414/protocol/src/common/connection.ts)
- The change specification orders each edit against its predecessor. The diagnostic version is optional on the wire. Neo requires it to distinguish a live editor snapshot from delayed results. [LSP didChange](https://github.com/microsoft/language-server-protocol/blob/78d0093f452920febabb3d50b89c00ce693f8c48/_specifications/lsp/3.17/textDocument/didChange.md) · [LSP diagnostics](https://github.com/microsoft/language-server-protocol/blob/78d0093f452920febabb3d50b89c00ce693f8c48/_specifications/lsp/3.17/language/publishDiagnostics.md) · [LSP positions](https://github.com/microsoft/language-server-protocol/blob/78d0093f452920febabb3d50b89c00ce693f8c48/_specifications/lsp/3.17/types/position.md)
- OpenCode tracks live versions, negotiates the sync kind, and pushes diagnostics through a connection. Its client also owns process, filesystem, and diagnostic-wait plumbing. Neo takes text and transport from the host and delivers versioned events directly. [OpenCode LSP client](https://github.com/anomalyco/opencode/blob/733b2c627e5aec39cb33cc22373bdce33053ef2c/packages/opencode/src/lsp/client.ts)
- DSH checks the server's encoding and operation support and bounds teardown for a server instance. Neo uses that lifecycle discipline with persistent editor buffers and per-request cancellation. Process launch, process termination, and workspace resolution belong to the host. [DSH server instance](https://github.com/deepseek-ai/deepseek-harness/blob/f3803c96974ad4a94195fb97e5c637e9c2a3afe3/packages/lsp/lsp-stdio/src/instance.ts)

## Build and dependencies

Use Node 24 and the package scripts `build` and `test` after installing dependencies. Neo's workspace export is `src/index.ts`. The pnpm packed export resolves to `dist/index.js` with `dist/index.d.ts`. The direct production dependency is `vscode-languageserver-protocol@3.18.7`, which depends on `vscode-jsonrpc@10.0.2` and `vscode-languageserver-types@3.18.6`. The suite connects two Microsoft JSON-RPC peers through in-memory Node streams and uses synthetic document text.
