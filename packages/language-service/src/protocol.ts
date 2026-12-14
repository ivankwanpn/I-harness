import {
  Diagnostic,
  Location,
  LocationLink,
  TextDocumentSyncKind,
  type InitializeResult,
  type Range,
} from 'vscode-languageserver-protocol'
import { DocumentText, range } from './text.ts'
import { LanguageServiceError, type LanguageDiagnostic, type LanguageServiceCapabilities } from './types.ts'

function staticProvider(value: unknown, name: 'definition' | 'references' | 'callHierarchy'): boolean {
  if (value === undefined || typeof value === 'boolean') return value === true
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return true
  throw new LanguageServiceError('LSP_INVALID_RESPONSE', `Invalid ${name} capability.`)
}

export function negotiate(result: InitializeResult): LanguageServiceCapabilities {
  const caps = result?.capabilities
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    throw new LanguageServiceError('LSP_INVALID_RESPONSE', 'Missing LSP server capabilities.')
  }
  if (caps.positionEncoding !== undefined && caps.positionEncoding !== 'utf-16') {
    throw new LanguageServiceError('LSP_UNSUPPORTED', 'The server selected an unsupported position encoding.')
  }
  const sync = caps.textDocumentSync
  const change = typeof sync === 'number' ? sync : sync?.change
  if (
    (typeof sync !== 'number' && sync?.openClose !== true) ||
    (change !== TextDocumentSyncKind.Full && change !== TextDocumentSyncKind.Incremental)
  ) {
    throw new LanguageServiceError(
      'LSP_UNSUPPORTED',
      'Live document open, change and close synchronization is required.',
    )
  }
  return Object.freeze({
    positionEncoding: 'utf-16',
    synchronization: change === TextDocumentSyncKind.Full ? 'full' : 'incremental',
    definition: staticProvider(caps.definitionProvider, 'definition'),
    ...(staticProvider(caps.referencesProvider, 'references') && { references: true as const }),
    ...(staticProvider(caps.callHierarchyProvider, 'callHierarchy') && { callHierarchy: true as const }),
  })
}

export function diagnosticList(
  items: unknown,
  buffer: DocumentText,
): readonly LanguageDiagnostic[] | undefined {
  if (!Array.isArray(items)) return
  const result: LanguageDiagnostic[] = []
  for (const item of items) {
    if (!Diagnostic.is(item)) return
    const { severity, code, source, message } = item
    if (severity !== undefined && ![1, 2, 3, 4].includes(severity)) return
    let bounds: Range
    try {
      bounds = range(item.range)
    } catch {
      return
    }
    result.push(
      Object.freeze({
        range: Object.freeze({ start: buffer.clamp(bounds.start), end: buffer.clamp(bounds.end) }),
        message,
        ...(severity !== undefined && { severity }),
        ...(code !== undefined && { code }),
        ...(source !== undefined && { source }),
      }),
    )
  }
  return Object.freeze(result)
}

function definitionLocation(item: unknown): Location {
  const invalid = () => new LanguageServiceError('LSP_INVALID_RESPONSE', 'Invalid LSP definition location.')
  let uri: string, span: Range
  if (LocationLink.is(item)) {
    uri = item.targetUri
    span = item.targetSelectionRange
  } else if (Location.is(item) && typeof item.uri === 'string') {
    uri = item.uri
    span = item.range
  } else {
    throw invalid()
  }
  try {
    return { uri, range: range(span) }
  } catch {
    throw invalid()
  }
}

export function definitionLocations(result: unknown): Location[] {
  const items = result === null ? [] : Array.isArray(result) ? result : [result]
  return items.map(definitionLocation)
}

export function referenceLocations(result: unknown): Location[] {
  if (result === null) return []
  const invalid = () => new LanguageServiceError('LSP_INVALID_RESPONSE', 'Invalid LSP references result.')
  if (!Array.isArray(result)) throw invalid()
  return result.map((item: unknown) => {
    if (!Location.is(item) || typeof item.uri !== 'string' || LocationLink.is(item)) throw invalid()
    try {
      return { uri: item.uri, range: range(item.range) }
    } catch {
      throw invalid()
    }
  })
}
