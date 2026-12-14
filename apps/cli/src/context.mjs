import { parseArgs } from 'node:util'
import { localWorkspace, withResource } from '@ih-neo/local-session'

export const contextHelp = `ih-neo context [show] [--input-id ID] [--step N] [--context-retry 0|1] [--workspace DIR] [--session ID] [--json]
ih-neo context evidence --input-id ID --start N --step N [--context-retry 1] [--cursor N | --request N --field assistant|arguments|result --call-id ID --offset N] [--workspace DIR] [--session ID] [--json]
ih-neo context auto-on --model MODEL [--ih-profile PROFILE] [--effort EFFORT] [--policy-version N] [--workspace DIR] [--session ID]
ih-neo context auto-off|reconcile [--workspace DIR] [--session ID]
ih-neo context restore --operation ID [--workspace DIR] [--session ID]`
export async function runContext(args) {
  if (args.includes('--help')) return console.log(contextHelp)
  const action = args[0] && !args[0].startsWith('-') ? args.shift() : 'show',
    str = { type: 'string' }
  if (!['show', 'evidence', 'auto-on', 'auto-off', 'reconcile', 'restore'].includes(action))
    throw Error(contextHelp)
  const { values: v } = parseArgs({
    args,
    options: {
      workspace: str,
      session: str,
      'input-id': str,
      step: str,
      start: str,
      'context-retry': str,
      cursor: str,
      limit: str,
      request: str,
      field: str,
      'call-id': str,
      offset: str,
      model: str,
      'ih-profile': str,
      effort: str,
      'policy-version': str,
      operation: str,
      json: { type: 'boolean' },
    },
  })
  const id = v.session ?? 'main',
    signal = new AbortController().signal
  const integer = (s, min) => {
    if (s === undefined) return
    const n = Number(s)
    if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < min) throw Error(contextHelp)
    return n
  }
  await withResource(await localWorkspace(v.workspace ?? process.cwd()), async (ws) => {
    if (action === 'evidence') {
      if (
        !v['input-id'] ||
        !v.start ||
        !v.step ||
        (v['context-retry'] !== undefined && v['context-retry'] !== '1')
      )
        throw Error(contextHelp)
      const query = v.request
        ? {
            kind: 'read',
            request: integer(v.request, 1),
            field: v.field ?? 'result',
            ...(v['call-id'] && { callId: v['call-id'] }),
            offset: integer(v.offset, 0) ?? 0,
          }
        : { kind: 'list', cursor: integer(v.cursor, 0) ?? 0 }
      if (v.limit !== undefined) query.limit = integer(v.limit, 1)
      const receipt = {
        inputId: v['input-id'],
        start: integer(v.start, 1),
        step: integer(v.step, 1),
        ...(v['context-retry'] && { contextRetry: 1 }),
      }
      return console.log(
        JSON.stringify(await ws.recordedTurnEvidence(id, receipt, query, signal), null, v.json ? 0 : 2),
      )
    }
    if (action === 'show' && v['context-retry'] !== undefined && !['0', '1'].includes(v['context-retry']))
      throw Error(contextHelp)
    const state = await ws.autoSummary.status(id)
    let result
    if (action === 'show')
      result = {
        sessionId: id,
        reading: await ws.inputMeterReading(id, {
          inputId: v['input-id'],
          step: integer(v.step, 1),
          ...(v['context-retry'] !== undefined && { contextRetry: Number(v['context-retry']) }),
        }),
        automatic: state,
      }
    if (action === 'auto-on' || action === 'auto-off') {
      if (action === 'auto-on' && !v.model) throw Error(contextHelp)
      const choice =
        action === 'auto-on'
          ? {
              profile: v['ih-profile'] ?? null,
              model: v.model,
              ...(v.effort && { reasoningEffort: v.effort }),
            }
          : null
      result = await ws.autoSummary.configure(
        id,
        integer(v['policy-version'], 0) ?? state.policyVersion,
        choice,
        signal,
      )
    }
    if (action === 'reconcile')
      await withResource(ws.backgroundJobs(), async (jobs) => {
        await ws.autoSummary.reconcile(id, jobs)
        result = await ws.autoSummary.status(id)
      })
    if (action === 'restore') {
      if (!v.operation) throw Error(contextHelp)
      result = await ws.autoSummary.restore(id, v.operation)
    }
    console.log(JSON.stringify(result, null, v.json ? 0 : 2))
  })
}
