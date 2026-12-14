import { createSessionTodos } from '@ih-neo/session-todos'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

/** The session birth binds this list to the same data as its reader. Edits require the executing writer. */
export function sessionTodoList(storage, root, sessionId, birth, authorize) {
  const journal = featureJournal(storage, root, birth, {
    kind: 'ih-neo/session-todos',
    schema: 1,
    sessionId,
    birth,
  })
  return createSessionTodos({
    load(id, operationId) {
      if (id !== sessionId) throw localFailure('TODO_SESSION_CHANGED', '待辦清單所屬會話已變更。')
      return journal.read((rows, value) => {
        if (!rows.length) return {}
        const last = value(rows.at(-1))
        if (last.snapshot?.revision !== rows.length || last.snapshot.sessionId !== sessionId)
          throw localFailure('TODO_RECORD_INVALID', '無法核對待辦清單的版本。')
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
}

export function todoTools(serviceFor, sessionId, onChange) {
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
    async execute(args, ctx) {
      ctx.signal.throwIfAborted()
      if (Object.keys(args).some((k) => k !== 'changes' && k !== 'revision'))
        return { errorCode: 'INVALID_TODO_REQUEST', content: 'Expected revision and changes.' }
      const operationId = JSON.stringify([ctx.inputId, ctx.start, ctx.request, ctx.callId])
      let result
      try {
        result = await serviceFor(ctx.signal).update(sessionId, {
          operationId,
          expectedRevision: args.revision,
          changes: args.changes,
        })
      } catch (cause) {
        if (cause instanceof TypeError) return { errorCode: 'INVALID_TODO_REQUEST', content: cause.message }
        throw cause
      }
      if (result.status === 'applied' || result.status === 'replayed') onChange?.(result.snapshot)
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
