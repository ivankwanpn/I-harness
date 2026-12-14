import { createWorkspaceMemory } from '@ih-neo/workspace-memory'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

export function projectNotes(storage, root, workspaceId, assertWorkspace) {
  const journal = featureJournal(storage, root, workspaceId, {
    kind: 'ih-neo/workspace-memory',
    schema: 1,
    workspaceId,
  })
  const check = (id) => {
    if (id !== workspaceId) throw localFailure('NOTE_WORKSPACE_CHANGED', '筆記所屬工作區已變更。')
  }
  function latest(rows, value, id) {
    const row = rows.findLast((r) => value(r).id === id)
    return row ? (value(row).next ?? undefined) : undefined
  }
  return createWorkspaceMemory({
    workspaceId,
    store: {
      async read(scope, id) {
        check(scope)
        await assertWorkspace()
        return journal.read((rows, value) => latest(rows, value, id))
      },
      async list(scope) {
        check(scope)
        await assertWorkspace()
        return journal.read((rows, value) => {
          const values = new Map()
          for (const row of rows) {
            const note = value(row)
            if (note.next) values.set(note.id, note.next)
            else values.delete(note.id)
          }
          return [...values.values()]
        })
      },
      commit(write) {
        check(write.workspaceId)
        return journal.change((rows, value) => {
          if ((latest(rows, value, write.id)?.revision ?? null) !== write.expectedRevision) return
          return { id: write.id, next: write.next }
        }, assertWorkspace)
      },
    },
  })
}

export function readNotesTool(notes) {
  return {
    deferred: true,
    effect: 'read',
    requiresLiveAdmission: false,
    definition: {
      name: 'read_project_notes',
      description:
        'List saved workspace notes with {} or search titles and bodies with query. Both return metadata. Use id alone to read a full note.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { query: { type: 'string' }, id: { type: 'string' } },
      },
    },
    async execute(args, ctx) {
      ctx.signal.throwIfAborted()
      if (
        Object.keys(args).some((k) => !['query', 'id'].includes(k)) ||
        (args.query !== undefined && args.id !== undefined)
      )
        return {
          errorCode: 'INVALID_NOTE_QUERY',
          content: 'Provide a query, a note id, or no arguments to list.',
        }
      const value =
        args.id !== undefined
          ? await notes.read(args.id)
          : args.query !== undefined
            ? await notes.search(args.query)
            : await notes.list()
      ctx.signal.throwIfAborted()
      return value === undefined
        ? { errorCode: 'NOTE_NOT_FOUND', content: 'No matching project note.' }
        : { content: JSON.stringify(value) }
    },
  }
}
