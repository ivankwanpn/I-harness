import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { COMMIT_LOG_GENERATION, decodeCommit, generationPath } from '@ih-neo/session-commit-log'
import {
  TEAM_BOARD_DEFAULT_MAX_TASKS,
  createTeamBoard,
  getTeamBoardTask,
  listTeamBoardTasks,
  transitionTeamBoard,
} from '@ih-neo/agent-team'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

/** Feature-journal kind for the canonical pure shared task-board events. */
export const TEAM_BOARD_JOURNAL_KIND = 'ih-neo/team-board'

const invalidJournal = () =>
  localFailure('TEAM_BOARD_JOURNAL_INVALID', '無法核對共享任務板日誌的版本、設定或事件。')
const invalidActor = (message) => localFailure('TEAM_BOARD_ACTOR_INVALID', message)

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmpty = (value) => typeof value === 'string' && value.length > 0
const isPositiveSafeInteger = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isIdentityText = (value) =>
  typeof value === 'string' &&
  value.isWellFormed() &&
  value.length > 0 &&
  value.trim() === value &&
  !/[\x00-\x1f\x7f]/.test(value)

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

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Stable commit-log id bound to one root session birth. */
export function teamBoardJournalId(sessionId, birth) {
  if (!isNonEmpty(sessionId) || !isNonEmpty(birth))
    throw new TypeError('teamBoardJournalId requires non-empty sessionId and birth.')
  return digest([TEAM_BOARD_JOURNAL_KIND, sessionId, birth])
}

function readConfig(sessionId, config) {
  if (!isRecord(config)) throw new TypeError('team board config must be an object.')
  const allowed = new Set(['rootId', 'rootName', 'rootSessionId', 'maxTasks'])
  if (Object.keys(config).some((key) => !allowed.has(key)))
    throw new TypeError('team board config contains unsupported fields.')
  if (!isIdentityText(config.rootId))
    throw new TypeError('team board config.rootId must be a nonblank trimmed identity string.')
  if (config.rootSessionId !== undefined && config.rootSessionId !== sessionId)
    throw new TypeError('team board config.rootSessionId must equal the local sessionId.')
  const rootName = config.rootName ?? 'lead'
  if (!isIdentityText(rootName))
    throw new TypeError('team board config.rootName must be a nonblank trimmed name.')
  const maxTasks = config.maxTasks ?? TEAM_BOARD_DEFAULT_MAX_TASKS
  if (!isPositiveSafeInteger(maxTasks))
    throw new TypeError('team board config.maxTasks must be a positive safe integer.')
  return Object.freeze({ rootId: config.rootId, rootName, maxTasks })
}

/**
 * Passive read of one persisted board. It only reads the commit-log generation
 * file: it never creates directories, locks, journals, coordinators or events.
 * Returns null when the board journal does not exist; corrupt/noncanonical
 * journals throw TEAM_BOARD_JOURNAL_INVALID.
 */
export async function readTeamBoardPassive(root, options) {
  if (!isNonEmpty(root) || typeof root !== 'string')
    throw new TypeError('team board passive read requires a root path.')
  if (!isRecord(options)) throw new TypeError('team board passive read requires options.')
  const { sessionId, birth, config } = options
  if (!isNonEmpty(sessionId) || !isNonEmpty(birth))
    throw new TypeError('team board passive read requires non-empty sessionId and birth.')
  const effective = readConfig(sessionId, config)
  const header = {
    kind: TEAM_BOARD_JOURNAL_KIND,
    schema: 1,
    sessionId,
    birth,
    rootId: effective.rootId,
    rootName: effective.rootName,
    config: { maxTasks: effective.maxTasks },
  }
  let text
  try {
    text = await readFile(
      generationPath(root, teamBoardJournalId(sessionId, birth), COMMIT_LOG_GENERATION),
      'utf8',
    )
  } catch (cause) {
    if (cause?.code === 'ENOENT') return null
    throw invalidJournal()
  }
  try {
    if (!text.endsWith('\n')) throw new Error('torn journal')
    const records = text
      .slice(0, -1)
      .split('\n')
      .map((line) => decodeCommit(line))
    if (!records.length) throw new Error('empty journal')
    let previous
    let state = createTeamBoard({ maxTasks: effective.maxTasks })
    records.forEach((record, index) => {
      if (record.seq !== index + 1 || record.prev !== (index === 0 ? '0'.repeat(64) : previous))
        throw new Error('broken journal chain')
      previous = record.digest
      if (record.entries.length || record.ops.length !== 1) throw new Error('invalid row')
      const op = record.ops[0]
      if (index === 0) {
        if (op.kind !== 'header' || !isDeepStrictEqual(op.value, header)) throw new Error('invalid header')
        return
      }
      if (op.kind !== 'meta' || !isRecord(op.patch) || !isRecord(op.patch.value)) throw new Error('invalid row')
      const event = op.patch.value
      if (event.revision !== index) throw new Error('invalid revision')
      const result = transitionTeamBoard(state, event.command)
      if (result.kind !== 'applied' || !isDeepStrictEqual(result.event, event)) throw new Error('noncanonical event')
      state = result.state
    })
    return deepFreeze({
      revision: state.revision,
      maxTasks: state.maxTasks,
      tasks: listTeamBoardTasks(state),
    })
  } catch {
    throw invalidJournal()
  }
}

/**
 * Durable local-session task-board service. The feature journal stores only
 * canonical pure agent-team TeamBoardEvent values. The root lead actor is bound
 * to config.rootId/rootName; child actors come from host-authenticated member
 * context and can never acquire lead authority through an actor or model field.
 */
export function createTeamBoardService(storage, root, options) {
  if (!isNonEmpty(root) || typeof root !== 'string')
    throw new TypeError('team board service requires a root path.')
  if (!isRecord(options)) throw new TypeError('team board service requires options.')
  const { sessionId, birth, config, authorize, onChanged } = options
  if (!isNonEmpty(sessionId) || !isNonEmpty(birth))
    throw new TypeError('team board service requires non-empty sessionId and birth.')
  if (authorize !== undefined && typeof authorize !== 'function')
    throw new TypeError('team board service authorize must be a function.')
  if (onChanged !== undefined && typeof onChanged !== 'function')
    throw new TypeError('team board service onChanged must be a function.')
  const effective = readConfig(sessionId, config)
  const header = deepFreeze({
    kind: TEAM_BOARD_JOURNAL_KIND,
    schema: 1,
    sessionId,
    birth,
    rootId: effective.rootId,
    rootName: effective.rootName,
    config: { maxTasks: effective.maxTasks },
  })
  const journal = featureJournal(storage, root, teamBoardJournalId(sessionId, birth), header)
  const rootActor = Object.freeze({
    id: effective.rootId,
    name: effective.rootName,
    lead: true,
  })

  function restore(rows, decode) {
    let state = createTeamBoard({ maxTasks: effective.maxTasks })
    const events = []
    for (let index = 0; index < rows.length; index++) {
      const event = decode(rows[index])
      if (!isRecord(event) || event.revision !== index + 1) throw invalidJournal()
      const result = transitionTeamBoard(state, event.command)
      if (result.kind !== 'applied' || result.event.revision !== index + 1 || !isDeepStrictEqual(result.event, event))
        throw invalidJournal()
      state = result.state
      events.push(result.event)
    }
    return deepFreeze({ state, events, revision: state.revision })
  }

  function normalizeActor(input) {
    if (!isRecord(input) || Object.keys(input).some((key) => !['id', 'name', 'lead'].includes(key)))
      throw invalidActor('共享任務板操作需要主機認證的 actor。')
    if (!isIdentityText(input.id))
      throw invalidActor('共享任務板 actor.id 必須是有效識別字。')
    if (input.id === effective.rootId) return rootActor
    if (input.lead === true)
      throw invalidActor('只有根會話的 Lead actor 可以具有 Lead 權限。')
    if (input.lead !== undefined && input.lead !== false)
      throw invalidActor('共享任務板 actor.lead 必須是布林值。')
    if (input.name !== undefined && !isIdentityText(input.name))
      throw invalidActor('共享任務板 actor.name 必須是有效顯示名稱。')
    return Object.freeze({
      id: input.id,
      ...(input.name !== undefined ? { name: input.name } : {}),
      lead: false,
    })
  }

  function actorForMember(input) {
    if (!isRecord(input) || Object.keys(input).some((key) => !['id', 'name'].includes(key)))
      throw invalidActor('隊友 actor 必須由主機提供 member {id,name}。')
    if (!isIdentityText(input.id) || !isIdentityText(input.name))
      throw invalidActor('隊友 actor 需要有效的 member id 與 name。')
    if (input.id === effective.rootId)
      throw invalidActor('根會話必須使用 rootActor，而不是隊友 actor。')
    return Object.freeze({ id: input.id, name: input.name, lead: false })
  }

  async function read() {
    return journal.read((rows, decode) => restore(rows, decode))
  }

  async function state() {
    return (await read()).state
  }

  async function list() {
    return listTeamBoardTasks(await state())
  }

  async function get(taskId) {
    return getTeamBoardTask(await state(), taskId)
  }

  /**
   * Serialized read-decide-append against the durable journal. The actor is
   * host-authenticated; expectedRevision/expectedTaskRevision remain ordinary
   * compare-and-set inputs checked by the pure board before anything is written.
   */
  async function transition(actorInput, commandInput) {
    const actor = normalizeActor(actorInput)
    if (!isRecord(commandInput) || Object.hasOwn(commandInput, 'actor'))
      throw localFailure('TEAM_BOARD_REQUEST_INVALID', '共享任務板指令不得由呼叫者提供 actor。')
    const command = { ...commandInput, actor }
    let outcome
    await journal.change((rows, decode) => {
      const current = restore(rows, decode)
      const result = transitionTeamBoard(current.state, command)
      outcome = result
      return result.kind === 'applied' ? result.event : undefined
    }, authorize)
    if (outcome?.kind === 'applied' && onChanged !== undefined) {
      try {
        await onChanged(
          Object.freeze({
            sessionId,
            birth,
            revision: outcome.state.revision,
            event: outcome.event,
          }),
        )
      } catch {
        // The journal append already committed; a notification failure must not
        // turn an applied transition into a false rejection or replay the write.
      }
    }
    return outcome
  }

  return Object.freeze({
    sessionId,
    rootActor,
    actorForMember,
    read,
    state,
    list,
    get,
    transition,
  })
}
