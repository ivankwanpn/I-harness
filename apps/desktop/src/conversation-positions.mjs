import { ui } from './ui-language.mjs'

// Keep offsets and committed anchors, never a copy of the result excerpt.
export function positionOf({ folderId, sessionId, anchor, offset, length }) {
  return { folderId, sessionId, anchor, offset, length }
}

export const positionKey = hit => JSON.stringify([hit.folderId, hit.sessionId, hit.anchor, hit.offset, hit.length])
export const sessionMatchLimit = 100

// The results view closes its own worker when opening a passage. Only ask
// for another page when the reader actually reaches the last loaded hit.
// Revalidate that boundary once, then advance the new cursor in order.
export function historyMatches(bridge, saved) {
  const { sessionScope, directoryId, sessionId, birth, query } = saved
  const search = { dialog: crypto.randomUUID(), id: crypto.randomUUID() }
  let cursor, closed = false
  const stale = () => Error(ui('搜尋結果的來源已變更，請重新搜尋。'))
  async function load(next) {
    const page = next
      ? await bridge.request('search/more', { ...search, cursor: next })
      : await bridge.request('search/start', {
          ...search, scope: 'session', sessionId, birth, query: query.trim(), limit: sessionMatchLimit,
        })
    if (closed || page.issues?.length || page.hits.some(hit =>
        hit.folderId !== sessionScope || hit.directoryId !== directoryId ||
        hit.sessionId !== sessionId || hit.birth !== birth)) throw stale()
    return page
  }
  return {
    async more(last) {
      let page = await load(cursor)
      let offset = 0
      if (!cursor) {
        // New results can have arrived at the front of the list. Counting
        // past a fixed number of matches could repeat or skip a passage.
        const boundary = positionKey(last)
        for (;;) {
          const at = page.hits.findIndex(hit => positionKey(hit) === boundary)
          if (at >= 0) {
            offset = at + 1
            break
          }
          if (!page.next) throw stale()
          page = await load(page.next)
        }
        if (offset === page.hits.length && page.next) {
          page = await load(page.next)
          offset = 0
        }
      }
      const positions = page.hits.slice(offset).map(positionOf)
      if (!positions.length) throw stale()
      cursor = page.next
      return { positions, more: Boolean(cursor) }
    },
    close() {
      if (closed) return
      closed = true
      void bridge.request('search/close', { dialog: search.dialog }).catch(() => {})
    },
  }
}
