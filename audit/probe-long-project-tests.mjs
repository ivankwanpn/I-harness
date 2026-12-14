import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter, once } from 'node:events'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { openGitProposal } from '@ih-neo/git-workspace'
const f = JSON.parse(await fs.readFile(process.env.IH_NEO_QUALIFY_VITEST_PROJECT, 'utf8')),
  base = await fs.mkdtemp(path.join(process.env.IH_NEO_TEST_ROOT ?? tmpdir(), 'long-vitest-')),
  home = path.join(base, 'state'),
  id = 'long-project'
const ws = await localWorkspace(f.work, { home, runtime: process.env.IH_AUDIT_GATEWAY }),
  log = [],
  bus = new EventEmitter(),
  jobs = ws.backgroundJobs((e) => {
    log.push(e)
    bus.emit('change')
  })
const wait = async (match) => {
    for (;;) {
      const e = log.find(match)
      if (e) return e
      await once(bus, 'change', { signal: AbortSignal.timeout(150000) })
    }
  },
  signal = ws.load.signal
try {
  const binding = await withResource(
      await ws.location(id, { propose: true }).writer(false),
      (l) => l.header().proposal,
    ),
    proposal = await openGitProposal(f.work, binding)
  const old = await proposal.readFilePage({ path: 'background/slow.test.ts', revision: f.revision }, signal)
  const edited = await proposal
    .tools(true)
    .find((t) => t.definition.name === 'edit_file')
    .execute(
      {
        path: old.path,
        version: old.version,
        revision: f.revision,
        oldText: old.content,
        newText: old.content
          .replace('setTimeout(r,5000)', 'setTimeout(r,65000)')
          .replace(',10000)', ',90000)'),
      },
      { sessionId: id, inputId: 'long', start: 2, request: 3, callId: 'duration', signal },
    )
  assert.equal(edited.errorCode, undefined)
  const revision = (await proposal.status()).revision
  await ws.projectTests.runtime.set(process.env.IH_NEO_QUALIFY_NODE, 0, signal)
  const imp = await ws.projectTests.start(
      id,
      { packageDir: '.', revision, installRoot: f.work, operationId: 'dependencies' },
      jobs,
      signal,
      { prepare: true },
    ),
    ready = await jobs.join(id, imp.id)
  assert.equal(ready.status, 'completed', JSON.stringify(ready.result))
  const data = {
    revision,
    packageDir: '.',
    script: 'test:background',
    dependencyId: ready.result.dependency.id,
  }
  const keep = await ws.projectTests.start(id, { ...data, operationId: 'continue' }, jobs, signal)
  await wait((e) => e.id === keep.id && e.status === 'running')
  const other = await ws.projectTests.start(id, { ...data, operationId: 'cancel' }, jobs, signal)
  await wait((e) => e.id === other.id && e.status === 'running')
  await jobs.cancel(id, other.id)
  const stopped = await jobs.join(id, other.id)
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.result.treeDrained, true)
  const working = await jobs.get(id, keep.id)
  assert.equal(working.status, 'running')
  const end = await jobs.join(id, keep.id)
  assert.equal(end.status, 'passed', JSON.stringify(end.result))
  assert.equal(end.result.timeoutMs, null)
  assert.ok(end.result.elapsedMs >= 65000)
  assert.equal(end.result.summary.counts.passed, 1)
  assert.equal(log.filter((e) => e.id === keep.id && e.status === 'passed').length, 1)
  const result = {
    defaultTimeout: end.result.timeoutMs,
    elapsedMs: end.result.elapsedMs,
    passed: end.result.summary.counts.passed,
    ownStop: stopped.result.verdict,
    stoppedScopeDrained: stopped.result.treeDrained,
    originalStillRunningAfterOtherStopped: true,
    originalCompletionEvents: 1,
  }
  await fs.writeFile(path.join(base, 'qualified.json'), JSON.stringify(result))
  console.log(JSON.stringify(result))
} finally {
  await jobs.close()
  await ws.close()
}
