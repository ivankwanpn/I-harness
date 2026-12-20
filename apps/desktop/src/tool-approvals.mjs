import { randomUUID } from 'node:crypto'
import {
  bindNestedApprovalRequest,
  evaluateNestedApproval,
  fingerprintToolCall,
  issueNestedApprovalDecision,
} from '@ih-neo/approval-policy'
import { localFailure } from '@ih-neo/local-session'

const NESTED_APPROVAL_TTL_MS = 5 * 60 * 1000

/** One pending tool per serial turn. A reply resolves only after the core publishes the matching durable decision. */
export function toolApprovals(changed, grantChanged = () => {}) {
  const grants = new Map()
  const policyRevisions = new Map()
  const outerCalls = new Map()
  const approvalRevision = (id, start) => `approval:${policyRevisions.get(id) ?? start}`
  const outerKey = (inputId, start, request) => `${inputId}\0${start}\0${request}`
  function rememberOuterCall(sessionId, context, call) {
    let calls = outerCalls.get(sessionId)
    if (!calls) outerCalls.set(sessionId, (calls = new Map()))
    const key = outerKey(context.inputId, context.start, context.request)
    const prior = calls.get(key)
    // A PTC host's enclosing run_code call is the outer scope for nested calls.
    // Other calls in the same model request cannot replace it.
    if (!prior || call.name === 'run_code') calls.set(key, call.id)
  }
  function nestedApprovalRequest(call, context, effect, source, now) {
    if (!['read', 'write', 'execute'].includes(effect)) return null
    let args
    try {
      args = JSON.parse(call.argumentsJson)
    } catch {
      return null
    }
    const request = {
      requestId: randomUUID(),
      sessionId: context.sessionId,
      inputId: context.inputId,
      start: context.start,
      request: context.request,
      outerCallId:
        context.outerCallId ??
        outerCalls.get(context.sessionId)?.get(outerKey(context.inputId, context.start, context.request)) ??
        null,
      callId: call.id,
      startedAt: now,
      expiresAt: now + NESTED_APPROVAL_TTL_MS,
      call: {
        workspaceId: source?.workspaceId ?? source?.workspace,
        toolId: call.name,
        operationId: call.name,
        effectId: effect,
        arguments: args,
      },
    }
    const binding = bindNestedApprovalRequest(request, approvalRevision(context.sessionId, context.start))
    return binding ? { request, binding } : null
  }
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
      if (next.binding && Date.now() >= next.binding.expiresAt) {
        next.expire()
        continue
      }
      pending.set(id, next)
      changed(id, next.item)
      return
    }
    changed(id, null)
  }
  function remove(entry) {
    const id = entry.item.sessionId
    if (entry.expiresTimer) {
      clearTimeout(entry.expiresTimer)
      entry.expiresTimer = undefined
    }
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
      // Nested host-brokered calls have no top-level durable fact. Bind each
      // one-shot card through approval-policy from core's trusted context,
      // exact call and current approval revision. The marker comes only from
      // core's trusted ToolContext, never model arguments.
      const nested = options.nested === true
      // Only nested-vs-nested waits are queued. A top-level approval keeps its
      // existing single-pending exchange and still conflicts with anything else.
      if (pending.has(sessionId) && !(nested && pending.get(sessionId).nested))
        throw localFailure('APPROVAL_CONFLICT', '此會話已有待核準操作。')
      if (!nested) rememberOuterCall(sessionId, context, call)
      let nestedRequest,
        nestedBinding,
        nestedStartedAt
      if (nested) {
        nestedStartedAt = Date.now()
        const bound = nestedApprovalRequest(call, context, effect, source, nestedStartedAt)
        if (!bound) throw localFailure('INVALID_APPROVAL', '無法綁定這筆核準。')
        nestedRequest = bound.request
        nestedBinding = bound.binding
      }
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
        ...(nestedRequest?.outerCallId && { outerCallId: nestedRequest.outerCallId }),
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
        request: nestedRequest,
        binding: nestedBinding,
        expiresTimer: undefined,
        expired: false,
        audit,
        choice,
        receipt,
        signal,
        abort() {
          remove(entry)
          choice.reject(signal.reason ?? inactive())
          receipt.reject(inactive())
        },
        expire() {
          if (entry.expired) return
          entry.expired = true
          remove(entry)
          const gone = inactive()
          choice.reject(gone)
          receipt.reject(gone)
        },
      }
      if (pending.has(sessionId)) {
        let queue = queues.get(sessionId)
        if (!queue) queues.set(sessionId, (queue = []))
        queue.push(entry)
      } else pending.set(sessionId, entry)
      signal.addEventListener('abort', entry.abort, { once: true })
      if (nestedBinding) {
        entry.expiresTimer = setTimeout(entry.expire, nestedBinding.expiresAt - nestedStartedAt)
        entry.expiresTimer.unref?.()
      }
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
      if (entry.nested) {
        const now = Date.now()
        const host = {
          now,
          policyRevision: approvalRevision(id, entry.item.start),
          requestStatus: 'pending',
          activeBinding: entry.binding,
        }
        const current = evaluateNestedApproval(entry.request, host)
        if (
          current.outcome !== 'ask' ||
          current.route !== 'native-user' ||
          current.reason !== 'nested-one-shot'
        ) {
          entry.expire()
          throw inactive()
        }
        const issued = issueNestedApprovalDecision(entry.request, host, decision, {
          evidenceId: 'nested:' + randomUUID(),
          issuedAt: now,
        })
        if (!issued) {
          entry.expire()
          throw inactive()
        }
        entry.decision = decision
        entry.repeat = 'once'
        const answer = { token: entry.item.token, decision }
        // Keep the host-side evidence receipt inspectable in memory without
        // changing the public RPC receipt shape or pretending it is a top-level
        // durable tool/approval fact. A sanitized copy is written through audit.
        Object.defineProperty(answer, 'evidence', { value: issued.decision, enumerable: false })
        Promise.resolve()
          .then(async () => {
            await entry.audit?.({
              kind: 'nested-one-shot-decision',
              decision,
              evidenceId: issued.decision.evidenceId,
              issuedAt: issued.decision.issuedAt,
              binding: entry.binding,
              repeat: 'once',
              inputId: entry.item.inputId,
              start: entry.item.start,
              request: entry.binding.request,
              callId: entry.item.callId,
            })
            if (entry.expired) throw inactive()
            entry.signal.throwIfAborted()
            const checked = evaluateNestedApproval(entry.request, {
              now: Date.now(),
              policyRevision: approvalRevision(id, entry.item.start),
              requestStatus: 'pending',
              activeBinding: entry.binding,
              decision: issued.decision,
            })
            if (
              checked.outcome !== decision ||
              checked.source !== 'native-user' ||
              checked.repeat !== 'once'
            )
              throw inactive()
            latest.set(id, answer)
            remove(entry)
            entry.choice.resolve(decision)
            entry.receipt.resolve(answer)
          })
          .catch((error) => {
            remove(entry)
            entry.choice.reject(error)
            entry.receipt.reject(error)
          })
        return entry.receipt.promise
      }
      entry.decision = decision
      entry.repeat = repeat
      if (repeat === 'once') {
        entry.choice.resolve(decision)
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
      if (fact.type === 'turn/start' || fact.type === 'turn/approval-policy')
        policyRevisions.set(id, revision)
      if (fact.type === 'tool/result') {
        const calls = outerCalls.get(id)
        const key = outerKey(fact.inputId, fact.start, fact.request)
        if (calls?.get(key) === fact.callId) calls.delete(key)
      }
      if (
        ['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted', 'input/cancelled'].includes(
          fact.type,
        )
      )
        outerCalls.delete(id)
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
