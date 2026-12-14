import { parseArgs } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { relocateNativeSession, verifyNativeRelocation } from '@ih-neo/local-session'

export const relocateHelp =
  'ih-neo relocate --source-home DIR --source-workspace DIR --session ID --workspace NEW_DIR --archive NEW_DIR [--home DIR] [--image FILE] [--runtime DIR]\nih-neo relocate verify --session ID --workspace DIR --archive DIR [--home DIR] [--runtime DIR]'
export async function runRelocate(args) {
  if (args.includes('--help')) {
    console.log(relocateHelp)
    return
  }
  const verify = args[0] === 'verify'
  if (verify) args = args.slice(1)
  const str = { type: 'string' },
    { values: v } = parseArgs({
      args,
      options: {
        'source-home': str,
        'source-workspace': str,
        session: str,
        workspace: str,
        archive: str,
        home: str,
        runtime: str,
        image: { type: 'string', multiple: true },
      },
    })
  if (verify) {
    if (!v.session || !v.workspace || !v.archive) throw Error(relocateHelp)
    console.log(
      JSON.stringify(
        await verifyNativeRelocation({
          destinationWorkspace: path.resolve(v.workspace),
          destinationHome: path.resolve(
            v.home ?? process.env.IH_NEO_HOME ?? path.join(os.homedir(), '.ih-neo'),
          ),
          sessionId: v.session,
          archiveRoot: path.resolve(v.archive),
          runtime: v.runtime ?? process.env.IH_NEO_RUNTIME,
        }),
      ),
    )
    return
  }
  if (![v['source-home'], v['source-workspace'], v.session, v.workspace, v.archive].every(Boolean))
    throw Error(relocateHelp)
  const r = await relocateNativeSession({
    sourceHome: path.resolve(v['source-home']),
    sourceWorkspace: path.resolve(v['source-workspace']),
    sessionId: v.session,
    destinationWorkspace: path.resolve(v.workspace),
    destinationHome: path.resolve(v.home ?? process.env.IH_NEO_HOME ?? path.join(os.homedir(), '.ih-neo')),
    archiveRoot: path.resolve(v.archive),
    supplementalImages: (v.image ?? []).map((n) => path.resolve(n)),
    runtime: v.runtime ?? process.env.IH_NEO_RUNTIME,
  })
  console.log(
    JSON.stringify({
      sessionId: r.sessionId,
      workspace: r.target.workspace,
      archive: r.archive,
      records: r.records,
      inputs: r.inputs,
      attachments: r.images.length,
      originalJobs: Object.keys(r.jobIds).length,
      originalGoalRunsArchived: r.archivedRuns.length,
      head: r.commit,
      proposal: r.tip,
    }),
  )
}
