import { createCodeMode } from '@ih-neo/code-mode'
const allowed = new Set(['read_file', 'search_text', 'find_files', 'list_directory'])

function readAdmission(currentApproval, { inputId, start }) {
  function snapshot() {
    try {
      const live = currentApproval()
      if (!live || live.inputId !== inputId || live.start !== start) return
      const { revision, policy } = live
      if (!Number.isSafeInteger(revision) || (policy !== 'scoped' && policy !== 'ask-changes')) return
      return { revision, policy }
    } catch {
      // An unavailable approval state cannot grant a read.
    }
  }
  const initial = snapshot()
  return () => {
    if (!initial) return false
    const live = snapshot()
    return live?.revision === initial.revision && live.policy === initial.policy
  }
}

// Reuse only the selected session's built-in read ports. No script interpreter,
// ambient file system, custom commands, network or forwarded write capability.
export function readPlanTool(reads, currentApproval, goalCheck = undefined) {
  const byName = new Map(
    reads
      .filter((t) => t.effect === 'read' && allowed.has(t.definition.name) && !t.confirmEachCall)
      .map((t) => [t.definition.name, t]),
  )
  if (!byName.has('read_file') || !byName.has('search_text')) return null
  return {
    effect: 'read',
    deferred: true,
    // A plan cannot outlive any of its mounted readers' admission grants.
    requiresLiveAdmission: [...byName.values()].some((tool) => tool.requiresLiveAdmission !== false),
    definition: {
      name: 'code_mode',
      description:
        'Combine dependent workspace reads in one ordered plan. Refer to a prior JSON result with {"$ref":"hit","path":["matches",0,"path"]}. Use the matching version for a follow-up read. A refusal stops later steps. Use individual calls if approval is required.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['steps'],
        properties: {
          steps: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'tool', 'args'],
              properties: {
                id: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_-]{0,63}$' },
                tool: { type: 'string', enum: [...byName.keys()] },
                args: {
                  type: 'object',
                  description: 'Arguments of the named tool. Values can also refer to earlier results.',
                },
              },
            },
          },
        },
      },
    },
    async execute(args, ctx) {
      const { signal } = ctx
      signal.throwIfAborted()
      const admitted = readAdmission(currentApproval, ctx)
      let revokedStep
      let activeReader
      const mode = createCodeMode({
        async authorize(call) {
          signal.throwIfAborted()
          if (!byName.has(call.tool) || !admitted()) return 'deny'
          if (goalCheck && (await goalCheck(ctx)) !== undefined) return 'deny'
          return 'allow'
        },
        tools: [...byName].map(([name, tool]) => ({
          name,
          effect: 'read',
          async execute(call) {
            // Code mode yields between authorization and this callback. Check and issue synchronously.
            if (!admitted()) {
              revokedStep = call.id
              throw new Error('Read approval expired')
            }
            signal.throwIfAborted()
            activeReader = tool.execute(call.args, ctx)
            try {
              const output = await activeReader
              return { content: output.content, ...(output.errorCode && { errorCode: output.errorCode }) }
            } finally {
              activeReader = undefined
            }
          },
        })),
      })
      let result
      try {
        result = await mode.run(args, signal)
      } catch {
        return {
          errorCode: 'INVALID_READ_PLAN',
          content: 'Use only the offered read tools with valid arguments and references to earlier steps.',
        }
      } finally {
        // Runs are sequential. Cancellation can stop the wait while the one active reader cleans up.
        if (activeReader) await Promise.allSettled([activeReader])
        signal.throwIfAborted()
      }
      if (revokedStep) {
        // Code mode counts callback entry as dispatch. No reader ran or returned a result here.
        result = {
          ...result,
          status: 'denied',
          steps: result.steps.map((step) =>
            step.id === revokedStep
              ? { ...step, status: 'denied', code: 'APPROVAL_DENIED', dispatched: false }
              : step,
          ),
        }
      }
      return {
        content: JSON.stringify(result),
        ...(result.status === 'denied'
          ? { errorCode: 'READ_PLAN_APPROVAL_REQUIRED' }
          : result.status === 'failed'
            ? { errorCode: 'READ_PLAN_FAILED' }
            : {}),
      }
    },
  }
}

export function planReads(result) {
  const files = []
  for (const step of result.steps ?? []) {
    if (step.status !== 'completed' || !['read_file', 'list_directory'].includes(step.tool)) continue
    const raw = result.results?.[step.id]
    if (raw?.errorCode) continue
    const file = JSON.parse(raw.content)
    if (typeof file.path === 'string')
      files.push({ path: file.path, directory: step.tool === 'list_directory', revision: file.revision })
  }
  return files
}
