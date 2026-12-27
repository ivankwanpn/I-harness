const { randomUUID } = require('node:crypto')

const denied = (code, message) => ({ ok: false, error: { code, message } })
const replaced = () => denied('VIEW_REPLACED', '已切換會話。')
const unavailable = () => denied('WORKSPACE_UNAVAILABLE', '無法載入工作區，請重新開啟或選擇其他資料夾。')
const cleanup = new Set([
  'settings/unbind',
  'projects/discard',
  'terminal/detach',
  'files/unwatch',
  'browser/detach',
  'browser/hide',
  'closeFilePicker',
  'search/close',
  'delivery/close',
])

// One native window and one renderer. Only its active visit can issue operations.
// A proposed destination may only load its bootstrap and catalog until the renderer
// accepts it. Callbacks captured before a switch cannot act on the new workspace.
function workspaceRouter() {
  const contexts = new Map()
  let active, pending
  const inactive = new Map()
  function forget(target) {
    if (target === active || !contexts.delete(target.key)) return
    inactive.delete(target.visit)
    return target.shutdown()
  }
  async function cancel(proposal = pending) {
    if (!proposal || proposal !== pending) return
    clearTimeout(proposal.timeout)
    pending = undefined
    if (!proposal.target.visit) await forget(proposal.target)
  }
  function initial(ctx) {
    contexts.set(ctx.key, ctx)
    active = ctx
    ctx.visit = randomUUID()
  }
  function propose(origin, target, intent = {}) {
    if (origin !== active || pending) {
      if (!target.visit && target !== pending?.target) void forget(target)
      return { opened: false }
    }
    if (target === origin) {
      if (intent.expectedBirth) target.reveal(intent.sessionId, intent.anchor, true, intent.expectedBirth)
      else if (intent.sessionId) target.reveal(intent.sessionId, intent.anchor)
      return { opened: true }
    }
    const ticket = randomUUID()
    const proposal = { ticket, target, origin, intent }
    pending = proposal
    proposal.timeout = setTimeout(() => void cancel(proposal), 60000)
    return { opened: true, workspaceTicket: ticket }
  }
  async function handle(event, kind, params, visit) {
    if (!active) return replaced()
    if (pending && visit === pending.ticket) {
      const proposal = pending
      const { origin, target, intent } = proposal
      if (proposal.checking) return replaced()
      if (kind === 'bootstrap' || kind === 'list') {
        const result = await target.handle(event, kind, params)
        if (pending !== proposal) return replaced()
        if (result?.ok) {
          if (kind === 'bootstrap') proposal.info = result.value
          if (kind === 'list' && Array.isArray(result.value?.sessions)) {
            proposal.sessions = result.value.sessions
            proposal.incomplete = !!result.value.unavailable
          }
        }
        return result
      }
      if (kind !== 'window/workspace-ready') return replaced()
      proposal.checking = true
      // A history visit names a particular log, or an explicitly unwritten
      // chat. Check it while the original workspace is still mounted.
      if (params?.ok && proposal.info && proposal.sessions && intent.expectedBirth !== undefined) {
        const row = proposal.sessions.find(s => s.id === intent.sessionId)
        if (intent.expectedBirth === null ? !!row : row?.birth !== intent.expectedBirth) {
          await cancel(proposal)
          return (row ? !row.birth : proposal.incomplete) ? unavailable() :
            denied('VISIT_UNAVAILABLE', '無法讀取這一頁，請重新選擇對話。')
        }
      }
      if (
        !params?.ok ||
        !proposal.info ||
        !proposal.sessions ||
        !target.online() ||
        (intent.sessionId &&
          !proposal.sessions.some((s) => s.id === intent.sessionId) &&
          !(
            intent.draft === true &&
            !proposal.incomplete &&
            !intent.anchor &&
            !intent.create &&
            (intent.sessionId === 'main' ||
              intent.sessionId === proposal.info.initialSession ||
              target.hasDraftOrigin?.(intent.sessionId) === true)
          ))
      ) {
        await cancel(proposal)
        return unavailable()
      }
      try {
        await target.check()
        await intent.verify?.()
      } catch {
        await cancel(proposal)
        return unavailable()
      }
      if (pending !== proposal || active !== origin) return replaced()
      if (!target.online()) {
        await cancel(proposal)
        return unavailable()
      }
      clearTimeout(proposal.timeout)
      pending = undefined
      origin.leave()
      inactive.set(origin.visit, origin)
      inactive.delete(target.visit)
      active = target
      const firstVisit = !target.visit
      target.visit = visit
      target.enter?.(intent.create === true)
      const destination = {
        visit,
        home: false,
        firstVisit,
        sessionId: intent.sessionId,
        create: intent.create,
      }
      if (intent.expectedBirth)
        destination.reveal = target.reveal(intent.sessionId, intent.anchor, false, intent.expectedBirth)
      else if (intent.anchor || intent.expectedBirth === null)
        destination.reveal = target.reveal(intent.sessionId, intent.anchor, false)
      return { ok: true, value: destination }
    }
    if (visit !== undefined && visit !== active.visit) {
      const old = inactive.get(visit)
      if (old && cleanup.has(kind)) return old.handle(event, kind, params)
      return replaced()
    }
    if (kind === 'window/location') return { ok: true, value: { visit: active.visit, home: active.home } }
    if (pending && ['navigation/choose', 'navigation/open', 'navigation/worktree', 'search/open'].includes(kind))
      return { ok: true, value: { opened: false } }
    // A terminal can finish starting after its requesting visit has gone.
    // Retire just the newly launched instance. A repeated start of an existing
    // tab must never close that tab, and old clients cannot close arbitrary tabs.
    if (kind === 'terminal/start') {
      const origin = active,
        owner = origin.visit
      const result = await origin.handle(event, kind, { ...params, handoff: true })
      if (!result.ok) return result
      if (origin !== active || owner !== origin.visit) {
        if (result.value?.created)
          await origin.handle(event, 'terminal/close', { sessionId: params.sessionId, id: params.id })
        return replaced()
      }
      return { ok: true, value: { id: result.value.id } }
    }
    return active.handle(event, kind, params)
  }
  return {
    initial,
    propose,
    handle,
    cancel,
    add: (ctx) => contexts.set(ctx.key, ctx),
    get: (key) => contexts.get(key),
    list: () => contexts.values(),
    get active() {
      return active
    },
    isActive: (ctx) => !!ctx && active === ctx,
    async close() {
      if (pending) clearTimeout(pending.timeout)
      pending = undefined
      active = undefined
      inactive.clear()
      const all = [...contexts.values()]
      contexts.clear()
      await Promise.allSettled(all.map((ctx) => ctx.shutdown()))
    },
  }
}

module.exports = { workspaceRouter }
