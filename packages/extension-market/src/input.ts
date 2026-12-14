import { createHash } from 'node:crypto'
import type { DocumentProvenance, PinnedDocument, Snapshot } from './types.ts'

export class MarketParseError extends Error {
  readonly path: string
  readonly detail: string

  constructor(path: string, detail: string) {
    super(path + ': ' + detail)
    this.name = 'MarketParseError'
    this.path = path
    this.detail = detail
  }
}

export function invalid(path: string, detail: string): never {
  throw new MarketParseError(path, detail)
}

export type JsonObject = Record<string, unknown>

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function object(value: unknown, path: string): JsonObject {
  return isObject(value) ? value : invalid(path, 'expected an object')
}

export function array(value: unknown, path: string): unknown[] {
  return Array.isArray(value) ? value : invalid(path, 'expected an array')
}

export function nonblank(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    invalid(path, 'expected a nonblank string')
  }
  return value
}

export function optionalText(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') invalid(path, 'expected a string')
  return value.trim() ? value : undefined
}

export function digest(value: unknown, path: string, length = 64): string {
  if (typeof value !== 'string' || value.length !== length || !/^[a-f0-9]+$/i.test(value)) {
    invalid(path, 'expected a full hexadecimal digest')
  }
  return value.toLowerCase()
}

export function relativePath(value: unknown, path: string): string {
  const candidate = nonblank(value, path)
  // Keep path metadata unambiguous on POSIX and Windows.
  if (
    /[\\:%?#<>"|*?\u0000-\u001f\u007f]/u.test(candidate) ||
    candidate
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '.' ||
          /[. ]$/u.test(part) ||
          /^ /u.test(part) ||
          /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part),
      )
  ) {
    invalid(path, 'expected a contained, slash-separated relative path')
  }
  return candidate
}

export function componentPath(value: unknown, path: string, requirePrefix = true, allowRoot = false): string {
  const candidate = nonblank(value, path)
  if (allowRoot && (candidate === '.' || candidate === './')) return '.'
  const prefixed = candidate.startsWith('./')
  if (requirePrefix && !prefixed) invalid(path, 'expected a ./-prefixed path')
  return relativePath((prefixed ? candidate.slice(2) : candidate).replace(/\/$/u, ''), path)
}

export function url(value: unknown, path: string, schemes: readonly string[]): string {
  const candidate = nonblank(value, path)
  const parsed = URL.parse(candidate)
  if (
    !parsed ||
    !schemes.includes(parsed.protocol) ||
    !parsed.hostname ||
    !/^[a-z]+:\/\//iu.test(candidate) ||
    /[\s\\?#]/u.test(candidate) ||
    (parsed.username && !(parsed.protocol === 'ssh:' && parsed.username === 'git')) ||
    parsed.password
  ) {
    invalid(path, 'expected a credential-free source URL')
  }
  return candidate
}

export const webSchemes = ['https:', 'http:'] as const

export function sameSnapshot(left: Snapshot, right: Snapshot): boolean {
  return left.sourceId === right.sourceId && left.revision === right.revision
}

export function readDocument(input: PinnedDocument): { provenance: DocumentProvenance; text: string } {
  const path = relativePath(input.path, '$input.path')
  const sourceId = nonblank(input.sourceId, '$input.sourceId')
  if (!/^[a-z0-9][a-z0-9._:/-]{0,255}$/iu.test(sourceId)) {
    invalid('$input.sourceId', 'expected a stable source ID')
  }
  const revision = nonblank(input.revision, '$input.revision')
  if (!/^(?:git:(?:[a-f0-9]{40}|[a-f0-9]{64})|sha256:[a-f0-9]{64})$/iu.test(revision)) {
    invalid('$input.revision', 'expected git:<full commit> or sha256:<snapshot digest>')
  }
  if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength > 16 * 1024 * 1024) {
    invalid('$input.bytes', 'expected at most 16 MiB of original bytes')
  }
  // Snapshot the byte array so decoding and the digest always refer to the same copy.
  const bytes = new Uint8Array(input.bytes)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    invalid('$input.bytes', 'expected UTF-8')
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { provenance: { sourceId, revision: revision.toLowerCase(), path, sha256 }, text }
}

export function readJson(input: PinnedDocument): { provenance: DocumentProvenance; data: JsonObject } {
  const { provenance, text } = readDocument(input)
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    invalid('$', 'invalid JSON')
  }
  return { provenance, data: object(data, '$') }
}
