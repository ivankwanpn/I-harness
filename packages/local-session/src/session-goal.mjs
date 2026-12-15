import { replaySessionGoal, transitionSessionGoal } from '@ih-neo/session-goal'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
import { watch } from 'node:fs'
import path from 'node:path'

export function sessionGoal(storage, root, sessionId, birth, assertWorkspace) {
  const journal = featureJournal(storage, root, birth, {
    kind: 'ih-neo/session-goal',
    schema: 1,
    sessionId,
    birth,
  })
  const restore = (rows, value) => replaySessionGoal(sessionId, rows.map(value))
  async function read() {
    await assertWorkspace()
    return journal.read((rows, value) => restore(rows, value).goal)
  }
  const controlRevision = (rows, decode) => {
    for (let i = rows.length - 1; i >= 0; i--) {
      const e = decode(rows[i])
      if (e.command.type !== 'record-usage') return e.revision
    }
    return 0
  }
  async function state() {
    await assertWorkspace()
    return journal.read((rows, decode) => ({
      goal: restore(rows, decode).goal,
      controlRevision: controlRevision(rows, decode),
    }))
  }
  async function change(command, hostGoal) {
    let observed
    await journal.change((rows, value) => {
      const before = restore(rows, value)
      if (hostGoal && before.goal?.ref.id !== hostGoal) throw localFailure('GOAL_REPLACED', '原目標已變更。')
      const input =
        typeof command === 'function'
          ? command(
              before.goal,
              controlRevision(rows, value),
              (id) => rows.map(value).find((e) => e.command.commandId === id)?.command,
            )
          : command
      if (!input) {
        observed = before.goal
        return
      }
      const next = transitionSessionGoal(before, input)
      if (next.kind === 'rejected') throw localFailure('GOAL_COMMAND_REJECTED', next.reason)
      if (next.kind === 'duplicate') {
        observed = before.goal
        return
      }
      observed = next.state.goal
      return next.event
    }, assertWorkspace)
    return observed
  }
  async function edit(command) {
    if (
      !command ||
      command.actor !== 'user' ||
      !['create', 'pause', 'resume', 'change', 'complete', 'clear'].includes(command.type)
    )
      throw localFailure('INVALID_GOAL_COMMAND', '請指定本次的目標操作。')
    return change(command)
  }
  return {
    read,
    state,
    edit,
    lookup(commandId) {
      return journal.read(
        (rows, decode) => rows.map(decode).find((e) => e.command.commandId === commandId)?.command ?? null,
      )
    },
    observe(notice, failed) {
      const w = watch(path.join(root, birth), { persistent: false }, (_type, name) => {
        if (name === null || String(name).endsWith('.jsonl')) notice()
      })
      w.on('error', failed)
      return () => w.close()
    },
    async account(goalId, knownTotal, observedFloor = false) {
      if (!Number.isSafeInteger(knownTotal) || knownTotal < 0)
        throw localFailure('GOAL_USAGE_INVALID', '目標用量無法核對。')
      let observed
      await journal.change((rows, decode) => {
        const before = restore(rows, decode)
        observed = before.goal
        if (observed?.ref.id !== goalId) return
        const prefix = 'goal-run-usage:'
        let prior = 0
        for (const row of rows) {
          const c = decode(row).command
          if (
            c.type === 'record-usage' &&
            c.actor === 'host' &&
            c.expected.id === goalId &&
            c.commandId.startsWith(prefix)
          )
            prior += c.tokens
        }
        if (prior === knownTotal || (observedFloor && prior > knownTotal)) return
        if (prior > knownTotal) throw localFailure('GOAL_USAGE_CONFLICT', '目標用量紀錄不能倒退。')
        const next = transitionSessionGoal(before, {
          type: 'record-usage',
          actor: 'host',
          commandId: prefix + goalId + ':' + knownTotal,
          expected: observed.ref,
          tokens: knownTotal - prior,
        })
        if (next.kind !== 'applied') throw localFailure('GOAL_USAGE_INVALID', '目標用量無法結算。')
        observed = next.state.goal
        return next.event
      }, assertWorkspace)
      return observed
    },
    finish(goalId, expectedObjective, originalControl, commandId, evidence) {
      return change((g, control, lookup) => {
        if (g.status === 'complete' && g.objective === expectedObjective && g.completion?.actor === 'host') {
          const original = lookup(commandId)
          if (
            original?.type === 'complete' &&
            original.actor === 'host' &&
            original.expected?.id === goalId &&
            original.evidence.length === evidence.length &&
            original.evidence.every((item, i) => item === evidence[i])
          )
            return
        }
        if (
          !['active', 'budget-exhausted'].includes(g.status) ||
          g.objective !== expectedObjective ||
          control !== originalControl
        )
          throw localFailure('GOAL_CHANGED', '目標狀態已變更，未自動結案。')
        return { type: 'complete', actor: 'host', commandId, expected: g.ref, evidence }
      }, goalId)
    },
  }
}
