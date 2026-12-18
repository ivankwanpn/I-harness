import { pendingMessages } from '@ih-neo/teammates'
import { createTeammateActorHost } from './teammates-actor-host.mjs'
import { createTeammatesLedger } from './teammates-ledger.mjs'
import { createTeammatesSupervisor } from './teammates-supervisor.mjs'
import { createTeamBoardTools } from './team-board-tools.mjs'
import { localFailure } from './resource.mjs'

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmpty = (value) => typeof value === 'string' && value.length > 0
const DEFAULT_POLL_MS = 10
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 300_000
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const TEAMMATES_POLICY_PROMPT = [
  'Team mode is enabled for this root workspace session.',
  'You are the root lead. Use subagent to start fresh role-scoped teammates (architect, implementer, test_engineer, reviewer, diagnostician), list_agents and wait_agent to observe them, send_message to give them work, and interrupt_agent to stop a running descendant when necessary.',
  'Teammates share this workspace and mailbox; each role has a capability ceiling, not extra grants. subagent and send_message return durable acceptance, not completion—wait_agent/list_agents show progress and terminal receipts.',
  'Teammate messages arrive as host-origin inputs. When the host mounts the shared task board, every live member can create, read and manage assigned tasks through team_task_create, team_task_list, team_task_get and team_task_update; only the Lead can reassign. Task changes never wake an idle teammate.',
].join(' ')

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (field && Object.hasOwn(field, 'value')) deepFreeze(field.value)
    }
    Object.freeze(value)
  }
  return value
}

function assertKeys(value, required, optional = []) {
  if (!isRecord(value)) throw localFailure('TEAMMATE_REQUEST_INVALID', '隊友工具參數必須是物件。')
  const allowed = new Set([...required, ...optional])
  if (Object.keys(value).some((key) => !allowed.has(key)) || required.some((key) => !Object.hasOwn(value, key)))
    throw localFailure('TEAMMATE_REQUEST_INVALID', '隊友工具參數形狀不符。')
}

function agentView(member) {
  return {
    id: member.id,
    name: member.name,
    role: member.role,
    status: member.status,
    parentId: member.parentId,
    depth: member.depth,
    isRoot: member.parentId === null,
    description: member.description,
    activeTurnId: member.activeTurnId,
  }
}

function rejectedError(result) {
  const error = localFailure('TEAMMATE_COMMAND_REJECTED', `隊友命令被拒絕：${result.code}`)
  error.result = result
  return error
}

/**
 * Root-facing durable teammate service. It composes the feature-journal
 * supervisor and real local-session child actor host. All mutating methods use
 * the host-authenticated root actor derived from injected root identity; model
 * tool arguments never choose an actor, owner, grant, revision or raw command.
 */
export async function createTeammatesService(options) {
  if (!isRecord(options)) throw new TypeError('createTeammatesService requires an options object.')
  const {
    workspace,
    root,
    config,
    ledgerRoot,
    modelFactory,
    rootSink,
    actorRoot,
    approveTool,
    authorize,
    taskBoard,
    workspaceChecks,
  } = options
  if (!isRecord(workspace) || typeof workspace.location !== 'function' || !workspace.storage)
    throw new TypeError('teammates service requires a localWorkspace facade.')
  if (!isRecord(root) || !isNonEmpty(root.sessionId) || !isNonEmpty(root.birth))
    throw new TypeError('teammates service requires root {sessionId,birth,memberId?}.')
  if (!isRecord(config)) throw new TypeError('teammates service requires a pure teammates config.')
  if (config.rootSessionId !== root.sessionId)
    throw new TypeError('teammates config.rootSessionId must equal root.sessionId.')
  const rootId = config.rootId
  if (root.memberId !== undefined && root.memberId !== rootId)
    throw new TypeError('teammates root.memberId must equal config.rootId when supplied.')
  if (!isNonEmpty(ledgerRoot) || typeof ledgerRoot !== 'string')
    throw new TypeError('teammates service requires ledgerRoot.')
  if (typeof modelFactory !== 'function')
    throw new TypeError('teammates service requires a modelFactory port.')
  if (
    !isRecord(rootSink) ||
    typeof rootSink.deliverMessage !== 'function' ||
    typeof rootSink.startTurn !== 'function'
  )
    throw new TypeError('teammates service requires a rootSink with deliverMessage() and startTurn().')
  if (authorize !== undefined && typeof authorize !== 'function')
    throw new TypeError('teammates service authorize must be a function.')
  if (
    taskBoard !== undefined &&
    (!isRecord(taskBoard) ||
      typeof taskBoard.state !== 'function' ||
      typeof taskBoard.transition !== 'function' ||
      typeof taskBoard.list !== 'function' ||
      typeof taskBoard.get !== 'function' ||
      typeof taskBoard.actorForMember !== 'function' ||
      !taskBoard.rootActor)
  )
    throw new TypeError('teammates service taskBoard must be a shared task-board service.')

  const identity = Object.freeze({
    sessionId: root.sessionId,
    birth: root.birth,
    memberId: rootId,
  })
  const rootActor = Object.freeze({ kind: 'member', id: rootId })
  let supervisor
  let actorHost
  let tail = Promise.resolve()
  const locked = (task) => {
    const run = tail.catch(() => {}).then(task)
    tail = run.catch(() => {})
    return run
  }
  const reader = createTeammatesLedger(workspace.storage, ledgerRoot, {
    sessionId: root.sessionId,
    birth: root.birth,
    config,
    authorize,
  })

  const host = {
    launchMember: (effect) => actorHost.ports.launchMember(effect),
    deliverMessage: (effect) =>
      effect.sessionId === root.sessionId && effect.toMemberId === rootId
        ? rootSink.deliverMessage(effect)
        : actorHost.ports.deliverMessage(effect),
    startTurn: (effect) =>
      effect.sessionId === root.sessionId && effect.memberId === rootId
        ? rootSink.startTurn(effect)
        : actorHost.ports.startTurn(effect),
    interruptTurn: (effect) =>
      effect.targetMemberId === rootId
        ? typeof rootSink.interruptTurn === 'function'
          ? rootSink.interruptTurn(effect)
          : Promise.reject(localFailure('TEAMMATE_ROOT_NOT_INTERRUPTIBLE', '根會話不可被隊友中斷。'))
        : actorHost.ports.interruptTurn(effect),
  }

  supervisor = createTeammatesSupervisor({
    storage: workspace.storage,
    root: ledgerRoot,
    sessionId: root.sessionId,
    birth: root.birth,
    config,
    host,
    ...(authorize !== undefined ? { authorize } : {}),
  })
  const reportFact = async (fact) => {
    const revision = (await supervisor.replay()).revision
    return supervisor.report({ ...fact, expectedRevision: revision })
  }
  async function resolveAssignee(target) {
    const { state } = await reader.read()
    const root = state.members.find((member) => member.id === rootId)
    if (target === rootId || target === root?.name || target === taskBoard?.rootActor?.name)
      return { id: rootId, name: taskBoard?.rootActor?.name ?? 'lead' }
    const member = state.members.find(
      (candidate) => candidate.status !== 'dead' && (candidate.id === target || candidate.name === target),
    )
    return member ? { id: member.id, name: member.name } : undefined
  }
  const boardTools = taskBoard
    ? createTeamBoardTools(taskBoard, {
        actor: taskBoard.rootActor,
        sessionId: root.sessionId,
        resolveAssignee,
      })
    : Object.freeze([])
  actorHost = createTeammateActorHost({
    workspace,
    root: { sessionId: root.sessionId, birth: root.birth },
    config,
    modelFactory,
    reportFact,
    ...(actorRoot !== undefined ? { actorRoot } : {}),
    ...(approveTool !== undefined ? { approveTool } : {}),
    ...(taskBoard !== undefined ? { taskBoard } : {}),
    ...(workspaceChecks !== undefined ? { workspaceChecks } : {}),
  })

  async function rehydrate() {
    const inspected = await supervisor.inspect()
    const restored = []
    for (const member of inspected.state.members) {
      if (member.id === rootId || member.parentId === null || member.status === 'dead' || member.status === 'accepted')
        continue
      if (!member.sessionId || !member.spawnOperationId) continue
      const receipt = await actorHost.ports.launchMember({
        type: 'launch-member',
        operationId: member.spawnOperationId,
        memberId: member.id,
        name: member.name,
        role: member.role,
        description: member.description,
        brief: member.brief,
        kind: 'fresh',
      })
      restored.push({ memberId: member.id, sessionId: receipt.sessionId })
    }
    // Pump outstanding durable effects against rehydrated actors. Existing dispatch records
    // prevent any already-confirmed or ambiguous effect from being repeated.
    await supervisor.execute()
    return restored
  }
  const restored = await rehydrate()

  function views(state) {
    return state.members.filter((member) => member.status !== 'dead').map(agentView)
  }

  async function commitRoot(builder) {
    let last
    for (let attempt = 0; attempt < 6; attempt++) {
      const { state } = await reader.read()
      const command = builder(state)
      const result = await supervisor.dispatch(rootActor, {
        ...command,
        expectedRevision: state.revision,
      })
      last = result
      if (result.status !== 'rejected' || result.code !== 'stale-revision') return result
    }
    return last
  }

  function spawn(input) {
    assertKeys(input, ['role', 'description', 'prompt', 'operationId'], ['name'])
    if (
      !isNonEmpty(input.role) ||
      !isNonEmpty(input.description) ||
      !isNonEmpty(input.prompt) ||
      !isNonEmpty(input.operationId) ||
      (input.name !== undefined && !isNonEmpty(input.name))
    )
      throw localFailure('TEAMMATE_REQUEST_INVALID', 'subagent 需要有效的 role、description、prompt。')
    return locked(async () => {
      const result = await commitRoot((state) => {
        let name = input.name
        if (name === undefined) {
          const used = new Set(state.members.map((member) => member.name))
          let sequence = 1
          while (used.has(`${input.role}-${sequence}`)) sequence++
          name = `${input.role}-${sequence}`
        }
        return {
          type: 'spawn',
          operationId: input.operationId,
          name,
          role: input.role,
          description: input.description,
          brief: input.prompt,
          kind: 'fresh',
        }
      })
      if (result.status === 'rejected') throw rejectedError(result)
      const member = (await reader.read()).state.members.find(
        (item) => item.spawnOperationId === input.operationId,
      )
      return deepFreeze({
        ...result,
        ...(member ? { member: agentView(member) } : {}),
      })
    })
  }

  function resolveTarget(state, target) {
    const live = state.members.filter((member) => member.status !== 'dead')
    const byId = live.find((member) => member.id === target)
    if (byId) return { command: { kind: 'id', id: byId.id }, member: byId }
    const byName = live.find((member) => member.name === target)
    return { command: { kind: 'name', name: target }, member: byName }
  }

  function send(input) {
    assertKeys(input, ['target', 'message', 'messageId'])
    if (!isNonEmpty(input.target) || !isNonEmpty(input.message) || !isNonEmpty(input.messageId))
      throw localFailure('TEAMMATE_REQUEST_INVALID', 'send_message 需要有效的 target 與 message。')
    return locked(async () => {
      let resolved
      const result = await commitRoot((state) => {
        resolved = resolveTarget(state, input.target)
        return {
          type: 'send',
          messageId: input.messageId,
          target: resolved.command,
          body: input.message,
        }
      })
      if (result.status === 'rejected') throw rejectedError(result)
      const member = result.state.members.find((item) => item.id === resolved.member?.id)
      return deepFreeze({
        ...result,
        ...(member ? { targetMember: agentView(member) } : {}),
      })
    })
  }

  function interrupt(input) {
    assertKeys(input, ['target', 'requestId'])
    if (!isNonEmpty(input.target) || !isNonEmpty(input.requestId))
      throw localFailure('TEAMMATE_REQUEST_INVALID', 'interrupt_agent 需要有效的 target。')
    return locked(async () => {
      let resolved
      const result = await commitRoot((state) => {
        resolved = resolveTarget(state, input.target)
        return { type: 'interrupt', requestId: input.requestId, target: resolved.command }
      })
      if (result.status === 'rejected') throw rejectedError(result)
      const member = result.state.members.find((item) => item.id === resolved.member?.id)
      const interruptState = result.state.interrupts.find((item) => item.requestId === input.requestId)
      return deepFreeze({
        ...result,
        ...(member ? { targetMember: agentView(member) } : {}),
        ...(interruptState ? { interrupt: interruptState } : {}),
      })
    })
  }

  async function listAgents() {
    const { state } = await reader.read()
    return deepFreeze({
      root: agentView(state.members.find((member) => member.id === rootId)),
      agents: views(state),
      revision: state.revision,
    })
  }

  async function waitAgent(input, timing = {}) {
    assertKeys(input, [], ['targets', 'timeoutMs'])
    const targets = input.targets
    if (targets !== undefined && (!Array.isArray(targets) || targets.some((item) => !isNonEmpty(item))))
      throw localFailure('TEAMMATE_REQUEST_INVALID', 'targets 必須是隊友名稱或 ID 陣列。')
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS)
      throw localFailure('TEAMMATE_REQUEST_INVALID', 'timeoutMs 必須是 0 至 300000 的整數。')
    const sleep = timing.sleep ?? defaultSleep
    const pollMs = timing.pollMs ?? DEFAULT_POLL_MS
    const now = timing.now ?? Date.now
    if (typeof sleep !== 'function' || typeof now !== 'function' || !Number.isSafeInteger(pollMs) || pollMs < 1)
      throw new TypeError('waitAgent timing ports are invalid.')
    const deadline = now() + timeoutMs
    for (;;) {
      const { state } = await reader.read()
      const live = state.members.filter((member) => member.status !== 'dead')
      let selected
      if (targets !== undefined && targets.length) {
        selected = targets.map((target) => live.find((member) => member.id === target || member.name === target))
        if (selected.some((member) => !member))
          throw localFailure('TEAMMATE_TARGET_NOT_FOUND', '找不到指定的隊友。')
      } else {
        selected = live.filter((member) => member.id !== rootId)
      }
      const ids = new Set(selected.map((member) => member.id))
      const pending = pendingMessages(state, rootId).filter(
        (message) => !(targets !== undefined && targets.length) || ids.has(message.from),
      )
      const agents = selected.map(agentView)
      const targeted = targets !== undefined && targets.length > 0
      const quiescent = targeted && selected.every((member) => member.status !== 'running' && member.status !== 'accepted')
      const ready = pending.length > 0 || quiescent
      const expired = now() >= deadline
      if (ready || timeoutMs === 0 || expired) {
        return deepFreeze({
          timedOut: !ready && (timeoutMs === 0 || expired),
          messages: pending,
          agents,
          revision: state.revision,
        })
      }
      await sleep(Math.max(1, Math.min(pollMs, deadline - now())))
    }
  }

  async function inspect() {
    const inspected = await supervisor.inspect()
    return deepFreeze({
      ...inspected,
      root: agentView(inspected.state.members.find((member) => member.id === rootId)),
      agents: views(inspected.state),
    })
  }

  let closing
  function close() {
    closing ??= actorHost.close()
    return closing
  }

  return Object.freeze({
    root: identity,
    rootActor,
    restored,
    spawn,
    send,
    interrupt,
    listAgents,
    waitAgent,
    inspect,
    taskBoard: taskBoard ?? null,
    boardTools,
    close,
  })
}
