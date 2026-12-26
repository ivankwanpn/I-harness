import { createHash } from 'node:crypto'

function valid(args) {
  return args && typeof args === 'object' && !Array.isArray(args) &&
    Object.keys(args).length === 2 && Object.hasOwn(args, 'target') && args.target === 'lead' &&
    Object.hasOwn(args, 'message') && typeof args.message === 'string' &&
    args.message.isWellFormed() && !!args.message.trim()
}

// Only the bound child session may use this tool. It has no member lookup,
// recipient selection or way to finish the assignment on the child's behalf.
export function createTeammateProgressTool(root, memberId, sessionId, send) {
  const grants = new WeakMap()
  const tool = {
    effect: 'write',
    requiresLiveAdmission: true,
    confirmEachCall: true,
    definition: {
      name: 'send_message',
      description: 'Send your lead a concrete interim finding or a request for help. Your final answer is delivered separately. A receipt confirms mailbox acceptance only.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', enum: ['lead'] },
          message: { type: 'string', description: 'Concise finding, evidence or blocker for the lead.' },
        },
        required: ['target', 'message'],
        additionalProperties: false,
      },
    },
    async execute(args, ctx) {
      const grant = grants.get(ctx)
      grants.delete(ctx)
      if (!grant || ctx.signal.aborted || ctx.sessionId !== sessionId || !valid(args) || grant.message !== args.message)
        return { errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', content: 'No progress report was sent.' }
      try {
        const result = await send(memberId, ctx, grant.messageId, grant.message)
        return { content: JSON.stringify({
          accepted: true, messageId: grant.messageId, target: 'lead', revision: result.revision,
        }) }
      } catch (error) {
        if (error?.code === 'TEAMMATE_COMMAND_REJECTED' || error?.code === 'TEAMMATE_REQUEST_INVALID' ||
            error?.code === 'TEAMMATE_SERVICE_SHUTTING_DOWN')
          return { errorCode: error.code, content: error.publicMessage }
        throw error
      }
    },
  }

  function approve(call, ctx, effect) {
    grants.delete(ctx)
    if (effect !== tool.effect || call.name !== tool.definition.name || ctx.sessionId !== sessionId ||
        ctx.liveAdmission !== true || ctx.signal.aborted || ctx.callId !== call.id ||
        !ctx.inputId || !Number.isSafeInteger(ctx.start) || !Number.isSafeInteger(ctx.request)) return 'deny'
    let args
    try { args = JSON.parse(call.argumentsJson) } catch { return 'deny' }
    if (!valid(args)) return 'deny'
    const digest = createHash('sha256').update(JSON.stringify([
      'ih-neo/teammate-progress/v1', root.sessionId, root.birth, memberId, sessionId,
      ctx.inputId, ctx.start, ctx.request, ctx.outerCallId, ctx.callId,
    ])).digest('hex').slice(0, 32)
    grants.set(ctx, { messageId: 'teammate-report-' + digest, message: args.message })
    return 'allow'
  }
  return { tool, approve }
}
