import { sideParent } from './side-session.mjs'
import { asideThreadId } from '@ih-neo/core'

// Tab state contains locators only. Question text, previews and answers
// come from the selected session, never from sidebar localStorage.
export function sideTab(birth, id) {
  if (!/^[a-f0-9]{64}$/.test(birth ?? '') || typeof id !== 'string' || !id.length ||
      id.length > 200 || /[\x00-\x1f\x7f]/u.test(id)) return
  const thread = asideThreadId(id)
  const parent = sideParent(thread)
  if (parent && parent !== birth) return
  return 'aside:' + JSON.stringify([birth, thread])
}

export function sideAnchor(key) {
  if (typeof key !== 'string' || !key.startsWith('aside:') || key.length > 1024) return
  try {
    const [birth, id] = JSON.parse(key.slice(6))
    if (key === sideTab(birth, id)) return { birth, id }
  } catch {}
}

export function sideChats(view) {
  const byId = new Map()
  for (const item of view?.asides ?? []) {
    const key = sideTab(view.birth, item.asideId)
    if (!key) continue
    const group = byId.get(key) ?? { key, items: [], title: '' }
    group.items.push(item)
    byId.set(key, group)
  }
  for (const group of byId.values()) {
    group.items.sort((a, b) => a.admitted - b.admitted)
    const text = group.items[0].text.trim().replace(/\s+/g, ' ')
    group.title = text.length > 72 ? text.slice(0, 71).toWellFormed() + '…' : text
  }
  return [...byId.values()].sort((a, b) => b.items.at(-1).admitted - a.items.at(-1).admitted)
}

export function linkedChats(view, catalog, names, waiting) {
  if (!view?.birth) return []
  return catalog.filter(s => sideParent(s.id) === view.birth).map(s => ({
    key: sideTab(view.birth, s.id),
    title: s.title || names[s.id] || '側邊對話',
    state: waiting.includes(s.id) ? '等待核准' : s.sideState ?? '已儲存',
  }))
}
