import { createPackageHost, PackageError } from '@ih-neo/package-host'
import { isToolDeadlineMs, startToolCall } from '@ih-neo/tool-deadline'
import { withResource, localFailure } from './resource.mjs'

// A package can supply its own error code, even on a PackageError. Keep private
// causes and arbitrary codes out of both the journal and the next model request.
const publicSetupCodes = new Set([
  'PACKAGE_HOST_CLOSED',
  'PACKAGE_UNAVAILABLE',
  'PACKAGE_UNMOUNTED',
  'PACKAGE_DEPENDENCY_CYCLE',
  'PACKAGE_DEPENDENCY_MISSING',
  'PACKAGE_DEPENDENCY_FAILED',
  'PACKAGE_DEPENDENCY_UNDECLARED',
  'PACKAGE_CLEANUP_FAILED',
  'INVALID_TOOL_PACKAGE',
])

function bindExecutor(service) {
  try {
    const execute = service?.execute
    if (typeof execute === 'function') return execute.bind(service)
  } catch {
    // A throwing accessor also means that no execution service was obtained.
  }
  throw localFailure('INVALID_TOOL_PACKAGE', 'Expected a tool package execution service.')
}

/**
 * Built-ins register their normal tools at admission. An extension declares its tool descriptions up front;
 * its service starts only when an authorized call actually needs it. Dependencies are scoped to this execution.
 * @typedef {{execute(name:string,args:Readonly<Record<string,unknown>>,context:import('@ih-neo/contracts').ToolContext,operationSignal?:AbortSignal):Promise<import('@ih-neo/contracts').ToolOutput> | import('@ih-neo/contracts').ToolOutput}} ToolService
 * @typedef {{id:string,requires?:readonly string[]} & ({tools:readonly (Omit<import('@ih-neo/contracts').SessionTool,'execute'|'sessionLocalWrite'> & {readonly timeoutMs?:number})[],mount(scope:import('@ih-neo/package-host').PackageScope):ToolService | Promise<ToolService>} | {tools?:undefined,mount(scope:import('@ih-neo/package-host').PackageScope):unknown})} ToolPackage
 */
export async function mountSessionTools(builtins, extensions = [], options = {}) {
  const host = createPackageHost([...builtins, ...extensions], options)
  try {
    const tools = (await Promise.all(builtins.map((p) => host.mount(p.id)))).flat()
    for (const pkg of extensions) {
      const id = pkg.id
      for (const tool of pkg.tools ?? []) {
        const name = tool.definition.name,
          timeoutMs = tool.timeoutMs,
          readOnly = tool.effect === 'read',
          propagateSetupErrors = readOnly || tool.effect === undefined
        if (timeoutMs !== undefined && !isToolDeadlineMs(timeoutMs))
          throw localFailure(
            'TOOL_DEADLINE_INVALID',
            'Expected a positive, supported tool deadline in milliseconds.',
          )
        tools.push({
          ...tool,
          // An extension cannot attest that its own writes are confined to this conversation.
          sessionLocalWrite: false,
          async execute(args, context) {
            const { signal } = context
            let run
            try {
              const service = await host.mount(id, signal)
              signal.throwIfAborted()
              run = bindExecutor(service)
              signal.throwIfAborted()
            } catch (cause) {
              if (signal.aborted) {
                if (propagateSetupErrors) throw signal.reason
                return {
                  errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH',
                  content: 'The tool call was cancelled before dispatch.',
                }
              }
              if (propagateSetupErrors && !(cause instanceof PackageError)) throw cause
              const code = cause?.code
              return {
                errorCode: publicSetupCodes.has(code) ? code : 'PACKAGE_MOUNT_FAILED',
                content: 'The selected tool package is unavailable. The tool was not dispatched.',
              }
            }
            // Once the service is invoked, even a synchronous throw can follow an external effect.
            if (timeoutMs === undefined) return run(name, args, context)
            // Admission, approvals and lazy service startup are outside the execution deadline.
            // Keep the turn's signal on context for identity-bound grants; each call owns its I/O signal.
            const { outcome } = startToolCall((operation) => run(name, args, context, operation), {
              signal,
              timeoutMs,
            })
            const observed = await outcome
            if (observed.kind === 'completed') return observed.value
            if (observed.kind === 'failed') throw observed.error
            if (readOnly && observed.kind === 'cancelled') throw observed.reason
            const timedOut = observed.kind === 'timed-out'
            // DSH's timeout-policy, ZCode's ToolDeadline and Pi/Codex shell tools
            // report a deadline as a tool result and let the model continue. A
            // timeout is not an operator confirmation step or a turn-ending hold.
            return {
              errorCode: timedOut ? 'TOOL_TIMEOUT' : 'TOOL_CANCELLED',
              content: JSON.stringify({
                status: timedOut ? 'timed-out' : 'cancelled',
                reason: timedOut ? 'deadline' : 'cancelled',
                timeoutMs,
                cleanup: 'unconfirmed',
                message: readOnly
                  ? 'Stopped waiting for this read. The producer may still be running.'
                  : timedOut
                    ? 'Stopped waiting at the tool deadline. The tool received the cancellation signal; verify side effects before retrying.'
                    : 'The tool call was cancelled. The tool received the cancellation signal; verify side effects before continuing.',
              }),
            }
          },
        })
      }
    }
    return { tools, host }
  } catch (cause) {
    return withResource(host, () => {
      throw cause
    })
  }
}
