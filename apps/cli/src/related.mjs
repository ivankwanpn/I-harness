import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { localWorkspace, withResource, localFailure } from '@ih-neo/local-session'
import { terminalText } from './turn-output.mjs'
export const relatedHelp = `ih-neo related "identifier or description" [--directory RELATIVE_DIR] [--revision COMMIT] [--limit N] [--operation-id ID] [--workspace DIR] [--session ID] [--json]
ih-neo related --job ID [--cursor CURSOR] [--workspace DIR] [--session ID] [--json]`
export async function runRelated(args) {
  if (args.length === 1 && ['--help', 'help'].includes(args[0])) return console.log(relatedHelp)
  const str = { type: 'string' },
    { values: v, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        workspace: str,
        session: str,
        json: { type: 'boolean' },
        revision: str,
        limit: str,
        directory: str,
        'operation-id': str,
        job: str,
        cursor: str,
      },
    })
  const invalid = () => localFailure('INVALID_RELATED_QUERY', relatedHelp)
  if (
    v.job !== undefined
      ? positionals.length ||
        ['directory', 'revision', 'limit', 'operation-id'].some((k) => v[k] !== undefined) ||
        !/^[a-f0-9]{64}$/.test(v.job)
      : positionals.length !== 1 || !positionals[0].trim() || v.cursor !== undefined
  )
    throw invalid()
  if (v.limit !== undefined && !/^[1-9]\d*$/.test(v.limit)) throw invalid()
  const session = v.session ?? 'main'
  await withResource(await localWorkspace(v.workspace ?? process.cwd()), async (ws) =>
    withResource(ws.backgroundJobs(), async (jobs) => {
      const stop = new AbortController()
      let job
      const cancel = () => {
        stop.abort()
        if (job?.owned) void jobs.cancel(session, job.id).catch(() => {})
      }
      process.once('SIGINT', cancel)
      try {
        if (!v.job) {
          job = await ws.relatedCode.start(
            session,
            v['operation-id'] ?? randomUUID(),
            {
              text: positionals[0],
              ...(v.revision && { revision: v.revision }),
              ...(v.directory && { directory: v.directory }),
              ...(v.limit !== undefined && { limit: Number(v.limit) }),
            },
            jobs,
            stop.signal,
          )
          if (stop.signal.aborted && job.owned) await jobs.cancel(session, job.id)
          if (job.owned) await jobs.join(session, job.id)
        }
        const p = await ws.relatedCode.page(
          session,
          { id: v.job ?? job.id, ...(v.cursor && { cursor: v.cursor }) },
          jobs,
          stop.signal,
        )
        const lines = [
          p.status + ' · ' + p.id,
          p.revision ?? p.source,
          p.coverage && 'Indexed ' + p.coverage.indexed + ' of ' + p.coverage.considered + ' regular files',
          ...(p.hits ?? []).map(
            (h) =>
              h.path +
              ':' +
              h.startLine +
              '–' +
              h.endLine +
              ' · byte ' +
              h.startByte +
              ' · ' +
              h.version +
              '\n' +
              h.text,
          ),
          p.nextCursor && 'Next: --cursor ' + p.nextCursor,
          p.code,
          p.message,
        ].filter(Boolean)
        console.log(v.json ? JSON.stringify(p) : terminalText(lines.join('\n')))
        if (!['completed', 'accepted', 'running'].includes(p.status)) process.exitCode = 1
      } finally {
        process.removeListener('SIGINT', cancel)
      }
    }),
  )
}
