import { createHash } from 'node:crypto'
import { readSource } from './chunks.mjs'
import { addPosting, bm25, idf, removePosting, textOrder, tokenize } from './lexical.mjs'
import {
  boundedInteger,
  cosine,
  failure,
  readBytes,
  unitVector,
  validatePath,
  validateVersion,
} from './input.mjs'

function sourceOrder(a, b) {
  return textOrder(a.snippet.path, b.snippet.path) || a.snippet.startByte - b.snippet.startByte
}

function assertCurrent(expected, actual) {
  if (expected !== undefined && expected !== actual) {
    throw failure('STALE_SNAPSHOT', 'The index has changed or the snapshot belongs to another index')
  }
}

export function createCodeIndex({
  maxFileBytes = 2 * 1024 * 1024,
  maxChunkBytes = 4096,
  maxChunkLines = 48,
  vectorDimensions,
} = {}) {
  boundedInteger(maxFileBytes, 1, 64 * 1024 * 1024, 'maxFileBytes')
  boundedInteger(maxChunkBytes, 4, 64 * 1024, 'maxChunkBytes')
  boundedInteger(maxChunkLines, 1, 1024, 'maxChunkLines')
  if (vectorDimensions !== undefined) boundedInteger(vectorDimensions, 1, 4096, 'vectorDimensions')
  const chunkLimits = { maxChunkBytes, maxChunkLines }
  const files = new Map()
  const pending = new Map()
  const bodyIndex = new Map()
  const symbolIndex = new Map()
  const pathIndex = new Map()
  const vectors = new Map()
  let snapshot = Object.freeze({ revision: 0 })
  let chunkCount = 0
  let pathCount = 0
  let corpusLength = 0

  function advance() {
    snapshot = Object.freeze({ revision: snapshot.revision + 1 })
    return snapshot
  }

  function addFile(file) {
    if (!file.chunks.length) return
    pathCount++
    for (const term of file.pathTerms.keys()) addPosting(pathIndex, term, file, 1)
    chunkCount += file.chunks.length
    for (const chunk of file.chunks) {
      corpusLength += chunk.body.length
      for (const [term, frequency] of chunk.body.terms) addPosting(bodyIndex, term, chunk, frequency)
      for (const term of chunk.symbols.keys()) addPosting(symbolIndex, term, chunk, 1)
    }
  }

  function dropFile(file) {
    if (!file?.chunks.length) return
    pathCount--
    for (const term of file.pathTerms.keys()) removePosting(pathIndex, term, file)
    chunkCount -= file.chunks.length
    for (const chunk of file.chunks) {
      corpusLength -= chunk.body.length
      for (const term of chunk.body.terms.keys()) removePosting(bodyIndex, term, chunk)
      for (const term of chunk.symbols.keys()) removePosting(symbolIndex, term, chunk)
      vectors.delete(chunk)
    }
  }

  async function upsert({ path, version, bytes }, { signal, expectedSnapshot } = {}) {
    validatePath(path)
    validateVersion(version)
    signal?.throwIfAborted()
    assertCurrent(expectedSnapshot, snapshot)
    if (pending.has(path))
      throw failure('UPDATE_IN_PROGRESS', 'A source update is already running for this path')
    const writer = new AbortController()
    const active = signal ? AbortSignal.any([signal, writer.signal]) : writer.signal
    pending.set(path, writer)
    try {
      const source = await readBytes(bytes, maxFileBytes, active)
      active.throwIfAborted()
      assertCurrent(expectedSnapshot, snapshot)
      const digest = createHash('sha256').update(source).digest('hex')
      const previous = files.get(path)
      if (previous?.version === version) {
        if (previous.digest !== digest)
          throw failure('VERSION_CONFLICT', 'The active source version already names different bytes')
        return { status: 'unchanged', chunks: previous.snippets, snapshot }
      }

      const { excluded, chunks } = readSource(source, path, version, chunkLimits)
      const file = {
        version,
        digest,
        pathTerms: tokenize(path).terms,
        chunks: chunks.map(({ snippet, declaration }) => ({
          snippet,
          body: tokenize(snippet.text),
          symbols: declaration ? tokenize(snippet.symbol).terms : new Map(),
        })),
        snippets: Object.freeze(chunks.map(({ snippet }) => snippet)),
      }
      active.throwIfAborted()
      // Publication runs synchronously after all source validation and tokenization.
      dropFile(previous)
      addFile(file)
      files.set(path, file)
      return { status: excluded ? 'excluded' : 'indexed', chunks: file.snippets, snapshot: advance() }
    } finally {
      if (pending.get(path) === writer) pending.delete(path)
    }
  }

  function remove(path, { expectedSnapshot, expectedVersion } = {}) {
    validatePath(path)
    assertCurrent(expectedSnapshot, snapshot)
    const file = files.get(path)
    if (expectedVersion !== undefined) {
      validateVersion(expectedVersion)
      if (file?.version !== expectedVersion)
        throw failure('STALE_SOURCE', 'The path no longer has the expected version')
    }
    const writer = pending.get(path)
    pending.delete(path)
    if (writer)
      writer.abort(failure('SUPERSEDED_UPDATE', 'The path was removed while its source was being read'))
    if (!file) return false
    dropFile(file)
    files.delete(path)
    advance()
    return true
  }

  function setVectors({ path, version, vectors: supplied }, { expectedSnapshot } = {}) {
    validatePath(path)
    validateVersion(version)
    assertCurrent(expectedSnapshot, snapshot)
    if (vectorDimensions === undefined) throw new TypeError('enable vectors with vectorDimensions')
    const file = files.get(path)
    if (file?.version !== version)
      throw failure('STALE_SOURCE', 'The path no longer has the supplied version')
    if (!Array.isArray(supplied) || supplied.length > file.chunks.length) {
      throw new TypeError('supply at most one vector per source chunk')
    }

    const byOffset = new Map(file.chunks.map((chunk) => [chunk.snippet.startByte, chunk]))
    const next = new Map()
    for (const { startByte, values } of supplied) {
      const chunk = byOffset.get(startByte)
      if (!chunk || next.has(chunk))
        throw new TypeError('vectors require distinct current chunk startByte values')
      next.set(chunk, unitVector(values, vectorDimensions))
    }
    assertCurrent(expectedSnapshot, snapshot)
    if (files.get(path) !== file)
      throw failure('STALE_SOURCE', 'The indexed source changed during vector validation')
    let changed = next.size > 0
    for (const chunk of file.chunks) changed = vectors.delete(chunk) || changed
    for (const [chunk, vector] of next) vectors.set(chunk, vector)
    return changed ? advance() : snapshot
  }

  function search({ text = '', vector, limit = 10, expectedSnapshot, signal } = {}) {
    signal?.throwIfAborted()
    assertCurrent(expectedSnapshot, snapshot)
    if (typeof text !== 'string' || text.length > 1024)
      throw new TypeError('text must be a string of at most 1024 characters')
    boundedInteger(limit, 1, 100, 'limit')
    const queryVector = vector === undefined ? undefined : unitVector(vector, vectorDimensions)
    assertCurrent(expectedSnapshot, snapshot)
    signal?.throwIfAborted()
    const terms = [...tokenize(text).terms.keys()].sort(textOrder)
    const average = Math.max(1, corpusLength / (chunkCount || 1))
    const lexical = new Map()

    function addEvidence(chunk, weight, term) {
      let match = lexical.get(chunk)
      if (!match) {
        match = { score: 0, terms: new Set() }
        lexical.set(chunk, match)
      }
      match.score += weight
      match.terms.add(term)
    }

    for (const term of terms) {
      signal?.throwIfAborted()
      const body = bodyIndex.get(term)
      if (body) {
        const weight = idf(chunkCount, body.size)
        for (const [chunk, frequency] of body) {
          addEvidence(chunk, weight * bm25(frequency, chunk.body.length, average), term)
        }
      }
      const symbols = symbolIndex.get(term)
      if (symbols) {
        const weight = 2 * idf(chunkCount, symbols.size)
        for (const chunk of symbols.keys()) addEvidence(chunk, weight, term)
      }
      const paths = pathIndex.get(term)
      if (paths) {
        const weight = 1.5 * idf(pathCount, paths.size)
        for (const file of paths.keys()) {
          for (const chunk of file.chunks) addEvidence(chunk, weight, term)
        }
      }
    }

    const byLexical = [...lexical].sort(([a, x], [b, y]) => y.score - x.score || sourceOrder(a, b))
    const semantic = new Map()
    if (queryVector) {
      for (const [chunk, candidate] of vectors) {
        signal?.throwIfAborted()
        const similarity = cosine(queryVector, candidate)
        if (similarity > 0) semantic.set(chunk, similarity)
      }
    }
    const byVector = [...semantic].sort(([a, x], [b, y]) => y - x || sourceOrder(a, b))
    let ranked
    if (queryVector && terms.length) {
      // Reciprocal rank fusion keeps different scoring scales comparable.
      const fused = new Map()
      for (const order of [byLexical, byVector]) {
        order.forEach(([chunk], rank) => fused.set(chunk, (fused.get(chunk) ?? 0) + 1 / (61 + rank)))
      }
      ranked = [...fused].sort(([a, x], [b, y]) => y - x || sourceOrder(a, b))
    } else {
      ranked = queryVector ? byVector : byLexical.map(([chunk, match]) => [chunk, match.score])
    }
    signal?.throwIfAborted()
    const hits = ranked.slice(0, limit).map(([chunk, score]) => {
      const match = lexical.get(chunk)
      const similarity = semantic.get(chunk)
      return {
        ...chunk.snippet,
        score,
        ...(match && { lexical: { score: match.score, terms: [...match.terms] } }),
        ...(similarity !== undefined && { vector: { cosine: similarity } }),
      }
    })
    return { snapshot, hits }
  }

  return Object.freeze({
    get snapshot() {
      return snapshot
    },
    upsert,
    remove,
    setVectors,
    search,
  })
}
