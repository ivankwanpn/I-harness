import type {
  CallHierarchyItem as ProtocolCallHierarchyItem,
  Diagnostic,
  Disposable,
  Location,
  Position,
  ProtocolConnection,
  Range,
  SymbolTag,
  TextDocumentContentChangeEvent,
  TextDocumentItem,
  VersionedTextDocumentIdentifier,
} from 'vscode-languageserver-protocol'

export interface AuthorizedWorkspace {
  readonly rootUri: string
  /** Check the actual filesystem boundary and current host permission for this canonical local URI. */
  authorizeDocument(uri: string, signal: AbortSignal): boolean | Promise<boolean>
}

export interface LanguageServiceOptions {
  readonly workspace: AuthorizedWorkspace
  /** Optional server-specific JSON supplied by the authorized host. */
  readonly initializationOptions?: Readonly<Record<string, unknown>>
  /** A dedicated connection to the trusted server. The client owns listen, end and dispose. */
  readonly transport: ProtocolConnection
  /** Aborting ends the entire service, including startup and active requests. */
  readonly signal?: AbortSignal
  /** Independent deadlines for initialization and graceful close. Defaults to 30,000 ms each. */
  readonly lifecycleTimeoutMs?: number
}

export interface LanguageServiceCapabilities {
  readonly positionEncoding: 'utf-16'
  readonly synchronization: 'full' | 'incremental'
  readonly definition: boolean
  readonly references?: true
  readonly callHierarchy?: true
}

export interface ReferenceOptions {
  readonly includeDeclaration: boolean
}

/** Keep the original object to expand it on the service that returned it. */
export type CallHierarchyItem = Readonly<
  Pick<ProtocolCallHierarchyItem, 'uri' | 'name' | 'kind' | 'detail' | 'range' | 'selectionRange'>
> & {
  readonly version: number
  readonly tags?: readonly SymbolTag[]
}

export interface CallHierarchyIncomingCall {
  readonly from: CallHierarchyItem
  readonly fromRanges: readonly Range[]
}

export interface CallHierarchyOutgoingCall {
  readonly to: CallHierarchyItem
  readonly fromRanges: readonly Range[]
}

export type LanguageDiagnostic = Readonly<
  Pick<Diagnostic, 'range' | 'message' | 'severity' | 'code' | 'source'>
>

export interface DocumentDiagnostics {
  readonly uri: string
  readonly version: number
  readonly diagnostics: readonly LanguageDiagnostic[]
}

export type LanguageServiceExit =
  | { readonly kind: 'closed' }
  | { readonly kind: 'aborted' | 'transport-exit' | 'failed'; readonly cause: unknown }

export interface LanguageService {
  readonly capabilities: LanguageServiceCapabilities
  readonly closed: Promise<LanguageServiceExit>
  onDiagnostics(listener: (publication: DocumentDiagnostics) => void): Disposable

  openDocument(document: TextDocumentItem, signal?: AbortSignal): Promise<void>
  changeDocument(
    document: VersionedTextDocumentIdentifier,
    changes: readonly TextDocumentContentChangeEvent[],
    signal?: AbortSignal,
  ): Promise<void>
  closeDocument(document: VersionedTextDocumentIdentifier, signal?: AbortSignal): Promise<void>
  definition(
    document: VersionedTextDocumentIdentifier,
    position: Position,
    signal?: AbortSignal,
  ): Promise<readonly Location[]>
  references(
    document: VersionedTextDocumentIdentifier,
    position: Position,
    options: ReferenceOptions,
    signal?: AbortSignal,
  ): Promise<readonly Location[]>
  prepareCallHierarchy(
    document: VersionedTextDocumentIdentifier,
    position: Position,
    signal?: AbortSignal,
  ): Promise<readonly CallHierarchyItem[]>
  incomingCalls(item: CallHierarchyItem, signal?: AbortSignal): Promise<readonly CallHierarchyIncomingCall[]>
  outgoingCalls(item: CallHierarchyItem, signal?: AbortSignal): Promise<readonly CallHierarchyOutgoingCall[]>
  close(signal?: AbortSignal): Promise<void>
}

export type LanguageServiceErrorCode =
  | 'LSP_SCOPE_DENIED'
  | 'LSP_UNSUPPORTED'
  | 'LSP_DOCUMENT_STATE'
  | 'LSP_DOCUMENT_VERSION'
  | 'LSP_INVALID_RESPONSE'
  | 'LSP_CLOSED'

export class LanguageServiceError extends Error {
  readonly code: LanguageServiceErrorCode

  constructor(code: LanguageServiceErrorCode, message: string) {
    super(message)
    this.name = 'LanguageServiceError'
    this.code = code
  }
}

/** Only authorized local URIs are disclosed. The host may synchronize them and repeat the query. */
export class CallHierarchyDocumentsRequired extends LanguageServiceError {
  readonly uris: readonly string[]

  constructor(uris: readonly string[]) {
    super('LSP_DOCUMENT_STATE', 'Call hierarchy results require additional open document versions.')
    this.name = 'CallHierarchyDocumentsRequired'
    this.uris = Object.freeze([...uris])
  }
}
