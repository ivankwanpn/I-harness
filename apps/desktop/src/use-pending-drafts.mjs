import { useEffect, useMemo, useReducer, useState } from 'react'
import { readImageDraft, watchImageDrafts } from './image-drafts.mjs'
import { preferenceKey } from './workspace-preferences.mjs'

// The composer re-renders the sidebar while typing. Subscribe only to missing
// IDs from expanded, fully readable folders and retain no draft contents.
export function usePendingDrafts(sources, { drafts, initialSessions }, current) {
  const [revision, refresh] = useReducer((n) => n + 1, 0)
  const scopes = JSON.stringify(sources.map(({ folder }) => [folder.id, initialSessions?.get(folder.id)]))
  const ids = useMemo(() => {
    if (!drafts) return new Map()
    return new Map(JSON.parse(scopes).map(([scope, initial]) => [scope, drafts.draftIds(scope, initial)]))
  }, [drafts, scopes, current, revision])
  const candidates = []
  for (const { folder, sessions } of sources) {
    for (const id of ids.get(folder.id) ?? []) {
      // Archived journals still own their IDs, including during a list refresh.
      if (sessions.some((s) => s.id === id) || folder.archived?.some((s) => s.id === id)) continue
      const key = preferenceKey(folder.id, 'draft', id)
      const media =
        folder.path && folder.directoryId
          ? JSON.stringify(['neo-images', folder.path, folder.directoryId, id])
          : null
      candidates.push({ folder, id, key, media })
    }
  }
  const keys = JSON.stringify(candidates.map(({ key, media }) => [key, media]))
  const pending = useMemo(() => {
    const text = new Set(),
      images = new Set()
    for (const [key, media] of JSON.parse(keys)) {
      const status = drafts.draftStatus(key)
      if (status === 'text') text.add(key)
      else if (status === 'empty' && media) images.add(media)
    }
    return { text, images }
  }, [drafts, keys, revision])

  useEffect(() => {
    if (!drafts || !ids.size) return
    const watched = new Set()
    for (const scope of ids.keys()) {
      watched.add(preferenceKey(scope, 'draft-ids'))
      watched.add(preferenceKey(scope, 'selected'))
    }
    const off = JSON.parse(keys).map(([key]) => {
      watched.add(key)
      return drafts.watch(key, refresh)
    })
    const changed = (event) => {
      if (event.key === null || watched.has(event.key)) refresh()
    }
    window.addEventListener('storage', changed)
    return () => {
      window.removeEventListener('storage', changed)
      off.forEach((stop) => stop())
    }
  }, [drafts, ids, keys])

  const images = useImagePresence(pending.images)
  return candidates.filter(({ key, media }) => pending.text.has(key) || images?.has(media))
}

function useImagePresence(keys) {
  const [result, setResult] = useState()
  useEffect(() => {
    if (!keys.size) return
    const tickets = new Map(),
      found = new Set()
    function check(media) {
      if (!keys.has(media)) return
      const ticket = Symbol()
      tickets.set(media, ticket)
      if (found.delete(media)) setResult({ keys, images: new Set(found) })
      void readImageDraft(media)
        .then((items) => {
          if (tickets.get(media) !== ticket || !Array.isArray(items) || !items.length) return
          found.add(media)
          setResult({ keys, images: new Set(found) })
        })
        .catch(() => {})
    }
    const stop = watchImageDrafts(check)
    keys.forEach(check)
    return () => {
      tickets.clear()
      stop()
    }
  }, [keys])
  return result?.keys === keys ? result.images : undefined
}
