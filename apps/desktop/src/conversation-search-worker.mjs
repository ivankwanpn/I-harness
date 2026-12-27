import { randomUUID } from 'node:crypto'
import { parentPort, workerData } from 'node:worker_threads'
import { scheduler } from 'node:timers/promises'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { isTeammateTranscript, localWorkspace, withResource } from '@ih-neo/local-session'
import { conversationPattern } from './conversation-match.mjs'

// This thread only opens journals for reading. It retains public text while the search dialog is open.
const cache = new Map(),
  cacheBudget = 24 * 1024 * 1024
let bytes = 0,
  current,
  closing = false
const tasks = new Set()
const stale = () => Object.assign(Error('這次搜尋已更新。'), { code: 'STALE_SEARCH' })
function remember(key, entry) {
  const old = cache.get(key)
  if (old) {
    cache.delete(key)
    bytes -= old.bytes
  }
  if (entry.bytes > cacheBudget) return
  cache.set(key, entry)
  bytes += entry.bytes
  while (bytes > cacheBudget) {
    const first = cache.keys().next().value
    bytes -= cache.get(first).bytes
    cache.delete(first)
  }
}
async function document(ws, item, search, labels) {
  const signal = search.controller.signal
  const key = JSON.stringify([ws.sessionScope, item.id])
  const cached = cache.get(key)
  if (
    cached?.version === item.version &&
    cached.titleRevision === (labels.get(cached.birth)?.revision ?? 0) &&
    (await ws.sourceVersion(item.id)) === item.version
  ) {
    search.reused++
    cache.delete(key)
    cache.set(key, cached)
    return cached
  }
  search.reads++
  if (search.reads === 1 || performance.now() - search.lastProgress >= 100) {
    search.lastProgress = performance.now()
    parentPort.postMessage({ progress: { id: search.id, reads: search.reads, reused: search.reused } })
  }
  const reader = await ws.location(item.id).read(true)
  if (!reader) return
  return withResource(reader, async (log) => {
    signal.throwIfAborted()
    if (isTeammateTranscript(item.id, log)) return
    const history = openTextEventHistory(log)
    const birth = log.records()[0].digest
    const title = (await ws.titles.forLog(labels, log)) ?? item.id
    const entries = [{ role: 'session', text: item.id, revision: 0, anchor: history.birth }]
    if (labels.has(birth) || (title !== item.id && history.inputs[0]?.origin?.kind === 'goal'))
      entries.push({ role: 'session', text: title, revision: 0, anchor: history.birth })
    let size = 256 + Buffer.byteLength(title) + Buffer.byteLength(item.id)
    for (const row of history.passages()) {
      entries.push(row)
      size += 192 + Buffer.byteLength(row.text)
      if (entries.length % 256 === 0) {
        await scheduler.yield()
        signal.throwIfAborted()
      }
    }
    const data = {
      version: item.version,
      title,
      entries,
      bytes: size,
      birth,
      titleRevision: labels.get(birth)?.revision ?? 0,
    }
    if ((await ws.sourceVersion(item.id)) === item.version) remember(key, data)
    return data
  })
}
function snippet(text, found, local) {
  let start = Math.max(0, found.index - 44),
    end = Math.min(text.length, found.index + found[0].length + 75)
  if (start && /[\uDC00-\uDFFF]/u.test(text[start])) start--
  if (end < text.length && /[\uDC00-\uDFFF]/u.test(text[end])) end++
  let before = text.slice(start, found.index)
  let after = text.slice(found.index + found[0].length, end)
  // A single message can supply many results. Keep the adjacent clause
  // around each hit without changing its original UTF-16 range.
  if (local) {
    const cut = /[\r\n，。？！；]|[,;!?] /u
    before = before.split(cut).at(-1).replace(/^\s*#{1,6}\s+/u, '').trimStart()
    const stop = after.search(cut)
    if (stop >= 0) after = after.slice(0, stop + 1).trimEnd()
    if (/(?:^|\s)\*\*$/u.test(before) && after.includes('**')) {
      before = before.slice(0, -2)
      after = after.replace('**', '')
    }
  }
  return {
    offset: found.index,
    length: found[0].length,
    before: (start && before.length === found.index - start ? '…' : '') + before,
    match: found[0].replace(/\s+/gu, ' '),
    after: after + (end < text.length && after.length === end - found.index - found[0].length ? '…' : ''),
  }
}

// Only a complete opening ATX heading from this public passage can label a
// later match. Keep the scan bounded even for a single very long line.
let graphemes
function passageHeading(text) {
  const first = /^\uFEFF?(?:[ \t]*(?:\r\n?|\n))* {0,3}#{1,6}[ \t]+([^\r\n]+)(?:\r\n?|\n)/u.exec(text.slice(0, 256))
  if (!first || /[`<>\\]|!\[/u.test(first[1])) return null
  // Keep simple link labels. Skip ambiguous markup instead of displaying
  // destinations, image descriptions, embedded HTML or code.
  let heading = first[1].trim().replace(/[ \t]+#+$/u, '')
    .replace(/\[([^\[\]]+)\]\([^()\s]+\)/gu, '$1')
    .replace(/^(\*\*|__)(.+)\1$/u, '$2')
    .replace(/[ \t]+/gu, ' ').trim()
  if (!heading.isWellFormed() || !/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(heading) ||
      /[\[\]\x00-\x1f\x7f]|:\/\/|\b(?:mailto:|www\.)/iu.test(heading)) return null
  if (heading.length > 56) {
    graphemes ??= new Intl.Segmenter('und')
    const end = graphemes.segment(heading).containing(55).index
    if (!end) return null
    heading = heading.slice(0, end).trimEnd() + '…'
  }
  return { heading, after: first[0].length }
}

async function* matches(search, folders, query, target) {
  const signal = search.controller.signal,
    jobs = []
  const pattern = conversationPattern(query)
  function issue(folder, code) {
    const key = JSON.stringify([folder.id, code])
    const row = search.issues.get(key) ?? { folderId: folder.id, workspace: folder.path, count: 0, code }
    row.count++
    search.issues.set(key, row)
  }
  for (const folder of folders) {
    signal.throwIfAborted()
    try {
      const ws = await localWorkspace(folder.path, workerData)
      if (ws.sessionScope !== folder.id || ws.directoryId !== folder.directoryId) {
        issue(folder, 'WORKSPACE_CHANGED')
        continue
      }
      const items = await ws.candidates(signal, (err) => issue(folder, err.code || 'HISTORY_UNAVAILABLE'),
        target && (id => id === target.sessionId))
      const labels = await ws.titles.snapshot()
      for (const item of items) jobs.push({ folder, ws, item, labels })
    } catch (error) {
      signal.throwIfAborted()
      issue(folder, error.code || 'WORKSPACE_UNAVAILABLE')
    }
  }
  jobs.sort(
    (a, b) =>
      b.item.updatedAt - a.item.updatedAt ||
      a.folder.id.localeCompare(b.folder.id) ||
      a.item.id.localeCompare(b.item.id),
  )
  let lastYield = performance.now()
  for (const { folder, ws, item, labels } of jobs) {
    signal.throwIfAborted()
    try {
      const candidate = await document(ws, item, search, labels)
      if (!candidate) continue
      if (target && candidate.birth !== target.birth) {
        issue(folder, 'STALE_HISTORY_CURSOR')
        continue
      }
      let named = false
      for (const entry of candidate.entries) {
        if (entry.role === 'session' && (target || named)) continue
        if (performance.now() - lastYield >= 12) {
          await scheduler.yield()
          lastYield = performance.now()
        }
        signal.throwIfAborted()
        let title
        for (const found of entry.text.matchAll(pattern)) {
          signal.throwIfAborted()
          if (entry.role === 'session') named = true
          if (target && title === undefined) title = passageHeading(entry.text)
          yield {
            folderId: folder.id,
            workspace: ws.workspace,
            directoryId: ws.directoryId,
            sessionId: item.id,
            birth: candidate.birth,
            title: candidate.title,
            revision: entry.revision,
            anchor: entry.anchor,
            role: entry.role,
            ...snippet(entry.text, found, target),
            ...(title && found.index >= title.after && { heading: title.heading }),
          }
          // A workspace result represents one passage. Within the selected
          // conversation, each occurrence is individually navigable.
          if (!target) break
        }
      }
    } catch (error) {
      signal.throwIfAborted()
      issue(folder, error.code || 'HISTORY_UNAVAILABLE')
    }
  }
}
async function cancel(search) {
  if (!search) return
  search.controller.abort(stale())
  await search.iterator.return()
}
async function page(search, cursor) {
  const hits = []
  while (hits.length < search.limit) {
    const row = search.lookahead ?? (await search.iterator.next())
    search.lookahead = undefined
    if (row.done) break
    hits.push(row.value)
  }
  search.lookahead = await search.iterator.next()
  search.controller.signal.throwIfAborted()
  const next = search.lookahead.done ? null : randomUUID()
  const result = {
    id: search.id,
    hits,
    next,
    issues: [...search.issues.values()],
    scanned: search.reads,
    reused: search.reused,
  }
  search.last = { cursor, result }
  search.next = next
  return result
}
function readPage(search, cursor) {
  if (search.last && search.last.cursor === cursor) return search.last.result
  if (cursor !== search.next || cursor === null) throw stale()
  if (!search.reading)
    search.reading = page(search, cursor).finally(() => {
      search.reading = undefined
    })
  return search.reading
}
async function command(kind, p) {
  if (kind === 'catalog') {
    return withResource(await localWorkspace(p.folder.path, workerData), async (ws) => {
      if (ws.sessionScope !== p.folder.id || ws.directoryId !== p.folder.directoryId)
        throw Object.assign(Error('Workspace changed'), { code: 'WORKSPACE_CHANGED' })
      if (!p.withIssues) return ws.list()
      let unavailable = 0
      const sessions = await ws.list(() => unavailable++, p.withBirth === true)
      return { sessions, unavailable }
    })
  }
  if (kind === 'start') {
    const prior = current
    const search = {
      id: p.id,
      controller: new AbortController(),
      limit: p.limit,
      issues: new Map(),
      reads: 0,
      reused: 0,
      lastProgress: 0,
    }
    search.iterator = matches(search, p.folders, p.query, p.target)
    current = search
    await cancel(prior)
    search.controller.signal.throwIfAborted()
    return readPage(search, undefined)
  }
  if (kind === 'more' && current?.id === p.id) return readPage(current, p.cursor)
  if (kind === 'verify' && current?.id === p.id) {
    const search = current,
      ws = await localWorkspace(p.folder.path, workerData)
    if (ws.sessionScope !== p.folder.id || ws.directoryId !== p.folder.directoryId)
      throw Object.assign(Error('Workspace changed'), { code: 'WORKSPACE_CHANGED' })
    const reader = await ws.location(p.sessionId).read(true)
    if (!reader) throw Object.assign(Error('Missing conversation'), { code: 'STALE_HISTORY_CURSOR' })
    await withResource(reader, (log) => {
      openTextEventHistory(log).window(p.anchor, 'around', 1)
    })
    search.controller.signal.throwIfAborted()
    return
  }
  if (kind === 'cancel') {
    if (current?.id === p.id) {
      const previous = current
      current = undefined
      await cancel(previous)
    }
    return
  }
  throw stale()
}
parentPort.on('message', async ({ key, kind, params }) => {
  if (kind === 'shutdown') {
    closing = true
    await cancel(current)
    await Promise.allSettled([...tasks])
    cache.clear()
    parentPort.close()
    return
  }
  if (closing) return
  const work = command(kind, params)
  tasks.add(work)
  try {
    parentPort.postMessage({ key, value: await work })
  } catch (error) {
    parentPort.postMessage({ key, error: error.code || 'SEARCH_FAILED' })
  } finally {
    tasks.delete(work)
  }
})
