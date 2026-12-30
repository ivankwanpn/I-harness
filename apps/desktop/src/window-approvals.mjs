import { createHash, randomUUID } from 'node:crypto'
import { bindApprovalRequest, evaluateApproval } from '@ih-neo/approval-policy'
import { createLocalBackground, LOCAL_COMMAND_ID } from './local-background.mjs'
import { localCommandJournal } from './local-command-journal.mjs'

// These are built-in operations. Additional packages do not receive blanket
// approval by declaring their tools to be reads. Account management, arbitrary
// model destinations, MCP calls and plug-in grants are separate decisions.
const reads = new Set([
  'read_file',
  'read_files',
  'read_session',
  'read_attachment',
  'read_git_changes',
  'list_directory',
  'find_files',
  'search_text',
  'tool_search',
  'get_tool_details',
  'read_todos',
  'read_session_goal',
  'read_project_notes',
  'project_skills',
  'read_saved_output',
  'read_history',
  'search_history',
  'read_turn_evidence',
  'read_tool_result',
  'check_local_command',
  'read_job',
  'list_project_tests',
  'read_command_output',
  'model_work_sources',
  'find_related_code',
  'read_related_code',
  'find_references',
  'read_references',
  'read_symbol_rename',
  'preview_symbol_rename',
  'check_symbol_rename',
  'ask_user_questions',
  'video_metadata',
  'video_read',
  'list_agents',
  'wait_agent',
])
const proposalWrites = new Set(['edit_file', 'create_file', 'apply_patch'])
const verification = new Set(['start_tests', 'verify_tests', 'start_typecheck', 'start_project_tests'])
export function permitted(tool, effect, args, source, original) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || source.service) return false
  // This decision covers only the host's confined computation. Each
  // bound operation re-enters approval with its own effect and identity.
  if (tool === 'run_code')
    return original?.toolEntry === true && !original.nestedCall && effect === 'read' &&
      typeof args.code === 'string' && !source.confirmEachCall && !source.proposalRef && !source.projectSource
  // Only the admitting host can attest to the mounted tools. This decision
  // covers a single call, leaving CUA application and input consent to its runtime.
  if (tool === 'run_workspace_check')
    return effect === 'execute' && source.confirmEachCall === true && source.directCheck === true &&
      !source.proposalRef && !source.projectSource && Object.keys(args).length === 1 &&
      ['path', 'checkId'].some(key => Object.hasOwn(args, key) && typeof args[key] === 'string' && args[key].length > 0)
  if (tool === 'run_command')
    return effect === 'execute' && source.confirmEachCall === true && source.workspaceCommands === true &&
      !source.proposalRef && !source.projectSource && typeof args.command === 'string' && !!args.command.trim()
  if (tool === 'cua_observe' || tool === 'cua_control')
    return source.computerUse === true && !source.projectSource && typeof args.action === 'string' &&
      (tool === 'cua_observe'
        ? effect === 'read' && !source.confirmEachCall
        : effect === 'execute' && source.confirmEachCall === true)
  if (tool === 'run_local_command' || tool === 'stop_local_command') return effect === 'execute'
  if (tool === 'edit_workspace_file' || tool === 'create_workspace_file')
    return (
      effect === 'write' && source.workspaceEdits === true && !source.proposalRef && !source.projectSource
    )
  if (tool === 'edit_source_workspace_file' || tool === 'create_source_workspace_file')
    return (
      effect === 'write' &&
      source.workspaceEdits === true &&
      !source.proposalRef &&
      source.projectSource?.workspaceEdits === true &&
      !!args.sourceId &&
      args.sourceId === source.projectSource.id
    )
  if (tool === 'report_goal_round' || tool === 'read_goal_evidence')
    return effect === 'read' && source.liveGoalControl === true
  if (tool === 'start_project_command' || tool === 'start_project_shell')
    return (
      effect === 'execute' &&
      !!source.proposalRef &&
      !source.command?.issue &&
      !!source.command?.digest &&
      source.command.revision === args.revision &&
      !source.command.plugin
    )
  if (tool === 'web_search') return effect === 'read' && !!source.searchEndpoint
  if (tool === 'web_fetch') return effect === 'read' && !!source.fetchEndpoint
  if (tool === 'read_official_docs') return effect === 'read'
  if (tool === 'start_team')
    return (
      effect === 'execute' &&
      source.modelWork?.kind === 'team' &&
      source.modelWork.tasks?.length > 0 &&
      source.modelWork.tasks.every((t) => t.selection?.model && t.protocol)
    )
  // Root Team mode control tools are ordinary workspace-session operations.
  // Under an existing full-access grant the root lead may spawn/message/interrupt
  // children; read-only list/wait are handled by the reads set above. Under
  // other policies the normal reviewer/confirmEachCall approval path still applies.
  if (tool === 'subagent' || tool === 'send_message' || tool === 'interrupt_agent')
    return effect === 'execute' && source.teamMode === true && !source.proposalRef && !source.projectSource
  if (['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'].includes(tool))
    return (
      source.teamMode === true &&
      !source.proposalRef &&
      !source.projectSource &&
      ((effect === 'read' && (tool === 'team_task_list' || tool === 'team_task_get')) ||
        (effect === 'write' && (tool === 'team_task_create' || tool === 'team_task_update')))
    )
  if (source.confirmEachCall) return false
  // Only the mounted service catalog and queries on an existing workspace
  // language server qualify. An extension cannot attest to its own name.
  if (tool === 'list_connected_services' || tool === 'workspace_definition' || tool === 'workspace_calls')
    return effect === 'read' && source.builtInServiceRead === tool && !source.projectSource &&
      (tool === 'list_connected_services' || !source.proposalRef)
  // A package with the same name cannot inherit a Goal tool's grant when
  // the built-in coordinator is unavailable or the tool has been filtered.
  if (tool === 'get_goal' || tool === 'create_goal' || tool === 'update_goal')
    return source.builtInGoal === true && !source.proposalRef && !source.projectSource &&
      effect === (tool === 'get_goal' ? 'read' : 'write')
  if (source.projectSource) {
    if (source.projectSource.listing) return tool === 'list_project_sources' && effect === 'read'
    if (!source.projectSource.id || source.projectSource.id !== args.sourceId) return false
    if (effect === 'read')
      return [
        'read_source_file',
        'find_source_files',
        'search_source_text',
        'list_source_directory',
      ].includes(tool)
    return (
      effect === 'write' &&
      !!source.proposalRef &&
      ['edit_source_file', 'create_source_file', 'apply_source_patch'].includes(tool)
    )
  }
  if (effect === 'read') return reads.has(tool)
  if (effect === 'write') {
    if (tool === 'update_todos' || tool === 'todo_write') return true
    if (!source.proposalRef) return false
    if (tool === 'apply_symbol_rename')
      return (
        source.rename?.complete === true &&
        source.rename.id === args.id &&
        source.rename.digest === args.digest &&
        source.rename.revision === args.revision
      )
    return proposalWrites.has(tool)
  }
  return (
    effect === 'execute' && (tool === 'decide_role_model' || (!!source.proposalRef && verification.has(tool)))
  )
}

// Label structured tool results only. Keep the runner and journal receipts,
// plain-text refusals and the ToolOutput envelope unchanged.
function withLocalEnvironment(result) {
  if (typeof result?.content !== 'string') return result
  let payload
  try {
    payload = JSON.parse(result.content)
  } catch {
    return result
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return result
  return { ...result, content: JSON.stringify({ ...payload, environmentMode: 'local-user' }) }
}

// One instance per desktop worker. This map is never serialised or populated
// from renderer preferences, journals, draft receipts or model output.
export function windowApprovals({ scope, runner, lifetime, onLocalCommands, stateRoot, directoryId }) {
  const selected = new Map()
  const issued = new WeakMap()
  const available = typeof runner?.run === 'function' && ['powershell', 'sh'].includes(runner.shell)
  const journal = localCommandJournal({ stateRoot, scope, directoryId })
  const history = (!available || runner?.supportsJournal) && journal
  const background = createLocalBackground({ lifetime, onChange: onLocalCommands })
  const stopping = new Set()
  // Per session-birth revocation generations. Only an actual withdrawal of a
  // full-access grant advances the generation; same-birth full-access rotation
  // keeps it unchanged. Foreground commands capture it when they start so a
  // revoke followed by a re-grant cannot revive the old command at promotion.
  const revocations = new Map()
  function revocationGeneration(id, birth) {
    return revocations.get(id)?.get(birth) ?? 0
  }
  function markRevoked(id, birth) {
    let byBirth = revocations.get(id)
    if (!byBirth) {
      byBirth = new Map()
      revocations.set(id, byBirth)
    }
    byBirth.set(birth, (byBirth.get(birth) ?? 0) + 1)
  }
  function stopOwner(sessionId, birth) {
    const task = background.stopOwner(sessionId, birth).catch(() => undefined)
    stopping.add(task)
    const forget = () => stopping.delete(task)
    task.then(forget, forget)
    return task
  }
  async function whenStopped() {
    while (stopping.size) await Promise.allSettled([...stopping])
  }
  function current(id, birth) {
    const entry = selected.get(id)
    if (!lifetime.aborted && birth && entry?.birth === birth) return entry
  }
  function authorized(id, birth, grant) {
    return !!grant && grant.policy === 'full-access' && current(id, birth) === grant
  }
  function select(id, entry) {
    if (lifetime.aborted) return
    const prior = selected.get(id)
    // A full-access request without an available local runner is refused and
    // keeps any existing non-full selection, as before. Every other selection
    // replaces the prior record for this window's session id; an absent or
    // unusable entry withdraws it.
    if (entry && entry.policy === 'full-access' && !available) return
    const next =
      entry && entry.birth
        ? Object.freeze({ policy: entry.policy, birth: entry.birth, revisionId: randomUUID() })
        : undefined
    if (next) selected.set(id, next)
    else selected.delete(id)
    // Rotation of a full-access grant for the same session birth keeps access
    // active. Only withdrawing it, switching to another policy or replacing
    // it with another birth revokes the old owner's background commands.
    if (
      prior?.policy === 'full-access' &&
      (!next || next.policy !== 'full-access' || next.birth !== prior.birth)
    ) {
      markRevoked(id, prior.birth)
      return stopOwner(id, prior.birth)
    }
  }
  lifetime.addEventListener('abort', () => selected.clear(), { once: true })

  async function decide({ call, ctx, original, effect, source, grant, audit }) {
    ctx.signal.throwIfAborted()
    if (source.policy !== 'full-access' || !authorized(ctx.sessionId, source.birth, grant)) return 'deny'
    let args
    try {
      args = JSON.parse(call.argumentsJson)
    } catch {
      return 'deny'
    }
    const parent = { inputId: ctx.inputId, start: ctx.start, request: ctx.request, callId: ctx.callId }
    const now = Date.now()
    const workspaceId = source.projectSource?.id ?? scope
    if (source.workspaceId !== undefined && source.workspaceId !== workspaceId) return 'deny'
    const request = {
      requestId: randomUUID(),
      sessionId: ctx.sessionId,
      startId: createHash('sha256').update(JSON.stringify(parent)).digest('hex'),
      startedAt: now,
      expiresAt: now + 60000,
      call: {
        workspaceId,
        toolId: call.name,
        operationId: call.name,
        effectId: effect,
        arguments: {
          args,
          birth: source.birth,
          proposal: source.proposalRef,
          ...(source.command?.digest && { command: source.command.digest }),
          ...(source.modelWork?.kind === 'team' && { team: source.modelWork.tasks }),
          ...(source.searchEndpoint && { endpoint: source.searchEndpoint }),
          ...(source.fetchEndpoint && { endpoint: source.fetchEndpoint }),
          ...(source.webBilling && { billing: source.webBilling }),
        },
      },
    }
    const policyRevision = grant.revisionId
    const binding = bindApprovalRequest(request, policyRevision)
    if (!binding) return 'deny'
    const covers = permitted(call.name, effect, args, source, original)
    const result = evaluateApproval(request, {
      now,
      policyRevision,
      requestStatus: 'pending',
      activeBinding: binding,
      selection: { kind: 'full-access' },
      operation: {
        toolId: call.name,
        operationId: call.name,
        requiresExplicitHuman: false,
        allowsModelReview: false,
      },
      scope: covers ? 'within-scope' : 'escalation-required',
      ...(covers && {
        fullAccess: {
          kind: 'host-full-access',
          evidenceId: grant.revisionId,
          issuedAt: now,
          expiresAt: request.expiresAt,
          sessionId: ctx.sessionId,
          startId: request.startId,
          policyRevision,
          scope: { workspaceId, toolId: call.name, operationId: call.name, effectId: effect },
        },
      }),
    })
    const decision = result.outcome === 'allow' && result.source === 'host-full-access' ? 'allow' : 'deny'
    await audit({ kind: 'host-attested-decision', binding, decision, ...parent })
    ctx.signal.throwIfAborted()
    if (!authorized(ctx.sessionId, source.birth, grant) || Date.now() >= request.expiresAt) return 'deny'
    if (decision === 'allow' && ['run_local_command', 'stop_local_command', 'run_workspace_check'].includes(call.name))
      issued.set(original, { grant, name: call.name, args, expiresAt: request.expiresAt })
    return decision
  }

  const canBackground = available && typeof runner?.start === 'function'
  const cancelledBeforeDispatch = () => ({
    errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH',
    content: 'The local command was cancelled before dispatch.',
  })
  const unknownCommand = () => ({
    errorCode: 'LOCAL_COMMAND_OUTCOME_UNKNOWN',
    outcomeUnknown: true,
    content: 'Could not verify the command outcome. Check the original operation before retrying.',
  })
  const backgroundLimit = Object.freeze({
    errorCode: 'LOCAL_COMMAND_BACKGROUND_LIMIT',
    content:
      'Too many background local commands are already running. ' +
      `The limit is ${background.maxActive} active background commands. Nothing was started. ` +
      'Wait for a running background command to finish or stop one with stop_local_command before starting another.',
  })

  function localTools(id, birth) {
    if (!available) return []
    const owner = { sessionId: id, birth }

    async function runInBackgroundCapable(request, args, ctx, validate) {
      if (lifetime.aborted || ctx.signal.aborted)
        return cancelledBeforeDispatch()
      if (!validate())
        return {
          errorCode: 'LOCAL_COMMAND_NOT_AUTHORIZED',
          content: 'Local command access is no longer granted.',
        }
      const revocation = revocationGeneration(owner.sessionId, owner.birth)
      const controller = new AbortController()
      const hostAbort = () => controller.abort(lifetime.reason ?? Error('Desktop host closed'))
      const turnAbort = () => controller.abort(ctx.signal.reason)
      lifetime.addEventListener('abort', hostAbort, { once: true })
      ctx.signal.addEventListener('abort', turnAbort, { once: true })
      const detachTurn = () => ctx.signal.removeEventListener('abort', turnAbort)
      const detachAll = () => {
        lifetime.removeEventListener('abort', hostAbort)
        detachTurn()
      }
      let handle
      let admission
      let reservation
      let launchedAt
      if (args.run_in_background === true) {
        if (background.closed || lifetime.aborted || ctx.signal.aborted) {
          detachAll()
          return cancelledBeforeDispatch()
        }
        // Hold the slot before runner.start can spawn a real shell. A full
        // background queue must refuse this call without creating a process.
        reservation = background.reserve({
          sessionId: owner.sessionId,
          birth: owner.birth,
          command: request.command,
          timeoutMs: undefined,
        })
        if (!reservation) {
          detachAll()
          if (background.closed || lifetime.aborted || ctx.signal.aborted)
            return cancelledBeforeDispatch()
          return backgroundLimit
        }
      }
      if (history) {
        try {
          admission = history.claim(owner, ctx, args)
          if (admission.refusal) {
            if (reservation) background.release(reservation)
            detachAll()
            if (admission.refusal.errorCode === 'LOCAL_COMMAND_ALREADY_ACCEPTED') {
              const original = background.get(owner, admission.id)
              const prior = original ? background.summary(original)
                : history.summary((await history.list(owner, undefined, admission.id))[0])
              if (prior && prior.status !== 'unconfirmed') return {
                errorCode: admission.refusal.errorCode,
                content: JSON.stringify({ ...prior, jobId: admission.id, replayed: true }),
              }
            }
            return admission.refusal
          }
        } catch {
          if (reservation) background.release(reservation)
          detachAll()
          return { errorCode: 'LOCAL_COMMAND_RECEIPT_UNAVAILABLE', content: 'Could not reserve a command identity. Nothing was started.' }
        }
      }
      try {
        // Stamp the launch immediately before runner.start can spawn the shell.
        // A promoted job keeps this time as its start across the foreground wait.
        launchedAt = Date.now()
        handle = await runner.start(request, controller.signal, validate, admission)
      } catch {
        if (reservation) background.release(reservation)
        detachAll()
        if (admission) return unknownCommand()
        return { errorCode: 'COMMAND_START_FAILED', content: 'Could not start the local shell.' }
      }
      handle.done.then(
        () => lifetime.removeEventListener('abort', hostAbort),
        () => lifetime.removeEventListener('abort', hostAbort),
      )
      const running = (job, timeoutMs) => ({
        content: JSON.stringify({
          status: 'running',
          jobId: job.id,
          ...(timeoutMs !== undefined && { timeoutMs }),
          ...handle.partial(),
          note: 'Command is still running as a background job. Use check_local_command with this jobId to read status or output, and stop_local_command to stop it.',
        }),
      })
      const promote = (timeoutMs) => {
        const slot = background.reserve({ ...owner, command: request.command, timeoutMs, startedAt: launchedAt })
        if (!slot) return
        try {
          admission?.promote()
        } catch {
          background.release(slot)
          return
        }
        return background.attach(slot, handle, launchedAt, admission?.id)
      }
      const stopDetached = async () => {
        try {
          if (!handle.finished()) await handle.stop('stopped')
        } catch {
          // The host is already closing; prefer the handle's final result when one exists.
        }
        const result = await handle.done.catch(() => undefined)
        detachAll()
        return result ?? unknownCommand()
      }
      if (args.run_in_background === true) {
        detachTurn()
        if (handle.finished()) {
          background.release(reservation)
          try {
            return await handle.done
          } finally {
            detachAll()
          }
        }
        const job = background.attach(reservation, handle, launchedAt, admission?.id)
        if (!job) return stopDetached()
        return running(job)
      }
      const timeoutMs = request.timeoutMs ?? 120_000
      let timer
      const outcome = await Promise.race([
        handle.done.then((result) => ({ kind: 'done', result })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)
        }),
      ])
      clearTimeout(timer)
      if (outcome.kind === 'done') {
        detachAll()
        return outcome.result
      }
      if (handle.finished()) {
        const result = await handle.done
        detachAll()
        return result
      }
      if (ctx.signal.aborted || lifetime.aborted) {
        detachAll()
        return await handle.done
      }
      detachTurn()
      // Revocation during the foreground wait must not let the old command
      // become an unattended background job, even if full access was granted
      // again for the same birth before the timeout. Rotation within the same
      // birth keeps the generation and still promotes.
      if (
        current(id, birth)?.policy !== 'full-access' ||
        revocationGeneration(id, birth) !== revocation
      )
        return stopDetached()
      const job = promote(timeoutMs)
      if (!job) {
        // No background slot: stop the process and report a normal timeout result.
        await handle.stop('timeout', timeoutMs)
        const result = await handle.done.catch(() => undefined)
        detachAll()
        return result ?? unknownCommand()
      }
      return running(job, timeoutMs)
    }

    const run = {
      // Registered only for an interactive input or an owned goal on this
      // writer. Independent of the Git proposal tool grant.
      requiredApprovalPolicy: 'full-access',
      requiresLiveAdmission: false,
      effect: 'execute',
      definition: {
        name: 'run_local_command',
        description:
          'Run a non-interactive ' +
          (runner.shell === 'powershell' ? 'Windows PowerShell' : 'POSIX sh') +
          ' command as the current OS user in the live workspace. Requires full access. ' +
          'The filtered local user environment preserves APPDATA on Windows if present. CLI tools may see a different login state than with run_command. ' +
          'This is not a sandbox: it can change real files outside the workspace and use the network. ' +
          'Use only for the requested task. Prefer Git proposal tools for proposed edits. Never expose secrets. Never retry an uncertain result. ' +
          'Output is limited to the first 64 KiB of each stream (stdout and stderr). ' +
          'timeoutMs (1 to 600000 ms, default 120000) ' +
          (canBackground
            ? 'limits the foreground wait. On timeout, a still-authorized command can continue as a background job if a slot is available; otherwise the host tries to stop it. Use the returned jobId with check_local_command or stop_local_command. Set run_in_background to true to start in the background without a timeout.'
            : 'is an execution deadline. On timeout the host tries to stop the process tree and returns partial output.'),
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['command'],
          properties: {
            command: { type: 'string', description: 'Command text, up to 16 KiB of UTF-8.' },
            timeoutMs: {
              type: 'integer',
              minimum: 1,
              maximum: 600000,
              description: canBackground
                ? 'Optional foreground wait in milliseconds before possible background execution. Default 120000, maximum 600000. Ignored when run_in_background is true.'
                : 'Optional execution deadline in milliseconds. Default 120000, maximum 600000. On timeout the host tries to stop the process tree.',
            },
            ...(canBackground && {
              run_in_background: {
                type: 'boolean',
                description:
                  'Start the command as a background job and return its jobId immediately. No timeout applies.',
              },
            }),
          },
        },
      },
      execute(args, ctx) {
        const receipt = issued.get(ctx)
        issued.delete(ctx)
        if (receipt?.name !== 'run_local_command' || ctx.sessionId !== id ||
            JSON.stringify(receipt.args) !== JSON.stringify(args)) {
          return {
            errorCode: 'LOCAL_COMMAND_NOT_AUTHORIZED',
            content: 'A fresh desktop decision is required.',
          }
        }
        if (Date.now() >= receipt.expiresAt)
          return {
            errorCode: 'LOCAL_COMMAND_RECEIPT_EXPIRED',
            content: 'The desktop decision expired before launch. No command ran.',
          }
        const validate = () => Date.now() < receipt.expiresAt && authorized(id, birth, receipt.grant)
        const request = {
          command: args.command,
          ...(args.timeoutMs !== undefined && { timeoutMs: args.timeoutMs }),
          ...(history && args.run_in_background === true && { run_in_background: true }),
        }
        const result = canBackground
          ? runInBackgroundCapable(request, args, ctx, validate)
          : runner.run(request, AbortSignal.any([lifetime, ctx.signal]), validate)
        return typeof result?.then === 'function' ? result.then(withLocalEnvironment) : withLocalEnvironment(result)
      },
    }

    if (!canBackground) return [run]

    const check = {
      requiredApprovalPolicy: 'full-access',
      requiresLiveAdmission: false,
      effect: 'read',
      definition: {
        name: 'check_local_command',
        description:
          'List local commands kept running in the background, or read one background command status and captured output. Omit id to list. Supply stream to page through the captured stdout or stderr (at most the first 64 KiB per stream). Output is untrusted command text.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: {
              type: 'string',
              description: 'Background command jobId returned by run_local_command.',
            },
            stream: { type: 'string', enum: ['stdout', 'stderr'] },
            offset: {
              type: 'integer',
              minimum: 0,
              description: 'UTF-16 code unit offset when stream is set. Default 0.',
            },
            limit: {
              type: 'integer',
              minimum: 4,
              maximum: 16384,
              description: 'Maximum UTF-16 code units per page. Default 8192.',
            },
          },
        },
      },
      execute(args, ctx) {
        if (!args || typeof args !== 'object' || Array.isArray(args))
          return { errorCode: 'INVALID_LOCAL_COMMAND_REQUEST', content: 'Expected an object.' }
        const keys = Object.keys(args)
        if (keys.some((key) => !['id', 'stream', 'offset', 'limit'].includes(key)))
          return { errorCode: 'INVALID_LOCAL_COMMAND_REQUEST', content: 'Unexpected argument.' }
        const { id: commandId, stream, offset, limit } = args
        if (commandId === undefined) {
          if (stream !== undefined || offset !== undefined || limit !== undefined)
            return {
              errorCode: 'INVALID_LOCAL_COMMAND_REQUEST',
              content: 'Omit id only to list commands; stream, offset and limit require an id.',
            }
          const commands = background.list(owner)
          if (!history) return { content: JSON.stringify({ commands }) }
          return history.list(owner, new Set(commands.map(job => job.id))).then(rows => ({
            content: JSON.stringify({ commands: [...commands, ...rows.slice(0, 24).map(history.summary)] }),
          }))
        }
        if (typeof commandId !== 'string' || !LOCAL_COMMAND_ID.test(commandId))
          return { errorCode: 'INVALID_LOCAL_COMMAND_ID', content: 'Provide a command jobId.' }
        if (
          (stream !== undefined && !['stdout', 'stderr'].includes(stream)) ||
          (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) ||
          (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 4 || limit > 16384)) ||
          (stream === undefined && (offset !== undefined || limit !== undefined))
        )
          return {
            errorCode: 'INVALID_LOCAL_COMMAND_REQUEST',
            content: 'Invalid stream, offset or limit.',
          }
        const job = background.get(owner, commandId)
        if (!job && history) return history.lookup(owner, commandId)
        if (!job)
          return {
            errorCode: 'LOCAL_COMMAND_NOT_FOUND',
            content: 'No such background local command in this conversation.',
          }
        const value = stream === undefined ? background.summary(job) : background.read(job, stream, offset, limit)
        return { content: JSON.stringify(value) }
      },
    }

    const stop = {
      requiredApprovalPolicy: 'full-access',
      requiresLiveAdmission: false,
      effect: 'execute',
      definition: {
        name: 'stop_local_command',
        description:
          'Stop a background local command started by run_local_command and return its final status and captured output summary. Stopping an already finished command just returns its status.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: {
            id: { type: 'string', description: 'Background command jobId.' },
          },
        },
      },
      execute(args, ctx) {
        if (
          !args ||
          typeof args !== 'object' ||
          Array.isArray(args) ||
          Object.keys(args).some((key) => key !== 'id') ||
          typeof args.id !== 'string' ||
          !LOCAL_COMMAND_ID.test(args.id)
        )
          return { errorCode: 'INVALID_LOCAL_COMMAND_ID', content: 'Provide a command jobId.' }
        const receipt = issued.get(ctx)
        issued.delete(ctx)
        if (receipt?.name !== 'stop_local_command' || ctx.sessionId !== id ||
            JSON.stringify(receipt.args) !== JSON.stringify(args)) {
          return {
            errorCode: 'LOCAL_COMMAND_NOT_AUTHORIZED',
            content: 'A fresh desktop decision is required.',
          }
        }
        if (Date.now() >= receipt.expiresAt)
          return {
            errorCode: 'LOCAL_COMMAND_RECEIPT_EXPIRED',
            content: 'The desktop decision expired before stopping. No command was signalled.',
          }
        if (!authorized(id, birth, receipt.grant))
          return {
            errorCode: 'LOCAL_COMMAND_NOT_AUTHORIZED',
            content: 'Local command access is no longer granted.',
          }
        if (ctx.signal.aborted)
          return {
            errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH',
            content: 'The tool call was cancelled before dispatch.',
          }
        const job = background.get(owner, args.id)
        if (!job && history) return history.lookup(owner, args.id, true)
        if (!job)
          return {
            errorCode: 'LOCAL_COMMAND_NOT_FOUND',
            content: 'No such background local command in this conversation.',
          }
        return background.stop(job).then((value) => ({ content: JSON.stringify(value) }))
      },
    }

    return [run, check, stop]
  }

  function localTool(id, birth) {
    return localTools(id, birth)[0]
  }

  return {
    available,
    current,
    select,
    decide,
    async localReceipt(sessionId, birth, context) {
      return journal?.receipt({ sessionId, birth }, context)
    },
    localTool,
    localTools,
    consumeDirectCheck(ctx, args, id, birth) {
      const receipt = issued.get(ctx)
      issued.delete(ctx)
      if (receipt?.name !== 'run_workspace_check' || ctx.sessionId !== id ||
          JSON.stringify(receipt.args) !== JSON.stringify(args)) return
      return () => !ctx.signal.aborted && Date.now() < receipt.expiresAt && authorized(id, birth, receipt.grant)
    },
    localActivity(sessionId, birth) {
      const owner = { sessionId, birth }
      const current = background.activity(owner)
      if (!history) return current
      return history.list(owner, new Set(current.map(job => job.id))).then(rows => {
        const latest = background.activity(owner)
        const live = new Set(latest.map(job => job.id))
        return [...latest, ...rows.filter(job => !live.has(job.id))]
      })
    },
    localDetails(sessionId, birth, jobId) {
      if (typeof jobId !== 'string' || !LOCAL_COMMAND_ID.test(jobId)) return null
      const job = background.get({ sessionId, birth }, jobId)
      if (!job && history) return history.list({ sessionId, birth }, undefined, jobId).then(([row]) => {
        if (row && row.status !== 'running') {
          // A recovered process has no local handle to notify the roster.
          // Share a visible detail page's observation without waking an agent.
          onLocalCommands?.(sessionId, birth, [...background.activity({ sessionId, birth }), row])
        }
        return history.summary(row)
      })
      return job ? background.summary(job) : null
    },
    stopOwner,
    whenStopped,
    close: () => Promise.all([background.close(), whenStopped()]).then(() => undefined),
  }
}
