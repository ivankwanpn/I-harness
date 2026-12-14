import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { localWorkspace, withResource, localFailure } from '@ih-neo/local-session'
import { openGitProposal } from '@ih-neo/git-workspace'
import { terminalText } from './turn-output.mjs'
export const renameHelp = `ih-neo rename preview --file PATH (--line N --column N | --offset N) --to NAME [--revision COMMIT] [--version BLOB] [--tsconfig FILE] [--operation-id ID] [--new-proposal] [--workspace DIR] [--session ID] [--json]
ih-neo rename show --job ID [--scope] [--cursor CURSOR] [--workspace DIR] [--session ID] [--json]
ih-neo rename status --job ID [--workspace DIR] [--session ID] [--json]
ih-neo rename apply --job ID --confirm DIGEST [--revision ORIGINAL_COMMIT] [--workspace DIR] [--session ID] [--json]`
const bad = () => localFailure('INVALID_RENAME_ARGUMENT', renameHelp)
export async function runRename(args) {
  const [action, ...rest] = args
  if (action === '--help' || action === 'help') return console.log(renameHelp)
  const str = { type: 'string' },
    flag = { type: 'boolean' },
    options = { workspace: str, session: str, json: flag }
  const choices = {
    preview: {
      file: str,
      line: str,
      column: str,
      offset: str,
      to: str,
      revision: str,
      version: str,
      tsconfig: str,
      'operation-id': str,
      'new-proposal': flag,
    },
    show: { job: str, cursor: str, scope: flag },
    status: { job: str },
    apply: { job: str, confirm: str, revision: str },
  }
  if (!Object.hasOwn(choices, action)) throw bad()
  const { values: v } = parseArgs({ args: rest, options: { ...options, ...choices[action] } })
  const num = (k, min = 1) => {
    if (v[k] === undefined) return
    const n = Number(v[k])
    if (!/^\d+$/.test(v[k]) || !Number.isSafeInteger(n) || n < min) throw bad()
    return n
  }
  const id = v.session ?? (v['new-proposal'] ? randomUUID() : 'main')
  if (action === 'preview') {
    if (
      !v.file?.trim() ||
      !v.to?.trim() ||
      (v.line === undefined) !== (v.column === undefined) ||
      (v.offset === undefined && v.line === undefined) ||
      (v.revision !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v.revision)) ||
      (v['operation-id'] !== undefined && !/^[-\w]{1,128}$/.test(v['operation-id']))
    )
      throw bad()
    num('line')
    num('column')
    num('offset', 0)
  } else if (
    !/^[a-f0-9]{64}$/.test(v.job ?? '') ||
    (action === 'apply' && !/^[a-f0-9]{64}$/.test(v.confirm ?? ''))
  )
    throw bad()
  await withResource(await localWorkspace(v.workspace ?? process.cwd()), async (ws) =>
    withResource(ws.backgroundJobs(), async (jobs) => {
      let job
      const stop = new AbortController(),
        interrupt = () => {
          stop.abort()
          if (job?.owned) void jobs.cancel(id, job.id).catch(() => {})
        }
      process.once('SIGINT', interrupt)
      try {
        let result
        if (action === 'preview') {
          const loc = ws.location(id, { propose: !!v['new-proposal'] })
          let log = await loc.read(true)
          if (!log && v['new-proposal']) {
            try {
              log = await loc.writer(false)
            } catch (e) {
              if (!(log = await loc.read(true))) throw e
            }
          }
          if (!log)
            throw localFailure(
              'RENAME_PROPOSAL_REQUIRED',
              'Use an existing proposal session, or create an independent proposal with --new-proposal.',
            )
          const binding = await withResource(log, (l) => l.header().proposal)
          if (!binding)
            throw localFailure(
              'RENAME_PROPOSAL_REQUIRED',
              'Choose a proposal session. An existing ordinary conversation was left unchanged.',
            )
          const revision =
            v.revision ?? (await (await openGitProposal(ws.workspace, binding)).status()).revision
          const query = {
            path: v.file,
            revision,
            newName: v.to,
            ...(v.line !== undefined && { line: num('line'), column: num('column') }),
            ...(v.offset !== undefined && { offset: num('offset', 0) }),
            ...(v.tsconfig && { project: v.tsconfig }),
            ...(v.version && { version: v.version }),
          }
          job = await ws.renames.start(id, v['operation-id'] ?? randomUUID(), query, jobs, stop.signal)
          if (stop.signal.aborted && job.owned) await jobs.cancel(id, job.id)
          if (job.owned) await jobs.join(id, job.id)
          result = await ws.renames.page(id, { id: job.id }, jobs, stop.signal)
        } else if (action === 'show')
          result = await ws.renames.page(
            id,
            { id: v.job, ...(v.cursor && { cursor: v.cursor }), ...(v.scope && { view: 'projects' }) },
            jobs,
            stop.signal,
          )
        else {
          const p = await ws.renames.page(id, { id: v.job }, jobs, stop.signal)
          if (p.status !== 'completed') result = p
          else {
            const proof = {
              id: v.job,
              revision: v.revision ?? p.revision,
              digest: action === 'apply' ? v.confirm : p.digest,
            }
            result = await ws.renames[action === 'apply' ? 'apply' : 'observe'](id, proof, jobs, stop.signal)
          }
        }
        const rows = result.rows ?? [],
          projects = result.projects ?? []
        const human = [
          result.oldName ? result.oldName + ' → ' + result.newName : result.status,
          'Session ' + id,
          'Job ' + result.id,
          ...(result.revision ? ['Proposal commit ' + result.revision] : []),
          ...(result.coverage
            ? ['Scope ' + result.coverage.config + ' · ' + result.coverage.files + ' checked files']
            : []),
          ...(result.symbolKind ? ['Symbol kind ' + result.symbolKind] : []),
          ...(result.warningCodes ?? []).map((code) =>
            code === 'exported-name'
              ? 'Exported name changes. Check consumers outside the selected project.'
              : 'Runtime .name may change. Check consumers that use it.',
          ),
          ...(result.total ? ['Edits ' + result.total + ' in ' + result.fileCount + ' files'] : []),
          ...rows.map((e) => e.path + ':' + e.line + ':' + e.column + '  ' + e.before + ' → ' + e.after),
          ...projects.map((p) => p.config + ' · ' + p.checkedFiles + ' tracked source files'),
          ...(result.digest ? ['Preview ' + result.digest] : []),
          ...(result.nextCursor ? ['More: --cursor ' + result.nextCursor] : []),
          result.code,
          result.message,
        ]
          .filter(Boolean)
          .join('\n')
        console.log(v.json ? JSON.stringify({ ...result, sessionId: id }) : terminalText(human))
        if (['stopped', 'unconfirmed', 'failed', 'incomplete', 'stale'].includes(result.status))
          process.exitCode = 1
      } finally {
        process.removeListener('SIGINT', interrupt)
      }
    }),
  )
}
