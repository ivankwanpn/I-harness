import { createHash, randomUUID } from 'node:crypto'
import { CHILD_TEAMMATE_ROLES } from '@ih-neo/teammates'

export const TEAMMATE_TOOL_NAMES = Object.freeze([
  'subagent',
  'list_agents',
  'send_message',
  'wait_agent',
  'interrupt_agent',
])

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmpty = (value) => typeof value === 'string' && value.trim().length > 0
const fail = (errorCode, content) => ({ errorCode, content })

function exactly(value, required, optional = []) {
  if (!isRecord(value)) return false
  const allowed = new Set([...required, ...optional])
  return (
    Object.keys(value).every((key) => allowed.has(key)) &&
    required.every((key) => Object.hasOwn(value, key))
  )
}

function stableCallId(tool, ctx) {
  const coordinates = [ctx?.sessionId, ctx?.inputId, ctx?.start, ctx?.request, ctx?.callId]
  if (!coordinates.every(item => typeof item === 'string' || Number.isSafeInteger(item))) return
  const digest = createHash('sha256').update(JSON.stringify(['ih-neo/teammates-tool-call/v1', tool, ...coordinates])).digest('hex').slice(0, 32)
  return `teammate-${tool.replaceAll('_', '-')}-${digest}`
}

function callId(tool, ctx) {
  return stableCallId(tool, ctx) ?? `teammate-${tool.replaceAll('_', '-')}-${randomUUID().replaceAll('-', '')}`
}

// Only live callers can mint a new id. Replay needs all five journal coordinates.
export function recordedMessageId(ctx) {
  if (!isNonEmpty(ctx?.sessionId) || !isNonEmpty(ctx.inputId) || !isNonEmpty(ctx.callId) ||
      !Number.isSafeInteger(ctx.start) || ctx.start < 1 || !Number.isSafeInteger(ctx.request) || ctx.request <= ctx.start) return
  return stableCallId('message', ctx)
}

function contextError(service, ctx) {
  if (!isRecord(ctx) || ctx.sessionId !== service.root.sessionId)
    return fail('TEAMMATE_SESSION_MISMATCH', 'This teammate tool can only be used by the session that owns the root service.')
  if (ctx.signal?.aborted) return fail('TEAMMATE_ABORTED', 'The teammate tool call was cancelled.')
  return undefined
}

// Delivery matches a report by message id and body, or by member, turn and
// receipt summary. Keep each agent's summary readable and progress mail intact.
function compactWaitMail({ messages, agents, blockedAgents }) {
  if (!messages.length && !blockedAgents?.length) return { messages, blockedAgents }
  const index = new Map(agents.map((agent, i) => [agent.id, i]))
  function receiptRef(id, text) {
    const i = index.get(id)
    if (typeof text === 'string' && agents[i]?.lastReceipt?.summary === text)
      return `agents[${i}].lastReceipt.summary`
  }

  return {
    messages: messages.map((message, i) => {
      if (message.kind !== 'completion') return message
      const { from, body, completion } = message
      const bodyRef = receiptRef(from, body)
      // Older turns and agents with summaryOmitted still have their own body.
      const summaryRef = typeof body === 'string' && completion?.summary === body
        ? bodyRef ?? `messages[${i}].body`
        : receiptRef(from, completion?.summary)
      return {
        ...message,
        ...(bodyRef && { body: undefined, bodyRef }),
        ...(summaryRef && { completion: { ...completion, summary: undefined, summaryRef } }),
      }
    }),
    blockedAgents: blockedAgents?.map(agent => {
      const summaryRef = receiptRef(agent.id, agent.lastReceipt?.summary)
      return summaryRef ? { ...agent, lastReceipt: { ...agent.lastReceipt, summary: undefined, summaryRef } } : agent
    }),
  }
}

/**
 * Root-facing model tool adapters. These tools only accept model arguments for
 * the target, message/role/description/prompt/name and wait options; the root
 * actor, expected revision, command shape and operation/message/request ids
 * are supplied by the host service. No production catalog is mounted here.
 */
export function createTeammatesTools(service, options = {}) {
  if (
    !service ||
    typeof service.spawn !== 'function' ||
    typeof service.send !== 'function' ||
    typeof service.interrupt !== 'function' ||
    typeof service.listAgents !== 'function' ||
    typeof service.waitAgent !== 'function' ||
    !service.root
  )
    throw new TypeError('createTeammatesTools requires a teammates service.')
  const timing = {
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  }

  async function guarded(ctx, run) {
    const invalid = contextError(service, ctx)
    if (invalid) return invalid
    try {
      return await run()
    } catch (error) {
      if (typeof error?.code === 'string' && error.code.startsWith('TEAMMATE_'))
        return fail(error.code, typeof error.publicMessage === 'string' ? error.publicMessage : String(error.message ?? error))
      throw error
    }
  }

  const roleViews = () => service.roleCapabilities && Object.fromEntries(
    CHILD_TEAMMATE_ROLES.map(role => [role, service.roleCapabilities(role)]),
  )
  const hasRoles = typeof service.roleCapabilities === 'function'
  const approvalProperty = service.recordLeadListing ? {
    approveWorkspaceCheck: {
      type: 'string',
      description: 'As full-access lead, approve ONE unconfined run for this assignment. Use the exact built-in ID from list_agents({includeCapabilities:true}) this turn. Omit to ask the user.',
    },
  } : {}
  const approvalKeys = Object.keys(approvalProperty)
  const validApproval = args => !Object.hasOwn(args, 'approveWorkspaceCheck') || isNonEmpty(args.approveWorkspaceCheck)
  const approvalArg = args => args.approveWorkspaceCheck === undefined ? {} : { approveWorkspaceCheck: args.approveWorkspaceCheck }

  // Keep ordinary tool frames small even for a host with a large check catalog.
  // Only the caller asking for capabilities gets every ID. Never include argv.
  function preflight() {
    if (!hasRoles) return 'Confirm the available tools before assigning edits or checks. '
    const edit = service.roleCapabilities('implementer').edit ? 'Use implementer for focused file and test edits.' : 'No child can edit files.'
    const limits = edit + ' No child has general shell access. '
    if (service.refreshWorkspaceChecks) return limits +
      'Before assigning a check, call list_agents({includeCapabilities:true}) for current roles and workspaceChecks IDs, names and paths. ' +
      'Assign a listed ID only to an eligible test_engineer or diagnostician. Each run requires approval. ' +
      (service.recordLeadListing ? 'With full access, set approveWorkspaceCheck to that ID on subagent or send_message to approve one run as lead. ' : '') +
      'If no child offers the needed check, as lead run it within your own permissions and approvals. Mark remaining checks unrun. '
    const offered = Object.entries(roleViews()).filter(([, caps]) => Object.keys(caps.checks).length)
    if (!offered.length) return limits + 'No child checks are available. Even test_engineer can only assess the evidence. As lead, run needed verification yourself within your own permissions and approvals. Identify what you ran and mark remaining checks unrun. '
    const byRole = offered.map(([role, caps]) => role + ' ' + JSON.stringify(caps.checks)).join(', ')
    const snapshots = offered.some(([, caps]) => caps.checks.snapshot || caps.checks.snapshotCommands)
    return limits + 'Assign execution only to roles listed for that ID. Each run requires approval. ' +
      (snapshots ? 'Snapshot runs exclude uncommitted changes. ' : '') +
      (byRole.length <= 800 ? byRole + '. ' : 'Use list_agents({includeCapabilities:true}) for IDs and eligible roles. ')
  }

  const subagent = {
    effect: 'execute',
    requiresLiveAdmission: true,
    confirmEachCall: true,
    definition: {
      name: 'subagent',
      description: preflight() +
        'Start a fresh teammate with a short description and an initial prompt. ' +
        'A reviewer cannot run commands or tests. Ask for a bounded static review, a direct verdict and any missing evidence. ' +
        'Static review and writing tests do not prove that tests ran. ' +
        'This returns durable acceptance only, not completion. Interim findings can arrive before the matching terminal receipt. ' +
        'Check wait_agent or list_agents. MODEL_TRUNCATED is a truthful terminal failure. Verify the evidence and avoid duplicate reviewers.',
      inputSchema: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            enum: [...CHILD_TEAMMATE_ROLES],
            description:
              'Choose architect for design, reviewer for static review, implementer for implementation, test_engineer for independent verification or diagnostician for diagnosis. Only assign edits or check IDs offered to that role.',
          },
          description: { type: 'string', description: 'Short description of the teammate task.' },
          prompt: { type: 'string', description: 'Initial task prompt delivered to the fresh teammate.' },
          name: { type: 'string', description: 'Optional unique lowercase child name.' },
          ...approvalProperty,
        },
        required: ['role', 'description', 'prompt'],
        additionalProperties: false,
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (
          !exactly(args, ['role', 'description', 'prompt'], ['name', ...approvalKeys]) ||
          !validApproval(args) ||
          typeof args.role !== 'string' ||
          !CHILD_TEAMMATE_ROLES.includes(args.role) ||
          typeof args.description !== 'string' ||
          !isNonEmpty(args.description) ||
          typeof args.prompt !== 'string' ||
          !isNonEmpty(args.prompt) ||
          (args.name !== undefined && (typeof args.name !== 'string' || !isNonEmpty(args.name)))
        )
          return fail(
            'INVALID_TEAMMATE_ARGUMENT',
            'subagent requires role (architect|implementer|test_engineer|reviewer|diagnostician), description and prompt; name is optional.',
          )
        const result = await service.spawn({
          role: args.role,
          description: args.description,
          prompt: args.prompt,
          ...(args.name !== undefined ? { name: args.name } : {}),
          operationId: callId('subagent', ctx),
          ...approvalArg(args),
        }, ctx)
        return {
          content: JSON.stringify({
            accepted: true,
            status: result.status,
            member: result.member,
            revision: result.revision,
            eventRevision: result.event?.revision ?? null,
            note: 'Durably accepted; this is not a completion claim. Use wait_agent or list_agents to observe the teammate.',
          }),
        }
      })
    },
  }

  const list_agents = {
    effect: 'read',
    concurrencySafe: true,
    requiresLiveAdmission: false,
    definition: {
      name: 'list_agents',
      description:
        'List the lead and all non-dead teammates. capacity.active counts running or reserved children, excluding the lead and idle history. capacity.limit is shared by all roles. Each member shows role, status, slotOccupied, blocked, recovery and lastReceipt with typed failureCode such as MODEL_TRUNCATED. The eight most recently settled teammates include summaries. Use wait_agent with targets to read older results marked summaryOmitted. A quarantined member is blocked. Set includeUsage for per-agent foreground usage, including the lead. Missing costs are unknown.' +
        (hasRoles ? ' Set includeCapabilities to inspect current role permissions and check IDs before assigning work.' : ''),
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          includeUsage: { type: 'boolean' },
          ...(hasRoles && { includeCapabilities: { type: 'boolean' } }),
        },
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (!exactly(args, [], hasRoles ? ['includeUsage', 'includeCapabilities'] : ['includeUsage']) ||
            Object.values(args).some(value => typeof value !== 'boolean'))
          return fail('INVALID_TEAMMATE_ARGUMENT', 'Use only the offered boolean options for list_agents.')
        if (args.includeCapabilities) await service.refreshWorkspaceChecks?.(ctx.signal)
        const result = await service.listAgents({ includeUsage: !!args.includeUsage, signal: ctx.signal, compact: true })
        const content = JSON.stringify({ root: result.root, agents: result.agents, revision: result.revision,
          capacity: result.capacity,
          ...(args.includeUsage && { usage: result.usage ?? null }),
          ...(args.includeCapabilities && { roles: roleViews(), workspaceChecks: service.workspaceCheckDetails?.() }) })
        // Capture exactly the catalog serialized above, without yielding to another refresh.
        if (args.includeCapabilities && !ctx.signal?.aborted) service.recordLeadListing?.(ctx)
        return { content }
      })
    },
  }

  const send_message = {
    effect: 'execute',
    requiresLiveAdmission: true,
    confirmEachCall: true,
    definition: {
      name: 'send_message',
      description:
        'Send by name or id. Returns durable acceptance only; check receipts or wait_agent. Board edits do not wake teammates. Use direct checks or PTC for routine work when available.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Current teammate name or member id.' },
          message: { type: 'string', description: 'Message body to deliver to the teammate.' },
          newTask: { type: 'boolean', description: 'Start unrelated work on an idle teammate without prior dialogue. Include the handoff in message. Omit for follow-ups.' },
          ...approvalProperty,
        },
        required: ['target', 'message'],
        additionalProperties: false,
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (
          !exactly(args, ['target', 'message'], ['newTask', ...approvalKeys]) ||
          (Object.hasOwn(args, 'newTask') && typeof args.newTask !== 'boolean') ||
          !validApproval(args) ||
          typeof args.target !== 'string' ||
          !isNonEmpty(args.target) ||
          typeof args.message !== 'string' ||
          !isNonEmpty(args.message)
        )
          return fail('INVALID_TEAMMATE_ARGUMENT', 'send_message requires nonblank target and message strings.')
        const messageId = callId('message', ctx)
        const independent = Object.hasOwn(args, 'newTask') && args.newTask === true ? { newTask: true } : {}
        const result = await service.send({
          target: args.target, message: args.message, messageId, ...independent, ...approvalArg(args),
        }, ctx)
        return {
          content: JSON.stringify({
            accepted: true,
            status: result.status,
            messageId,
            ...independent,
            target: result.targetMember ?? null,
            revision: result.revision,
            eventRevision: result.event?.revision ?? null,
            note: 'Durably accepted; this does not claim the teammate received, processed or completed the message.',
          }),
        }
      })
    },
  }

  const wait_agent = {
    effect: 'read',
    requiresLiveAdmission: false,
    definition: {
      name: 'wait_agent',
      description:
        'Wait for pending mail, selected teammates to settle or timeoutMs. A progress message can arrive before completion. Check the matching lastReceipt.turnId, status and failureCode even when messages is empty. Read agents[i].lastReceipt.summary; bodyRef and summaryRef point to identical text in this result. Omit targets for the eight most recent summaries, or name targets for full summaries. This read never consumes mail or wakes a teammate.',
      inputSchema: {
        type: 'object',
        properties: {
          targets: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional teammate names or ids to wait for. Omit to wait for any pending root mail.',
          },
          timeoutMs: { type: 'integer', minimum: 0, maximum: 300000, description: 'Maximum wait in milliseconds.' },
          fullDetails: { type: 'boolean', description: 'Include all available receipt summaries and inline repeated text instead of references.' },
        },
        additionalProperties: false,
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (
          !exactly(args, [], ['targets', 'timeoutMs', 'fullDetails']) ||
          (Object.hasOwn(args, 'fullDetails') && typeof args.fullDetails !== 'boolean') ||
          (args.targets !== undefined &&
            (!Array.isArray(args.targets) || args.targets.some((item) => typeof item !== 'string' || !isNonEmpty(item)))) ||
          (args.timeoutMs !== undefined &&
            (!Number.isSafeInteger(args.timeoutMs) || args.timeoutMs < 0 || args.timeoutMs > 300000))
        )
          return fail(
            'INVALID_TEAMMATE_ARGUMENT',
            'wait_agent accepts optional targets (non-empty string array), timeoutMs (integer 0..300000) and fullDetails (boolean).',
          )
        const result = await service.waitAgent(
          {
            ...(args.targets !== undefined ? { targets: args.targets } : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
          },
          { ...timing, signal: ctx.signal, compact: !args.fullDetails },
        )
        const { messages, blockedAgents } = args.fullDetails ? result : compactWaitMail(result)
        return {
          content: JSON.stringify({
            timedOut: result.timedOut,
            messages,
            agents: result.agents,
            revision: result.revision,
            blocked: result.blocked,
            blockedAgents,
          }),
        }
      })
    },
  }

  const interrupt_agent = {
    effect: 'execute',
    requiresLiveAdmission: true,
    confirmEachCall: true,
    definition: {
      name: 'interrupt_agent',
      description:
        'Request interruption of the current turn of a running teammate by name or id. The root lead is the only ancestor allowed to interrupt children. Returns durable acceptance; inspect wait_agent/list_agents for the outcome.',
      inputSchema: {
        type: 'object',
        properties: { target: { type: 'string', description: 'Current running teammate name or member id.' } },
        required: ['target'],
        additionalProperties: false,
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (!exactly(args, ['target']) || typeof args.target !== 'string' || !isNonEmpty(args.target))
          return fail('INVALID_TEAMMATE_ARGUMENT', 'interrupt_agent requires a nonblank target string.')
        const requestId = callId('interrupt', ctx)
        const result = await service.interrupt({ target: args.target, requestId })
        return {
          content: JSON.stringify({
            accepted: true,
            status: result.status,
            requestId,
            target: result.targetMember ?? null,
            interrupt: result.interrupt ?? null,
            revision: result.revision,
            eventRevision: result.event?.revision ?? null,
            note: 'Durable interrupt request; inspect list_agents or wait_agent for the resulting status.',
          }),
        }
      })
    },
  }

  return Object.freeze([subagent, list_agents, send_message, wait_agent, interrupt_agent])
}
