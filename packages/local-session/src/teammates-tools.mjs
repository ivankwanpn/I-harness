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

function callId(tool, ctx) {
  const coordinates = [ctx?.sessionId, ctx?.inputId, ctx?.start, ctx?.request, ctx?.callId]
  const digest =
    coordinates.every((item) => typeof item === 'string' || Number.isSafeInteger(item)) && coordinates.every((item) => item !== undefined)
      ? createHash('sha256').update(JSON.stringify(['ih-neo/teammates-tool-call/v1', tool, ...coordinates])).digest('hex').slice(0, 32)
      : randomUUID().replaceAll('-', '')
  return `teammate-${tool.replaceAll('_', '-')}-${digest}`
}

function contextError(service, ctx) {
  if (!isRecord(ctx) || ctx.sessionId !== service.root.sessionId)
    return fail('TEAMMATE_SESSION_MISMATCH', 'This teammate tool can only be used by the session that owns the root service.')
  if (ctx.signal?.aborted) return fail('TEAMMATE_ABORTED', 'The teammate tool call was cancelled.')
  return undefined
}

/**
 * Root-facing model tool adapters. These tools only accept model arguments for
 * the target, message/role/description/prompt/name and wait timing; the root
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

  const roles = service.roleCapabilities && Object.fromEntries(
    CHILD_TEAMMATE_ROLES.map(role => [role, service.roleCapabilities(role)]),
  )
  const offered = roles && Object.entries(roles).filter(([, caps]) => Object.keys(caps.checks).length)
  // Keep ordinary tool frames small even for a host with a large check catalog.
  // Only the caller asking for capabilities gets every ID. Never include argv.
  function preflight() {
    if (!roles) return ''
    const edit = roles.implementer.edit ? 'Only implementer can edit files.' : 'No child can edit files.'
    const limits = edit + ' No child has general shell access. '
    if (!offered.length) return limits + 'No checks configured. Report unrun and configure or reassign verification. '
    const byRole = offered.map(([role, caps]) => role + ' ' + JSON.stringify(caps.checks)).join(', ')
    return limits + 'Configured checks require approval. Snapshots exclude uncommitted changes. ' +
      (byRole.length <= 800 ? byRole : 'Use list_agents({includeCapabilities:true}) for IDs and eligible roles.') + ' '
  }

  const subagent = {
    effect: 'execute',
    requiresLiveAdmission: true,
    confirmEachCall: true,
    definition: {
      name: 'subagent',
      description:
        preflight() + 'Start a fresh teammate with one of the roles architect, implementer, test_engineer, reviewer or diagnostician. architect and reviewer are read-only analysis/static review (reviewer cannot run commands or tests)—reviewers do bounded static review and return a direct verdict, avoiding exhaustive narrative or tables, and must flag truncated or inconclusive evidence as inconclusive/failed. implementer has read/search and can edit workspace files when edit is granted—prefer an implementer for actual workspace edits; implementers keep edits focused and test them. test_engineer and diagnostician have read/search and can run only operator-configured workspace checks when the host offers that check tool; otherwise they are read/search only. When executable checks are available, use test_engineer for executable verification, and testers use those checks. wait_agent/messages are real completion or failure deliveries (e.g. MODEL_TRUNCATED is a truthful terminal failure, not a missing result or hang); do not assume an idle teammate lost its result—check status/messages, avoid duplicate reviewers or indefinite deterministic retries, and finalize with verified evidence once required edits and available verification/review evidence are reasonably gathered. Supply a short description and the initial prompt. This returns durable acceptance only, not completion; use wait_agent or list_agents to observe the teammate.',
      inputSchema: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            enum: [...CHILD_TEAMMATE_ROLES],
            description:
              'architect/reviewer: read-only analysis or static review (no commands/tests); implementer: read/search plus workspace edits when edit is granted; test_engineer/diagnostician: read/search plus operator-configured checks only when the host offers that tool, otherwise read/search only.',
          },
          description: { type: 'string', description: 'Short description of the teammate task.' },
          prompt: { type: 'string', description: 'Initial task prompt delivered to the fresh teammate.' },
          name: { type: 'string', description: 'Optional unique lowercase child name.' },
        },
        required: ['role', 'description', 'prompt'],
        additionalProperties: false,
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (
          !exactly(args, ['role', 'description', 'prompt'], ['name']) ||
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
        })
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
    requiresLiveAdmission: false,
    definition: {
      name: 'list_agents',
      description:
        'List the root lead and current non-dead teammates with role, status, active turn, blocked flag, recovery marker, and lastReceipt (turnId, terminal status, summary, typed failureCode such as MODEL_TRUNCATED). A quarantined member is reported as blocked, never live. Acknowledged terminal results remain visible in lastReceipt even when no pending mail remains. Read-only. Set includeUsage for per-agent foreground usage, including the lead. Incomplete counts are known subtotals. Missing costs are unknown.' +
        (roles ? ' Set includeCapabilities to inspect current role permissions and check IDs before assigning work.' : ''),
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          includeUsage: { type: 'boolean' },
          ...(roles && { includeCapabilities: { type: 'boolean' } }),
        },
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (!exactly(args, [], roles ? ['includeUsage', 'includeCapabilities'] : ['includeUsage']) ||
            Object.values(args).some(value => typeof value !== 'boolean'))
          return fail('INVALID_TEAMMATE_ARGUMENT', 'Use only the offered boolean options for list_agents.')
        const result = args.includeUsage
          ? await service.listAgents({ includeUsage: true, signal: ctx.signal })
          : await service.listAgents()
        return { content: JSON.stringify({ root: result.root, agents: result.agents, revision: result.revision,
          ...(args.includeUsage && { usage: result.usage ?? null }),
          ...(roles && args.includeCapabilities && { roles }) }) }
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
        'Send a message from the root lead to a current teammate by name or id. Returns durable acceptance only; delivery/completion is reflected in receipts and wait_agent. Task changes alone do not wake a teammate.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Current teammate name or member id.' },
          message: { type: 'string', description: 'Message body to deliver to the teammate.' },
        },
        required: ['target', 'message'],
        additionalProperties: false,
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (
          !exactly(args, ['target', 'message']) ||
          typeof args.target !== 'string' ||
          !isNonEmpty(args.target) ||
          typeof args.message !== 'string' ||
          !isNonEmpty(args.message)
        )
          return fail('INVALID_TEAMMATE_ARGUMENT', 'send_message requires nonblank target and message strings.')
        const messageId = callId('message', ctx)
        const result = await service.send({ target: args.target, message: args.message, messageId })
        return {
          content: JSON.stringify({
            accepted: true,
            status: result.status,
            messageId,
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
        'Wait until pending root mail exists or the selected teammates are no longer running, or until timeoutMs elapses. Returns {timedOut,messages,agents,revision}. Agents include status, lastReceipt and typed failureCode—even if a completion or failure was already delivered/acknowledged and messages is empty, the terminal result is still visible there; do not treat empty messages as a lost result or retry blindly. Read-only: never acknowledges, consumes or wakes mail.',
      inputSchema: {
        type: 'object',
        properties: {
          targets: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional teammate names or ids to wait for. Omit to wait for any pending root mail.',
          },
          timeoutMs: { type: 'integer', minimum: 0, maximum: 300000, description: 'Maximum wait in milliseconds.' },
        },
        additionalProperties: false,
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (
          !exactly(args, [], ['targets', 'timeoutMs']) ||
          (args.targets !== undefined &&
            (!Array.isArray(args.targets) || args.targets.some((item) => typeof item !== 'string' || !isNonEmpty(item)))) ||
          (args.timeoutMs !== undefined &&
            (!Number.isSafeInteger(args.timeoutMs) || args.timeoutMs < 0 || args.timeoutMs > 300000))
        )
          return fail(
            'INVALID_TEAMMATE_ARGUMENT',
            'wait_agent accepts optional targets (non-empty string array) and timeoutMs (integer 0..300000).',
          )
        const result = await service.waitAgent(
          {
            ...(args.targets !== undefined ? { targets: args.targets } : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
          },
          { ...timing, signal: ctx.signal },
        )
        return {
          content: JSON.stringify({
            timedOut: result.timedOut,
            messages: result.messages,
            agents: result.agents,
            revision: result.revision,
            blocked: result.blocked,
            blockedAgents: result.blockedAgents,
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
