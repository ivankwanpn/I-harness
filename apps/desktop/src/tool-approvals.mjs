import { randomUUID } from 'node:crypto'
import { fingerprintToolCall } from '@ih-neo/approval-policy'
import { localFailure } from '@ih-neo/local-session'

/** One pending tool per serial turn. A reply resolves only after the core publishes the matching durable decision. */
export function toolApprovals(changed, grantChanged = () => {}) {
  const grants = new Map()
  function eligible(call, effect, source, id) {
    if (
      !source.birth ||
      source.reevaluated ||
      source.confirmEachCall ||
      !['read', 'write', 'execute'].includes(effect) ||
      (source.modelWork && !source.modelWork.fingerprint)
    )
      return null
    let args
    try {
      args = JSON.parse(call.argumentsJson)
    } catch {
      return null
    }
    const scopedEffect =
      effect === 'read' ||
      Boolean(source.modelWork?.fingerprint) ||
      Boolean(source.service?.instance) ||
      (call.name === 'apply_symbol_rename' &&
        !!source.proposalRef &&
        !!source.rename?.digest &&
        source.rename.digest === args?.digest &&
        source.rename.id === args?.id &&
        source.rename.revision === args?.revision) ||
      (['apply_patch', 'start_tests', 'start_typecheck', 'start_project_tests'].includes(call.name) &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(args?.revision))
    if (!scopedEffect) return null
    return fingerprintToolCall({
      workspaceId: source.workspaceId ?? source.workspace,
      toolId: call.name,
      operationId: call.name,
      effectId: effect,
      arguments: JSON.parse(JSON.stringify({ session: id, args, source })),
    })
  }
  const pending = new Map(),
    latest = new Map(),
    queues = new Map()
  const inactive = () => localFailure('APPROVAL_CLOSED', '這筆核準已結束。')
  // A nested host-brokered call has no durable top-level fact. Concurrent
  // nested calls are admitted one card at a time in FIFO order; only the
  // presented entry lives in `pending`, so lookups and decisions can never
  // address a waiting one. An aborted presented entry (timeout/cancel) hands
  // the card to the next live waiter instead of stranding the queue.
  function presentNext(id) {
    const queue = queues.get(id)
    while (queue?.length) {
      const next = queue.shift()
      if (!queue.length) queues.delete(id)
      // Its own abort listener rejects and removes it; never show an aborted
      // waiter as the active card.
      if (next.signal.aborted) continue
      pending.set(id, next)
      changed(id, next.item)
      return
    }
    changed(id, null)
  }
  function remove(entry) {
    const id = entry.item.sessionId
    entry.signal.removeEventListener('abort', entry.abort)
    if (pending.get(id) === entry) {
      pending.delete(id)
      presentNext(id)
      return
    }
    const queue = queues.get(id)
    const index = queue?.indexOf(entry) ?? -1
    if (index === -1) return
    queue.splice(index, 1)
    if (!queue.length) queues.delete(id)
  }
  return {
    ask(call, context, effect, source, audit, options = {}) {
      const { sessionId, inputId, start, request, signal } = context
      signal.throwIfAborted()
      // Nested host-brokered calls have no top-level durable tool/approval fact:
      // resolve their card directly from the human's choice, never remember a
      // grant, and never leave a decided entry blocking the next nested call.
      // The marker comes only from core's trusted ToolContext.
      const nested = options.nested === true
      // Only nested-vs-nested waits are queued. A top-level approval keeps its
      // existing single-pending exchange and still conflicts with anything else.
      if (pending.has(sessionId) && !(nested && pending.get(sessionId).nested))
        throw localFailure('APPROVAL_CONFLICT', '此會話已有待核準操作。')
      const choice = Promise.withResolvers(),
        receipt = Promise.withResolvers()
      void receipt.promise.catch(() => {})
      const scope = nested ? null : eligible(call, effect, source, sessionId),
        admission = scope && grants.get(scope)
      const item = {
        repeatable: !!scope,
        sessionId,
        inputId,
        start,
        request,
        callId: call.id,
        tool: call.name,
        argumentsJson: call.argumentsJson,
        effect,
        source,
        token: randomUUID(),
      }
      const entry = {
        item,
        scope,
        admission,
        nested,
        audit,
        choice,
        receipt,
        signal,
        abort() {
          remove(entry)
          choice.reject(signal.reason ?? inactive())
          receipt.reject(inactive())
        },
      }
      if (pending.has(sessionId)) {
        let queue = queues.get(sessionId)
        if (!queue) queues.set(sessionId, (queue = []))
        queue.push(entry)
      } else pending.set(sessionId, entry)
      signal.addEventListener('abort', entry.abort, { once: true })
      if (admission) {
        entry.decision = 'allow'
        entry.how = 'remembered'
        Promise.resolve()
          .then(async () => {
            await audit?.({
              kind: 'consuming-grant',
              scope,
              grant: admission.id,
              inputId,
              start,
              request,
              callId: call.id,
            })
            signal.throwIfAborted()
            if (grants.get(scope) !== admission) throw inactive()
            choice.resolve('allow')
          })
          .catch((e) => {
            remove(entry)
            choice.reject(e)
            receipt.reject(e)
          })
      } else if (pending.get(sessionId) === entry) changed(sessionId, item)
      return choice.promise
    },
    get: (id) => (pending.get(id)?.admission ? null : (pending.get(id)?.item ?? null)),
    sessions: () => [...pending].filter(([, v]) => !v.admission).map(([id]) => id),
    grants(id, birth) {
      return [...grants.values()]
        .filter((g) => g.session === id && g.birth === birth)
        .map(({ id, tool, remaining }) => ({ id, tool, remaining }))
    },
    clearForPolicy(id, birth) {
      let cleared = 0
      for (const [k, grant] of grants)
        if (grant.session === id && grant.birth === birth) {
          grants.delete(k)
          cleared++
        }
      if (cleared) grantChanged(id)
      return cleared
    },
    revoke(id, birth, key) {
      for (const [scope, g] of grants)
        if (g.session === id && g.birth === birth && g.id === key) {
          grants.delete(scope)
          grantChanged(id)
          return true
        }
      return false
    },
    decide(id, token, decision, repeat = 'once') {
      if (!['once', 'session'].includes(repeat) || (decision !== 'allow' && repeat !== 'once'))
        throw inactive()
      if (decision !== 'allow' && decision !== 'deny')
        throw localFailure('INVALID_APPROVAL', '請選擇允許或拒絕。')
      const entry = pending.get(id)
      if (!entry || entry.item.token !== token) {
        const last = latest.get(id)
        if (last?.token === token && last.decision === decision && (last.repeat ?? 'once') === repeat)
          return last
        throw inactive()
      }
      if (entry.admission || (repeat !== 'once' && !entry.scope)) throw inactive()
      if (entry.decision) {
        if (entry.decision !== decision || entry.repeat !== repeat) throw inactive()
        return entry.receipt.promise
      }
      entry.decision = decision
      entry.repeat = repeat
      if (repeat === 'once') {
        entry.choice.resolve(decision)
        if (entry.nested) {
          const answer = { token: entry.item.token, decision }
          latest.set(id, answer)
          remove(entry)
          entry.receipt.resolve(answer)
        }
      } else {
        entry.grantId = randomUUID()
        Promise.resolve()
          .then(async () => {
            await entry.audit?.({
              kind: 'creating-grant',
              scope: entry.scope,
              grant: entry.grantId,
              repeat,
              inputId: entry.item.inputId,
              start: entry.item.start,
              request: entry.item.request,
              callId: entry.item.callId,
            })
            entry.signal.throwIfAborted()
            entry.choice.resolve(decision)
          })
          .catch((e) => {
            remove(entry)
            entry.choice.reject(e)
            entry.receipt.reject(e)
          })
      }
      return entry.receipt.promise
    },
    committed(id, { fact, revision }) {
      if (fact.type !== 'tool/approval') return
      const entry = pending.get(id)
      if (
        !entry ||
        entry.item.inputId !== fact.inputId ||
        entry.item.start !== fact.start ||
        entry.item.request !== fact.request ||
        entry.item.callId !== fact.callId ||
        entry.decision !== fact.decision
      )
        return
      if (entry.grantId) {
        grants.set(entry.scope, {
          id: entry.grantId,
          session: id,
          birth: entry.item.source.birth,
          tool: entry.item.tool,
          remaining: null,
        })
        grantChanged(id)
      }
      const answer = {
        token: entry.item.token,
        decision: fact.decision,
        revision,
        ...(entry.repeat && entry.repeat !== 'once' && { repeat: entry.repeat }),
      }
      latest.set(id, answer)
      remove(entry)
      entry.receipt.resolve(answer)
    },
  }
}
