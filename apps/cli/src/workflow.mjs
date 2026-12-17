import { parseArgs } from 'node:util'
import { readFile } from 'node:fs/promises'
import { closeLegacyHttpTransport, localWorkspace, withResource, localFailure } from '@ih-neo/local-session'
import { closeSystemFetch } from '@ih-neo/http-transport'

export const workflowHelp = `ih-neo workflow status|start|continue|recover|retry|cancel --run-id ID [--workspace DIR] [--session ID]
start --file DEFINITION.json begins a workflow in an existing idle conversation.
continue / recover / retry / cancel require the --version returned by status.
Each invocation sends at most one prompt. recover can send a queued or unadmitted step. A started step is marked interrupted.
Model choices: [--model MODEL] [--ih-profile PROFILE]. Output is JSON.`
const invalid = () => localFailure('INVALID_ARGUMENT', workflowHelp)
export async function runWorkflow([action, ...args]) {
  if (action === '--help' || args.includes('--help')) return console.log(workflowHelp)
  const str = { type: 'string' }
  let v
  try {
    v = parseArgs({
      args,
      options: {
        workspace: str,
        session: str,
        'run-id': str,
        version: str,
        file: str,
        model: str,
        'ih-profile': str,
        json: { type: 'boolean' },
      },
    }).values
  } catch {
    throw invalid()
  }
  if (
    !['status', 'start', 'continue', 'recover', 'retry', 'cancel'].includes(action) ||
    !v['run-id'] ||
    (action === 'start') !== (v.file !== undefined) ||
    !['status', 'start'].includes(action) !== (v.version !== undefined)
  )
    throw invalid()
  const explicit = v.model !== undefined || v['ih-profile'] !== undefined
  if (
    Object.values(v).some((value) => typeof value === 'string' && !value.trim()) ||
    (explicit && !['start', 'continue', 'retry'].includes(action))
  )
    throw invalid()
  const sessionId = v.session ?? 'main'
  let definition
  if (action === 'start') {
    try {
      definition = JSON.parse(await readFile(v.file, 'utf8'))
    } catch {
      throw invalid()
    }
  }
  const signal = new AbortController()
  const stop = () => signal.abort()
  process.on('SIGINT', stop)
  try {
    const result = await withResource(await localWorkspace(v.workspace ?? process.cwd()), async (ws) => {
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
        () =>
        ws.workflow(sessionId, v['run-id'], {
          action,
          definition,
          version: v.version,
          signal: signal.signal,
          ...(explicit && { selection: { profile: v['ih-profile'], model: v.model } }),
        }),
      )
    })
    console.log(JSON.stringify(result))
    if (result.phase === 'blocked') process.exitCode = 1
  } finally {
    process.off('SIGINT', stop)
  }
}
