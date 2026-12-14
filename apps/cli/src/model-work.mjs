import { parseArgs } from 'node:util'
import { localWorkspace, localFailure, withResource } from '@ih-neo/local-session'
import { terminalText } from './turn-output.mjs'

export const modelWorkHelp = `ih-neo model-work [--workspace DIR] [--session ID] [--before INDEX | --lookup OPERATION_ID] [--json]
ih-neo model-work --operation-id ID --model MODEL [--ih-profile PROFILE] --review "brief" [--file PATH ...] [--revision COMMIT] [--review-attempts N] [--json]
  --review-attempts N  Opt into read-only searches and reads of selected file snapshots. At most N model requests including retries (N >= 2). Each may be billed.
ih-neo model-work --operation-id ID --model MODEL [--ih-profile PROFILE] --summary-input ID --summary-end REV [--summary-source SESSION] [--summary-bytes N] [--retry-job ID] [--json]
ih-neo model-work --use-summary KEY|off --selection-version REV [--json]`

export async function runModelWork(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(modelWorkHelp)
    return
  }
  const { values: v } = parseArgs({
    args,
    options: {
      workspace: { type: 'string' },
      session: { type: 'string' },
      json: { type: 'boolean' },
      before: { type: 'string' },
      lookup: { type: 'string' },
      'operation-id': { type: 'string' },
      model: { type: 'string' },
      'ih-profile': { type: 'string' },
      effort: { type: 'string' },
      review: { type: 'string' },
      'review-attempts': { type: 'string' },
      file: { type: 'string', multiple: true },
      revision: { type: 'string' },
      'summary-input': { type: 'string' },
      'summary-end': { type: 'string' },
      'summary-source': { type: 'string' },
      'summary-bytes': { type: 'string' },
      'retry-job': { type: 'string' },
      'use-summary': { type: 'string' },
      'selection-version': { type: 'string' },
      'request-bytes': { type: 'string' },
      'max-output-tokens': { type: 'string' },
    },
  })
  const id = v.session ?? 'main',
    print = (obj, human) => console.log(v.json ? JSON.stringify(obj) : terminalText(human))
  const invalid = () => {
    throw localFailure('INVALID_ARGUMENT', modelWorkHelp)
  }
  const number = (key, minimum = 1) => {
    if (v[key] === undefined) return
    const n = Number(v[key])
    if (!/^\d+$/.test(v[key]) || !Number.isSafeInteger(n) || n < minimum) invalid()
    return n
  }
  const mode =
    v.review !== undefined
      ? 'review'
      : v['summary-input'] !== undefined
        ? 'summary'
        : v['use-summary'] !== undefined
          ? 'select'
          : v.lookup !== undefined
            ? 'lookup'
            : 'list'
  const permitted = new Set([
    'workspace',
    'session',
    'json',
    ...{
      review: ['review', 'file', 'revision', 'review-attempts'],
      summary: ['summary-input', 'summary-end', 'summary-source', 'summary-bytes', 'retry-job'],
      select: ['use-summary', 'selection-version'],
      lookup: ['lookup'],
      list: ['before'],
    }[mode],
  ])
  if (mode === 'review' || mode === 'summary') {
    for (const key of ['operation-id', 'model', 'ih-profile', 'effort', 'request-bytes', 'max-output-tokens'])
      permitted.add(key)
    if (!v['operation-id'] || !v.model?.trim()) invalid()
  }
  if (Object.keys(v).some((k) => !permitted.has(k))) invalid()
  if (
    (mode === 'summary' && number('summary-end') === undefined) ||
    (mode === 'select' && number('selection-version', 0) === undefined)
  )
    invalid()
  return withResource(await localWorkspace(v.workspace ?? process.cwd()), async (ws) => {
    if (mode === 'lookup') {
      return withResource(ws.backgroundJobs(), async (jobs) => {
        const job = await ws.modelWork.lookup(id, v.lookup, jobs)
        print(job ?? null, job ? job.status + ' · ' + job.id : 'No matching work receipt.')
        if (!job) process.exitCode = 2
      })
    }
    if (mode === 'list') {
      const result = await ws.modelWork.context(id, number('before', 0), ws.load.signal)
      print(
        result,
        result.cuts
          .map((c) => c.sourceSessionId + ' / ' + c.inputId + ' @ ' + c.end + ' · ' + c.label)
          .join('\n') || 'No completed turns.',
      )
      return
    }
    if (mode === 'select') {
      const result = await ws.modelWork.select(
        id,
        number('selection-version', 0),
        v['use-summary'] === 'off' ? null : v['use-summary'],
      )
      print(result, result.summary?.key ?? 'Original history selected.')
      return
    }
    const request = {
      kind: mode,
      operationId: v['operation-id'],
      selection: { profile: v['ih-profile'] ?? null, model: v.model, reasoningEffort: v.effort },
      maxRequestBytes: number('request-bytes'),
      maxOutputTokens: number('max-output-tokens'),
      ...(mode === 'review'
        ? {
            brief: v.review,
            files: v.file ?? [],
            revision: v.revision,
            maxModelAttempts: number('review-attempts', 2),
          }
        : {
            through: {
              sourceSessionId: v['summary-source'] ?? id,
              inputId: v['summary-input'],
              end: number('summary-end'),
            },
            maxSummaryBytes: number('summary-bytes'),
            retryOf: v['retry-job'],
          }),
    }
    return withResource(ws.backgroundJobs(), async (jobs) => {
      const stop = new AbortController()
      let job
      const cancel = () => {
        stop.abort()
        if (job?.owned) void jobs.cancel(id, job.id).catch(() => {})
      }
      process.on('SIGINT', cancel)
      try {
        job = await ws.modelWork.start(id, request, jobs, stop.signal)
        if (stop.signal.aborted && job.owned) await jobs.cancel(id, job.id)
        const done = await jobs.join(id, job.id)
        print(
          done,
          [
            done.status,
            done.binding?.model,
            done.id,
            done.result?.text ?? done.result?.summary?.text ?? done.code,
          ]
            .filter(Boolean)
            .join('\n'),
        )
        if (done.status !== 'completed') process.exitCode = done.status === 'stopped' ? 130 : 2
      } finally {
        process.off('SIGINT', cancel)
      }
    })
  })
}
