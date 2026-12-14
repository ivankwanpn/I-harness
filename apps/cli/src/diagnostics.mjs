import { parseArgs } from 'node:util'
import { projectSessionDiagnostics, serializeSessionDiagnostics } from '@ih-neo/session-diagnostics'
import { localWorkspace, withResource } from '@ih-neo/local-session'

export const diagnosticsHelp = 'ih-neo diagnostics [--session ID] [--workspace DIR] [--json]'

export async function runDiagnostics(args) {
  if (args.includes('--help')) return console.log(diagnosticsHelp)
  let values
  try {
    values = parseArgs({
      args,
      options: { session: { type: 'string' }, workspace: { type: 'string' }, json: { type: 'boolean' } },
    }).values
  } catch {
    throw Object.assign(Error(diagnosticsHelp), { code: 'INVALID_ARGUMENT' })
  }
  let report
  try {
    report = await withResource(await localWorkspace(values.workspace ?? process.cwd()), (ws) =>
      ws.diagnostics(values.session ?? 'main'),
    )
  } catch {
    report = projectSessionDiagnostics({ observer: 'unavailable', fault: 'observer' })
  }
  process.stdout.write(serializeSessionDiagnostics(report))
}
