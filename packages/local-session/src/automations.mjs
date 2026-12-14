import { createHash } from 'node:crypto'
import { createSchedule, transitionSchedule, nextDeadline } from '@ih-neo/automation-schedule'
import { isDeepStrictEqual } from 'node:util'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
const fail = (code, msg) => {
  throw localFailure(code, msg)
}
export const occurrenceInput = (key) => 'scheduled-' + createHash('sha256').update(key).digest('hex')
export function automationStore(storage, root, scope, authorize) {
  const journal = featureJournal(storage, root, scope, { kind: 'ih-neo/automations', version: 1, scope })
  const fold = (rows, read) => {
    const all = new Map()
    for (const r of rows) {
      const e = read(r)
      if (e.state?.scope.workspaceId !== scope) fail('AUTOMATION_SCOPE', '排程不屬於這個工作區。')
      all.set(e.state.id, e)
    }
    return all
  }
  const list = () => journal.read((rows, read) => [...fold(rows, read).values()])
  async function create(spec, anchor) {
    let result
    await journal.change((rows, read) => {
      const all = fold(rows, read),
        state = createSchedule({ ...spec, scope: { workspaceId: scope, sessionId: spec.scope.sessionId } }),
        prior = all.get(state.id)
      if (prior) {
        if (
          !isDeepStrictEqual(
            [prior.state.input, prior.state.timing, prior.state.scope, prior.anchor],
            [state.input, state.timing, state.scope, anchor],
          )
        )
          fail('AUTOMATION_ID_CONFLICT', '相同操作已建立不同排程。')
        result = prior
        return
      }
      result = { state, anchor }
      return result
    }, authorize)
    return result
  }
  async function move(id, command) {
    let result
    await journal.change((rows, read) => {
      const entry = fold(rows, read).get(id)
      if (!entry) fail('AUTOMATION_MISSING', '排程不存在。')
      const next = transitionSchedule(entry.state, command)
      if (next.kind !== 'applied') fail('AUTOMATION_CHANGED', '排程已更新或操作不適用 · ' + next.reason)
      result = { ...entry, state: next.state }
      return result
    }, authorize)
    return result
  }
  return { list, create, move }
}
/** A single deadline timer. Durable claims and deterministic input IDs are shared by all hosts. */
export function automationRunner(store, { submit, lookup, notify, now = Date.now }) {
  const instant = () => new Date(now()).toISOString(),
    flights = new Map()
  let timer,
    closed = false,
    cycle,
    again = false,
    recover = true
  const arm = (delay) => {
    clearTimeout(timer)
    if (!closed) {
      timer = setTimeout(() => void wake(), Math.min(2147483647, Math.max(0, delay)))
      timer.unref?.()
    }
  }
  const move = (r, c) => store.move(r.state.id, { ...c, expectedVersion: r.state.version })
  const broadcast = (r) => notify?.(r)
  async function settle(entry) {
    let r = entry,
      d = r.state.delivery
    if (!d || closed) return
    if (d.status === 'claimed' || d.status === 'uncertain') {
      const known = await lookup(r, d)
      if (known) {
        r = await move(r, {
          type: 'acknowledge',
          operationKey: d.operationKey,
          attempt: d.attempt,
          inputId: known,
        })
        broadcast(r)
      } else if (d.status === 'claimed') {
        r = await move(r, {
          type: 'mark-uncertain',
          operationKey: d.operationKey,
          attempt: d.attempt,
          reason: '上次派送沒有可核對的收據。',
        })
        broadcast(r)
      }
      return
    }
    if (!['planned', 'retry-authorized'].includes(d.status) || r.state.status !== 'active') return
    r = await move(r, { type: 'claim', operationKey: d.operationKey })
    d = r.state.delivery
    let inputId
    try {
      if (closed) throw Error('HOST_CLOSED')
      inputId = await submit(r, d)
    } catch (e) {
      r = await move(r, {
        type: 'mark-uncertain',
        operationKey: d.operationKey,
        attempt: d.attempt,
        reason: e.code ?? 'DELIVERY_UNCONFIRMED',
      })
      broadcast(r)
      return
    }
    r = await move(r, { type: 'acknowledge', operationKey: d.operationKey, attempt: d.attempt, inputId })
    broadcast(r)
  }
  const launch = (row) => {
    const id = row.state.id
    if (flights.has(id) || closed) return
    const p = settle(row)
      .catch((e) => {
        if (e?.code !== 'AUTOMATION_CHANGED') notify?.({ issue: e.code ?? 'AUTOMATION_UNCONFIRMED', id })
      })
      .finally(() => {
        flights.delete(id)
        if (!closed) void wake()
      })
    flights.set(id, p)
  }
  async function scan() {
    clearTimeout(timer)
    const rows = await store.list(),
      recoverThis = recover
    recover = false
    for (let r of rows) {
      if (closed || flights.has(r.state.id)) continue
      const s = r.state,
        d = s.delivery
      if (
        (s.status === 'active' && ['planned', 'retry-authorized'].includes(d?.status)) ||
        (recoverThis && ['claimed', 'uncertain'].includes(d?.status))
      ) {
        launch(r)
        continue
      }
      const due = nextDeadline([s])
      if (due !== null && due <= instant()) {
        try {
          r = await move(r, { type: 'plan', now: instant() })
          broadcast(r)
          launch(r)
        } catch (e) {
          if (e.code !== 'AUTOMATION_CHANGED') throw e
        }
      }
    }
    const latest = await store.list(),
      next = nextDeadline(latest.filter((r) => !flights.has(r.state.id)).map((r) => r.state))
    if (next !== null) arm(Date.parse(next) - now())
  }
  function wake() {
    if (closed) return Promise.resolve()
    if (cycle) {
      again = true
      return cycle
    }
    cycle = (async () => {
      do {
        again = false
        await scan()
      } while (again && !closed)
    })()
      .catch((e) => {
        notify?.({ issue: e.code ?? 'AUTOMATION_UNAVAILABLE' })
      })
      .finally(() => {
        cycle = undefined
        if (again && !closed) void wake()
      })
    return cycle
  }
  return {
    wake,
    async close() {
      closed = true
      clearTimeout(timer)
      await cycle
      await Promise.allSettled([...flights.values()])
    },
  }
}
