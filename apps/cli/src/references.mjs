import { parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import { localFailure, localWorkspace, withResource } from '@ih-neo/local-session'
import { terminalText } from './turn-output.mjs'
export const referencesHelp =
  'ih-neo references (--service-id PROFILE | --revision COMMIT [--tsconfig FILE]) --file PATH --line N --column N [--include-declaration] [--workspace DIR] [--session ID] [--json]\nih-neo references --job-id ID [--scope] [--cursor CURSOR] [--workspace DIR] [--session ID] [--json]\nih-neo references --from-job ID --tsconfig FILE [--operation-id ID] [--workspace DIR] [--session ID] [--json]\nih-neo references --list-projects --revision COMMIT --file PATH [--cursor CURSOR] [--workspace DIR] [--session ID] [--json]'
export async function runReferences(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return console.log(referencesHelp)
  const text = { type: 'string' }
  const { values: v } = parseArgs({
    args,
    options: {
      'from-job': text,
      'operation-id': text,
      workspace: text,
      session: text,
      'service-id': text,
      revision: text,
      tsconfig: text,
      file: text,
      line: text,
      column: text,
      'include-declaration': { type: 'boolean' },
      'job-id': text,
      cursor: text,
      scope: { type: 'boolean' },
      'list-projects': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  })
  const id = v.session ?? 'main',
    previous = v['job-id'],
    local = v['service-id']
  const invalid = () => {
    throw localFailure('INVALID_REFERENCE_QUERY', referencesHelp)
  }
  if (
    v['from-job'] !== undefined
      ? !/^[a-f0-9]{64}$/.test(v['from-job']) ||
        !v.tsconfig?.trim() ||
        [
          'scope',
          'job-id',
          'list-projects',
          'file',
          'revision',
          'line',
          'column',
          'include-declaration',
          'service-id',
          'cursor',
        ].some((k) => v[k] !== undefined)
      : v['operation-id'] !== undefined
        ? true
        : v['list-projects']
          ? !v.revision ||
            !v.file ||
            ['scope', 'job-id', 'line', 'column', 'tsconfig', 'include-declaration', 'service-id'].some(
              (k) => v[k] !== undefined,
            )
          : previous !== undefined
            ? !/^[a-f0-9]{64}$/.test(previous) ||
              ['revision', 'tsconfig', 'file', 'line', 'column', 'include-declaration', 'service-id'].some(
                (k) => v[k] !== undefined,
              )
            : v.scope !== undefined ||
              !!local === !!v.revision ||
              !v.file ||
              v.cursor !== undefined ||
              (local && v.tsconfig !== undefined) ||
              ![v.line, v.column].every(
                (n) => /^[1-9][0-9]*$/.test(n ?? '') && Number.isSafeInteger(Number(n)),
              )
  )
    invalid()
  const ws = await localWorkspace(v.workspace ?? process.cwd())
  return withResource(ws, () =>
    withResource(ws.backgroundJobs(), async (jobs) => {
      const abort = new AbortController(),
        signal = AbortSignal.any([abort.signal, ws.load.signal])
      const stop = () => abort.abort()
      process.once('SIGINT', stop)
      let server, job
      try {
        if (v['list-projects']) {
          const p = await ws.references.projects(
            id,
            { path: v.file, revision: v.revision, ...(v.cursor !== undefined && { cursor: v.cursor }) },
            signal,
          )
          const human = [
            p.defaultProject ? 'Automatic selection · ' + p.defaultProject : 'Select a config explicitly',
            ...p.items,
            ...(p.nextCursor ? ['Next cursor ' + p.nextCursor] : []),
          ].join('\n')
          console.log(v.json ? JSON.stringify(p) : terminalText(human))
          return
        }
        if (!previous) {
          if (v['from-job']) {
            job = await ws.references.rescope(
              id,
              { id: v['from-job'], project: v.tsconfig, operationId: v['operation-id'] ?? randomUUID() },
              jobs,
              signal,
            )
          } else {
            if (local) {
              const settings = await ws.services.status(id)
              if (!settings.profiles.some((p) => p.kind === 'lsp' && p.id === local))
                throw localFailure('SERVICE_PROFILE_INVALID', 'Choose a configured language server.')
              server = await ws.services.start(id, local, settings.revision)
            }
            job = await ws.references.start(
              id,
              randomUUID(),
              {
                path: v.file,
                line: Number(v.line),
                column: Number(v.column),
                includeDeclaration: !!v['include-declaration'],
                ...(server
                  ? { instanceId: server.id }
                  : { revision: v.revision, ...(v.tsconfig !== undefined && { project: v.tsconfig }) }),
              },
              jobs,
              signal,
            )
          }
          const cancel = () => {
            void jobs.cancel(id, job.id).catch(() => {})
          }
          signal.addEventListener('abort', cancel, { once: true })
          try {
            if (signal.aborted) cancel()
            await jobs.join(id, job.id)
          } finally {
            signal.removeEventListener('abort', cancel)
          }
        }
        const result = await ws.references.page(
          id,
          {
            id: previous ?? job.id,
            ...(v.scope && { view: 'projects' }),
            ...(v.cursor !== undefined && { cursor: v.cursor }),
          },
          jobs,
          signal,
        )
        const human =
          result.kind === 'reference-projects'
            ? [
                'Scope · ' + result.coverage.config + ' · ' + result.coverage.files + ' tracked source files',
                ...result.projects.map(
                  (p) =>
                    p.config +
                    ' · ' +
                    (p.checked ? p.checkedFiles + ' source files' : 'solution') +
                    ' · ' +
                    p.referenceCount +
                    ' direct references',
                ),
                ...(result.nextCursor ? ['Next cursor ' + result.nextCursor] : []),
              ].join('\n')
            : result.kind === 'symbol-references'
              ? [
                  result.total + ' references · ' + (result.revision ?? 'working tree'),
                  ...(result.coverage
                    ? [
                        'Scope · ' +
                          result.coverage.config +
                          ' · ' +
                          result.coverage.programs +
                          ' programs · ' +
                          result.coverage.files +
                          ' tracked source files',
                      ]
                    : []),
                  ...result.matches.map(
                    (m) => m.path + ':' + m.line + ':' + m.column + '  ' + m.preview.trim(),
                  ),
                  'Job ' + result.id,
                  ...(result.nextCursor ? ['Next cursor ' + result.nextCursor] : []),
                ].join('\n')
              : [result.status, result.code, result.message].filter(Boolean).join(' · ')
        console.log(v.json ? JSON.stringify(result) : terminalText(human))
        if (['stopped', 'unconfirmed', 'failed'].includes(result.status)) process.exitCode = 1
      } finally {
        process.removeListener('SIGINT', stop)
        if (server) await ws.services.stop(id, server.id)
      }
    }),
  )
}
