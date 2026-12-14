import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { scheduler } from 'node:timers/promises'
import { splits, textPage } from './text-page.ts'

const chunkUnits = 64 * 1024

export async function yieldRecordedOutput(signal?: AbortSignal) {
  signal?.throwIfAborted()
  await scheduler.yield()
  signal?.throwIfAborted()
}

const splitsCrLf = (text: string, at: number) =>
  at > 0 && text.charCodeAt(at - 1) === 13 && text.charCodeAt(at) === 10

// Detach the bounded result from a potentially huge backing string, retaining lone surrogates.
const copyUnits = (text: string) => Buffer.from(text, 'utf16le').toString('utf16le')

export function recordedOutputTextPage(text: string, offset: number, limit: number) {
  if (offset > text.length || splits(text, offset)) return
  const page = textPage(text, offset, limit)
  if (page.nextOffset !== null && splitsCrLf(text, page.nextOffset)) {
    const end = page.nextOffset - 1
    return { text: copyUnits(text.slice(offset, end)), nextOffset: end }
  }
  return { text: copyUnits(page.text), nextOffset: page.nextOffset }
}

export async function seekRecordedOutputLine(text: string, line: number, signal?: AbortSignal) {
  if (line === 1) return 0
  let remaining = line - 1
  for (let offset = 0; offset < text.length; offset += chunkUnits) {
    await yieldRecordedOutput(signal)
    const chunk = text.slice(offset, offset + chunkUnits)
    let from = 0
    for (let next = chunk.indexOf('\n'); next >= 0; next = chunk.indexOf('\n', from)) {
      from = next + 1
      if (--remaining === 0) return offset + from
    }
  }
}

export async function recordedOutputFingerprint(text: string, signal?: AbortSignal) {
  const hash = createHash('sha256')
  const jsonHash = createHash('sha256').update('"')
  const buffer = Buffer.allocUnsafe(Math.min(chunkUnits, text.length) * 3)
  let fieldBytes = 0
  for (let offset = 0; offset < text.length; ) {
    await yieldRecordedOutput(signal)
    let end = Math.min(text.length, offset + chunkUnits)
    if (splits(text, end)) end--
    const chunk = text.slice(offset, end)
    const written = buffer.write(chunk, 'utf8')
    hash.update(buffer.subarray(0, written))
    // A surrogate-safe split preserves JSON.stringify's escaping at chunk boundaries.
    jsonHash.update(JSON.stringify(chunk).slice(1, -1))
    fieldBytes += written
    offset = end
  }
  return {
    fieldBytes,
    fieldSha256: hash.digest('hex'),
    contentJsonSha256: jsonHash.update('"').digest('hex'),
  }
}

function lineBreaks(text: string, start: number, end: number) {
  let breaks = 0
  for (let i = start; i < end; i++) if (text.charCodeAt(i) === 10) breaks++
  return breaks
}

/** Only start from a position already computed from this immutable text. */
export async function recordedOutputLineAt(
  text: string,
  offset: number,
  checked: { readonly offset: number; readonly line: number } | undefined,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const from = checked && checked.offset <= offset ? checked : { offset: 0, line: 1 }
  let line = from.line
  for (let start = from.offset; start < offset; start += chunkUnits) {
    await yieldRecordedOutput(signal)
    line += lineBreaks(text, start, Math.min(start + chunkUnits, offset))
  }
  return line
}

export async function* recordedOutputMatches(
  text: string,
  needle: string,
  offset: number,
  line: number,
  signal?: AbortSignal,
) {
  while (offset < text.length) {
    await yieldRecordedOutput(signal)
    const size = Math.min(chunkUnits, text.length - offset)
    // The overlap admits a match crossing the boundary. Only starts inside this block are emitted.
    const chunk = text.slice(offset, offset + size + needle.length - 1)
    let counted = 0
    for (let at = chunk.indexOf(needle); at >= 0 && at < size; at = chunk.indexOf(needle, at + 1)) {
      const match = offset + at
      if (splits(text, match) || splits(text, match + needle.length)) continue
      line += lineBreaks(chunk, counted, at)
      counted = at
      yield { offset: match, line }
    }
    line += lineBreaks(chunk, counted, size)
    offset += size
  }
}

export function recordedOutputSnippet(text: string, offset: number, matchUnits: number) {
  let snippetOffset = Math.max(0, offset - 32)
  let end = Math.min(text.length, offset + matchUnits + 32)
  if (splits(text, snippetOffset) || splitsCrLf(text, snippetOffset)) snippetOffset++
  if (splits(text, end) || splitsCrLf(text, end)) end--
  return { snippet: copyUnits(text.slice(snippetOffset, end)), snippetOffset }
}
