declare const snapshotBrand: unique symbol

/** Compare snapshot tokens by object identity within the index that produced them. */
export interface IndexSnapshot {
  readonly revision: number
  readonly [snapshotBrand]: true
}

export interface IndexOptions {
  readonly maxFileBytes?: number
  readonly maxChunkBytes?: number
  readonly maxChunkLines?: number
  readonly vectorDimensions?: number
}

export interface SourceInput {
  readonly path: string
  readonly version: string
  readonly bytes: Uint8Array | AsyncIterable<Uint8Array>
}

export interface SnapshotGuard {
  readonly expectedSnapshot?: IndexSnapshot
}

export interface UpdateOptions extends SnapshotGuard {
  readonly signal?: AbortSignal
}

export interface RemoveOptions extends SnapshotGuard {
  readonly expectedVersion?: string
}

export interface SourceSnippet {
  readonly path: string
  readonly version: string
  /** Zero-based, inclusive UTF-8 byte offset in the supplied source. */
  readonly startByte: number
  /** Zero-based, exclusive UTF-8 byte offset in the supplied source. */
  readonly endByte: number
  /** One-based, inclusive line containing the first byte. */
  readonly startLine: number
  /** One-based, inclusive line containing the last byte. */
  readonly endLine: number
  readonly text: string
  /** Heuristically recognized declaration, when available. */
  readonly symbol: string | undefined
}

export interface UpdateResult {
  readonly status: 'indexed' | 'excluded' | 'unchanged'
  readonly chunks: readonly SourceSnippet[]
  readonly snapshot: IndexSnapshot
}

export type Vector = readonly number[] | Float32Array | Float64Array

export interface VectorInput {
  readonly path: string
  readonly version: string
  readonly vectors: readonly {
    readonly startByte: number
    readonly values: Vector
  }[]
}

export interface SearchOptions extends UpdateOptions {
  readonly text?: string
  readonly vector?: Vector
  readonly limit?: number
}

export interface SearchHit extends SourceSnippet {
  readonly score: number
  readonly lexical?: { readonly score: number; readonly terms: readonly string[] }
  readonly vector?: { readonly cosine: number }
}

export interface SearchResult {
  readonly snapshot: IndexSnapshot
  readonly hits: readonly SearchHit[]
}

export interface CodeIndex {
  readonly snapshot: IndexSnapshot
  upsert(source: SourceInput, options?: UpdateOptions): Promise<UpdateResult>
  remove(path: string, options?: RemoveOptions): boolean
  setVectors(source: VectorInput, options?: SnapshotGuard): IndexSnapshot
  search(options?: SearchOptions): SearchResult
}

export function createCodeIndex(options?: IndexOptions): CodeIndex
