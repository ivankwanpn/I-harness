import { preferenceKey } from './workspace-preferences.mjs'

// Only plain text that the composer already showed may be recovered. Attachments,
// file bytes, provider credentials and arbitrary payload fields are never stored.
const KIND = 'composer-recovery'
const VERSION = 1
const deliveries = new Set(['queue', 'aside', 'steer'])
const kinds = new Set(['submit', 'steer', 'aside'])
const modes = new Set(['workspace', 'proposal', 'read'])
const approvals = new Set(['scoped', 'ask-changes', 'ask-all', 'delegate', 'full-access'])
const identityFields = { submit: 'inputId', steer: 'steerId', aside: 'asideId' }

// A renderer visit may end while its workspace stays open. Keep rich drafts
// in this window only. Disk recovery below still excludes attachment data.
export function conversationDrafts() {
  const drafts = new Map()
  const sidebars = new Map()
  const key = (folder, id) => JSON.stringify([folder, id])
  // A newly opened conversation may not have a writer yet. An empty
  // generation matches only another verified open without a writer.
  const valid = (folder, id, birth) => folder && id && (birth === undefined || !!birth)
  function get(folder, id, birth) {
    if (!valid(folder, id, birth)) return
    const entry = drafts.get(key(folder, id))
    return entry && entry.birth === birth ? entry.state : undefined
  }
  function put(folder, id, birth, state) {
    if (!valid(folder, id, birth)) return
    const owner = key(folder, id)
    drafts.delete(owner)
    if (state.draft.text || state.draft.references?.length || state.attachments?.length || state.attempt || state.omitted)
      drafts.set(owner, { birth, state })
  }
  function sideTabs(folder, scope) {
    if (!folder || !scope) return
    const owner = key(folder, scope)
    if (!sidebars.has(owner)) sidebars.set(owner, { drafts: new Map(), choices: new Map() })
    return sidebars.get(owner)
  }
  return { get, put, sideTabs }
}

export function composerRecoveryKey(scope, id) {
  if (typeof scope !== 'string' || !scope || typeof id !== 'string' || !id) return null
  return preferenceKey(scope, KIND, id)
}

function cleanDraft(draft) {
  if (!draft || typeof draft !== 'object' || typeof draft.text !== 'string') return { text: '' }
  return deliveries.has(draft.delivery)
    ? { text: draft.text, delivery: draft.delivery }
    : { text: draft.text }
}

function cleanSelection(selection) {
  if (!selection || typeof selection !== 'object') return null
  const { profile, model, reasoningEffort } = selection
  if (!(typeof profile === 'string' || profile === null)) return null
  if (typeof model !== 'string' || !model) return null
  if (reasoningEffort !== undefined && typeof reasoningEffort !== 'string') return null
  return {
    profile,
    model,
    ...(reasoningEffort !== undefined && { reasoningEffort }),
  }
}

export function storedAttempt(attempt) {
  if (!attempt || typeof attempt !== 'object' || !kinds.has(attempt.kind)) return null
  const { kind, id, payload } = attempt
  if (!payload || typeof payload !== 'object' || typeof id !== 'string' || !id) return null
  if (typeof payload.text !== 'string' || !payload.text.trim()) return null
  // These attempts cannot be replayed faithfully without their in-memory files.
  if (payload.videoId || payload.imageData || payload.images?.length || payload.references !== undefined) return null
  const idField = identityFields[kind]
  if (payload[idField] !== id) return null
  const saved = { text: payload.text, [idField]: id }
  if (kind === 'submit') {
    if (!modes.has(payload.mode) || !approvals.has(payload.approval)) return null
    const selection = cleanSelection(payload.selection)
    if (payload.selection !== undefined && !selection) return null
    saved.mode = payload.mode
    saved.approval = payload.approval
    if (payload.interrupted !== undefined) {
      const { inputId, start } = payload.interrupted ?? {}
      if (!payload.attemptBirth || typeof inputId !== 'string' || !inputId || inputId.length > 200 ||
          !Number.isSafeInteger(start) || start < 1) return null
      saved.interrupted = { inputId, start }
    }
    if (payload.emptyGoalSeq !== undefined) {
      if (!payload.attemptBirth || payload.goalAtSend !== undefined ||
          !Number.isSafeInteger(payload.emptyGoalSeq) || payload.emptyGoalSeq < 1) return null
      saved.emptyGoalSeq = payload.emptyGoalSeq
    }
    if (payload.goalAtSend !== undefined) {
      const { sessionId, id, revision } = payload.goalAtSend ?? {}
      if (!payload.attemptBirth || typeof sessionId !== 'string' || !sessionId || sessionId.length > 200 ||
          typeof id !== 'string' || !id || id.length > 200 || !Number.isSafeInteger(revision) || revision < 1)
        return null
      saved.goalAtSend = { sessionId, id, revision }
    }
    if (selection) saved.selection = selection
  } else if (!Number.isSafeInteger(payload.ifStartedAt) || payload.ifStartedAt < 0) return null
  else saved.ifStartedAt = payload.ifStartedAt
  if (payload.attemptBirth !== undefined) {
    if (typeof payload.attemptBirth !== 'string' || !payload.attemptBirth) return null
    saved.attemptBirth = payload.attemptBirth
  }
  return { kind, id, payload: saved }
}

function read(storage, key) {
  try {
    return storage?.getItem(key) ?? null
  } catch {
    return null
  }
}

function remove(storage, key) {
  try {
    storage?.removeItem(key)
  } catch {
    /* Unavailable storage leaves the in-memory state intact. */
  }
}

function recoveryKeys(storage) {
  const keys = []
  try {
    const length = Number(storage?.length) || 0
    for (let i = 0; i < length; i++) {
      const key = storage.key(i)
      try {
        const parts = JSON.parse(key)
        if (
          Array.isArray(parts) &&
          parts.length === 4 &&
          parts[0] === 'neo-workspace' &&
          parts[2] === KIND
        )
          keys.push(key)
      } catch {
        /* An unrelated key is not part of composer recovery. */
      }
    }
  } catch {
    /* A storage without enumeration is still usable for the active key. */
  }
  return keys
}

/** Read the record for exactly this workspace scope and session, pruning other scopes. */
export function takeComposerRecovery(storage, scope, id) {
  const empty = { draft: { text: '' }, attempt: null }
  const key = composerRecoveryKey(scope, id)
  if (!key) return empty
  const raw = read(storage, key)
  for (const other of recoveryKeys(storage)) if (other !== key) remove(storage, other)
  if (raw === null) return empty
  try {
    const row = JSON.parse(raw)
    if (
      row?.version !== VERSION ||
      row.owner?.scope !== scope ||
      row.owner?.sessionId !== id
    ) {
      remove(storage, key)
      return empty
    }
    const draft = cleanDraft(row.draft)
    const attempt = storedAttempt(row.attempt)
    if (attempt && draft.text !== attempt.payload.text)
      return { draft: { ...(draft.delivery && { delivery: draft.delivery }), text: attempt.payload.text }, attempt }
    return { draft, attempt, ...(row.omitted === true && !attempt && { omitted: true }) }
  } catch {
    remove(storage, key)
    return empty
  }
}

/** Store the current draft and any replay-safe pending attempt for one owner only. */
export function writeComposerRecovery(storage, scope, id, state) {
  const key = composerRecoveryKey(scope, id)
  if (!key) return false
  const attempt = storedAttempt(state?.attempt)
  // A notice can survive an ordinary reload. It contains no path, name,
  // type, byte count, quoted text or handle to the discarded data.
  const omitted = state?.omitted === true && !attempt
  let draft = cleanDraft(state?.draft)
  if (attempt) draft = { ...(draft.delivery && { delivery: draft.delivery }), text: attempt.payload.text }
  if (!draft.text && !attempt && !omitted) {
    remove(storage, key)
    return true
  }
  try {
    storage.setItem(
      key,
      JSON.stringify({
        version: VERSION,
        owner: { scope, sessionId: id },
        draft,
        ...(omitted && { omitted: true }),
        ...(attempt && { attempt }),
      }),
    )
    return true
  } catch {
    /* Quota or disabled storage keeps the current value in memory only. */
    return false
  }
}

export function clearComposerRecovery(storage, scope, id) {
  const key = composerRecoveryKey(scope, id)
  if (key) remove(storage, key)
}

/** Opening a different workspace or conversation releases every recoverable record. */
export function clearComposerRecoveries(storage) {
  for (const key of recoveryKeys(storage)) remove(storage, key)
}
