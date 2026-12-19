import { createSessionTodos } from '@ih-neo/session-todos'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

export const TODO_WRITE_TOOL_NAME = 'todo_write'
// Exact wording of the installed DSH tool-todo package with
// allowParallelInProgress: true (dsh-base). Guidance lives here, not in the
// shared foreground prompt prefix.
export const TODO_WRITE_DESCRIPTION =
  'Record and update a task list to plan multi-step work and show progress; skip it for trivial single-step tasks. Add one todo per concrete step before you start. While work remains, keep the todos being worked on `in_progress`, several only when work runs in parallel. Mark each todo `completed` as soon as it is done.'

/** The session birth binds this list to the same data as its reader. Edits require the executing writer. */
export function sessionTodoList(storage, root, sessionId, birth, authorize) {
  const journal = featureJournal(storage, root, birth, {
    kind: 'ih-neo/session-todos',
    schema: 1,
    sessionId,
    birth,
  })
  // Each tool call / desktop read gets its own service. Even on replay the
  // displayed snapshot belongs to the last *committed* row, not the caller.
  let latest
  const service = createSessionTodos({
    load(id, operationId) {
      if (id !== sessionId) throw localFailure('TODO_SESSION_CHANGED', '待辦清單所屬會話已變更。')
      return journal.read((rows, value) => {
        if (!rows.length) return {}
        const last = value(rows.at(-1))
        if (last.snapshot?.revision !== rows.length || last.snapshot.sessionId !== sessionId)
          throw localFailure('TODO_RECORD_INVALID', '無法核對待辦清單的版本。')
        latest = last
        const saved =
          operationId && rows.findLast((row) => value(row).receipt?.request.operationId === operationId)
        return { snapshot: last.snapshot, receipt: saved ? value(saved).receipt : undefined }
      })
    },
    commit({ expectedRevision, snapshot, receipt }) {
      if (!authorize) throw localFailure('TODO_WRITER_REQUIRED', '更新待辦清單需要原會話的執行權。')
      return journal.append(expectedRevision, { snapshot, receipt }, authorize)
    },
  })
  return {
    ...service,
    forDisplay(snapshot) {
      if (latest?.snapshot.revision !== snapshot.revision) return snapshot
      // Keep the receipt and the model-facing snapshot private and unchanged.
      try {
        const coordinate = JSON.parse(latest.receipt.request.operationId)
        if (Array.isArray(coordinate)) {
          const [inputId, start] = coordinate
          if (typeof inputId === 'string' && inputId && Number.isSafeInteger(start) && start > 0)
            return { ...snapshot, turn: { inputId, start } }
        }
      } catch {
        // Older entries without a turn coordinate are still readable as history.
      }
      return snapshot
    },
  }
}

function countsMessage(counts) {
  return `Updated todo list: ${counts.pending} pending, ${counts.inProgress} in progress, ${counts.completed} completed.`
}

/**
 * DSH-compatible model-facing whole-list tool. The model supplies only its complete todo list;
 * the host supplies the session, writer authority, revision and stable call operation ID.
 */
export function todoWriteTool(serviceFor, sessionId, onChange) {
  return {
    definition: {
      name: TODO_WRITE_TOOL_NAME,
      description: TODO_WRITE_DESCRIPTION,
      inputSchema: {
        type: 'object',
        required: ['todos'],
        additionalProperties: false,
        properties: {
          todos: {
            type: 'array',
            description: 'The COMPLETE task list, replacing any previous list.',
            items: {
              type: 'object',
              required: ['content', 'status'],
              additionalProperties: false,
              properties: {
                content: {
                  type: 'string',
                  description: 'What the task is — a short imperative line.',
                },
                status: {
                  type: 'string',
                  enum: ['pending', 'in_progress', 'completed'],
                  description: 'pending (not started) | in_progress (now) | completed (done).',
                },
              },
            },
          },
        },
      },
    },
    // Offered only when the turn carries live writer admission. The catalog
    // mounts this tool for a normal writable foreground session; restricted
    // sessions never mount it.
    requiresLiveAdmission: true,
    effect: 'write',
    sessionLocalWrite: true,
    async execute(args, ctx) {
      ctx.signal.throwIfAborted()
      if (
        typeof args !== 'object' ||
        args === null ||
        Array.isArray(args) ||
        Object.keys(args).some((key) => key !== 'todos') ||
        !Array.isArray(args.todos)
      )
        return {
          errorCode: 'INVALID_TODO_REQUEST',
          content: 'todo_write requires a complete todos array.',
        }
      const service = serviceFor(ctx.signal)
      const operationId = JSON.stringify([ctx.inputId, ctx.start, ctx.request, ctx.callId])
      const current = await service.read(sessionId)
      ctx.signal.throwIfAborted()
      let result
      try {
        result = await service.replace(sessionId, {
          operationId,
          expectedRevision: current.revision,
          todos: args.todos,
        })
      } catch (cause) {
        if (cause instanceof TypeError)
          return { errorCode: 'INVALID_TODO_REQUEST', content: cause.message }
        throw cause
      }
      if (result.status === 'applied' || result.status === 'replayed') {
        onChange?.(service.forDisplay?.(result.snapshot) ?? result.snapshot)
        return { content: countsMessage(result.counts) }
      }
      if (result.status === 'operation-id-reused') {
        // This call coordinate already wrote its receipt on an earlier revision.
        // If no later edit replaced that resulting list, the requested state is
        // already durable and the retry is a replay. Any other list is reported
        // as a conflict below and is never overwritten.
        const requested = args.todos.map((todo) =>
          typeof todo?.content === 'string'
            ? { content: todo.content.trim(), status: todo.status }
            : todo,
        )
        if (JSON.stringify(result.todos) === JSON.stringify(requested)) {
          onChange?.(service.forDisplay?.(result.snapshot) ?? result.snapshot)
          return { content: countsMessage(result.counts) }
        }
      }
      return {
        errorCode: 'TODO_REVISION_CONFLICT',
        content: `Todo list changed before this update was saved. Current revision ${result.snapshot.revision}: ${JSON.stringify(result.todos)}. Call todo_write again with the complete list to apply it.`,
      }
    },
  }
}

/**
 * Select todo tools for one session. New sessions (prompt version 3+) use the single
 * DSH-compatible whole-list tool only in a normal writable foreground session. Older sessions
 * and restricted modes keep the legacy deferred read/update pair and its existing filtering.
 */
export function sessionTodoTools({ promptVersion, writable, serviceFor, sessionId, onChange }) {
  return promptVersion !== undefined && promptVersion >= 3 && writable
    ? [todoWriteTool(serviceFor, sessionId, onChange)]
    : todoTools(serviceFor, sessionId, onChange, writable === true)
}

export function todoTools(serviceFor, sessionId, onChange, writable = false) {
  const read = {
    deferred: true,
    definition: {
      name: 'read_todos',
      description: 'Read the session task list revision and all tasks with their IDs and statuses.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    requiresLiveAdmission: false,
    effect: 'read',
    async execute(args, ctx) {
      ctx.signal.throwIfAborted()
      if (Object.keys(args).length)
        return { errorCode: 'INVALID_TODO_REQUEST', content: 'Read takes no arguments.' }
      return { content: JSON.stringify(await serviceFor(ctx.signal).read(sessionId)) }
    },
  }
  const write = {
    deferred: true,
    definition: {
      name: 'update_todos',
      description:
        'Apply ordered changes to session tasks at the revision from read_todos. Reread on conflict. Project files stay unchanged.',
      inputSchema: {
        type: 'object',
        required: ['revision', 'changes'],
        additionalProperties: false,
        properties: {
          revision: { type: 'integer', minimum: 0 },
          changes: {
            type: 'array',
            description:
              'Add a new id with content (default status pending). Edit content or status by id. Remove by id. Clear takes only type.',
            minItems: 1,
            items: {
              type: 'object',
              required: ['type'],
              additionalProperties: false,
              properties: {
                type: { type: 'string', enum: ['add', 'edit', 'remove', 'clear'] },
                id: { type: 'string' },
                content: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              },
            },
          },
        },
      },
    },
    requiresLiveAdmission: true,
    effect: 'write',
    // An older foreground session edits the very same local todo journal.
    // Do not extend this to restricted actors, proposals or replacement packages.
    ...(writable && { sessionLocalWrite: true }),
    async execute(args, ctx) {
      ctx.signal.throwIfAborted()
      if (Object.keys(args).some((k) => k !== 'changes' && k !== 'revision'))
        return { errorCode: 'INVALID_TODO_REQUEST', content: 'Expected revision and changes.' }
      const operationId = JSON.stringify([ctx.inputId, ctx.start, ctx.request, ctx.callId])
      const service = serviceFor(ctx.signal)
      let result
      try {
        result = await service.update(sessionId, {
          operationId,
          expectedRevision: args.revision,
          changes: args.changes,
        })
      } catch (cause) {
        if (cause instanceof TypeError) return { errorCode: 'INVALID_TODO_REQUEST', content: cause.message }
        throw cause
      }
      if (result.status === 'applied' || result.status === 'replayed')
        onChange?.(service.forDisplay?.(result.snapshot) ?? result.snapshot)
      return {
        content: JSON.stringify(result),
        ...(['conflict', 'operation-id-reused'].includes(result.status) && {
          errorCode: 'TODO_REVISION_CONFLICT',
        }),
      }
    },
  }
  return [read, write]
}
