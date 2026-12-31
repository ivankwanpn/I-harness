import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { deriveCapabilities } from '@ih-neo/teammates'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import {
  WORKSPACE_CHECK_TOOL_NAME,
  WORKSPACE_CHECK_UNCONFINED_WARNING,
  validateCheckCatalog,
} from '@ih-neo/workspace-checks'
import {
  CONFINED_SNAPSHOT_CHECK_TOOL_NAME,
  CONFINED_SNAPSHOT_CHECK_WARNING,
  CONFINED_SNAPSHOT_COMMAND_TOOL_NAME,
  CONFINED_SNAPSHOT_COMMAND_WARNING,
  createConfinedSnapshotCheckRuntimeFromEnv,
} from './confined-snapshot-check-host.mjs'
import { featureJournal } from './feature-journal.mjs'
import { boundFeatureJournal } from './bound-journal.mjs'
import { localFailure } from './resource.mjs'
import { completionUsage } from './teammate-usage.mjs'
import { createTeammateProgressTool } from './teammate-progress.mjs'
import { checkedWorkspaceFiles, turnVerification, workspaceCheckResult } from './teammate-verification.mjs'
import { nativeWorkspaceChecks } from './discover-workspace-checks.mjs'
import {
  TEAM_BOARD_MUTATE_TOOL_NAMES,
  TEAM_BOARD_READ_TOOL_NAMES,
  TEAM_BOARD_TOOL_NAMES,
  createTeamBoardTools,
} from './team-board-tools.mjs'

const ACTOR_BINDING_KIND = 'ih-neo/teammates-actor'
const HOST_ORIGIN = Object.freeze({ kind: 'host', purpose: 'teammate' })
export function normalizeTeammateMaxOutputTokens(value) {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value < 1)
    throw new TypeError('teammates maxOutputTokens must be a positive safe integer.')
  return value
}
const roleBriefs = Object.freeze({
  architect: 'Design across modules. Identify interfaces, dependencies, tradeoffs and acceptance checks. Do not edit.',
  implementer: 'Use available edit tools only for the assigned changes. If editing is unavailable, report the limitation. Preserve concurrent edits. Reread on version conflicts and report what was actually verified.',
  test_engineer: 'Verify acceptance and regressions. No edits or arbitrary commands. Report check ID, file versions (flag changes or unknowns), exit code and failure details. Task completion is not proof.',
  reviewer: 'Independently review the changes and evidence. Report concrete findings with file locations and impact first. Static review only. Flag missing verification.',
  diagnostician: 'Reproduce and isolate the cause using available evidence and offered checks. Explain what was observed, what is inferred and how to verify a fix. Do not edit.',
})
function roleInstructions(role, canReport, hasChecks) {
  return 'Your role is ' + role + '. ' + roleBriefs[role] +
    (hasChecks ? ' Run only offered checks or snapshot commands with approval.' : ' No executable checks are offered to you.') +
    ' Respect denials. Mark missing checks unrun with reasons; ask the lead to verify or reassign. Static review is not a test run.' +
    ' Do not delegate. Report evidence and risks. Diagnose repeated failures. Never claim unrun checks passed.' +
    (canReport ? ' Continue independent work. Use send_message only for blockers or interim findings. Your final answer is delivered automatically.' : '')
}

export function teammateTurnVerification(role, history, inputId, start) {
  if (role !== 'test_engineer' && role !== 'diagnostician') return
  const result = turnVerification(history, inputId, start)
  return role === 'test_engineer' || result?.checks.some(check => check.exitCode !== null) ? result : undefined
}

const WRITE_TOOLS = new Set(['create_workspace_file', 'edit_workspace_file'])
const READ_TOOLS = new Set(['read_file', 'read_files', 'read_git_changes'])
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

const workspaceCheckApproved = (decision) => decision === true || decision === 'allow'

function checkIdFromModelArgs(args) {
  if (!isRecord(args)) return null
  const keys = Object.keys(args)
  if (keys.length !== 1 || keys[0] !== 'checkId' || typeof args.checkId !== 'string' || !args.checkId) return null
  return args.checkId
}

function commandIdFromModelArgs(args) {
  if (!isRecord(args)) return null
  const keys = Object.keys(args)
  if (keys.length !== 1 || keys[0] !== 'commandId' || typeof args.commandId !== 'string' || !args.commandId) return null
  return args.commandId
}

function checkIdFromCall(call) {
  try {
    return checkIdFromModelArgs(JSON.parse(call.argumentsJson))
  } catch {
    return null
  }
}

function commandIdFromCall(call) {
  try {
    return commandIdFromModelArgs(JSON.parse(call.argumentsJson))
  } catch {
    return null
  }
}

/**
 * Normalize the explicitly supplied ordinary-workspace check pilot configuration.
 * A declared empty catalog or role list disables checks, including native requests.
 */
function normalizeWorkspaceChecks(value, workspace) {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new TypeError('teammate actor host workspaceChecks must be an object.')
  const allowed = new Set(['runner', 'catalog', 'roles', 'approve'])
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw new TypeError(`workspaceChecks contains unsupported field "${key}".`)
  const { runner, catalog: suppliedCatalog, roles: rawRoles, approve } = value
  if (
    !isRecord(runner) ||
    typeof runner.catalog !== 'function' ||
    typeof runner.run !== 'function' ||
    typeof runner.approvalRequestFor !== 'function' ||
    !isNonEmpty(runner.workspace)
  )
    throw new TypeError('workspaceChecks.runner must be a runner created by @ih-neo/workspace-checks.')
  let canonicalWorkspace
  try {
    canonicalWorkspace = realpathSync.native(workspace.workspace)
  } catch {
    throw new TypeError('teammate actor host workspace must resolve to a real directory for workspaceChecks.')
  }
  if (runner.workspace !== canonicalWorkspace)
    throw new TypeError('workspaceChecks.runner must be pinned to the same ordinary workspace as the actor host.')
  const catalog = validateCheckCatalog(runner.catalog())
  if (suppliedCatalog !== undefined) {
    const declared = validateCheckCatalog(suppliedCatalog)
    if (!isDeepStrictEqual(declared, catalog))
      throw new TypeError('workspaceChecks.catalog must exactly equal the runner catalog.')
  }
  const roles = rawRoles ?? []
  if (!Array.isArray(roles) || roles.some((role) => !isNonEmpty(role) || !role.isWellFormed()))
    throw new TypeError('workspaceChecks.roles must be an array of role names.')
  if (approve !== undefined && typeof approve !== 'function')
    throw new TypeError('workspaceChecks.approve must be a function when supplied.')
  const uniqueRoles = Object.freeze([...new Set(roles)])
  const enabled = catalog.length > 0 && uniqueRoles.length > 0
  return Object.freeze({ runner, catalog, roles: uniqueRoles, approve, enabled })
}

/**
 * Normalize the separate, operator-approved confined snapshot check pilot. It has its own runtime,
 * catalog and role list and never shares runner, approval or fallback with unconfined workspaceChecks.
 */
function normalizeConfinedSnapshotChecks(value) {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new TypeError('teammate actor host confinedSnapshotChecks must be an object.')
  const allowed = new Set(['runner', 'roles', 'approve'])
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw new TypeError(`confinedSnapshotChecks contains unsupported field "${key}".`)
  const { runner, roles: rawRoles, approve } = value
  if (
    !isRecord(runner) ||
    runner.kind !== 'confined-snapshot-check-runtime' ||
    runner.enabled !== true ||
    typeof runner.catalog !== 'function' ||
    typeof runner.run !== 'function' ||
    typeof runner.approvalRequestFor !== 'function' ||
    !isNonEmpty(runner.workspace)
  )
    throw new TypeError('confinedSnapshotChecks.runner must be a runtime created by createConfinedSnapshotCheckRuntime.')
  const catalog = runner.catalog()
  if (!Array.isArray(catalog) || catalog.some((check) => !isRecord(check) || !isNonEmpty(check.id) || !isNonEmpty(check.title) || !isNonEmpty(check.entry)))
    throw new TypeError('confinedSnapshotChecks runner catalog is invalid.')
  const commands = typeof runner.commandCatalog === 'function' ? runner.commandCatalog() : []
  if (!Array.isArray(commands) || commands.some((entry) => !isRecord(entry) || !isNonEmpty(entry.id) || !isNonEmpty(entry.title) || !isNonEmpty(entry.command)))
    throw new TypeError('confinedSnapshotChecks runner command catalog is invalid.')
  if (
    commands.length > 0 &&
    (typeof runner.commandApprovalRequestFor !== 'function' || typeof runner.runCommand !== 'function')
  )
    throw new TypeError('confinedSnapshotChecks runner command support is incomplete.')
  const roles = rawRoles ?? []
  if (!Array.isArray(roles) || roles.some((role) => !isNonEmpty(role)))
    throw new TypeError('confinedSnapshotChecks.roles must be an array of role names.')
  if (approve !== undefined && typeof approve !== 'function')
    throw new TypeError('confinedSnapshotChecks.approve must be a function when supplied.')
  const uniqueRoles = Object.freeze([...new Set(roles)])
  return Object.freeze({ runner, catalog: Object.freeze([...catalog]), commands: Object.freeze([...commands]), roles: uniqueRoles, approve, enabled: (catalog.length > 0 || commands.length > 0) && uniqueRoles.length > 0 })
}

function createConfinedSnapshotCheckTool(runner, checks, sessionId) {
  const ids = checks.map((check) => check.id)
  const listed = checks.map((check) => `${check.id}: ${check.title}${check.description ? ` — ${check.description}` : ''}`).join(' | ')
  return {
    effect: 'execute',
    requiresLiveAdmission: true,
    confirmEachCall: true,
    definition: {
      name: CONFINED_SNAPSHOT_CHECK_TOOL_NAME,
      description:
        'Run ONE operator-approved confined snapshot check by checkId. The host runs a fixed entry from its pinned committed snapshot tar in a read-only, network-isolated guest and returns a structured receipt. Every invocation requires fresh human approval. ' +
        `${CONFINED_SNAPSHOT_CHECK_WARNING} Available checks: ${listed}`,
      inputSchema: {
        type: 'object',
        properties: {
          checkId: {
            type: 'string',
            enum: ids,
            description: 'Exact catalog id of the only confined snapshot check to run. No command, arguments, cwd, env, path, runtime or timeout may be supplied.',
          },
        },
        required: ['checkId'],
        additionalProperties: false,
      },
    },
    async execute(args, ctx) {
      if (!isRecord(ctx) || ctx.sessionId !== sessionId)
        return { errorCode: 'CONFINED_SNAPSHOT_CHECK_SESSION_MISMATCH', content: 'This confined snapshot check tool can only be used by its bound child session.' }
      if (ctx.signal?.aborted) return { errorCode: 'CONFINED_SNAPSHOT_CHECK_ABORTED', content: 'The confined snapshot check call was cancelled.' }
      const checkId = checkIdFromModelArgs(args)
      if (checkId === null || !ids.includes(checkId))
        return {
          errorCode: 'INVALID_CONFINED_SNAPSHOT_CHECK_ARGUMENT',
          content: 'run_confined_snapshot_check accepts exactly {"checkId":"<listed catalog id>"} and no command, arguments, env, cwd, path, runtime, timeout or shell fields.',
        }
      try {
        return { content: JSON.stringify(await runner.run(checkId, { signal: ctx.signal })) }
      } catch (error) {
        return { errorCode: 'CONFINED_SNAPSHOT_CHECK_RUN_FAILED', content: 'The confined snapshot check runner failed without falling back to an unconfined command.' }
      }
    },
  }
}

function createConfinedSnapshotCommandTool(runner, commands, sessionId) {
  const ids = commands.map((command) => command.id)
  const listed = commands.map((command) => `${command.id}: ${command.title}`).join(' | ')
  return {
    effect: 'execute',
    requiresLiveAdmission: true,
    confirmEachCall: true,
    definition: {
      name: CONFINED_SNAPSHOT_COMMAND_TOOL_NAME,
      description:
        'Run ONE operator-approved confined snapshot shell command by commandId. The host runs the fixed operator-authored sh command from its pinned committed snapshot tar in the read-only, network-isolated guest with stdin closed and returns a structured receipt. Every invocation requires fresh human approval. ' +
        `${CONFINED_SNAPSHOT_COMMAND_WARNING} Available commands: ${listed}`,
      inputSchema: {
        type: 'object',
        properties: {
          commandId: {
            type: 'string',
            enum: ids,
            description: 'Exact catalog id of the only confined snapshot command to run. No command, arguments, cwd, env, stdin, path, runtime or timeout may be supplied.',
          },
        },
        required: ['commandId'],
        additionalProperties: false,
      },
    },
    async execute(args, ctx) {
      if (!isRecord(ctx) || ctx.sessionId !== sessionId)
        return { errorCode: 'CONFINED_SNAPSHOT_COMMAND_SESSION_MISMATCH', content: 'This confined snapshot command tool can only be used by its bound child session.' }
      if (ctx.signal?.aborted) return { errorCode: 'CONFINED_SNAPSHOT_COMMAND_ABORTED', content: 'The confined snapshot command call was cancelled.' }
      const commandId = commandIdFromModelArgs(args)
      if (commandId === null || !ids.includes(commandId))
        return {
          errorCode: 'INVALID_CONFINED_SNAPSHOT_COMMAND_ARGUMENT',
          content: 'run_confined_snapshot_command accepts exactly {"commandId":"<listed catalog id>"} and no command, arguments, env, cwd, stdin, path, runtime, timeout or shell fields.',
        }
      try {
        return { content: JSON.stringify(await runner.runCommand(commandId, { signal: ctx.signal })) }
      } catch (error) {
        return { errorCode: 'CONFINED_SNAPSHOT_COMMAND_RUN_FAILED', content: 'The confined snapshot command runner failed without falling back to an unconfined command.' }
      }
    },
  }
}

/** Model-facing adapter. It accepts exactly one catalog id and can never choose argv, cwd, env or timeout. */
function createWorkspaceCheckTool(runner, checks, sessionId, log, workspace) {
  const ids = checks.map((check) => check.id)
  const listed = checks
    .map((check) => `${check.id}: ${check.title}${check.description ? ` — ${check.description}` : ''}`)
    .join(' | ')
  return {
    effect: 'execute',
    requiresLiveAdmission: true,
    confirmEachCall: true,
    definition: {
      name: WORKSPACE_CHECK_TOOL_NAME,
      description:
        'Request ONE listed ordinary-workspace check by checkId. Every invocation needs one approval (lead or human) and returns a structured process receipt. Read changed files first. Observed versions are not coverage. ' +
        `${WORKSPACE_CHECK_UNCONFINED_WARNING} Available checks: ${listed}`,
      inputSchema: {
        type: 'object',
        properties: {
          checkId: {
            type: 'string',
            enum: ids,
            description: 'Exact catalog id of the only check to run. No command, arguments, cwd, env or timeout may be supplied.',
          },
        },
        required: ['checkId'],
        additionalProperties: false,
      },
    },
    async execute(args, ctx) {
      if (!isRecord(ctx) || ctx.sessionId !== sessionId)
        return { errorCode: 'WORKSPACE_CHECK_SESSION_MISMATCH', content: 'This workspace check tool can only be used by its bound child session.' }
      if (ctx.signal?.aborted) return { errorCode: 'WORKSPACE_CHECK_ABORTED', content: 'The workspace check call was cancelled.' }
      const checkId = checkIdFromModelArgs(args)
      if (checkId === null || !ids.includes(checkId))
        return {
          errorCode: 'INVALID_WORKSPACE_CHECK_ARGUMENT',
          content: 'run_workspace_check accepts exactly {"checkId":"<listed catalog id>"} and no command, arguments, env, cwd, timeout, shell or model fields.',
        }
      try {
        // A race invalidates the version evidence, not the process outcome.
        // Never rerun an operator command to re-establish a missing pin.
        const confirm = await checkedWorkspaceFiles(openTextEventHistory(log), ctx, runner.workspace,
          key => workspace.ptcRuns(sessionId, log.records()[0].digest).recover(log, key),
        ).catch(() => undefined)
        const receipt = await runner.run(checkId, { signal: ctx.signal })
        return workspaceCheckResult(receipt, await confirm?.().catch(() => undefined))
      } catch (error) {
        return { errorCode: 'WORKSPACE_CHECK_RUN_FAILED', content: errorText(error, 'Workspace check runner failed.') }
      }
    },
  }
}

const TERMINAL_FACT = Object.freeze({
  completed: 'turn-completed',
  failed: 'turn-failed',
  stopped: 'turn-stopped',
  cancelled: 'turn-stopped',
  interrupted: 'turn-interrupted',
})

/** Pure status -> host terminal fact type map, shared with passive recovery inspection. */
export const TEAMMATE_ACTOR_TERMINAL_FACTS = TERMINAL_FACT

/** Deterministic child session id derived only from the root identity and member id. */
export function teammateChildSessionId(root, memberId) {
  if (!isRecord(root) || !isNonEmpty(root.sessionId) || !isNonEmpty(root.birth) || !isNonEmpty(memberId))
    throw new TypeError('teammateChildSessionId requires root {sessionId,birth} and a member id.')
  return (
    'teammates-' +
    sha(JSON.stringify(['ih-neo/teammates-child/v1', root.sessionId, root.birth, memberId])).slice(0, 32)
  )
}

/** Build the bounded, pure-JSON terminal summary used by live actors and passive recovery. */
export function summarizeTeammateTurn(settled, usage, limits, verification) {
  const failureCode =
    settled.status === 'failed' && typeof settled.code === 'string' && settled.code.length > 0
      ? settled.code
      : null
  const body = {
    status: settled.status,
    answer: typeof settled.answer === 'string' ? settled.answer : null,
    ...(failureCode !== null ? { code: failureCode } : {}),
    usage: completionUsage(usage),
    ...(verification && { verification }),
  }
  const max = Math.min(limits?.maxSummaryChars ?? 8192, limits?.maxMessageChars ?? 16384)
  let text = JSON.stringify(body)
  // Prefer the answer to optional counters in a small mailbox. Count JSON
  // escaping and never discard an entire answer because of a quote or emoji.
  if (text.length > max && body.usage.scope === 'turn') {
    body.usage = completionUsage({ ...body.usage, scope: undefined })
    text = JSON.stringify(body)
  }
  // A host can configure a tiny mailbox. Never lose the terminal receipt
  // or reduce a partial list to a misleading "no checks" claim.
  if (text.length > max && verification &&
      JSON.stringify({ ...body, answer: null }).length + 64 > max) {
    delete body.verification
    text = JSON.stringify(body)
  }
  if (text.length > max && body.answer) {
    let lo = 0, hi = Math.min(max, body.answer.length)
    const clipped = n => JSON.stringify({ ...body, answer: body.answer.slice(0, n).replace(/[\ud800-\udbff]$/, '') + '…' })
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (clipped(mid).length <= max) lo = mid
      else hi = mid - 1
    }
    text = clipped(lo)
  }
  if (text.length > max) text = JSON.stringify({ ...body, answer: undefined })
  if (text.length > max || !isText(text)) throw localFailure('TEAMMATE_ACTOR_SUMMARY_TOO_LONG', '隊友回合摘要超出設定上限。')
  return text
}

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
  const outputTokenLimit = normalizeTeammateMaxOutputTokens(options.maxOutputTokens)
  const {
    workspace,
    root,
    config,
    modelFactory,
    reportFact,
    sendProgress,
    actorRoot,
    approveTool,
    taskBoard,
    workspaceChecks,
    confinedSnapshotChecks,
    confirmNativeWorkspaceCheck,
    stateRoot,
  } = options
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
  if (sendProgress !== undefined && typeof sendProgress !== 'function')
    throw new TypeError('teammate actor host sendProgress must be a function.')
  if (approveTool !== undefined && typeof approveTool !== 'function')
    throw new TypeError('teammate actor host approveTool must be a function.')
  if (
    taskBoard !== undefined &&
    (!isRecord(taskBoard) || typeof taskBoard.actorForMember !== 'function' || !taskBoard.rootActor)
  )
    throw new TypeError('teammate actor host taskBoard must be a shared task-board service.')
  const checkPilot = normalizeWorkspaceChecks(workspaceChecks, workspace)
  const confinedPilot = normalizeConfinedSnapshotChecks(confinedSnapshotChecks)
  if (confirmNativeWorkspaceCheck !== undefined && typeof confirmNativeWorkspaceCheck !== 'function')
    throw new TypeError('confirmNativeWorkspaceCheck must be a function.')
  // Native requests have no standing testExecute grant. The desktop decides
  // each exact command at execution time. Explicit catalogs always take priority.
  const nativeRoles = ['test_engineer', 'diagnostician'].filter(role => {
    const capabilities = roleCapabilities(role)
    return capabilities.includes('read') && capabilities.includes('search')
  })
  const nativeChecks = workspaceChecks === undefined && confinedSnapshotChecks === undefined &&
    !workspace.managedCommandIssue && nativeRoles.length && confirmNativeWorkspaceCheck
    ? nativeWorkspaceChecks(workspace, confirmNativeWorkspaceCheck)
    : undefined
  const canRequestCheck = role => !!nativeChecks && nativeRoles.includes(role)
  const bindingsRoot = actorRoot ?? path.join(workspace.root, '.teammate-actors')
  if (!isNonEmpty(bindingsRoot)) throw new TypeError('teammate actor host requires a bindings root.')
  if (!Array.isArray(config.rootAuthorizedCapabilities) || !Array.isArray(config.availableCapabilities)) {
    // Fail closed: absent host ceilings/availability derive no capabilities.
  }
  const actors = new Map()
  const releasing = new Map()
  const publishing = new Set()
  const terminalRecords = []
  let closed = false
  let closing
  let shuttingDown = false
  let shutdownPromise
  const lateCleanup = []

  async function defaultApprove(call, context, effect, info) {
    context.signal.throwIfAborted()
    if (call.name === CONFINED_SNAPSHOT_COMMAND_TOOL_NAME) {
      if (
        effect !== 'execute' ||
        !confinedPilot?.enabled ||
        !confinedPilot.commands.length ||
        !confinedPilot.approve ||
        !info?.capabilities?.includes('testExecute') ||
        !confinedPilot.roles.includes(info?.role) ||
        !info?.confinedSnapshotCommand
      )
        return 'deny'
      try {
        const decision = await confinedPilot.approve(info.confinedSnapshotCommand, { signal: context.signal })
        return workspaceCheckApproved(decision) ? 'allow' : 'deny'
      } catch {
        return 'deny'
      }
    }
    if (call.name === CONFINED_SNAPSHOT_CHECK_TOOL_NAME) {
      if (
        effect !== 'execute' ||
        !confinedPilot?.enabled ||
        !confinedPilot.approve ||
        !info?.capabilities?.includes('testExecute') ||
        !confinedPilot.roles.includes(info?.role) ||
        !info?.confinedSnapshotCheck
      )
        return 'deny'
      try {
        const decision = await confinedPilot.approve(info.confinedSnapshotCheck, { signal: context.signal })
        return workspaceCheckApproved(decision) ? 'allow' : 'deny'
      } catch {
        return 'deny'
      }
    }
    if (call.name === WORKSPACE_CHECK_TOOL_NAME) {
      // No implicit allow, no remembered grant and no full-access shortcut. Only the host's
      // explicitly injected fresh approval callback can confirm this unconfined execution.
      if (
        effect !== 'execute' ||
        !checkPilot?.enabled ||
        !checkPilot.approve ||
        !info?.capabilities?.includes('testExecute') ||
        !checkPilot.roles.includes(info?.role) ||
        !info?.workspaceCheck
      )
        return 'deny'
      try {
        const decision = await checkPilot.approve(info.workspaceCheck, { signal: context.signal })
        return workspaceCheckApproved(decision) ? 'allow' : 'deny'
      } catch {
        return 'deny'
      }
    }
    if (
      effect === 'read' &&
      ((READ_TOOLS.has(call.name) && info.capabilities.includes('read')) ||
        (SEARCH_TOOLS.has(call.name) && info.capabilities.includes('search')))
    )
      return 'allow'
    if (effect === 'write' && info.canEdit && WRITE_TOOLS.has(call.name)) return 'allow'
    if (effect === 'read' && TEAM_BOARD_READ_TOOL_NAMES.includes(call.name)) return 'allow'
    if (effect === 'write' && TEAM_BOARD_MUTATE_TOOL_NAMES.includes(call.name)) return 'allow'
    return 'deny'
  }

  async function terminalFact(actor, turn, settled) {
    const usage = await actor.loc.turnUsage(actor.log, turn.inputId, settled.start).catch(() => null)
    const verification = actor.role === 'test_engineer' || actor.role === 'diagnostician'
      ? teammateTurnVerification(actor.role, openTextEventHistory(actor.log), turn.inputId, settled.start)
      : undefined
    const summary = summarizeTeammateTurn(settled, usage, actor.limits, verification)
    const type = TERMINAL_FACT[settled.status]
    if (!type) throw localFailure('TEAMMATE_ACTOR_UNKNOWN_OUTCOME', '隊友回合沒有可回報的終止狀態。')
    return {
      verification,
      fact: { type, memberId: actor.memberId, turnId: turn.turnId, summary },
      info: {
        memberId: actor.memberId,
        role: actor.role,
        turnId: turn.turnId,
        inputId: turn.inputId,
        status: settled.status,
        answer: typeof settled.answer === 'string' ? settled.answer : null,
        code: typeof settled.code === 'string' ? settled.code : null,
        origin: settled.origin ?? null,
        usage: usage
          ? {
              ...completionUsage(usage),
              steps: usage.steps ?? null,
            }
          : null,
      },
    }
  }

  async function publishTerminal(actor, turn, settled) {
    if (turn.publishStarted) return undefined
    turn.publishStarted = true
    const { fact, info } = await terminalFact(actor, turn, settled)
    terminalRecords.push(Object.freeze({ ...info, fact: Object.freeze(fact) }))
    // A durable terminal fact can release the actor before its parent
    // delivery finishes. Keep that publication owned through host close.
    const pending = reportFact(fact, info)
    publishing.add(pending)
    try {
      const result = await pending
      if (result?.status === 'rejected') {
        throw localFailure('TEAMMATE_ACTOR_FACT_REJECTED', `隊友終止事實被拒絕：${result.code ?? 'unknown'}`)
      }
      return result
    } finally {
      publishing.delete(pending)
    }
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
      if (turn.abandoned) return
      if (turn.interruptRequested && !turn.shutdownRequested) return
      try {
        await publishTerminal(actor, turn, settled)
      } catch (error) {
        actor.errors.push(error)
      }
    })().finally(() => {
      turn.finished = true
      actor.checkRequests?.delete(turn.inputId)
      actor.turns.delete(turn.turnId)
    })
    turn.done = done
  }

  function sameBinding(left, right) {
    return isDeepStrictEqual(left, right)
  }

  function roleCapabilities(role) {
    // testExecute is advertised only when this host has an explicit, nonempty check pilot
    // (unconfined or confined) and only as a capability the host can enforce through a catalog tool.
    const enforceableCapabilities = checkPilot?.enabled || confinedPilot?.enabled
      ? [...TEAMMATE_ACTOR_CAPABILITIES, 'testExecute']
      : TEAMMATE_ACTOR_CAPABILITIES
    const available = Array.isArray(config.availableCapabilities)
      ? config.availableCapabilities.filter((capability) => enforceableCapabilities.includes(capability))
      : []
    return deriveCapabilities({
      role,
      rootAuthorized: Array.isArray(config.rootAuthorizedCapabilities)
        ? config.rootAuthorizedCapabilities
        : [],
      available,
    })
  }

  // Use the same role filters for the lead's preflight and the child registry.
  function offeredChecks(role, capabilities) {
    const canRun = capabilities.includes('testExecute')
    const ordinary = canRun && checkPilot?.enabled && checkPilot.roles.includes(role)
    const confined = canRun && confinedPilot?.enabled && confinedPilot.roles.includes(role)
    return {
      workspace: ordinary ? checkPilot.catalog : [],
      snapshot: confined ? confinedPilot.catalog : [],
      snapshotCommands: confined ? confinedPilot.commands : [],
    }
  }

  function describeRole(role) {
    const capabilities = roleCapabilities(role)
    const checks = offeredChecks(role, capabilities)
    if (canRequestCheck(role)) checks.workspace = nativeChecks.catalog()
    return {
      read: capabilities.includes('read'),
      search: capabilities.includes('search'),
      edit: capabilities.includes('edit'),
      checks: Object.fromEntries(Object.entries(checks).filter(([, entries]) => entries.length)
        .map(([kind, entries]) => [kind, entries.map(entry => entry.id)])),
    }
  }

  function bindingRecord(memberId, role, capabilities, childSessionId, canEdit) {
    return {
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
  }

  function bindingJournal(binding) {
    const id = sha(JSON.stringify(['ih-neo/teammates-actor-log/v1', root.sessionId, root.birth, binding.memberId]))
    return stateRoot !== undefined
      ? boundFeatureJournal(workspace.storage, bindingsRoot, id, binding, { stateRoot })
      : featureJournal(workspace.storage, bindingsRoot, id, binding)
  }

  async function bindChild(memberId, role, capabilities, childSessionId, canEdit) {
    const binding = bindingRecord(memberId, role, capabilities, childSessionId, canEdit)
    const journal = bindingJournal(binding)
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

  /**
   * Passive binding inspection for recovery: reads only the feature journal and
   * never opens the child session, creates an actor or calls modelFactory.
   */
  async function readBinding(member) {
    if (!isRecord(member) || !isNonEmpty(member.id) || typeof member.role !== 'string')
      return Object.freeze({ status: 'invalid', reason: 'Member identity is incomplete.' })
    const capabilities = roleCapabilities(member.role)
    const canEdit = capabilities.includes('edit')
    const childSessionId = teammateChildSessionId(root, member.id)
    const expected = bindingRecord(member.id, member.role, capabilities, childSessionId, canEdit)
    try {
      const rows = await bindingJournal(expected).read((raw, decode) => raw.map(decode))
      if (!rows.length) return Object.freeze({ status: 'missing' })
      const saved = rows.at(-1)
      if (!saved || !sameBinding(saved, expected))
        return Object.freeze({ status: 'invalid', reason: 'Actor binding does not match durable member identity.' })
      return Object.freeze({ status: 'valid', binding: Object.freeze({ ...expected }) })
    } catch {
      return Object.freeze({ status: 'invalid', reason: 'Actor binding journal is unreadable or corrupt.' })
    }
  }

  async function childModel(selection) {
    try {
      return await modelFactory(selection)
    } catch (cause) {
      const missingProfile = selection.previousBinding?.profile && cause?.code === 'PROFILE_MODEL_UNAVAILABLE'
      if (!selection.previousBinding || (cause?.code !== 'MODEL_BINDING_CHANGED' && !missingProfile)) throw cause
      // A changed or missing child route must not prevent the lead from opening. Core
      // restores each queued input from its own binding and records its outcome.
      // Keep new work on this child closed to any replacement route as well.
      return {
        binding: selection.previousBinding,
        async generate() { throw cause },
      }
    }
  }

  async function prepareCheckRequests(requests, inputIds, sessionId, log, signal, { restored, leadCheck } = {}) {
    const runner = await nativeChecks.open(signal, leadCheck)
    if (closed || shuttingDown) throw localFailure('TEAMMATE_ACTOR_CLOSED', '隊友 actor host 已關閉。')
    if (!runner) return
    const tool = createWorkspaceCheckTool(runner, runner.catalog(), sessionId, log, workspace)
    // Only the verified, unstarted inputs below may request this newly
    // discovered check after a restart. No approval survives the restart.
    if (restored) tool.requiresLiveAdmission = false
    for (const inputId of inputIds) requests.set(inputId, { runner, tool })
  }

  async function launchMember(effect, verifiedQueue, taskStarts = []) {
    if (closed || shuttingDown) throw localFailure('TEAMMATE_ACTOR_CLOSED', '隊友 actor host 已關閉。')
    if (!effect || effect.type !== 'launch-member')
      throw localFailure('TEAMMATE_ACTOR_BINDING_INVALID', 'launchMember 只接受 launch-member 效果。')
    // A follow-up can be admitted while its previous execution is closing.
    // Let that writer release its lock before reopening the same child.
    const priorClose = releasing.get(effect.memberId)
    if (priorClose) {
      await priorClose
      if (closed || shuttingDown) throw localFailure('TEAMMATE_ACTOR_CLOSED', '隊友 actor host 已關閉。')
    }
    const existing = actors.get(effect.memberId)
    if (existing) return { sessionId: existing.sessionId }
    const capabilities = roleCapabilities(effect.role)
    const checkRequests = canRequestCheck(effect.role) ? new Map() : undefined
    const canEdit = capabilities.includes('edit')
    const childSessionId = teammateChildSessionId(root, effect.memberId)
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
    // IDs come only from committed lead commands, never message text or the board.
    const newTasks = new Set(taskStarts)
    let run
    let queueController
    try {
      // Never redirect an existing teammate's history to a subsequently
      // selected role default. Reopen only its previously admitted model.
      const inputs = freshBinding ? [] : openTextEventHistory(log).inputs
      const prior = inputs.at(-1)
      queueController = new AbortController()
      // Opening core can immediately drain the queue. Only rebuild requests
      // for the exact assignments verified during the passive recovery pass.
      if (checkRequests && verifiedQueue?.length) {
        const queued = inputs.filter(input => input.status === 'queued' || input.status === 'started')
        if (queued.length !== verifiedQueue.length || queued.some((input, index) =>
          input.status !== 'queued' || input.origin?.kind !== HOST_ORIGIN.kind || input.origin.purpose !== HOST_ORIGIN.purpose ||
          input.inputId !== verifiedQueue[index].id || input.text !== verifiedQueue[index].body))
          throw localFailure('TEAMMATE_RECOVERY_CONFLICT', '隊友的待執行工作已變更，無法安全恢復。')
        const ids = queued.filter(input => input.approval === 'ask-all').map(input => input.inputId)
        if (ids.length) await prepareCheckRequests(checkRequests, ids, childSessionId, log, queueController.signal, { restored: true })
      }
      const rawModel = await childModel({
        ...(prior && { previousBinding: prior.binding ?? null }),
        memberId: effect.memberId,
        name: effect.name,
        role: effect.role,
        capabilities,
        sessionId: childSessionId,
        description: effect.description,
        brief: effect.brief,
        operationId: effect.operationId,
        kind: effect.kind,
        ...(outputTokenLimit !== undefined ? { maxOutputTokens: outputTokenLimit } : {}),
      })
      if (!rawModel || (typeof rawModel.generate !== 'function' && typeof rawModel.stream !== 'function'))
        throw new TypeError('modelFactory must return a TextModel with generate() or a stream client.')
      const model =
        outputTokenLimit === undefined || typeof rawModel !== 'object'
          ? rawModel
          : new Proxy(rawModel, {
              get(target, property, receiver) {
                if (property === 'binding' && target.binding && typeof target.binding === 'object')
                  return { ...target.binding, maxOutputTokens: outputTokenLimit }
                if (property === 'generate' && typeof target.generate === 'function')
                  return (request, ...rest) =>
                    target.generate.call(target, { ...request, maxOutputTokens: outputTokenLimit }, ...rest)
                const value = Reflect.get(target, property, receiver)
                return typeof value === 'function' ? value.bind(target) : value
              },
            })
      const checks = offeredChecks(effect.role, capabilities)
      const workspaceCheckAllowed = checks.workspace.length > 0
      const confinedSnapshotCheckAllowed = checks.snapshot.length > 0
      const confinedSnapshotCommandAllowed = checks.snapshotCommands.length > 0
      const allowedToolNames = new Set([
        ...(capabilities.includes('read') ? READ_TOOLS : []),
        ...(capabilities.includes('search') ? SEARCH_TOOLS : []),
        ...(capabilities.includes('edit') ? WRITE_TOOLS : []),
        ...TEAM_BOARD_TOOL_NAMES,
        ...(workspaceCheckAllowed ? [WORKSPACE_CHECK_TOOL_NAME] : []),
        ...(confinedSnapshotCheckAllowed ? [CONFINED_SNAPSHOT_CHECK_TOOL_NAME] : []),
        ...(confinedSnapshotCommandAllowed ? [CONFINED_SNAPSHOT_COMMAND_TOOL_NAME] : []),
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
      const workspaceCheckTools = workspaceCheckAllowed
        ? [createWorkspaceCheckTool(checkPilot.runner, checkPilot.catalog, childSessionId, log, workspace)]
        : []
      const confinedSnapshotCheckTools = confinedSnapshotCheckAllowed
        ? [createConfinedSnapshotCheckTool(confinedPilot.runner, confinedPilot.catalog, childSessionId)]
        : []
      const confinedSnapshotCommandTools = confinedSnapshotCommandAllowed
        ? [createConfinedSnapshotCommandTool(confinedPilot.runner, confinedPilot.commands, childSessionId)]
        : []
      const info = { memberId: effect.memberId, role: effect.role, capabilities, canEdit }
      const approve = approveTool ?? defaultApprove
      const progress = sendProgress && createTeammateProgressTool(root, effect.memberId, childSessionId, sendProgress)
      run = await loc.execute(log, model, {
        claimApproval: () => 'ask-all',
        queueSignal: queueController.signal,
        teammateReads: capabilities.includes('read'),
        // Include started inputs even if the task failed without a completed turn.
        // During cold startup core can drain a queued assignment before execute returns.
        teammateTaskStart(current) {
          if (!newTasks.size) return 0
          if (newTasks.has(current.inputId)) return current.start
          let floor = 0
          for (const id of newTasks) {
            const start = (run ? run.session.input(id) : inputs.find(i => i.inputId === id))?.start
            if (start && start <= current.start && start > floor) floor = start
          }
          return floor
        },
        ...(outputTokenLimit !== undefined ? { maxOutputTokens: outputTokenLimit } : {}),
        extraInstructions: roleInstructions(effect.role, !!progress, !!checkRequests || workspaceCheckAllowed || confinedSnapshotCheckAllowed || confinedSnapshotCommandAllowed),
        // Never lend the child's private grant to a package tool with the same name.
        toolFilter: (tool) => tool === progress?.tool || allowedToolNames.has(tool.definition.name) ||
          !!checkRequests && [...checkRequests.values()].some(request => request.tool === tool),
        operatorTools: (inputId) => [...roleTools, ...boardTools, ...(progress ? [progress.tool] : []),
          ...workspaceCheckTools, ...confinedSnapshotCheckTools, ...confinedSnapshotCommandTools,
          ...(checkRequests?.has(inputId) ? [checkRequests.get(inputId).tool] : [])],
        requestApproval: (call, context, toolEffect, ...rest) => {
          if (progress && call.name === progress.tool.definition.name)
            return Promise.resolve(progress.approve(call, context, toolEffect))
          // Keep the exact existing callback shape for every other tool. For the check pilot,
          // enrich fresh approval info with the operator-authored command so a host callback can
          // knowingly confirm every invocation. Malformed or unauthorized calls are denied
          // before any approval UI is asked.
          if (call.name === CONFINED_SNAPSHOT_COMMAND_TOOL_NAME) {
            const commandId = commandIdFromCall(call)
            const request =
              toolEffect === 'execute' &&
              confinedSnapshotCommandAllowed &&
              commandId !== null
                ? confinedPilot.runner.commandApprovalRequestFor(commandId)
                : null
            if (!request) return Promise.resolve('deny')
            return approve(call, context, toolEffect, { ...info, confinedSnapshotCommand: request }, ...rest)
          }
          if (call.name === CONFINED_SNAPSHOT_CHECK_TOOL_NAME) {
            const checkId = checkIdFromCall(call)
            const request =
              toolEffect === 'execute' &&
              confinedSnapshotCheckAllowed &&
              checkId !== null
                ? confinedPilot.runner.approvalRequestFor(checkId)
                : null
            if (!request) return Promise.resolve('deny')
            return approve(call, context, toolEffect, { ...info, confinedSnapshotCheck: request }, ...rest)
          }
          if (call.name === WORKSPACE_CHECK_TOOL_NAME) {
            const checkId = checkIdFromCall(call)
            if (checkRequests) {
              const request = toolEffect === 'execute' && checkId &&
                checkRequests.get(context.inputId)?.runner.approvalRequestFor(checkId)
              if (!request) return Promise.resolve('deny')
              // This only admits a request. The bound runner still needs a
              // one-shot lead decision or independent native confirmation.
              return approveTool
                ? approveTool(call, context, toolEffect, { ...info, workspaceCheck: request }, ...rest)
                : Promise.resolve('allow')
            }
            const request =
              toolEffect === 'execute' &&
              workspaceCheckAllowed &&
              checkId !== null
                ? checkPilot.runner.approvalRequestFor(checkId)
                : null
            if (!request) return Promise.resolve('deny')
            return approve(call, context, toolEffect, { ...info, workspaceCheck: request }, ...rest)
          }
          return approve(call, context, toolEffect, info, ...rest)
        },
      })
    } catch (cause) {
      if (run) await run.close().catch(() => {})
      await log.close().catch(() => {})
      throw cause
    }
    const actor = {
      memberId: effect.memberId,
      spawnOperationId: effect.operationId,
      name: effect.name,
      role: effect.role,
      capabilities,
      canEdit,
      sessionId: childSessionId,
      loc,
      log,
      run,
      newTasks,
      queueController,
      checkRequests,
      limits: config.limits ?? {},
      unstarted: [],
      turns: new Map(),
      errors: [],
    }
    actors.set(effect.memberId, actor)
    return { sessionId: childSessionId }
  }

  async function deliverMessage(effect) {
    if (closed || shuttingDown) throw localFailure('TEAMMATE_ACTOR_CLOSED', '隊友 actor host 已關閉。')
    if (!effect || effect.type !== 'deliver-message')
      throw localFailure('TEAMMATE_ACTOR_BINDING_INVALID', 'deliverMessage 只接受 deliver-message 效果。')
    const actor = actors.get(effect.toMemberId)
    if (!actor || actor.sessionId !== effect.sessionId)
      throw localFailure('TEAMMATE_ACTOR_UNKNOWN', '沒有符合此會話綁定的活躍隊友 actor。')
    const inputId = effect.messageId
    if (effect.newTask === true) actor.newTasks.add(inputId)
    if (!actor.run.session.input(inputId)) {
      if (actor.checkRequests) {
        const leadCheck = options.takeLeadCheck?.(effect, actor.spawnOperationId)
        await prepareCheckRequests(actor.checkRequests, [inputId], actor.sessionId, actor.log, actor.queueController.signal, { leadCheck })
      }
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
    // The child core queues one independent turn per input, even when it
    // accepts that input during a running turn. Persist its eventual turn id.
    return { inputId, turnId: inputId, separateTurn: true }
  }

  async function startTurn(effect) {
    if (closed || shuttingDown) throw localFailure('TEAMMATE_ACTOR_CLOSED', '隊友 actor host 已關閉。')
    if (!effect || effect.type !== 'start-turn')
      throw localFailure('TEAMMATE_ACTOR_BINDING_INVALID', 'startTurn 只接受 start-turn 效果。')
    const actor = actors.get(effect.memberId)
    if (!actor || actor.sessionId !== effect.sessionId)
      throw localFailure('TEAMMATE_ACTOR_UNKNOWN', '沒有符合此會話綁定的活躍隊友 actor。')
    // A restart can lose the in-memory queue between committing an input
    // and registering its watcher. Reattach only to a committed child input.
    const inputId = effect.pendingMessageIds?.find(id => actor.run.session.input(id)) ?? actor.unstarted[0]
    if (!inputId)
      throw localFailure('TEAMMATE_ACTOR_NO_INPUT', '沒有已提交的隊友輸入可供啟動回合。')
    const index = actor.unstarted.indexOf(inputId)
    if (index !== -1) actor.unstarted.splice(index, 1)
    const turnId = inputId
    const turn = { turnId, inputId, interruptRequested: false, done: undefined, settled: undefined }
    actor.turns.set(turnId, turn)
    watchTurn(actor, turn)
    return { turnId }
  }

  async function interruptTurn(effect) {
    if (closed || shuttingDown) throw localFailure('TEAMMATE_ACTOR_CLOSED', '隊友 actor host 已關閉。')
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
    if (settled.status === 'stopped' || settled.status === 'cancelled' || settled.status === 'interrupted') {
      // The interrupt acknowledgement is the only terminal delivery. Retain
      // evidence committed before cancellation without waking the watcher.
      if (Number.isSafeInteger(settled.start) && ['test_engineer', 'diagnostician'].includes(actor.role)) {
        const { fact, verification } = await terminalFact(actor, { inputId, turnId: effect.turnId }, {
          ...settled, status: 'interrupted', answer: null,
        })
        if (actor.role === 'test_engineer' || verification) return { outcome: 'interrupted', summary: fact.summary }
      }
      return { outcome: 'interrupted', summary: 'Cancelled child actor turn.' }
    }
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

  async function closeActorResources(actor) {
    try {
      await actor.run.close()
    } catch (error) {
      actor.errors.push(error)
    } finally {
      await actor.log.close().catch(() => {})
    }
  }

  // Called inside the supervisor's serialized pump. The durable member,
  // binding, inbox and receipts survive release of the local execution.
  function releaseIdle(state) {
    if (closed || shuttingDown) return
    for (const [id, actor] of actors) {
      const member = state.members.find(item => item.id === id)
      if (!member || member.sessionId !== actor.sessionId || member.status !== 'idle' ||
          member.activeTurnId || member.wakeId || member.recovery || member.disposition ||
          actor.unstarted.length || actor.run.session.snapshot().inputs.some(
            input => input.status === 'queued' || input.status === 'started',
          )) continue
      // A watcher can still be unwinding the very report that committed
      // this terminal receipt. Never close over an unresolved publication.
      if ([...actor.turns.values()].some(turn => !turn.settled || !state.receipts.some(
        receipt => receipt.memberId === id && receipt.turnId === turn.turnId,
      ))) continue
      actors.delete(id)
      actor.queueController.abort()
      for (let i = terminalRecords.length - 1; i >= 0; i--)
        if (terminalRecords[i].memberId === id) terminalRecords.splice(i, 1)
      const task = Promise.resolve().then(() => closeActorResources(actor)).finally(() => releasing.delete(id))
      releasing.set(id, task)
    }
  }

  /**
   * Bounded graceful shutdown. It rejects new port calls, cancels only live
   * `started` child inputs currently owned by actor turns (never root inputs or
   * queued unstarted mail), and waits up to deadlineMs for watchers to publish
   * truthful durable terminal facts. Turns still unsettled at the deadline are
   * abandoned without fabricating a receipt; their resources close in the
   * background only if the underlying model eventually settles.
   */
  function shutdown(options = {}) {
    if (shutdownPromise) return shutdownPromise
    shuttingDown = true
    const rawDeadline = options?.deadlineMs ?? 3000
    const deadlineMs =
      Number.isFinite(rawDeadline) && rawDeadline >= 0 ? Math.min(Math.floor(rawDeadline), 60_000) : 3000
    shutdownPromise = (async () => {
      const deadline = Date.now() + deadlineMs
      // Pause core child queues before cancelling active flights so already
      // delivered follow-up inputs cannot auto-start paid work during shutdown.
      for (const actor of actors.values()) actor.queueController?.abort()
      const entries = []
      for (const actor of actors.values()) {
        for (const turn of actor.turns.values()) {
          const input = actor.run.session.input(turn.inputId)
          const requestedCancel = input?.status === 'started'
          if (requestedCancel) {
            turn.shutdownRequested = true
            Promise.resolve()
              .then(() => actor.run.session.cancel(turn.inputId))
              .catch((error) => {
                actor.errors.push(error)
              })
          }
          entries.push({ actor, turn, requestedCancel })
        }
      }
      let timedOut = false
      if (entries.length || releasing.size || publishing.size) {
        let timer
        const waits = Promise.allSettled([...releasing.values(), ...publishing, ...entries.map(({ turn }) => turn.done)]).then(
          () => 'finished',
        )
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now()))
          timer.unref?.()
        })
        const result = await Promise.race([waits, timeout])
        clearTimeout(timer)
        if (result === 'timeout') {
          timedOut = true
          for (const { turn } of entries) if (!turn.finished) turn.abandoned = true
        }
      }
      // A terminal append can be durable before the writer has received
      // its acknowledgement. In that window cancel() queues behind the
      // append and never aborts the completed turn. Keep unconfirmed
      // requests pending at the deadline, but respect a confirmed finish.
      const requestedTurns = entries
        .filter(({ turn, requestedCancel }) => requestedCancel && turn.settled?.status !== 'completed')
        .map(({ turn }) => turn.turnId)
      const finishedTurns = entries.filter(({ turn }) => turn.finished && !turn.abandoned).map(({ turn }) => turn.turnId)
      const pendingTurns = entries.filter(({ turn }) => !turn.finished).map(({ turn }) => turn.turnId)
      const pendingByActor = new Map()
      for (const entry of entries) {
        if (entry.turn.finished) continue
        const list = pendingByActor.get(entry.actor) ?? []
        list.push(entry.turn)
        pendingByActor.set(entry.actor, list)
      }
      for (const actor of [...actors.values()]) {
        const pendingForActor = pendingByActor.get(actor)
        if (pendingForActor?.length) {
          const cleanup = Promise.allSettled(pendingForActor.map((turn) => Promise.resolve(turn.done)))
            .then(() => closeActorResources(actor))
            .catch(() => {})
          lateCleanup.push(cleanup)
        } else {
          await closeActorResources(actor)
        }
      }
      actors.clear()
      return Object.freeze({
        timedOut,
        requestedTurns: Object.freeze(requestedTurns),
        finishedTurns: Object.freeze(finishedTurns),
        pendingTurns: Object.freeze(pendingTurns),
      })
    })()
    return shutdownPromise
  }

  function close() {
    closing ??= (async () => {
      closed = true
      if (shuttingDown) {
        await shutdownPromise
        await Promise.allSettled([...lateCleanup, ...releasing.values(), ...publishing])
        return
      }
      await Promise.allSettled([...releasing.values(), ...publishing])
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
    releaseIdle,
    waitForTurns,
    terminalFacts: () => Object.freeze([...terminalRecords]),
    sessionIdFor: (memberId) => actors.get(memberId)?.sessionId,
    // The child can claim its next input while the previous terminal fact
    // is still collecting usage. Only the live child owns this tool call.
    ownsProgressTurn(memberId, ctx) {
      const actor = actors.get(memberId)
      if (!actor || actor.sessionId !== ctx.sessionId || !actor.log.open ||
          actor.queueController.signal.aborted || ctx.liveAdmission !== true) return false
      const input = actor.run.session.input(ctx.inputId)
      return input?.status === 'started' && input.start === ctx.start &&
        input.origin?.kind === HOST_ORIGIN.kind && input.origin.purpose === HOST_ORIGIN.purpose
    },
    readBinding,
    roleCapabilities: describeRole,
    ...(nativeChecks && {
      refreshWorkspaceChecks: nativeChecks.refresh,
      workspaceCheckSnapshot: nativeChecks.snapshot,
      workspaceCheckDetails: () => nativeChecks.catalog().map(({ id, title, description }) => ({
        id, name: title, path: description,
      })),
    }),
    errors: () => Object.freeze([...actors.values()].flatMap((actor) => actor.errors)),
    maxOutputTokens: outputTokenLimit,
    shutdown,
    close,
  })
}

/**
 * Operator-to-model host wrapper. Without an explicitly injected runtime or the operator-only
 * environment config file, it returns the ordinary actor host with no confined tool at all.
 */
export async function createConfinedTeammateActorHost(options) {
  if (!isRecord(options)) throw new TypeError('createConfinedTeammateActorHost requires an options object.')
  const supplied = options.confinedSnapshotChecks
  if (supplied !== undefined && supplied !== null) {
    if (!isRecord(supplied) || !isRecord(supplied.runner)) throw new TypeError('confinedSnapshotChecks must carry a runtime and roles.')
    return createTeammateActorHost(options)
  }
  const loaded = await createConfinedSnapshotCheckRuntimeFromEnv({
    workspace: options.workspace?.workspace,
    env: options.confinedSnapshotEnvironment ?? process.env,
  })
  if (loaded === undefined) return createTeammateActorHost(options)
  const approve = options.confinedSnapshotApproval
  if (approve !== undefined && typeof approve !== 'function') throw new TypeError('confinedSnapshotApproval must be a function.')
  return createTeammateActorHost({
    ...options,
    confinedSnapshotChecks: { runner: loaded.runtime, roles: loaded.roles, ...(approve !== undefined && { approve }) },
  })
}
