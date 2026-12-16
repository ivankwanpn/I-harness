import { createHash, randomUUID } from 'node:crypto'
import { bindApprovalRequest, evaluateApproval } from '@ih-neo/approval-policy'

// These are built-in operations. Additional packages do not receive blanket
// approval by declaring their tools to be reads. Account management, arbitrary
// model destinations, MCP calls and plug-in grants are separate decisions.
const reads = new Set([
  'read_file',
  'read_git_changes',
  'list_directory',
  'find_files',
  'search_text',
  'find_tools',
  'read_todos',
  'read_session_goal',
  'read_project_notes',
  'project_skills',
  'read_saved_output',
  'read_history',
  'search_history',
  'read_turn_evidence',
  'read_tool_result',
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
])
const proposalWrites = new Set(['edit_file', 'create_file', 'apply_patch'])
const verification = new Set(['start_tests', 'verify_tests', 'start_typecheck', 'start_project_tests'])
function permitted(tool, effect, args, source) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false
  if (tool === 'run_local_command') return effect === 'execute'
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
  if (source.confirmEachCall) return false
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
    if (tool === 'update_todos') return true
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

// One instance per desktop worker. This map is never serialised or populated
// from renderer preferences, journals, draft receipts or model output.
export function windowApprovals({ scope, runner, lifetime }) {
  const selected = new Map()
  const issued = new WeakMap()
  const available = typeof runner?.run === 'function' && ['powershell', 'sh'].includes(runner.shell)
  function current(id, birth) {
    const entry = selected.get(id)
    if (!lifetime.aborted && birth && entry?.birth === birth) return entry
  }
  function authorized(id, birth, grant) {
    return !!grant && grant.policy === 'full-access' && current(id, birth) === grant
  }
  function select(id, entry) {
    if (lifetime.aborted || !entry.birth || (entry.policy === 'full-access' && !available)) return
    selected.set(id, Object.freeze({ policy: entry.policy, birth: entry.birth, revisionId: randomUUID() }))
  }
  lifetime.addEventListener('abort', () => selected.clear(), { once: true })

  async function decide({ call, ctx, original, effect, source, grant, audit }) {
    ctx.signal.throwIfAborted()
    if (!authorized(ctx.sessionId, source.birth, grant)) return 'deny'
    let args
    try {
      args = JSON.parse(call.argumentsJson)
    } catch {
      return 'deny'
    }
    const parent = { inputId: ctx.inputId, start: ctx.start, request: ctx.request, callId: ctx.callId }
    const now = Date.now()
    const workspaceId = source.projectSource?.id ?? scope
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
    const covers = permitted(call.name, effect, args, source)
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
    if (decision === 'allow' && call.name === 'run_local_command')
      issued.set(original, { grant, args, expiresAt: request.expiresAt })
    return decision
  }

  function localTool(id, birth) {
    if (!available) return
    return {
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
          ' command as the current OS user in the live workspace. It can change real files and use the network. This is separate from Git proposal snapshots. Use only for the requested task. Prefer proposal tools for proposed edits. Never expose secrets. Do not retry an uncertain result. Output is limited to 64 KiB per stream. When the timeout elapses, the command process tree is stopped and the partial output returns as a timeout tool result so you can inspect it and continue.',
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
              description:
                'Optional timeout in milliseconds. Default 120000, maximum 600000. On timeout the process tree is stopped and a timeout result with partial output is returned; the conversation continues.',
            },
          },
        },
      },
      execute(args, ctx) {
        const receipt = issued.get(ctx)
        issued.delete(ctx)
        if (!receipt || ctx.sessionId !== id || JSON.stringify(receipt.args) !== JSON.stringify(args)) {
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
        const signal = AbortSignal.any([lifetime, ctx.signal])
        return runner.run(
          args,
          signal,
          () => Date.now() < receipt.expiresAt && authorized(id, birth, receipt.grant),
        )
      },
    }
  }
  return { available, current, select, decide, localTool }
}
