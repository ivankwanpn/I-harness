import { parseArgs } from 'node:util'
import { localWorkspace, localFailure, withResource } from '@ih-neo/local-session'
import { terminalText } from './turn-output.mjs'

export const rewindHelp = `ih-neo rewind [--workspace DIR] [--session ID] [--revision HEAD] [--target ANCESTOR] [--show FILE] [--json]
ih-neo rewind --revision HEAD --target ANCESTOR --confirm DIGEST [--workspace DIR] [--session ID] [--json]
Preview undoing the last proposal edit or restoring a chosen ancestor. Confirmation adds a proposal commit, preserving the working tree and index.`

export async function runRewind(args) {
  const t = { type: 'string' }
  const { values: v } = parseArgs({
    args,
    options: {
      workspace: t,
      session: t,
      revision: t,
      target: t,
      confirm: t,
      show: t,
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (v.help) return console.log(rewindHelp)
  const apply = v.confirm !== undefined
  if (
    (apply && (!v.target || !v.revision || v.show !== undefined || !/^[0-9a-f]{64}$/.test(v.confirm))) ||
    v.show === ''
  )
    throw localFailure('INVALID_REWIND_REQUEST', rewindHelp)
  const id = v.session ?? 'main'
  return withResource(await localWorkspace(v.workspace ?? process.cwd()), async (ws) => {
    const signal = ws.load.signal
    const result = apply
      ? await ws.rewind.apply(id, { revision: v.revision, target: v.target, digest: v.confirm }, signal)
      : await ws.rewind.preview(id, { revision: v.revision, target: v.target }, signal)
    const { revision, target, digest } = result
    const detail = v.show
      ? await ws.rewind.detail(id, { revision, target, digest, path: v.show }, signal)
      : undefined
    if (v.json) return console.log(JSON.stringify({ sessionId: id, ...result, ...(detail && { detail }) }))
    console.log(
      terminalText(
        [
          apply ? 'Proposal restored in a new commit ' + revision : 'Preview ' + revision + ' → ' + target,
          ...result.files.map((f) => f.status + ' ' + JSON.stringify(f.path)),
          detail?.diff,
          !apply &&
            'To confirm, use the same workspace and session with --revision ' +
              revision +
              ' --target ' +
              target +
              ' --confirm ' +
              digest,
        ]
          .filter(Boolean)
          .join('\n'),
      ),
    )
  })
}
