import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import path from 'node:path'
import { localWorkspace, withResource, localFailure, publicJobReceipt } from '@ih-neo/local-session'
import { terminalText } from './turn-output.mjs'
export const commandHelp = `ih-neo command --revision COMMIT (--entry FILE.mjs | --shell COMMAND) [--verify-node LINUX_NODE] [--timeout-ms N] [--approve-plugin DIGEST | --confirm DIGEST] [--operation-id ID] [--json]
ih-neo command output --id JOB --stream stdout|stderr [--offset BYTE] [--json]
For plugin scripts, --approve-plugin records consent for the displayed script and version. It does not execute it. Use the new digest to confirm one run.
Both accept --workspace DIR and --session ID. Preview the pinned offline Node command without running it. Confirm to execute and wait. Ctrl+C stops only this job.`
export async function runCommand(args) {
  const output = args[0] === 'output'
  const str = { type: 'string' }
  const { values: v } = parseArgs({
    args: output ? args.slice(1) : args,
    options: {
      workspace: str,
      session: str,
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      ...(output
        ? { id: str, stream: str, offset: str }
        : {
            revision: str,
            entry: str,
            shell: str,
            'verify-node': str,
            'timeout-ms': str,
            confirm: str,
            'approve-plugin': str,
            'operation-id': str,
          }),
    },
  })
  if (v.help) return console.log(commandHelp)
  const invalid = () => localFailure('INVALID_PROJECT_COMMAND', commandHelp)
  const id = v.session ?? 'main'
  const print = (data, human) => console.log(v.json ? JSON.stringify(data) : terminalText(human))
  return withResource(await localWorkspace(v.workspace ?? process.cwd()), async (ws) => {
    if (output) {
      if (!v.id || !['stdout', 'stderr'].includes(v.stream) || !/^\d+$/.test(v.offset ?? '0')) throw invalid()
      return withResource(ws.backgroundJobs(), async (jobs) => {
        const p = await ws.commands.page(
          id,
          { id: v.id, stream: v.stream, offset: Number(v.offset ?? 0) },
          jobs,
        )
        print(
          p,
          [
            p.text,
            p.nextOffset !== undefined && 'Next offset ' + p.nextOffset,
            p.truncated && 'Retained prefix only · ' + p.totalBytes + ' of ' + p.capturedBytes + ' bytes',
            !p.retainedVerified && 'Unverified stream fragment',
          ]
            .filter(Boolean)
            .join('\n'),
        )
      })
    }
    if (
      !v.revision ||
      (v.entry !== undefined) === (v.shell !== undefined) ||
      v.confirm === '' ||
      (v['approve-plugin'] !== undefined &&
        (!v.entry || v.confirm || !/^[a-f0-9]{64}$/.test(v['approve-plugin']))) ||
      (!v.confirm && v['operation-id']) ||
      v['verify-node'] === '' ||
      (v['timeout-ms'] !== undefined && !/^[1-9]\d*$/.test(v['timeout-ms']))
    )
      throw invalid()
    const node = v['verify-node'] ? path.resolve(v['verify-node']) : process.env.IH_NEO_VERIFY_NODE
    const request = {
      revision: v.revision,
      ...(v.shell !== undefined ? { command: v.shell, interactive: false } : { entry: v.entry }),
      ...(v['timeout-ms'] && { timeoutMs: Number(v['timeout-ms']) }),
    }
    const cancel = new AbortController(),
      sig = AbortSignal.any([ws.load.signal, cancel.signal])
    let active
    const stop = () => {
      cancel.abort()
      void active?.().catch(() => {})
    }
    process.on('SIGINT', stop)
    try {
      if (!v.confirm) {
        const p = v['approve-plugin']
          ? await ws.commands.approvePlugin(id, request, v['approve-plugin'], sig, node)
          : await ws.commands.preview(id, request, sig, node)
        print(
          p,
          [
            (p.entry ? 'Linux Node' : 'Linux sh') + ' · offline · read-only · stdin closed',
            (p.entry ?? JSON.stringify(p.command)) + ' · ' + p.revision,
            'Node SHA-256 ' + p.runtimeSha256,
            p.timeoutMs ? 'Timeout ' + p.timeoutMs + ' ms' : 'No execution deadline',
            ...(p.plugin
              ? [
                  'Plugin ' +
                    p.plugin.release.pluginId +
                    ' ' +
                    p.plugin.release.version +
                    ' · ' +
                    p.plugin.status,
                  'Full plugin SHA-256 ' + p.plugin.release.contentSha256,
                  'This script can read the whole commit. Each execution requires manual confirmation.',
                ]
              : []),
            p.plugin && p.plugin.status !== 'approved'
              ? 'Review the plugin and repeat with --approve-plugin ' + p.digest
              : 'Confirm one run with --confirm ' + p.digest,
          ].join('\n'),
        )
        return
      }
      const jobs = ws.backgroundJobs()
      return await withResource(jobs, async () => {
        const started = await ws.commands.start(
          id,
          { ...request, digest: v.confirm, operationId: v['operation-id'] ?? randomUUID() },
          jobs,
          sig,
          node,
        )
        active = () => jobs.cancel(id, started.id)
        if (sig.aborted) await active()
        const record = publicJobReceipt(await jobs.join(id, started.id))
        if (!record) throw localFailure('JOB_NOT_FOUND', 'The original project command is unavailable.')
        print(
          record,
          [
            record.status + ' · ' + (record.entry ?? 'sh ' + record.commandSha256),
            record.code,
            record.result?.message,
            ...['stdout', 'stderr'].map(
              (stream) =>
                record.result?.preview?.[stream]?.text &&
                '[' +
                  stream +
                  (record.result.streams?.[stream]?.truncated ? ' retained prefix' : ' preview') +
                  ']\n' +
                  record.result.preview[stream].text,
            ),
            'Job ' + record.id,
          ]
            .filter(Boolean)
            .join('\n'),
        )
        if (record.status !== 'completed') process.exitCode = sig.aborted ? 130 : 1
      })
    } finally {
      process.removeListener('SIGINT', stop)
    }
  })
}
