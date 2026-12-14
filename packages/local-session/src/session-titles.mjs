import { localSessionTitle, prepareTitleSuggestion, validSessionTitle } from '@ih-neo/session-title'
import { conversationTitle, openTextEventHistory } from '@ih-neo/commit-log-journal'
import { featureJournal } from './feature-journal.mjs'
import { withResource, localFailure } from './resource.mjs'
import { isDeepStrictEqual } from 'node:util'

const stale = () => localFailure('TITLE_CHANGED', '會話或標題已變更，請重新載入。')
const invalid = () => localFailure('INVALID_TITLE', '請使用一行簡短標題，最多 36 個字元。')
const original = (log) => {
  const raw = conversationTitle(log)
  return localSessionTitle(raw) ?? (log.header().branchTitle || null)
}

// One metadata journal per workspace, outside the immutable user turns. The
// first record digest distinguishes recreated sessions that reuse a public ID.
export function sessionTitles({ storage, root, scope, location, assertWorkspace, modelWork }) {
  const journal = featureJournal(storage, root, scope, { kind: 'ih-neo/titles', schema: 1, scope })
  const fold = (rows, decode) => {
    const latest = new Map()
    for (const row of rows) {
      const v = decode(row)
      if (
        !v ||
        typeof v.sessionId !== 'string' ||
        !/^([a-f0-9]{64})$/.test(v.birth) ||
        v.revision !== (latest.get(v.birth)?.revision ?? 0) + 1 ||
        validSessionTitle(v.title) !== v.title
      )
        throw stale()
      latest.set(v.birth, v)
    }
    return latest
  }
  const snapshot = () => journal.read(fold)
  const label = (titles, birth, fallback) => {
    const saved = titles.get(birth)
    return saved?.title ?? localSessionTitle(fallback) ?? (fallback ? '新對話' : undefined)
  }
  const describe = (log, titles) => {
    const birth = log.records()[0].digest
    const last = titles.get(birth)
    return {
      sessionId: log.sessionId,
      birth,
      revision: last?.revision ?? 0,
      title: last?.title ?? original(log),
    }
  }
  async function read(id) {
    await assertWorkspace()
    return withResource(await location(id).read(), async (log) => {
      const current = describe(log, await snapshot())
      const first = openTextEventHistory(log).inputs.find((f) => f.status === 'completed' && f.text?.trim())
      // The editor shows the exact initial excerpt before any optional paid work.
      const excerpt = first?.text?.slice(0, 360).replace(/[\uD800-\uDBFF]$/u, '') ?? ''
      return { current, excerpt }
    })
  }
  async function rename(id, expected, title) {
    const value = validSessionTitle(title)
    if (!value) throw invalid()
    await assertWorkspace()
    return withResource(await location(id).read(), async (log) => {
      let updated
      await journal.change(
        (rows, decode) => {
          const current = describe(log, fold(rows, decode))
          if (!isDeepStrictEqual(expected, current)) throw stale()
          updated = { ...current, title: value, revision: current.revision + 1 }
          return updated
        },
        async () => {
          await assertWorkspace()
          await withResource(await location(id).read(), (r) => {
            if (r.records()[0].digest !== log.records()[0].digest) throw stale()
          })
        },
      )
      return updated
    })
  }
  async function suggest(id, { expected, excerpt, selection, operationId }, jobs, signal, limits) {
    const check = async () => {
      const fresh = await read(id)
      if (
        !isDeepStrictEqual(fresh.current, expected) ||
        typeof excerpt !== 'string' ||
        !excerpt.trim() ||
        !fresh.excerpt.includes(excerpt)
      )
        throw stale()
      return fresh.current
    }
    await check()
    let task
    try {
      task = prepareTitleSuggestion(
        expected,
        [{ role: 'user', type: 'text', selected: true, confirmed: true, text: excerpt }],
        signal,
      )
    } catch {
      throw localFailure('INVALID_TITLE_EXCERPT', '請從顯示的使用者訊息選取較短的文字。')
    }
    const result = await modelWork.suggestTitle(
      id,
      { birth: expected.birth, selection, operationId, request: task.request, check },
      jobs,
      signal,
      limits,
    )
    const current = await check()
    try {
      return { title: task.parse(result.answer, current), jobId: result.jobId }
    } catch {
      throw localFailure('INVALID_TITLE_REPLY', '模型沒有傳回合適的標題。你仍然可以自行編輯。')
    }
  }
  return { snapshot, label, read, rename, suggest }
}
