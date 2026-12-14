import { Buffer } from 'node:buffer'

export interface WebDocumentSource {
  readonly url: string
  readonly mediaType: 'text/html' | 'text/plain' | 'text/markdown'
  readonly byteLength: number
  /** Lowercase SHA-256 of the exact response bytes supplied by the host, including any BOM. */
  readonly sha256: string
  readonly truncated: boolean
}

/** Zero-based UTF-8 byte offsets, inclusive start and exclusive end. */
export interface ByteRange {
  readonly startByte: number
  readonly endByte: number
}

export interface WebExcerpt {
  readonly trust: 'untrusted-web-content'
  readonly kind: 'title' | 'heading' | 'paragraph' | 'code' | 'text'
  readonly text: string
  readonly sourceSha256: string
  /** Containing original block. HTML may include intervening tags, entities and omitted content. */
  readonly sourceRange: ByteRange
  /** Exact slice of the returned document text. */
  readonly textRange: ByteRange
  /** True only when the excerpt itself was shortened by the text limit. */
  readonly truncated: boolean
}

export interface WebDocument {
  readonly trust: 'untrusted-web-content'
  readonly source: WebDocumentSource
  /** The emitted HTML title or first visible H1, when available. */
  readonly title?: string
  readonly text: string
  readonly textBytes: number
  readonly excerpts: readonly WebExcerpt[]
  readonly textTruncated: boolean
  /** The host, this reader, or both cut content. */
  readonly truncated: boolean
}

/** Parser offsets index UTF-16 code units in the decoded response, before formatting. */
export interface Block {
  readonly kind: WebExcerpt['kind']
  readonly text: string
  readonly startOffset: number
  readonly endOffset: number
  readonly h1?: boolean
}

const encoder = new TextEncoder()
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' })

function prefix(text: string, budget: number): string {
  if (budget <= 0) return ''
  const { read } = encoder.encodeInto(text, new Uint8Array(budget))
  const boundary = graphemes.segment(text).containing(read)
  return text.slice(0, boundary?.index ?? read)
}

// HTML tree order need not be source order. Measure disjoint spans once, even
// for repeated quotes, overlapping source ranges and reordered table content.
function byteOffsets(decoded: string, bomBytes: number, blocks: Block[]): Map<number, number> {
  const offsets = new Set<number>()
  for (const block of blocks) {
    offsets.add(block.startOffset)
    offsets.add(block.endOffset)
  }
  const result = new Map<number, number>()
  let previous = 0
  let bytes = bomBytes
  for (const offset of [...offsets].sort((a, b) => a - b)) {
    bytes += Buffer.byteLength(decoded.slice(previous, offset))
    result.set(offset, bytes)
    previous = offset
  }
  return result
}

export function assembleDocument(
  source: WebDocumentSource,
  decoded: string,
  bomBytes: number,
  blocks: Iterable<Block>,
  maxTextBytes: number,
): WebDocument {
  const selected: (Block & Pick<WebExcerpt, 'textRange' | 'truncated'>)[] = []
  let title: string | undefined
  let textBytes = 0
  let textTruncated = false
  for (const block of blocks) {
    if (!block.text) continue
    const startByte = textBytes + (selected.length ? 2 : 0)
    const remaining = maxTextBytes - startByte
    const size = Buffer.byteLength(block.text)
    textTruncated = size > remaining
    const text = textTruncated ? prefix(block.text, remaining) : block.text
    if (!text) break
    if (block.kind === 'title' || block.h1) title ??= text
    textBytes = startByte + (textTruncated ? Buffer.byteLength(text) : size)
    selected.push({ ...block, text, textRange: { startByte, endByte: textBytes }, truncated: textTruncated })
    if (textTruncated) break
  }

  const offsets = byteOffsets(decoded, bomBytes, selected)
  const excerpts = selected.map(
    ({ kind, startOffset, endOffset, text, textRange, truncated }): WebExcerpt => {
      const rawStart = offsets.get(startOffset)!
      return {
        trust: 'untrusted-web-content',
        kind,
        sourceSha256: source.sha256,
        sourceRange: {
          startByte: rawStart,
          endByte:
            kind === 'text' ? rawStart + textRange.endByte - textRange.startByte : offsets.get(endOffset)!,
        },
        textRange,
        text,
        truncated,
      }
    },
  )
  return {
    trust: 'untrusted-web-content',
    source,
    ...(title === undefined ? {} : { title }),
    text: excerpts.map((excerpt) => excerpt.text).join('\n\n'),
    textBytes,
    excerpts,
    textTruncated,
    truncated: source.truncated || textTruncated,
  }
}
