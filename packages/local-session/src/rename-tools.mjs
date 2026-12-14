import { createHash } from 'node:crypto'
const str = { type: 'string' },
  pos = { type: 'integer', minimum: 1 }
const terminal = new Set(['failed', 'stopped', 'unconfirmed', 'incomplete'])
/** The model can submit a compiler query or confirm a stored preview, never supply its own replacement list. */
export function renameTools(api, { sessionId, jobs, writable }) {
  if (!jobs) return []
  const wrap = (name, effect, description, properties, required, run) => ({
    deferred: true,
    requiresLiveAdmission: effect === 'write',
    effect,
    definition: {
      name,
      description,
      inputSchema: { type: 'object', additionalProperties: false, properties, required },
    },
    async execute(args, ctx) {
      try {
        const value = await run(args, ctx)
        return {
          content: JSON.stringify(value),
          ...(terminal.has(value.status) && { errorCode: value.code ?? 'RENAME_UNCONFIRMED' }),
        }
      } catch (e) {
        ctx.signal.throwIfAborted()
        return { errorCode: e.code ?? 'RENAME_UNCONFIRMED', content: e.publicMessage ?? e.message }
      }
    },
  })
  const location = {
    revision: { ...str, description: 'Exact Git proposal commit ID.' },
    path: str,
    version: { ...str, description: 'Expected Git blob ID of the original file.' },
    offset: { type: 'integer', minimum: 0 },
    line: pos,
    column: pos,
    project: { ...str, description: 'Relative tsconfig or jsconfig path. Omit for automatic selection.' },
    newName: str,
  }
  const proof = {
    id: str,
    revision: { ...str, description: 'Original proposal commit ID for this job.' },
    digest: { ...str, description: 'Use the digest from its completed read_symbol_rename result.' },
  }
  const publish = (action) => (args, ctx) => api[action](sessionId, args, jobs, ctx.signal)
  return [
    wrap(
      'preview_symbol_rename',
      'read',
      'Preview a TypeScript/JavaScript rename in a Git proposal without editing files. Use a 1-based UTF-16 line and column or a 0-based UTF-8 byte offset. Pass the background job ID to read_symbol_rename.',
      location,
      ['revision', 'path', 'newName'],
      async (args, ctx) => {
        const parentCall = {
          inputId: ctx.inputId,
          start: ctx.start,
          request: ctx.request,
          callId: ctx.callId,
        }
        const op = createHash('sha256')
          .update(JSON.stringify(['rename', ...Object.values(parentCall)]))
          .digest('hex')
        return api.start(sessionId, op, args, jobs, ctx.signal, parentCall)
      },
    ),
    wrap(
      'read_symbol_rename',
      'read',
      'Read rename job status by id. Completed previews return the revision, digest and paged edits. Use view=projects for tsconfig scope.',
      {
        id: str,
        cursor: { ...str, description: 'Use nextCursor from the same job and view.' },
        view: { type: 'string', enum: ['edits', 'projects'] },
      },
      ['id'],
      (args, ctx) => api.page(sessionId, args, jobs, ctx.signal),
    ),
    wrap(
      'check_symbol_rename',
      'read',
      'Check whether a rename was committed to the Git proposal without retrying the write. Returns published, not-published or stale.',
      proof,
      ['id', 'revision', 'digest'],
      publish('observe'),
    ),
    ...(writable
      ? [
          wrap(
            'apply_symbol_rename',
            'write',
            'Apply the completed rename preview as one commit to the same Git proposal. The working tree and index stay unchanged.',
            proof,
            ['id', 'revision', 'digest'],
            publish('applyTool'),
          ),
        ]
      : []),
  ]
}
