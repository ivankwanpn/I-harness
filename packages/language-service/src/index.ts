import {
  DefinitionRequest,
  DidChangeTextDocumentNotification,
  DidCloseTextDocumentNotification,
  DidOpenTextDocumentNotification,
  Emitter,
  ExitNotification,
  InitializedNotification,
  InitializeRequest,
  PublishDiagnosticsNotification,
  ReferencesRequest,
  ShutdownRequest,
  WorkspaceFoldersRequest,
  type Disposable,
  type Location,
  type Position,
  type PublishDiagnosticsParams,
  type VersionedTextDocumentIdentifier,
} from 'vscode-languageserver-protocol'
import { createCallHierarchy } from './call-hierarchy.ts'
import { definitionLocations, diagnosticList, negotiate, referenceLocations } from './protocol.ts'
import { interruptible, request } from './requests.ts'
import { checkVersion, DocumentText, position } from './text.ts'
import {
  LanguageServiceError,
  type DocumentDiagnostics,
  type LanguageService,
  type LanguageServiceExit,
  type LanguageServiceOptions,
} from './types.ts'
import { scopeWorkspace } from './workspace.ts'

export { CallHierarchyDocumentsRequired, LanguageServiceError } from './types.ts'
export type {
  AuthorizedWorkspace,
  CallHierarchyIncomingCall,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  DocumentDiagnostics,
  LanguageDiagnostic,
  LanguageService,
  LanguageServiceCapabilities,
  LanguageServiceErrorCode,
  LanguageServiceExit,
  LanguageServiceOptions,
  ReferenceOptions,
} from './types.ts'
export type {
  Disposable,
  Location,
  Position,
  ProtocolConnection,
  Range,
  TextDocumentContentChangeEvent,
  TextDocumentItem,
  VersionedTextDocumentIdentifier,
} from 'vscode-languageserver-protocol'

class OpenDocument {
  readonly version: number
  readonly buffer: DocumentText
  readonly lifetime = new AbortController()
  publication?: AbortController
  hasDiagnostics = false

  constructor(version: number, buffer: DocumentText) {
    this.version = version
    this.buffer = buffer
  }
}

const closedError = () => new LanguageServiceError('LSP_CLOSED', 'The language service is closing or closed.')
const staleError = () =>
  new LanguageServiceError('LSP_DOCUMENT_VERSION', 'The document version is stale or reused.')
const deniedError = () =>
  new LanguageServiceError('LSP_SCOPE_DENIED', 'The document is outside the authorized workspace.')

type LocationQuery = { kind: 'definition' } | { kind: 'references'; includeDeclaration: boolean }

/** Start one LSP client on a fresh, dedicated connection to a host-selected trusted server. */
export async function startLanguageService(options: LanguageServiceOptions): Promise<LanguageService> {
  const { transport, signal: hostSignal, lifecycleTimeoutMs = 30_000 } = options
  const workspace = scopeWorkspace(options.workspace)
  if (
    !Number.isInteger(lifecycleTimeoutMs) ||
    lifecycleTimeoutMs <= 0 ||
    lifecycleTimeoutMs > 2_147_483_647
  ) {
    throw new RangeError(
      'Expected a positive lifecycle deadline in milliseconds within the platform timer range.',
    )
  }

  const documents = new Map<string, OpenDocument>()
  const versions = new Map<string, number>()
  const events = new Emitter<DocumentDiagnostics>()
  const subscriptions: Disposable[] = []
  const lifetime = new AbortController()
  const queries = new AbortController()
  let resolveClosed!: (exit: LanguageServiceExit) => void
  const closed = new Promise<LanguageServiceExit>((resolve) => {
    resolveClosed = resolve
  })
  let terminal: LanguageServiceExit | undefined
  let closing: Promise<void> | undefined
  let exitDispatched = false
  let writes = Promise.resolve()

  function invalidate(uri: string, document: OpenDocument, version = document.version) {
    document.lifetime.abort(staleError())
    if (document.hasDiagnostics) events.fire(Object.freeze({ uri, version, diagnostics: Object.freeze([]) }))
  }

  function finish(outcome: LanguageServiceExit): LanguageServiceExit {
    if (terminal) return terminal
    terminal = outcome
    const reason = outcome.kind === 'closed' ? closedError() : outcome.cause
    lifetime.abort(reason)
    hostSignal?.removeEventListener('abort', hostAborted)
    for (const subscription of subscriptions) subscription.dispose()
    for (const [uri, document] of documents) invalidate(uri, document)
    documents.clear()
    versions.clear()
    events.dispose()
    const errors: unknown[] = []
    try {
      transport.end()
    } catch (error) {
      errors.push(error)
    }
    try {
      transport.dispose()
    } catch (error) {
      errors.push(error)
    }
    if (errors.length) {
      if (outcome.kind !== 'closed') errors.unshift(outcome.cause)
      terminal = {
        kind: 'failed',
        cause: new AggregateError(errors, 'Could not release the language server connection.'),
      }
    }
    resolveClosed(Object.freeze(terminal))
    return terminal
  }

  function hostAborted() {
    finish({ kind: 'aborted', cause: hostSignal!.reason })
  }

  function transportEnded() {
    finish(
      exitDispatched
        ? { kind: 'closed' }
        : {
            kind: 'transport-exit',
            cause: new LanguageServiceError('LSP_CLOSED', 'The language server connection ended.'),
          },
    )
  }

  function operationSignal(signal?: AbortSignal) {
    if (closing || terminal) throw closedError()
    return signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
  }

  function localDocument(uri: string) {
    const local = workspace.documentUri(uri)
    if (!local) throw deniedError()
    return local
  }

  async function permitted(uri: string, signal: AbortSignal) {
    return (await interruptible(signal, () => workspace.authorize(uri, signal))) === true
  }

  function current(uri: string, version: number) {
    checkVersion(version)
    const document = documents.get(uri)
    if (!document) throw new LanguageServiceError('LSP_DOCUMENT_STATE', 'The document is closed.')
    if (document.version !== version) throw staleError()
    return document
  }

  // Document writes retain admission order. A queued caller can cancel without overtaking prior writes.
  function edit(signal: AbortSignal | undefined, action: (active: AbortSignal) => Promise<void>) {
    const active = operationSignal(signal)
    const next = writes.then(() => {
      active.throwIfAborted()
      return action(active)
    })
    writes = next.catch(() => {})
    return interruptible(active, () => next)
  }

  // A notification has no server acknowledgment. An uncertain write invalidates the shared buffer state.
  async function write(active: AbortSignal, send: () => Promise<void>) {
    try {
      await interruptible(active, send)
    } catch (error) {
      finish({ kind: 'failed', cause: error })
      throw error
    }
  }

  async function published(params: PublishDiagnosticsParams) {
    if (terminal || closing || !params) return
    const uri = workspace.documentUri(params.uri)
    if (!uri) return
    const document = documents.get(uri)
    if (!document || document.version !== params.version) return
    const diagnostics = diagnosticList(params.diagnostics, document.buffer)
    if (!diagnostics) return

    // An older publication cannot overwrite a newer one while the host checks a path asynchronously.
    document.publication?.abort()
    const publication = new AbortController()
    document.publication = publication
    const active = AbortSignal.any([lifetime.signal, document.lifetime.signal, publication.signal])
    try {
      if (!(await permitted(uri, active)) || active.aborted || closing) return
      document.hasDiagnostics = diagnostics.length > 0
      events.fire(Object.freeze({ uri, version: document.version, diagnostics }))
    } catch {
      // Withhold a publication when authorization fails or its document snapshot has expired.
    } finally {
      if (document.publication === publication) document.publication = undefined
    }
  }

  async function shutdown(signal: AbortSignal) {
    try {
      await interruptible(signal, () => writes)
      for (const [uri, document] of documents) {
        await interruptible(signal, () =>
          transport.sendNotification(DidCloseTextDocumentNotification.type, {
            textDocument: { uri },
          }),
        )
        documents.delete(uri)
        invalidate(uri, document)
      }
      await interruptible(signal, () => transport.sendRequest(ShutdownRequest.type))
      signal.throwIfAborted()
      await interruptible(signal, () => {
        exitDispatched = true
        return transport.sendNotification(ExitNotification.type)
      })
      const end = finish({ kind: 'closed' })
      if (end.kind !== 'closed') throw end.cause
    } catch (error) {
      if (terminal?.kind === 'closed') return
      finish({ kind: 'failed', cause: error })
      throw error
    }
  }

  try {
    hostSignal?.addEventListener('abort', hostAborted, { once: true })
    hostSignal?.throwIfAborted()
    const folders = () => [{ uri: workspace.rootUri, name: 'workspace' }]
    subscriptions.push(transport.onClose(transportEnded), transport.onDispose(transportEnded))
    subscriptions.push(transport.onError(([cause]) => finish({ kind: 'failed', cause })))
    subscriptions.push(transport.onRequest(WorkspaceFoldersRequest.type, folders))
    subscriptions.push(
      transport.onNotification(PublishDiagnosticsNotification.type, (params) => {
        // The host path check can yield. Keep the JSON-RPC dispatcher available for newer messages.
        void published(params).catch((cause) => finish({ kind: 'failed', cause }))
      }),
    )
    transport.listen()
    const initializing = AbortSignal.any([lifetime.signal, AbortSignal.timeout(lifecycleTimeoutMs)])
    const initialized = await interruptible(initializing, () =>
      transport.sendRequest(InitializeRequest.type, {
        processId: null,
        ...(options.initializationOptions !== undefined && {
          initializationOptions: structuredClone(options.initializationOptions),
        }),
        rootUri: workspace.rootUri,
        workspaceFolders: folders(),
        clientInfo: { name: 'I-Harness Neo' },
        capabilities: {
          general: { positionEncodings: ['utf-16'] },
          workspace: { workspaceFolders: true, applyEdit: false },
          textDocument: {
            synchronization: { dynamicRegistration: false },
            definition: { dynamicRegistration: false, linkSupport: true },
            references: { dynamicRegistration: false },
            callHierarchy: { dynamicRegistration: false },
            publishDiagnostics: { versionSupport: true, relatedInformation: false, dataSupport: false },
          },
        },
      }),
    )
    const capabilities = negotiate(initialized)
    await interruptible(initializing, () => transport.sendNotification(InitializedNotification.type, {}))
    initializing.throwIfAborted()

    async function queryLocations(
      query: LocationQuery,
      { uri: input, version }: VersionedTextDocumentIdentifier,
      at: Position,
      signal?: AbortSignal,
    ): Promise<readonly Location[]> {
      const operation = AbortSignal.any([operationSignal(signal), queries.signal])
      if (!capabilities[query.kind]) {
        const name = query.kind === 'definition' ? 'Definition' : 'References'
        throw new LanguageServiceError('LSP_UNSUPPORTED', `${name} lookup is unavailable.`)
      }
      if (query.kind === 'references' && typeof query.includeDeclaration !== 'boolean') {
        throw new TypeError('Expected a boolean includeDeclaration option.')
      }
      const uri = localDocument(input)
      const cursor = position(at)
      const precedingWrites = writes
      await interruptible(operation, () => precedingWrites)
      operation.throwIfAborted()
      const document = current(uri, version)
      const active = AbortSignal.any([operation, document.lifetime.signal])
      document.buffer.offset(cursor)
      if (!(await permitted(uri, active))) throw deniedError()

      const params = { textDocument: { uri }, position: cursor }
      const result = await request<unknown>(active, lifetime.signal, (token) => {
        if (query.kind === 'definition') return transport.sendRequest(DefinitionRequest.type, params, token)
        return transport.sendRequest(
          ReferencesRequest.type,
          { ...params, context: { includeDeclaration: query.includeDeclaration } },
          token,
        )
      })
      const candidates =
        query.kind === 'definition' ? definitionLocations(result) : referenceLocations(result)
      const locations: Location[] = []
      const seen = query.kind === 'references' ? new Set<string>() : undefined
      for (const { uri: candidate, range } of candidates) {
        const target = workspace.documentUri(candidate)
        if (!target || !(await permitted(target, active))) continue
        if (seen) {
          const { start, end } = range
          const key = JSON.stringify([target, start.line, start.character, end.line, end.character])
          if (seen.has(key)) continue
          seen.add(key)
        }
        locations.push(Object.freeze({ uri: target, range }))
      }

      // Target checks can yield while the source is revoked, changed, or closed.
      if (!(await permitted(uri, active))) throw deniedError()
      active.throwIfAborted()
      return Object.freeze(locations)
    }

    return Object.freeze<LanguageService>({
      capabilities,
      closed,
      ...createCallHierarchy({
        transport,
        lifetime: lifetime.signal,
        documents,
        current,
        documentUri: workspace.documentUri,
        permitted,
        begin(signal) {
          const operation = AbortSignal.any([operationSignal(signal), queries.signal])
          operation.throwIfAborted()
          if (!capabilities.callHierarchy)
            throw new LanguageServiceError('LSP_UNSUPPORTED', 'Call hierarchy is unavailable.')
          return { operation, writes }
        },
      }),
      onDiagnostics(listener) {
        operationSignal()
        return events.event(listener)
      },

      async openDocument({ uri: input, languageId, version, text }, signal) {
        const uri = localDocument(input)
        checkVersion(version)
        if (typeof languageId !== 'string' || !languageId.trim())
          throw new TypeError('Expected a language ID.')
        return edit(signal, async (active) => {
          if (documents.has(uri))
            throw new LanguageServiceError('LSP_DOCUMENT_STATE', 'The document is already open.')
          const last = versions.get(uri)
          if (last !== undefined && version <= last) throw staleError()
          if (!(await permitted(uri, active))) throw deniedError()
          active.throwIfAborted()
          const document = new OpenDocument(version, new DocumentText(text))
          documents.set(uri, document)
          versions.set(uri, version)
          await write(active, () =>
            transport.sendNotification(DidOpenTextDocumentNotification.type, {
              textDocument: { uri, languageId, version, text },
            }),
          )
        })
      },

      async changeDocument({ uri: input, version }, changes, signal) {
        const uri = localDocument(input)
        checkVersion(version)
        const edits = structuredClone(changes)
        return edit(signal, async (active) => {
          const previous = documents.get(uri)
          if (!previous) throw new LanguageServiceError('LSP_DOCUMENT_STATE', 'The document is closed.')
          if (version <= previous.version) throw staleError()
          if (!(await permitted(uri, active))) throw deniedError()
          active.throwIfAborted()
          const { buffer, contentChanges } = previous.buffer.apply(
            edits,
            capabilities.synchronization === 'incremental',
          )
          documents.set(uri, new OpenDocument(version, buffer))
          versions.set(uri, version)
          invalidate(uri, previous, version)
          await write(active, () =>
            transport.sendNotification(DidChangeTextDocumentNotification.type, {
              textDocument: { uri, version },
              contentChanges,
            }),
          )
        })
      },

      async closeDocument({ uri: input, version }, signal) {
        const uri = localDocument(input)
        return edit(signal, async (active) => {
          const document = current(uri, version)
          documents.delete(uri)
          invalidate(uri, document)
          await write(active, () =>
            transport.sendNotification(DidCloseTextDocumentNotification.type, {
              textDocument: { uri },
            }),
          )
        })
      },

      definition(document, at, signal) {
        return queryLocations({ kind: 'definition' }, document, at, signal)
      },

      references(document, at, options, signal) {
        return queryLocations(
          { kind: 'references', includeDeclaration: options?.includeDeclaration },
          document,
          at,
          signal,
        )
      },

      close(signal) {
        if (closing) return closing
        if (terminal) return terminal.kind === 'closed' ? Promise.resolve() : Promise.reject(terminal.cause)
        const signals = [lifetime.signal, AbortSignal.timeout(lifecycleTimeoutMs)]
        if (signal) signals.push(signal)
        closing = shutdown(AbortSignal.any(signals))
        queries.abort(closedError())
        return closing
      },
    })
  } catch (cause) {
    finish({ kind: hostSignal?.aborted ? 'aborted' : 'failed', cause })
    throw cause
  }
}
