import { parseArgs } from 'node:util'
import { readFile } from 'node:fs/promises'
import { closeLegacyHttpTransport, localWorkspace, localFailure, withResource } from '@ih-neo/local-session'
import { closeSystemFetch } from '@ih-neo/http-transport'

export const teamHelp = `ih-neo team preview --file PLAN.json [--workspace DIR] [--session ID]
ih-neo team start --file PLAN.json --confirm DIGEST
ih-neo team list | status --team-id ID
ih-neo team resume --team-id ID --revision N [--operation-id ID [--diagnosis TEXT]]
ih-neo team cancel --team-id ID
Preview confirms the recipients, files, dependencies and permissions. Start waits for completion.
A resume never sends an already claimed step twice. Ctrl+C stops only this local team.`
const invalid = () => localFailure('INVALID_ARGUMENT', teamHelp)
export async function runTeam([action, ...args]) {
  if (action === '--help' || args.includes('--help')) return console.log(teamHelp)
  const string = { type: 'string' }
  let p
  try {
    p = parseArgs({
      args,
      options: {
        file: string,
        confirm: string,
        workspace: string,
        session: string,
        'team-id': string,
        revision: string,
        'operation-id': string,
        diagnosis: string,
        json: { type: 'boolean' },
      },
    }).values
  } catch {
    throw invalid()
  }
  const setup = ['start', 'preview'].includes(action)
  const resume = action === 'resume'
  if (
    !['start', 'preview', 'list', 'status', 'resume', 'cancel'].includes(action) ||
    Object.values(p).some((v) => typeof v === 'string' && !v.trim()) ||
    setup !== (p.file !== undefined) ||
    (action === 'start') !== (p.confirm !== undefined) ||
    (action !== 'list' && !setup) !== (p['team-id'] !== undefined) ||
    resume !== (p.revision !== undefined) ||
    (resume && (!/^[1-9]\d*$/.test(p.revision) || !Number.isSafeInteger(Number(p.revision)))) ||
    (!resume && p['operation-id']) ||
    (p.diagnosis && !p['operation-id'])
  )
    throw invalid()
  let definition
  if (setup) {
    try {
      definition = JSON.parse(await readFile(p.file, 'utf8'))
    } catch {
      throw invalid()
    }
  }
  const id = p.session ?? 'main',
    teamId = definition?.id ?? p['team-id']
  const controller = new AbortController()
  await withResource(await localWorkspace(p.workspace ?? process.cwd()), async (ws) => {
    const teams = ws.teams
    const result = await withResource(ws.backgroundJobs(), async (jobs) => {
      return withResource(
        {
          close: async () => {
            try {
              await closeSystemFetch()
            } finally {
              await closeLegacyHttpTransport(ws.load)
            }
          },
        },
        async () => {
        if (action === 'list') return teams.list(id, jobs)
        if (action === 'status') return teams.status(id, teamId, jobs)
        if (action === 'cancel') return teams.cancel(id, teamId, jobs)
        let owned = false
        const stop = () => {
          controller.abort()
          if (owned) void teams.cancel(id, teamId, jobs).catch(() => {})
        }
        process.on('SIGINT', stop)
        try {
          if (action === 'preview') return teams.preview(id, definition, controller.signal)
          const first = resume
            ? await teams.resume(
                id,
                teamId,
                { revision: Number(p.revision), operationId: p['operation-id'], diagnosis: p.diagnosis },
                jobs,
                controller.signal,
              )
            : await teams.start(id, definition, p.confirm, jobs, controller.signal)
          owned = first.running
          if (owned && controller.signal.aborted) stop()
          return await teams.join(id, teamId, jobs)
        } finally {
          process.off('SIGINT', stop)
        }
      })
    })
    console.log(JSON.stringify(result))
    if (['start', 'resume'].includes(action) && result.phase !== 'completed')
      process.exitCode = controller.signal.aborted ? 130 : 2
  })
}
