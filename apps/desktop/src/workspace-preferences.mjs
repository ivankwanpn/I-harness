import { isApprovalPolicy } from '@ih-neo/core'

export const preferenceKey = (scope, kind, session) =>
  JSON.stringify(['neo-workspace', scope, kind, ...(session === undefined ? [] : [session])])

/** Read a saved approval choice. Older builds stored only the bare policy string. */
export function savedApproval(raw) {
  if (raw === null || raw === undefined) return undefined
  if (isApprovalPolicy(raw)) return { policy: raw, at: 0 }
  try {
    const value = JSON.parse(raw)
    if (typeof value === 'string') return isApprovalPolicy(value) ? { policy: value, at: 0 } : undefined
    if (value && isApprovalPolicy(value.policy) && Number.isFinite(value.at))
      return { policy: value.policy, at: value.at }
  } catch {
    /* A malformed preference cannot name a mode. */
  }
  return undefined
}

/** The session log's last recorded approval choice and when it was committed. */
export function loggedApproval(remembered) {
  if (!remembered || !isApprovalPolicy(remembered.policy)) return undefined
  const at = Date.parse(remembered.at)
  return { policy: remembered.policy, at: Number.isFinite(at) ? at : 0 }
}

/**
 * Pick the remembered approval mode. An explicit choice saved in this window
 * wins when it is at least as new as the conversation's own last choice;
 * otherwise the mode the conversation last recorded is restored. Both fall
 * back to the default for this kind of conversation.
 */
export function rememberedPolicy(local, logged, workspaceEdits = false) {
  const fallback = workspaceEdits ? 'ask-changes' : 'scoped'
  if (local && logged) return local.at >= logged.at ? local.policy : logged.policy
  return local?.policy ?? logged?.policy ?? fallback
}

// Opened explicitly in profile settings. Never submit or change ownership of an unbound draft.
export function unboundDrafts(storage) {
  const rows = []
  for (let i = 0; i < storage.length; i++) {
    try {
      const key = storage.key(i)
      if (!key?.startsWith('["neo-draft",')) continue
      const parts = JSON.parse(key)
      if (parts.length !== 3 || parts.some((s) => typeof s !== 'string')) continue
      const [, workspace, session] = parts
      if (storage.getItem(JSON.stringify(['neo-legacy-preferences', workspace, session])) !== null) continue
      const value = JSON.parse(storage.getItem(key))
      if (typeof value?.text === 'string' && value.text.trim())
        rows.push({ key, workspace, session, text: value.text })
    } catch {
      /* An unrelated or malformed local preference cannot supply a text draft. */
    }
  }
  return rows
}

/** The legacy cache named only a path. Import only sessions whose original journal the host verified. */
export function bindPreferences(storage, info, catalog) {
  const { sessionScope: scope, workspace } = info
  const read = (key) => {
    try {
      return JSON.parse(storage.getItem(key))
    } catch {
      return null
    }
  }
  const put = (key, value) => {
    if (value != null && storage.getItem(key) === null) storage.setItem(key, JSON.stringify(value))
  }
  try {
    const old = catalog.filter((s) => s.legacyLocation)
    if (!old.length) return
    const labels = read('neo-titles:' + workspace) || {}
    const selected = read('neo-selected:' + workspace)
    const names = Object.create(null)
    for (const { id } of old) {
      const claim = JSON.stringify(['neo-legacy-preferences', workspace, id])
      if (read(claim) && read(claim) !== scope) continue
      put(claim, scope)
      if (Object.hasOwn(labels, id) && typeof labels[id] === 'string') names[id] = labels[id]
      if (selected === id) put(preferenceKey(scope, 'selected'), id)
      put(preferenceKey(scope, 'draft', id), read(JSON.stringify(['neo-draft', workspace, id])))
      put(preferenceKey(scope, 'model', id), read(JSON.stringify(['neo-model', workspace, id])))
    }
    put(preferenceKey(scope, 'titles'), names)
  } catch {
    /* A full or disabled preference store still permits reading the actual conversation. */
  }
}
