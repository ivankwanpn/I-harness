'use strict'

// Trusted main-process confirmation state for the explicitly UNCONFINED ordinary-workspace
// check pilot. Renderer IPC never reaches this module: only main notices/RPCs from the worker
// host can open a prompt, and only main consumes the one-shot decision.
// Hosts inject their own node:crypto createHash implementation (main CJS require or bundled worker ESM import). Keeping this module free of top-level builtin require lets the portable ESM worker bundle it without esbuild's dynamic-require shim. Direct CommonJS callers keep the native lazy fallback.
let injectedCreateHash
function setWorkspaceCheckHashFactory(factory) {
  if (typeof factory !== 'function') throw new TypeError('workspace check hash factory must be a function.')
  injectedCreateHash = factory
}
function hashFactory() {
  return injectedCreateHash ?? require('node:crypto').createHash
}

const REQUEST_KEYS = Object.freeze([
  'checkId',
  'title',
  'description',
  'argv',
  'cwd',
  'timeoutMs',
  'unconfined',
  'warning',
])
const REQUEST_KEY_SET = new Set(REQUEST_KEYS)
const MAX_REMEMBERED_REQUESTS = 4096
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isText = (value) => typeof value === 'string' && value.length > 0 && (typeof value.isWellFormed !== 'function' || value.isWellFormed())
const isBinding = (value) =>
  isRecord(value) && isText(value.owner) && isText(value.visit) && isText(value.sessionId) && isText(value.birth) && isText(value.requestId)

/** Validate the exact operator-authored request a human is asked to confirm. */
function normalizeWorkspaceCheckRequest(value) {
  if (!isRecord(value)) throw new TypeError('workspace check request must be an object.')
  for (const key of Object.keys(value)) {
    if (!REQUEST_KEY_SET.has(key)) throw new TypeError(`workspace check request contains unsupported field "${key}".`)
  }
  const { checkId, title, description, argv, cwd, timeoutMs, unconfined, warning } = value
  if (!isText(checkId) || !/^[a-z][a-z0-9._-]{0,63}$/.test(checkId))
    throw new TypeError('workspace check request has an invalid checkId.')
  if (!isText(title) || title.trim().length === 0) throw new TypeError('workspace check request has an invalid title.')
  if (description !== undefined && (typeof description !== 'string' || (typeof description.isWellFormed === 'function' && !description.isWellFormed())))
    throw new TypeError('workspace check request description must be a string.')
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((arg) => !isText(arg) || arg.includes('\0')))
    throw new TypeError('workspace check request argv must be a nonempty string array.')
  if (!isText(cwd)) throw new TypeError('workspace check request cwd is required.')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    throw new TypeError('workspace check request timeoutMs must be a positive integer.')
  if (unconfined !== true) throw new TypeError('workspace check request must declare unconfined:true.')
  if (!isText(warning) || !warning.startsWith('UNCONFINED:') || !/not sandboxed/i.test(warning))
    throw new TypeError('workspace check request is missing the UNCONFINED warning.')
  return Object.freeze({
    checkId,
    title,
    ...(description !== undefined ? { description } : {}),
    argv: Object.freeze([...argv]),
    cwd,
    timeoutMs,
    unconfined: true,
    warning,
  })
}

/** Stable SHA-256 of the normalized exact command/cwd/effective-timeout/warning fields. */
function workspaceCheckDigest(request) {
  return hashFactory()('sha256').update(JSON.stringify(normalizeWorkspaceCheckRequest(request))).digest('hex')
}

/** Format the native dialog payload; argv is shown verbatim as JSON so quoting is unambiguous. */
function workspaceCheckDialogText(request) {
  const check = normalizeWorkspaceCheckRequest(request)
  return Object.freeze({
    title: 'Confirm UNCONFINED workspace check',
    message: `Allow "${check.title}" (${check.checkId}) to run once?`,
    detail: [
      'This runs directly on the ordinary host workspace as your user. It is NOT sandboxed.',
      '',
      `Check ID: ${check.checkId}`,
      `Title: ${check.title}`,
      ...(check.description ? [`Description: ${check.description}`] : []),
      `Executable and arguments (JSON): ${JSON.stringify(check.argv)}`,
      `Working directory: ${check.cwd}`,
      `Timeout: ${check.timeoutMs} ms`,
      '',
      check.warning,
      '',
      'Allow once only. The decision is not remembered and is bound to this exact request.',
    ].join('\n'),
  })
}

/**
 * One-shot main-process confirmations. Each pending request is owner-bound, requestId-bound and
 * bound to the exact normalized details digest. Only an explicit true/"allow" decision while the
 * request is still active and isCurrent(binding) is true returns an approvable grant. Cancellation,
 * timeout, a replaced view/window, a mismatched binding or a replayed requestId never approves.
 */
function createWorkspaceCheckConfirmations({ confirm, lifetime, timeoutMs = 120_000 } = {}) {
  if (typeof confirm !== 'function') throw new TypeError('workspace check confirmations require a native confirm function.')
  if (lifetime !== undefined && (typeof lifetime?.aborted !== 'boolean' || typeof lifetime?.addEventListener !== 'function'))
    throw new TypeError('workspace check confirmation lifetime must be an AbortSignal.')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    throw new TypeError('workspace check confirmation timeoutMs must be a positive integer.')

  // Map insertion order is the FIFO. A cancelled request leaves the map
  // immediately, but its native dialog may still be open for this owner.
  const pending = new Map()
  const presenting = new Set()
  const used = new Set()
  const usedOrder = []

  function remember(requestId) {
    used.add(requestId)
    usedOrder.push(requestId)
    while (usedOrder.length > MAX_REMEMBERED_REQUESTS) used.delete(usedOrder.shift())
  }

  function isStillCurrent(entry) {
    try {
      return entry.isCurrent(Object.freeze({ ...entry.binding, checkDigest: entry.checkDigest })) === true
    } catch {
      return false
    }
  }

  function finish(entry, result) {
    if (entry.settled) return
    entry.settled = true
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    lifetime?.removeEventListener('abort', entry.onLifetime)
    if (pending.get(entry.binding.requestId) === entry) pending.delete(entry.binding.requestId)
    entry.controller.abort()
    entry.resolve(Object.freeze(result))
  }

  function firstPending(owner) {
    for (const entry of pending.values()) if (entry.binding.owner === owner) return entry
  }

  function canProceed(entry) {
    if (entry.settled || pending.get(entry.binding.requestId) !== entry) return false
    if (lifetime?.aborted) finish(entry, { approved: false, code: 'cancelled' })
    else if (Date.now() >= entry.expiresAt) finish(entry, { approved: false, code: 'timeout' })
    else if (!isStillCurrent(entry)) finish(entry, { approved: false, code: 'stale' })
    return !entry.settled
  }

  async function present(owner) {
    if (presenting.has(owner)) return
    presenting.add(owner)
    try {
      await Promise.resolve()
      for (;;) {
        const entry = firstPending(owner)
        if (!entry) return
        if (!canProceed(entry)) continue
        const { details, controller, binding, checkDigest } = entry
        let decision
        try {
          decision = await confirm(details, { signal: controller.signal })
        } catch {
          finish(entry, { approved: false, code: 'dialog-error' })
          continue
        }
        if (!canProceed(entry)) continue
        if (decision !== true && decision !== 'allow') finish(entry, { approved: false, code: 'denied' })
        else finish(entry, { approved: true, grant: Object.freeze({ ...binding, checkDigest }) })
      }
    } finally {
      presenting.delete(owner)
    }
  }

  function request(input) {
    if (!isRecord(input) || !isBinding(input) || typeof input.isCurrent !== 'function' || !isRecord(input.details))
      return Promise.resolve(Object.freeze({ approved: false, code: 'invalid-request' }))
    let details
    try {
      details = normalizeWorkspaceCheckRequest(input.details)
    } catch {
      return Promise.resolve(Object.freeze({ approved: false, code: 'invalid-request' }))
    }
    const { owner, visit, sessionId, birth, requestId } = input
    if (pending.has(requestId) || used.has(requestId))
      return Promise.resolve(Object.freeze({ approved: false, code: 'replayed' }))
    if (lifetime?.aborted) return Promise.resolve(Object.freeze({ approved: false, code: 'cancelled' }))
    const checkDigest = workspaceCheckDigest(details)
    const binding = Object.freeze({ owner, visit, sessionId, birth, requestId })
    const controller = new AbortController()
    const entry = {
      binding,
      checkDigest,
      details,
      controller,
      isCurrent: input.isCurrent,
      settled: false,
      resolve: undefined,
      timer: undefined,
      onLifetime: undefined,
    }
    if (!isStillCurrent(entry)) return Promise.resolve(Object.freeze({ approved: false, code: 'stale' }))
    return new Promise((resolve) => {
      entry.resolve = resolve
      pending.set(requestId, entry)
      remember(requestId)
      entry.onLifetime = () => finish(entry, { approved: false, code: 'cancelled' })
      lifetime?.addEventListener('abort', entry.onLifetime, { once: true })
      entry.expiresAt = Date.now() + timeoutMs
      entry.timer = setTimeout(() => finish(entry, { approved: false, code: 'timeout' }), timeoutMs)
      entry.timer.unref?.()
      void present(owner)
    })
  }

  function cancel(requestId, binding = {}, reason = 'cancelled') {
    const entry = pending.get(requestId)
    if (!entry) return false
    if (isRecord(binding)) {
      for (const key of ['owner', 'visit', 'sessionId', 'birth', 'checkDigest']) {
        const actual = key === 'checkDigest' ? entry.checkDigest : entry.binding[key]
        if (binding[key] !== undefined && binding[key] !== actual) return false
      }
    }
    finish(entry, { approved: false, code: reason })
    return true
  }

  function cancelOwner(owner, reason = 'owner-cancelled') {
    let cancelled = false
    for (const entry of [...pending.values()]) {
      if (entry.binding.owner !== owner) continue
      finish(entry, { approved: false, code: reason })
      cancelled = true
    }
    return cancelled
  }

  function cancelAll(reason = 'lifetime-cancelled') {
    let count = 0
    for (const requestId of [...pending.keys()]) if (cancel(requestId, {}, reason)) count++
    return count
  }

  function pendingFor(owner) {
    const entry = firstPending(owner)
    return entry
      ? Object.freeze({ ...entry.binding, checkDigest: entry.checkDigest, details: entry.details })
      : null
  }

  return Object.freeze({
    request,
    cancel,
    cancelOwner,
    cancelAll,
    pendingFor,
    pendingCount: () => pending.size,
  })
}

module.exports = {
  setWorkspaceCheckHashFactory,
  normalizeWorkspaceCheckRequest,
  workspaceCheckDigest,
  workspaceCheckDialogText,
  createWorkspaceCheckConfirmations,
}
