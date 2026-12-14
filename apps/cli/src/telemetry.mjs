import { parseArgs } from 'node:util'
import { once } from 'node:events'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { localFailure, localWorkspace, withResource } from '@ih-neo/local-session'
import { createTelemetryReport } from '@ih-neo/telemetry'

export const telemetryHelp = 'ih-neo telemetry [--session ID] [--workspace DIR] [--summary]'
export async function runTelemetry(args) {
  let values
  try {
    ;({ values } = parseArgs({
      args,
      options: {
        session: { type: 'string' },
        workspace: { type: 'string' },
        summary: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    }))
  } catch {
    throw localFailure('INVALID_ARGUMENT', telemetryHelp)
  }
  if (values.help)
    return console.log(
      telemetryHelp +
        '\nPrint a local JSONL report for one verified session without messages, outputs, paths or IDs. Does not run the model.',
    )
  const id = values.session ?? 'main'
  const output = async (line) => {
    if (!process.stdout.write(line)) await once(process.stdout, 'drain')
  }
  await withResource(await localWorkspace(values.workspace ?? process.cwd()), async (ws) => {
    const report = createTelemetryReport()
    const birth = await withResource(await ws.location(id).read(), async (log) => {
      const events = openTextEventHistory(log)
      for (let i = 1; i <= events.headRevision; i++) {
        const row = report.event(events.entryAt(i).record)
        if (row && !values.summary) await output(row)
      }
      return log.records()[0].digest
    })
    await withResource(ws.backgroundJobs(), async (jobs) => {
      for (const job of await jobs.list(id, birth)) {
        // Unscoped older jobs cannot prove they belong to the observed session.
        if (job.birth !== birth) continue
        const row = report.job(job)
        if (!values.summary) await output(row)
      }
    })
    const diagnostic = report.diagnostics(await ws.diagnostics(id, { birth }))
    if (!values.summary) await output(diagnostic)
    await output(JSON.stringify(report.summary()) + '\n')
  })
}
