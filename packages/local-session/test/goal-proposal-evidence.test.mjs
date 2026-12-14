import { it, expect, onTestFinished } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { newProposalBinding, openGitProposal } from '@ih-neo/git-workspace'
import { verifiedGoalJobs, goalJobView } from '../src/goal-round-evidence.mjs'
import { jobStatusTool } from '../src/jobs.mjs'
const command = (revision) => ({
  kind: 'node_script',
  revision,
  id: 'receipt-command',
  status: 'completed',
  runtimeSha256: '7'.repeat(64),
  entry: 'sample.mjs',
  result: {
    recipe: 'node:script-v1',
    revision,
    entry: 'sample.mjs',
    runtimeSha256: '7'.repeat(64),
    terminalReason: 'natural-exit',
    verdict: 'passed',
    treeDrained: true,
    launched: true,
    exitCode: 0,
    streams: { stdout: { eof: true }, stderr: { eof: true } },
  },
})
it('requires the exit, both stream completions and the same runtime before a command is evidence', () => {
  const job = command('8'.repeat(40))
  expect(goalJobView(job).evidence.usable).toBe(true)
  for (const patch of [
    { launched: false },
    { exitCode: null },
    { exitCode: 1 },
    { streams: { stdout: { eof: true } } },
    { streams: null },
    { treeDrained: false },
    { terminalReason: 'unconfirmed' },
    { runtimeSha256: '0'.repeat(64) },
    { stopRequested: true },
  ]) {
    const item = goalJobView({ ...job, result: { ...job.result, ...patch } })
    expect(item.status).toBe('unconfirmed')
    expect(item.evidence.usable).toBe(false)
  }
})
it('does not forward tails from every live command when the model only asks for a list', async () => {
  const live = { id: '1'.repeat(64), status: 'output', liveOutput: { stdout: { text: 'temporary output' } } }
  const tool = jobStatusTool({ list: async () => [live], get: async () => live })
  const ctx = { sessionId: 'main', signal: new AbortController().signal }
  expect((await tool.execute({}, ctx)).content).not.toContain('temporary output')
  expect((await tool.execute({ id: live.id }, ctx)).content).toContain('temporary output')
})
it('withdraws a successful test and typecheck receipt after the actual Git proposal advances', async () => {
  const root = await fs.mkdtemp(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'goal-evidence-git-'),
  )
  onTestFinished(async () => {
    if (
      path.dirname(path.resolve(root)) !== path.resolve(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT) ||
      !(await fs.lstat(root)).isDirectory()
    )
      throw Error('Unexpected fixture')
    await fs.rm(root, { recursive: true, maxRetries: 3 })
  })
  const git = (...a) => execFileSync('git', a, { cwd: root, windowsHide: true })
  git('init', '-q')
  await fs.writeFile(path.join(root, 'calendar.txt'), 'April')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid.test', 'commit', '-qm', 'April')
  const binding = await newProposalBinding(root),
    proposal = await openGitProposal(root, binding),
    revision = (await proposal.status()).revision
  const jobs = ['verify_tests', 'verify_types'].map((kind, i) => ({
    id: 'receipt-' + i,
    kind,
    status: 'passed',
    owned: false,
    revision,
    result: { exitCode: 0 },
  }))
  const check = async () =>
    (await verifiedGoalJobs(root, binding, [...jobs, command(revision)])).map(goalJobView)
  expect((await check()).map((j) => j.evidence.usable)).toEqual([true, true, true])
  const ctx = {
    sessionId: 'main',
    inputId: 'operator-change',
    start: 1,
    request: 2,
    callId: 'edit',
    signal: new AbortController().signal,
  }
  const run = async (name, args) =>
    JSON.parse(
      (
        await proposal
          .tools(true)
          .find((t) => t.definition.name === name)
          .execute(args, ctx)
      ).content,
    )
  const read = await run('read_file', { path: 'calendar.txt' })
  await run('edit_file', {
    path: read.path,
    revision: read.revision,
    version: read.version,
    oldText: 'April',
    newText: 'May',
  })
  expect((await proposal.status()).revision).not.toBe(revision)
  for (const j of await check()) {
    expect(j.status).toBe('stale-revision')
    expect(j.evidence.usable).toBe(false)
  }
})
