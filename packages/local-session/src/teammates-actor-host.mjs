import { createHash } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { deriveCapabilities } from '@ih-neo/teammates'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
import { TEAM_BOARD_TOOL_NAMES, createTeamBoardTools } from './team-board-tools.mjs'

const ACTOR_BINDING_KIND = 'ih-neo/teammates-actor'
const HOST_ORIGIN = Object.freeze({ kind: 'host', purpose: 'teammate' })
const WRITE_TOOLS = new Set(['create_workspace_file', 'edit_workspace_file'])
const READ_TOOLS = new Set(['read_file', 'read_git_changes'])
const SEARCH_TOOLS = new Set(['find_files', 'search_text'])
/** Concrete capability domains this actor host can actually enforce with real tools. */
export const TEAMMATE_ACTOR_CAPABILITIES = Object.freeze(['read', 'search', 'edit'])
const sha = (value) => createHash('sha256').update(value).digest('hex')
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmpty = (value) => typeof value === 'string' && value.length > 0
const isText = (value) => typeof value === 'string' && value.isWellFormed() && value.trim().length > 0
const errorText = (error, fallback) =>
  typeof error?.publicMessage === 'string'
    ? error.publicMessage
    : typeof error?.message === 'string' && error.message
      ? error.message
      : fallback

const TERMINAL_FACT = Object.freeze({
  completed: 'turn-completed',
  failed: 'turn-failed',
  stopped: 'turn-stopped',
  cancelled: 'turn-stopped',
  interrupted: 'turn-interrupted',
})

/**
 * Concrete teammate actor host over the real localWorkspace/session machinery.
 * It turns the supervisor's four dispatch ports into durable child sessions
 * and real model turns. Hosts inject the model factory and a fact reporter
 * (normally a thin wrapper around supervisor.report that supplies the current
 * expectedRevision). This module does not create root/human sessions, model
 * tools, Desktop wiring or task-board ownership.
 */
export function createTeammateActorHost(options) {
  if (!isRecord(options)) throw new TypeError('createTeammateActorHost requires an options object.')
  const { workspace, root, config, modelFactory, reportFact, actorRoot, approveTool, taskBoard } = options
  if (
    !isRecord(workspace) ||
    typeof workspace.location !== 'function' ||
    typeof workspace.workspaceChatTools !== 'function' ||
    !workspace.storage ||
    typeof workspace.root !== 'string'
  )
    throw new TypeError('teammate actor host requires a localWorkspace facade.')
  if (!isRecord(root) || !isNonEmpty(root.sessionId) || !isNonEmpty(root.birth))
    throw new TypeError('teammate actor host requires root {sessionId,birth}.')
  if (!isRecord(config)) throw new TypeError('teammate actor host requires the pure teammates config.')
  if (typeof modelFactory !== 'function') throw new TypeError('teammate actor host requires a modelFactory port.')
  if (typeof reportFact !== 'function') throw new TypeError('teammate actor host requires a reportFact port.')
  if (approveTool !== undefined && typeof approveTool !== 'function')
    throw new TypeError('teammate actor host approveTool must be a function.')
  if (
    taskBoard !== undefined &&
    (!isRecord(taskBoard) || typeof taskBoard.actorForMember !== 'function' || !taskBoard.rootActor)
  )
    throw new TypeError('teammate actor host taskBoard must be a shared task-board service.')
  const bindingsRoot = actorRoot ?? path.join(workspace.root, '.teammate-actors')
  if (!isNonEmpty(bindingsRoot)) throw new TypeError('teammate actor host requires a bindings root.')
  if (!Array.isArray(config.rootAuthorizedCapabilities) || !Array.isArray(config.availableCapabilities)) {
    // Fail closed: absent host ceilings/availability derive no capabilities.
  }
  const actors = new Map()
  const terminalRecords = []
  let closed = false
  let closing

  function defaultApprove(call, context, effect, info) {
    context.signal.throwIfAborted()
    if (
      effect === 'read' &&
      ((READ_TOOLS.has(call.name) && info.capabilities.includes('read')) ||
        (SEARCH_TOOLS.has(call.name) && info.capabilities.includes('search')))
    )
      return 'allow'
    if (effect === 'write' && info.canEdit && WRITE_TOOLS.has(call.name)) return 'allow'
    if (effect === 'execute' && TEAM_BOARD_TOOL_NAMES.includes(call.name)) return 'allow'
    return 'deny'
  }

  function summaryFor(settled, usage, limits) {
    const body = {
      status: settled.status,
      answer: typeof settled.answer === 'string' ? settled.answer : null,
      usage: {
        knownInputTokens: usage?.knownInputTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
        totalTokens: usage?.totalTokens ?? null,
      },
    }
    let text = JSON.stringify(body)
    const max = Math.min(limits?.maxSummaryChars ?? 8192, limits?.maxMessageChars ?? 16384)
    if (text.length > max) {
      text = JSON.stringify({ ...body, answer: typeof settled.answer === 'string' ? settled.answer.slice(0, Math.max(0, max - 160)) : null })
      if (text.length > max) text = JSON.stringify({ status: settled.status, usage: body.usage })
    }
    if (text.length > max || !isText(text)) throw localFailure('TEAMMATE_ACTOR_SUMMARY_TOO_LONG', '隊友回合摘要超出設定上限。')
    return text
  }

  async function terminalFact(actor, turn, settled) {
    const usage = await actor.loc.usage(actor.log).catch(() => null)
    const summary = summaryFor(settled, usage, actor.limits)
    const type = TERMINAL_FACT[settled.status]
    if (!type) throw localFailure('TEAMMATE_ACTOR_UNKNOWN_OUTCOME', '隊友回合沒有可回報的終止狀態。')
    return {
      fact: { type, memberId: actor.memberId, turnId: turn.turnId, summary },
      info: {
        memberId: actor.memberId,
        role: actor.role,
        turnId: turn.turnId,
        inputId: turn.inputId,
        status: settled.status,
        answer: typeof settled.answer === 'string' ? settled.answer : null,
        origin: settled.origin ?? null,
        usage: usage
          ? {
              knownInputTokens: usage.knownInputTokens ?? null,
              outputTokens: usage.outputTokens ?? null,
              totalTokens: usage.totalTokens ?? null,
              steps: usage.steps ?? null,
            }
          : null,
      },
    }
  }

  async function publishTerminal(actor, turn, settled) {
    const { fact, info } = await terminalFact(actor, turn, settled)
    terminalRecords.push(Object.freeze({ ...info, fact: Object.freeze(fact) }))
    const result = await reportFact(fact, info)
    if (result?.status === 'rejected') {
      throw localFailure('TEAMMATE_ACTOR_FACT_REJECTED', `隊友終止事實被拒絕：${result.code ?? 'unknown'}`)
    }
    return result
  }

  function watchTurn(actor, turn) {
    const done = (async () => {
      let settled
      try {
        settled = await actor.run.session.settled(turn.inputId)
      } catch (error) {
        actor.errors.push(error)
        return
      }
      turn.settled = settled
      if (turn.interruptRequested) return
      try {
        await publishTerminal(actor, turn, settled)
      } catch (error) {
        actor.errors.push(error)
      }
    })().finally(() => {
      actor.turns.delete(turn.turnId)
    })
    turn.done = done
  }

  function sameBinding(left, right) {
    return isDeepStrictEqual(left, right)
  }

  async function bindChild(memberId, role, capabilities, childSessionId, canEdit) {
    const binding = {
      kind: ACTOR_BINDING_KIND,
      schema: 1,
      rootSessionId: root.sessionId,
      rootBirth: root.birth,
      memberId,
      role,
      capabilities: [...capabilities],
      childSessionId,
      canEdit,
    }
    const id = sha(JSON.stringify(['ih-neo/teammates-actor-log/v1', root.sessionId, root.birth, memberId]))
    const journal = featureJournal(workspace.storage, bindingsRoot, id, binding)
    let created = false
    await journal.change((rows, decode) => {
      if (rows.length) {
        const saved = decode(rows.at(-1))
        if (!saved || !sameBinding(saved, binding))
          throw localFailure('TEAMMATE_ACTOR_BINDING_INVALID', '隊友角色、能力或根會話綁定已變更。')
        return undefined
      }
      created = true
      return binding
    })
    return created
  }

  async function launchMember(effect) {
    if (closed) throw localFailure('TEAMMATE_ACTOR_CLOSED', '隊友 actor host 已關閉。')
    if (!effect || effect.type !== 'launch-member')
      throw localFailure('TEAMMATE_ACTOR_BINDING_INVALID', 'launchMember 只接受 launch-member 效果。')
    const existing = actors.get(effect.memberId)
    if (existing) return { sessionId: existing.sessionId }
    const available = Array.isArray(config.availableCapabilities)
      ? config.availableCapabilities.filter((capability) => TEAMMATE_ACTOR_CAPABILITIES.includes(capability))
      : []
    const capabilities = deriveCapabilities({
      role: effect.role,
      rootAuthorized: Array.isArray(config.rootAuthorizedCapabilities)
        ? config.rootAuthorizedCapabilities
        : [],
      available,
    })
    const canEdit = capabilities.includes('edit')
    const childSessionId =
      'teammates-' +
      sha(JSON.stringify(['ih-neo/teammates-child/v1', root.sessionId, root.birth, effect.memberId])).slice(0, 32)
    const freshBinding = await bindChild(
      effect.memberId,
      effect.role,
      capabilities,
      childSessionId,
      canEdit,
    )
    const loc = workspace.location(childSessionId, { workspaceEdits: canEdit })
    let probe
    try {
      probe = await loc.read(true)
    } catch (cause) {
      throw cause
    }
    if (freshBinding && probe) {
      await probe.close()
      throw localFailure('TEAMMATE_ACTOR_SESSION_EXISTS', '隊友子會話已存在但沒有對應的持久綁定。')
    }
    if (!freshBinding && !probe)
      throw localFailure('TEAMMATE_ACTOR_SESSION_MISSING', '找不到已綁定的隊友子會話，拒絕重新建立。')
    if (probe) await probe.close()
    let log
    try {
      log = await loc.writer(!freshBinding)
      const headerEdit = log.header().workspaceEdits === true
      if (headerEdit !== canEdit)
        throw localFailure('TEAMMATE_ACTOR_BINDING_INVALID', '隊友子會話的寫入能力與持久綁定不符。')
    } catch (cause) {
      if (log) await log.close().catch(() => {})
      throw cause
    }
    let run
    try {
      const model = await modelFactory({
        memberId: effect.memberId,
        name: effect.name,
        role: effect.role,
        capabilities,
        sessionId: childSessionId,
        description: effect.description,
        brief: effect.brief,
        operationId: effect.operationId,
        kind: effect.kind,
      })
      if (!model || (typeof model.generate !== 'function' && typeof model.stream !== 'function'))
        throw new TypeError('modelFactory must return a TextModel with generate() or a stream client.')
      const allowedToolNames = new Set([
        ...(capabilities.includes('read') ? READ_TOOLS : []),
        ...(capabilities.includes('search') ? SEARCH_TOOLS : []),
        ...(capabilities.includes('edit') ? WRITE_TOOLS : []),
        ...TEAM_BOARD_TOOL_NAMES,
      ])
      const workspaceTools = workspace.workspaceChatTools()
      const roleTools = workspaceTools.filter((tool) => allowedToolNames.has(tool.definition.name))
      const boardTools =
        taskBoard === undefined
          ? []
          : createTeamBoardTools(taskBoard, {
              actor: taskBoard.actorForMember({ id: effect.memberId, name: effect.name }),
              sessionId: childSessionId,
            })
      const info = { memberId: effect.memberId, role: effect.role, capabilities, canEdit }
      const approve = approveTool ?? defaultApprove
      run = await loc.execute(log, model, {
        claimApproval: () => 'ask-all',
        toolFilter: (tool) => allowedToolNames.has(tool.definition.name),
        operatorTools: () => [...roleTools, ...boardTools],
        requestApproval: (call, context, toolEffect, ...rest) =>
          approve(call, context, toolEffect, info, ...rest),
      })
    } catch (cause) {
      if (run) await run.close().catch(() => {})
      await log.close().catch(() => {})
      throw cause
    }
    const actor = {
      memberId: effect.memberId,
      name: effect.name,
      role: effect.role,
      capabilities,
      canEdit,
      sessionId: childSessionId,
      loc,
      log,
      run,
      limits: config.limits ?? {},
      unstarted: [],
      turns: new Map(),
      errors: [],
    }
    actors.set(effect.memberId, actor)
    return { sessionId: childSessionId }
  }

  async function deliverMessage(effect) {
    if (closed) throw localFailure('TEAMMATE_ACTOR_CLOSED', '隊友 actor host 已關閉。')
    if (!effect || effect.type !== 'deliver-message')
      throw localFailure('TEAMMATE_ACTOR_BINDING_INVALID', 'deliverMessage 只接受 deliver-message 效果。')
    const actor = actors.get(effect.toMemberId)
    if (!actor || actor.sessionId !== effect.sessionId)
      throw localFailure('TEAMMATE_ACTOR_UNKNOWN', '沒有符合此會話綁定的活躍隊友 actor。')
    const inputId = effect.messageId
    if (!actor.run.session.input(inputId)) {
      await actor.run.submit(
        inputId,
        effect.body,
        undefined,
        true,
        undefined,
        undefined,
        'ask-all',
        undefined,
        undefined,
        false,
        HOST_ORIGIN,
      )
    }
    if (!actor.unstarted.includes(inputId)) actor.unstarted.push(inputId)
    return { inputId }
  }

  async function startTurn(effect) {
    if (closed) throw localFailure('TEAMMATE_ACTOR_CLOSED', '隊友 actor host 已關閉。')
    if (!effect || effect.type !== 'start-turn')
      throw localFailure('TEAMMATE_ACTOR_BINDING_INVALID', 'startTurn 只接受 start-turn 效果。')
    const actor = actors.get(effect.memberId)
    if (!actor || actor.sessionId !== effect.sessionId)
      throw localFailure('TEAMMATE_ACTOR_UNKNOWN', '沒有符合此會話綁定的活躍隊友 actor。')
    const inputId = actor.unstarted.shift()
    if (!inputId)
      throw localFailure('TEAMMATE_ACTOR_NO_INPUT', '沒有已提交的隊友輸入可供啟動回合。')
    const turnId = inputId
    const turn = { turnId, inputId, interruptRequested: false, done: undefined, settled: undefined }
    actor.turns.set(turnId, turn)
    watchTurn(actor, turn)
    return { turnId }
  }

  async function interruptTurn(effect) {
    if (closed) throw localFailure('TEAMMATE_ACTOR_CLOSED', '隊友 actor host 已關閉。')
    if (!effect || effect.type !== 'interrupt-turn')
      throw localFailure('TEAMMATE_ACTOR_BINDING_INVALID', 'interruptTurn 只接受 interrupt-turn 效果。')
    const actor = actors.get(effect.targetMemberId)
    if (!actor || actor.sessionId !== effect.sessionId)
      throw localFailure('TEAMMATE_ACTOR_UNKNOWN', '沒有符合此會話綁定的活躍隊友 actor。')
    if (effect.turnId !== undefined && !actor.turns.has(effect.turnId)) {
      const known = actor.run.session.input(effect.turnId)
      if (!known || !['queued', 'started'].includes(known.status)) return { outcome: 'not-interrupted' }
    }
    const turn = actor.turns.get(effect.turnId)
    const inputId = turn?.inputId ?? effect.turnId
    const input = actor.run.session.input(inputId)
    if (!input || !['queued', 'started'].includes(input.status)) return { outcome: 'not-interrupted' }
    if (turn) turn.interruptRequested = true
    let settled
    try {
      settled = await actor.run.session.cancel(inputId)
    } catch (error) {
      if (turn) turn.interruptRequested = false
      actor.errors.push(error)
      return { outcome: 'not-interrupted' }
    }
    if (turn) await turn.done.catch(() => {})
    if (settled.status === 'stopped' || settled.status === 'cancelled' || settled.status === 'interrupted')
      return { outcome: 'interrupted', summary: 'Cancelled child actor turn.' }
    // The turn ended normally before cancellation took effect. The watcher saw
    // the interrupt flag and skipped reporting, so publish that terminal fact
    // asynchronously (never re-entering the supervisor from inside this port).
    if (turn) {
      turn.interruptRequested = false
      void publishTerminal(actor, turn, settled).catch((error) => actor.errors.push(error))
    }
    return { outcome: 'not-interrupted' }
  }

  async function waitForTurns(memberId) {
    for (;;) {
      const pending = [...actors.values()]
        .filter((actor) => memberId === undefined || actor.memberId === memberId)
        .flatMap((actor) => [...actor.turns.values()].map((turn) => turn.done).filter(Boolean))
      if (!pending.length) break
      await Promise.allSettled(pending)
    }
    const errors = [...actors.values()].flatMap((actor) => actor.errors)
    return { terminalRecords: terminalRecords.filter((item) => memberId === undefined || item.memberId === memberId), errors }
  }

  function close() {
    closing ??= (async () => {
      closed = true
      for (const actor of actors.values())
        for (const turn of actor.turns.values())
          if (turn.done) await Promise.allSettled([turn.done])
      const results = await Promise.allSettled(
        [...actors.values()].map(async (actor) => {
          try {
            await actor.run.close()
          } finally {
            await actor.log.close().catch(() => {})
          }
        }),
      )
      actors.clear()
      const failed = results.find((result) => result.status === 'rejected')
      if (failed) throw failed.reason
    })()
    return closing
  }

  return Object.freeze({
    ports: Object.freeze({ launchMember, deliverMessage, startTurn, interruptTurn }),
    waitForTurns,
    terminalFacts: () => Object.freeze([...terminalRecords]),
    sessionIdFor: (memberId) => actors.get(memberId)?.sessionId,
    errors: () => Object.freeze([...actors.values()].flatMap((actor) => actor.errors)),
    close,
  })
}
