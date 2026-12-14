import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { localWorkspace, withResource, localFailure, publicJobReceipt } from '@ih-neo/local-session'
import { terminalText } from './turn-output.mjs'
export const projectTestHelp = `ih-neo test init [--workspace DIR] [--session ID]
ih-neo test list [--revision COMMIT] [--package DIR] [--search PATH] [--cursor CURSOR] [--verify-node LINUX_NODE] [--json]
ih-neo test prepare --revision COMMIT --package DIR [--from PREPARED_CHECKOUT] [--operation-id ID] [--json]
ih-neo test run --revision COMMIT --package DIR --script NAME --dependencies SHA256 [--verify-node LINUX_NODE] [--timeout-ms N] [--operation-id ID] [--json]
ih-neo test forget --revision COMMIT --package DIR --dependencies SHA256 [--json]
ih-neo test runtime [--set LINUX_NODE | --clear | --check [--verify-node LINUX_NODE]] [--workspace DIR] [--json]
All commands accept --workspace DIR and --session ID. Previous results are available with ih-neo jobs.`
export async function runProjectTests(args) {
  if (!args.length || ['help', '--help', '-h'].includes(args[0])) {
    console.log(projectTestHelp)
    return
  }
  const [command, ...rest] = args,
    t = { type: 'string' },
    opt = {
      workspace: t,
      session: t,
      json: { type: 'boolean' },
      ...{
        init: {},
        forget: { revision: t, package: t, dependencies: t },
        list: { revision: t, package: t, search: t, cursor: t, 'verify-node': t },
        prepare: { revision: t, package: t, from: t, 'operation-id': t },
        run: {
          revision: t,
          package: t,
          script: t,
          dependencies: t,
          'verify-node': t,
          'operation-id': t,
          'timeout-ms': t,
        },
        runtime: { set: t, clear: { type: 'boolean' }, check: { type: 'boolean' }, 'verify-node': t },
      }[command],
    }
  const invalid = () => {
    throw localFailure('INVALID_TEST_COMMAND', projectTestHelp)
  }
  if (!['init', 'list', 'prepare', 'run', 'forget', 'runtime'].includes(command)) invalid()
  const { values: v } = parseArgs({ args: rest, options: opt }),
    id = v.session ?? 'main'
  if (
    (v.set !== undefined && (v.clear || v.check || !v.set)) ||
    (v.check && v.clear) ||
    (command === 'runtime' && v['verify-node'] !== undefined && !v.check) ||
    v['verify-node'] === '' ||
    (v['timeout-ms'] !== undefined && !/^[1-9]\d*$/.test(v['timeout-ms']))
  )
    invalid()
  const ws = await localWorkspace(v.workspace ?? process.cwd()),
    sig = ws.load.signal
  const print = (data, human) => console.log(v.json ? JSON.stringify(data) : terminalText(human))
  const node = v['verify-node'] ? path.resolve(v['verify-node']) : process.env.IH_NEO_VERIFY_NODE
  const profile = (p) =>
    'Node ' + p.version + ' · ' + p.platform + ' ' + p.arch + ' · ' + p.libc + ' · ABI ' + p.modules
  return withResource(ws, async () => {
    if (command === 'runtime') {
      let r = await ws.projectTests.runtime.status()
      if (v.check) {
        const cancel = new AbortController()
        const stop = () => cancel.abort()
        process.on('SIGINT', stop)
        try {
          const observed = await ws.projectTests.runtime.check(
            { revision: r.revision, node },
            AbortSignal.any([sig, cancel.signal]),
          )
          print(observed, profile(observed) + ' · ' + observed.runtimeSha256)
        } catch (e) {
          if (!cancel.signal.aborted) throw e
          process.exitCode = 130
        } finally {
          process.removeListener('SIGINT', stop)
        }
        return
      }
      if (v.set || v.clear)
        r = await ws.projectTests.runtime.set(v.clear ? null : path.resolve(v.set), r.revision, sig)
      print(r, r.configured ? 'Linux Node · ' + r.file + ' · ' + r.sha256 : 'No saved Linux Node runtime.')
      return
    }
    if (command === 'init') {
      const loc = ws.location(id, { propose: true })
      const existing = await loc.read(true)
      const value = await withResource(existing ?? (await loc.writer(false)), (l) => ({
        sessionId: id,
        revision: l.header().proposal?.base,
        created: !existing,
      }))
      print(value, (value.created ? 'Created proposal ' : 'Existing proposal ') + id + ' · ' + value.revision)
      return
    }
    if (command === 'forget') {
      const r = await ws.projectTests.evict(
        id,
        { revision: v.revision, packageDir: v.package, dependencyId: v.dependencies },
        sig,
      )
      print(
        r,
        r.removed
          ? 'Removed the shared dependency image from this workspace cache. Running jobs retain their original snapshot.'
          : 'This image is already absent.',
      )
      return
    }
    if (command === 'list') {
      const query = Object.fromEntries(
        [
          ['revision', v.revision],
          ['packageDir', v.package],
          ['search', v.search],
          ['cursor', v.cursor],
        ].filter(([, x]) => x !== undefined),
      )
      const r = await ws.projectTests.list(id, query, sig, node)
      print(
        r,
        [
          'Git ' + r.revision,
          r.package?.name ?? r.packageDir,
          ...(r.package?.scripts ?? []).map(
            (s) => s.name + ' · ' + s.command + (s.supported ? '' : ' · ' + s.reason),
          ),
          ...(r.runtimeIssue ? ['Runtime · ' + r.runtimeIssue] : []),
          ...r.dependencies.map((d, i) => {
            const c = r.compatibility[i]
            return [
              'Dependencies ' + d.id,
              'Vitest ' + d.vitestVersion,
              c.state,
              ...c.conflicts.map((v) => v.name + ' (' + v.field + ')'),
            ].join(' · ')
          }),
          'Packages: ' + r.packages.join(', '),
          ...(r.nextCursor ? ['Next cursor ' + r.nextCursor] : []),
        ].join('\n'),
      )
      return
    }
    if (!v.revision || !v.package || (command === 'run' && (!v.script || !v.dependencies))) invalid()
    return withResource(ws.backgroundJobs(), async (jobs) => {
      const abort = new AbortController(),
        signal = AbortSignal.any([sig, abort.signal]),
        operationId = v['operation-id'] ?? randomUUID()
      let job
      const stop = () => {
        abort.abort()
        if (job) void jobs.cancel(id, job.id).catch(() => {})
      }
      process.once('SIGINT', stop)
      try {
        const intent = {
          operationId,
          packageDir: v.package,
          revision: v.revision,
          ...(command === 'prepare'
            ? { installRoot: path.resolve(v.from ?? ws.workspace) }
            : {
                script: v.script,
                dependencyId: v.dependencies,
                ...(v['timeout-ms'] && { timeoutMs: Number(v['timeout-ms']) }),
              }),
        }
        job = await ws.projectTests.start(id, intent, jobs, signal, {
          prepare: command === 'prepare',
          node,
          distribution: process.env.IH_NEO_WSL_DISTRO || 'Ubuntu',
        })
        if (signal.aborted) await jobs.cancel(id, job.id)
        const r = publicJobReceipt(await jobs.join(id, job.id))
        if (!r) throw localFailure('JOB_NOT_FOUND', 'The original test job is unavailable.')
        const detail = r.result
        print(
          r,
          [
            r.status + ' · ' + r.packageDir + ' · ' + r.revision,
            ...(detail?.runtimeProfile ? [profile(detail.runtimeProfile)] : []),
            ...(detail?.dependency
              ? ['Vitest ' + detail.dependency.vitestVersion + ' · ' + detail.dependency.id]
              : []),
            ...(detail?.summary?.counts
              ? [detail.summary.counts.passed + ' / ' + detail.summary.counts.tests + ' tests passed']
              : []),
            ...(detail?.failures ?? []).map((f) => f.name + ' · ' + f.message),
            r.code,
            detail?.message,
            detail?.diagnostic,
            'Job ' + r.id,
          ]
            .filter(Boolean)
            .join('\n'),
        )
        if (!['completed', 'passed'].includes(r.status)) process.exitCode = 1
      } finally {
        process.removeListener('SIGINT', stop)
      }
    })
  })
}
