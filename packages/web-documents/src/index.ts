import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { MIMEType } from 'node:util'
import { isUint8Array } from 'node:util/types'
import { assembleDocument } from './excerpts.ts'
import { htmlBlocks } from './html.ts'
import { fetchPublicBytes } from './public-page.ts'
import type { WebDocument, WebDocumentSource } from './excerpts.ts'

export type { ByteRange, WebDocument, WebDocumentSource, WebExcerpt } from './excerpts.ts'

export interface WebDocumentInput {
  /** Final HTTPS URL already authorized and fetched by the host. */
  readonly url: string
  /** Response Content-Type, including any charset parameter. */
  readonly mediaType: string
  /** Response body after transport/content decoding, before character decoding. */
  readonly bytes: Uint8Array
  /** Set when the host only supplied a prefix of the response. */
  readonly truncated?: boolean
}

export interface WebDocumentOptions {
  /** UTF-8 bytes of the returned text, including title and separators. Defaults to 64 KiB. */
  readonly maxTextBytes?: number
}

export type WebDocumentErrorCode =
  | 'invalid-url'
  | 'unsupported-media-type'
  | 'invalid-encoding'
  | 'invalid-response'
  | 'response-too-large'
  | 'invalid-limit'

export class WebDocumentError extends Error {
  readonly code: WebDocumentErrorCode

  constructor(code: WebDocumentErrorCode, message: string) {
    super(message)
    this.name = 'WebDocumentError'
    this.code = code
  }
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

/** A separate, explicit operation. readWebDocument itself stays offline. */
export async function fetchPublicPage(url: string, signal?: AbortSignal) {
  const bytes = await fetchPublicBytes(url, MAX_RESPONSE_BYTES, signal)
  const page = readWebDocument(bytes)
  return {
    trust: page.trust,
    url: page.source.url,
    content: page.text,
    truncated: page.truncated,
    sha256: page.source.sha256,
    ...(page.title && { title: page.title }),
  }
}

function validateUrl(url: string): void {
  const parsed = typeof url === 'string' && URL.parse(url)
  if (
    !parsed ||
    parsed.protocol !== 'https:' ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    !/^https:\/\/[^/?#@]+(?:[/?#]|$)/iu.test(url) ||
    /[\s\\\u0000-\u001f\u007f]/u.test(url)
  ) {
    throw new WebDocumentError('invalid-url', 'Expected a credential-free HTTPS URL')
  }
}

function documentType(value: string): WebDocumentSource['mediaType'] {
  if (typeof value !== 'string') {
    throw new WebDocumentError('unsupported-media-type', 'Expected a document Content-Type')
  }
  let mime: MIMEType
  try {
    mime = new MIMEType(value)
  } catch {
    throw new WebDocumentError('unsupported-media-type', 'Expected a document Content-Type')
  }
  const type = mime.essence
  if (type !== 'text/html' && type !== 'text/plain' && type !== 'text/markdown') {
    throw new WebDocumentError('unsupported-media-type', 'Expected HTML, plain text or Markdown')
  }
  const charset = mime.params.get('charset')
  if (charset !== null && !/^utf-?8$/iu.test(charset)) {
    throw new WebDocumentError('invalid-encoding', 'Expected a UTF-8 document')
  }
  return type
}

export function readWebDocument(input: WebDocumentInput, options: WebDocumentOptions = {}): WebDocument {
  if (!input || typeof input !== 'object') {
    throw new WebDocumentError('invalid-response', 'Expected a response object')
  }
  if (!options || typeof options !== 'object') {
    throw new WebDocumentError('invalid-limit', 'Expected a document options object')
  }
  const { url, mediaType, bytes, truncated = false } = input
  const { maxTextBytes = 64 * 1024 } = options
  validateUrl(url)
  const type = documentType(mediaType)
  if (!Number.isSafeInteger(maxTextBytes) || maxTextBytes < 0) {
    throw new WebDocumentError('invalid-limit', 'Expected a nonnegative integer byte limit')
  }
  if (!isUint8Array(bytes) || typeof truncated !== 'boolean') {
    throw new WebDocumentError('invalid-response', 'Expected response bytes and an optional truncation flag')
  }
  if (bytes.byteLength > MAX_RESPONSE_BYTES) {
    throw new WebDocumentError('response-too-large', 'Response exceeds the 2 MiB input limit')
  }

  // Bind the digest, decoding and all offsets to one copy of the supplied view.
  const snapshot = new Uint8Array(bytes)
  let decoded: string
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(snapshot)
  } catch {
    throw new WebDocumentError('invalid-encoding', 'Invalid UTF-8 response bytes')
  }
  if (decoded.includes('\0')) {
    throw new WebDocumentError('invalid-response', 'Document contains a NUL character')
  }

  const source: WebDocumentSource = {
    url,
    mediaType: type,
    byteLength: snapshot.byteLength,
    sha256: createHash('sha256').update(snapshot).digest('hex'),
    truncated,
  }
  const blocks =
    type === 'text/html'
      ? htmlBlocks(decoded)
      : [{ kind: 'text' as const, text: decoded, startOffset: 0, endOffset: decoded.length }]
  const bomBytes = snapshot.byteLength - Buffer.byteLength(decoded)
  return assembleDocument(source, decoded, bomBytes, blocks, maxTextBytes)
}
