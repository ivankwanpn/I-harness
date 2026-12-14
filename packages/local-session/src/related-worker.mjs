import { parentPort, threadId, workerData } from 'node:worker_threads'
import { stat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { scheduler } from 'node:timers/promises'
import { createCodeIndex } from '@ih-neo/code-retrieval'
import { initialProposalContents, openGitProposal, trackedAndUnignoredFiles } from '@ih-neo/git-workspace'
import { workspaceSearchSource } from '@ih-neo/workspace-tools'

const { workspace, dev, ino } = workerData
const maxFileBytes = 2 * 1024 * 1024
const fail = (code, message) => Object.assign(new Error(message), { code, publicMessage: message })
const scopes = new Map()
let cache,
  tail = Promise.resolve(),
  closing = false
async function authorize() {
  const actual = await realpath(workspace),
    s = await stat(actual, { bigint: true })
  if (path.relative(workspace, actual) || s.dev !== dev || s.ino !== ino)
    throw fail('WORKSPACE_CHANGED', '檢索所在的工作區已變更。')
}
function check(job) {
  if (Atomics.load(job.flag, 0)) job.controller.abort()
  job.controller.signal.throwIfAborted()
}
async function collect(port, names, known, job, coverage) {
  const signal = job.controller.signal,
    changes = []
  let buffered = 0,
    active
  await port.visit(
    names,
    {
      done() {
        check(job)
        return buffered >= 4 * 1024 * 1024
      },
      begin(name, version, size) {
        check(job)
        if (active || names[changes.length] !== name || !Number.isSafeInteger(size) || size < 0)
          throw fail('RELATED_SOURCE_CHANGED', '原始檔案的順序或長度無法核對。')
        const prior = known.get(name),
          skip = size > maxFileBytes ? 'oversized' : prior?.version === version ? 'reused' : undefined
        active = { name, version, size, skip, bytes: 0, parts: [] }
        return skip ? false : undefined
      },
      data(part) {
        check(job)
        if (!active || active.skip) return false
        active.bytes += part.length
        if (active.bytes > active.size) throw fail('RELATED_SOURCE_CHANGED', '檔案長度已變更。')
        active.parts.push(Buffer.from(part))
        return true
      },
      end() {
        if (!active || (!active.skip && active.bytes !== active.size))
          throw fail('RELATED_SOURCE_CHANGED', '原始檔案未完整讀取。')
        buffered += active.bytes
        changes.push(active)
        active = undefined
      },
      skip(name, reason) {
        if (name !== names[changes.length]) throw fail('RELATED_SOURCE_CHANGED', '無法核對略過的來源。')
        changes.push({ name, skip: 'unavailable' })
        coverage[reason === 'changed' ? 'changedDuringRead' : 'unreadable']++
        active = undefined
      },
    },
    signal,
  )
  check(job)
  if (!changes.length) throw fail('RELATED_SOURCE_CHANGED', '未能核對這批檔案。')
  return changes
}
async function search(source, q, job) {
  const signal = job.controller.signal
  await authorize()
  check(job)
  const port = source.binding
    ? await (await openGitProposal(workspace, source.binding)).contentSource(signal, q.revision)
    : source.initial
      ? await initialProposalContents(workspace, signal)
      : await workspaceSearchSource(workspace, { dev, ino }, trackedAndUnignoredFiles, signal)
  if (q.revision && port.revision !== q.revision) throw fail('STALE_PROPOSAL', '檢索所選的提交已變更。')
  const prefix = q.directory ? q.directory + '/' : ''
  const paths = [...port.files].filter((p) => p.startsWith(prefix))
  const key = JSON.stringify([port.source, port.origin, prefix])
  if (!cache || cache.key !== key)
    cache = {
      key,
      index: createCodeIndex({ maxFileBytes, maxChunkBytes: 2048, maxChunkLines: 40 }),
      known: new Map(),
    }
  const { index, known } = cache,
    selected = new Set(paths)
  const c = {
    considered: paths.length,
    indexed: 0,
    reused: 0,
    updated: 0,
    removed: 0,
    binary: 0,
    oversized: 0,
    unreadable: 0,
    changedDuringRead: 0,
    unsupported: [...(port.unsupported ?? [])].filter((p) => p.startsWith(prefix)).length,
    skippedNames: port.skippedNames ?? 0,
    unreadableDirectories: port.unreadableDirectories ?? 0,
  }
  for (const name of known.keys())
    if (!selected.has(name)) {
      index.remove(name)
      known.delete(name)
      c.removed++
    }
  const read = []
  for (const name of paths) {
    check(job)
    const meta = port.metadata?.(name)
    if (meta && meta.size > maxFileBytes) {
      index.remove(name)
      known.set(name, { version: meta.oid, status: 'oversized' })
      continue
    }
    if (meta && known.get(name)?.version === meta.oid) {
      c.reused++
      continue
    }
    read.push(name)
  }
  for (let i = 0; i < read.length; ) {
    const batch = await collect(port, read.slice(i, i + 32), known, job, c)
    i += batch.length
    for (const item of batch) {
      check(job)
      if (item.skip === 'unavailable') {
        index.remove(item.name)
        known.delete(item.name)
        continue
      }
      if (item.skip === 'reused') {
        c.reused++
        continue
      }
      if (item.skip === 'oversized') {
        index.remove(item.name)
        known.set(item.name, { version: item.version, status: 'oversized' })
        continue
      }
      const data = await index.upsert(
        { path: item.name, version: item.version, bytes: Buffer.concat(item.parts, item.size) },
        { signal },
      )
      known.set(item.name, {
        version: item.version,
        status: data.status === 'excluded' ? 'binary' : 'indexed',
      })
      c.updated++
    }
    await scheduler.yield()
  }
  for (const v of known.values()) c[v.status]++
  await authorize()
  check(job)
  const result = index.search({ text: q.text, limit: q.limit, signal, expectedSnapshot: index.snapshot })
  check(job)
  return {
    engine: 'lexical',
    workerThreadId: threadId,
    source: port.source,
    revision: port.revision ?? null,
    directory: q.directory ?? '',
    text: q.text,
    coverage: c,
    hits: result.hits.map((h) => ({
      path: h.path,
      version: h.version,
      startByte: h.startByte,
      endByte: h.endByte,
      startLine: h.startLine,
      endLine: h.endLine,
      text: h.text,
      symbol: h.symbol ?? null,
      score: h.score,
      terms: h.lexical?.terms ?? [],
    })),
  }
}
parentPort.on('message', (m) => {
  if (m.type === 'cancel') {
    scopes.get(m.id)?.controller.abort()
    return
  }
  if (m.type === 'close') {
    closing = true
    for (const v of scopes.values()) v.controller.abort()
    void tail.finally(() => parentPort.close())
    return
  }
  if (m.type !== 'query' || closing) return
  const job = { controller: new AbortController(), flag: m.flag }
  scopes.set(m.id, job)
  tail = tail
    .then(async () => {
      try {
        check(job)
        const result = await search(m.source, m.query, job)
        parentPort.postMessage({ id: m.id, result })
      } catch (e) {
        cache = undefined
        parentPort.postMessage({
          id: m.id,
          error: {
            code: e?.publicMessage ? e.code : 'RELATED_INDEX_FAILED',
            message: e?.publicMessage ?? '未能完成這次程式碼檢索。',
          },
        })
      } finally {
        scopes.delete(m.id)
      }
    })
    .catch(() => {})
})
