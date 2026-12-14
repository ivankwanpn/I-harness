import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { disclosure, request, readAnswers } from '@ih-neo/user-questions'
import { localFailure } from './resource.mjs'
import { defaultQuestionIdleMinutes } from './question-wait.mjs'
/** Exactly one explicit user response. The core's committed tool/result is its acknowledgement. */
export function createOperatorQuestions(
  changed,
  {
    getIdleMs = async () => defaultQuestionIdleMinutes * 60000,
    now = Date.now,
    schedule = setTimeout,
    unschedule = clearTimeout,
  } = {},
) {
  const pending = new Map(),
    settled = new Map()
  const skippedTurns = new WeakSet()
  const fail = () => localFailure('QUESTION_CLOSED', '這個問題已結束。')
  const disarm = (e) => {
    if (e.timer !== undefined) {
      unschedule(e.timer)
      e.timer = undefined
    }
  }
  const clear = (e) => {
    disarm(e)
    if (pending.get(e.id) !== e) return
    pending.delete(e.id)
    e.signal.removeEventListener('abort', e.abort)
    changed(e.id, null)
  }
  function decide(e, result) {
    if (e.result) return
    disarm(e)
    e.result = result
    e.choice.resolve(result)
  }
  function check(e) {
    if (e.result || pending.get(e.id) !== e || e.item.deadline == null) return
    disarm(e)
    const delay = e.item.deadline - now()
    if (delay <= 0) {
      skippedTurns.add(e.signal)
      decide(e, { requestId: e.item.requestId, status: 'dismissed', reason: 'idle-timeout' })
      changed(e.id, null)
      return
    }
    e.timer = schedule(() => check(e), Math.min(delay, 2147483647))
    e.timer?.unref?.()
  }
  function reset(e, idleMs, at) {
    disarm(e)
    e.lastInteraction = at
    e.idleMs = idleMs
    e.item = { ...e.item, deadline: idleMs === null ? null : at + idleMs }
    check(e)
    if (!e.result) changed(e.id, e.item)
  }
  async function ask(args, ctx) {
    const { sessionId: id, inputId, start, request: step, callId, signal } = ctx
    signal.throwIfAborted()
    if (pending.has(id)) throw localFailure('QUESTION_PENDING', '此會話已有待回答問題。')
    const bound = request(args, { sessionId: id, inputId, startId: start + '.' + step, callId })
    if (skippedTurns.has(signal))
      return {
        content: JSON.stringify({ requestId: bound.requestId, status: 'dismissed', reason: 'idle-timeout' }),
      }
    const idleMs = await getIdleMs()
    signal.throwIfAborted()
    if (idleMs !== null && (!Number.isSafeInteger(idleMs) || idleMs <= 0))
      throw localFailure('QUESTION_WAIT_INVALID', '問題等待設定無效。')
    if (pending.has(id)) throw localFailure('QUESTION_PENDING', '此會話已有待回答問題。')
    const choice = Promise.withResolvers(),
      ack = Promise.withResolvers()
    void ack.promise.catch(() => {})
    const item = { ...bound, token: randomUUID() }
    const e = {
      id,
      inputId,
      start,
      step,
      callId,
      signal,
      item,
      choice,
      ack,
      abort() {
        clear(e)
        choice.reject(signal.reason ?? fail())
        ack.reject(fail())
      },
    }
    pending.set(id, e)
    signal.addEventListener('abort', e.abort, { once: true })
    reset(e, idleMs, now())
    return choice.promise.then((v) => ({ content: JSON.stringify(v) }))
  }
  return {
    tool: {
      deferred: true,
      requiresLiveAdmission: false,
      effect: 'read',
      definition: disclosure(),
      execute: ask,
    },
    get(id) {
      const e = pending.get(id)
      if (e) check(e)
      return e && !e.result ? e.item : null
    },
    wake() {
      for (const e of pending.values()) check(e)
    },
    reconfigure(idleMs) {
      for (const e of pending.values()) if (!e.result) reset(e, idleMs, e.lastInteraction)
    },
    touch(id, token) {
      const e = pending.get(id)
      if (!e || e.item.token !== token) throw fail()
      check(e)
      if (e.result) throw fail()
      reset(e, e.idleMs, now())
      return { deadline: e.item.deadline }
    },
    answer(id, token, candidate) {
      const e = pending.get(id)
      if (!e || e.item.token !== token) {
        const prev = settled.get(id)
        if (prev?.token === token && isDeepStrictEqual(prev.result, candidate)) return prev.receipt
        throw fail()
      }
      check(e)
      const result = readAnswers(e.item, candidate)
      if (!result || result.status === 'stopped')
        throw localFailure('QUESTION_REPLY_INVALID', '請選擇或填寫每一題，或略過本次提問。')
      if (e.result && !isDeepStrictEqual(e.result, result)) throw fail()
      decide(e, result)
      return e.ack.promise
    },
    committed(id, { revision, fact }) {
      const e = pending.get(id)
      if (!e || fact.inputId !== e.inputId || fact.start !== e.start) return
      if (fact.type === 'tool/result' && fact.request === e.step && fact.callId === e.callId && e.result) {
        let result
        try {
          result = JSON.parse(fact.content)
        } catch {}
        if (!isDeepStrictEqual(result, e.result)) {
          clear(e)
          e.ack.reject(fail())
          return
        }
        const receipt = { requestId: e.item.requestId, status: result.status, revision }
        settled.set(id, { token: e.item.token, result, receipt })
        clear(e)
        e.ack.resolve(receipt)
      } else if (['turn/failed', 'turn/stopped', 'turn/interrupted', 'turn/end'].includes(fact.type))
        e.abort()
    },
    close() {
      for (const e of [...pending.values()]) e.abort()
      settled.clear()
    },
  }
}
