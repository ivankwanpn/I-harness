import { it, expect, vi, onTestFinished } from 'vitest'
import { execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import path from 'node:path'
import { tmpdir } from 'node:os'
import fs from 'node:fs/promises'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { openGitProposal } from '@ih-neo/git-workspace'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY,
  node = process.env.IH_NEO_QUALIFY_NODE,
  fixtureFile = process.env.IH_NEO_QUALIFY_VITEST_PROJECT
const enabled = runtime && node && fixtureFile
async function setup() {
  const f = JSON.parse(await fs.readFile(fixtureFile, 'utf8')),
    d = await fs.mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'vitest-proposal-'),
    ),
    work = path.join(d, 'book'),
    home = path.join(d, 'state'),
    id = 'test-book'
  onTestFinished(async () => {
    const parent = path.resolve(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir())
    if (path.dirname(path.resolve(d)) !== parent || !(await fs.lstat(d)).isDirectory())
      throw new Error('Unrecognized disposable test directory')
    await fs.rm(d, { recursive: true, maxRetries: 3 })
  })
  // Reuse only the fixture's objects. Never copy the prepared node_modules or write to its repo.
  const objects = execFileSync(
    'git',
    ['-C', f.work, 'rev-parse', '--path-format=absolute', '--git-path', 'objects'],
    { encoding: 'utf8', windowsHide: true },
  ).trim()
  execFileSync('git', ['init', '--quiet', '--template=', work], { windowsHide: true })
  await fs.mkdir(path.join(work, '.git', 'objects', 'info'), { recursive: true })
  await fs.writeFile(
    path.join(work, '.git', 'objects', 'info', 'alternates'),
    objects.replaceAll('\\', '/') + '\n',
  )
  execFileSync('git', ['-c', 'core.autocrlf=false', 'checkout', '--quiet', '--detach', f.revision], {
    cwd: work,
    windowsHide: true,
  })
  const ws = await localWorkspace(work, { home, runtime }),
    jobs = ws.backgroundJobs(),
    loc = ws.location(id, { propose: true }),
    signal = ws.load.signal
  const binding = await withResource(await loc.writer(false), (log) => log.header().proposal)
  const prepared = await ws.projectTests.start(
    id,
    { revision: f.revision, packageDir: '.', operationId: 'operator-import', installRoot: f.work },
    jobs,
    signal,
    { prepare: true },
  )
  const done = await jobs.join(id, prepared.id)
  expect(done, JSON.stringify(done.result)).toMatchObject({ status: 'completed' })
  const dep = done.result.dependency.id
  return {
    f,
    d,
    work,
    home,
    id,
    ws,
    jobs,
    signal,
    binding,
    dep,
    async close() {
      await jobs.close()
      await ws.close()
    },
  }
}
it.skipIf(!enabled)(
  'reuses a sealed install across source edits, rejects old lock inputs and recovers the original failed test and its Git file',
  async () => {
    const t = await setup(),
      { ws, jobs, f, id, dep, signal } = t
    const proposal = await openGitProposal(t.work, t.binding)
    async function change(file, oldText, newText, revision) {
      const src = await proposal.readFilePage({ path: file, revision }, signal)
      const v = await proposal
        .tools(true)
        .find((v) => v.definition.name === 'edit_file')
        .execute(
          { revision, path: file, version: src.version, oldText, newText },
          { sessionId: id, inputId: 'edit', start: 2, request: 3, callId: crypto.randomUUID(), signal },
        )
      expect(v.errorCode, v.content).toBeUndefined()
      return (await proposal.status()).revision
    }
    async function run(revision, script, operationId) {
      const intent = { revision, packageDir: '.', script, dependencyId: dep, operationId },
        j = await ws.projectTests.start(id, intent, jobs, signal, { node })
      return { intent, job: await jobs.join(id, j.id) }
    }
    let failed
    try {
      await fs.writeFile(
        path.join(t.work, 'src/fees.ts'),
        'export function freight(n:number){return n + 400}\n',
      )
      const cat = await ws.projectTests.list(id, { revision: f.revision, packageDir: '.' }, signal, node)
      expect(cat.runtimeProfile).toBeUndefined()
      const profile = await ws.projectTests.runtime.check({ revision: 0, node }, signal)
      expect(profile).toMatchObject({
        platform: 'linux',
        arch: cat.runtimeTarget.arch,
        version: expect.stringMatching(/^v?\d+\./),
        modules: expect.stringMatching(/^\d+$/),
        libc: expect.stringMatching(/^(?:glibc|musl|unknown)$/),
        runtimeSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
      expect(cat.package.scripts.find((v) => v.name === 'test')).toMatchObject({
        supported: true,
        config: 'vitest.config.mts',
        filters: ['test/fees.test.ts'],
      })
      expect(cat.package.scripts.find((v) => v.name === 'test:full').supported).toBe(false)
      const original = (await run(f.revision, 'test', 'first')).job
      expect(original, JSON.stringify(original.result)).toMatchObject({
        status: 'passed',
        result: {
          recipe: 'vitest:run-v1',
          runtimeProfile: profile,
          dependencySha256: dep,
          treeDrained: true,
          summary: { counts: { passed: 2, failed: 0, tests: 4 } },
        },
      })
      expect(original.result.summary.counts.skipped + original.result.summary.counts.todo).toBe(2)
      const red = await change('src/fees.ts', 'return n + 2', 'return n + 3', f.revision)
      failed = (await run(red, 'test', 'original-red')).job
      expect(failed).toMatchObject({
        status: 'failed',
        code: 'TESTS_FAILED',
        revision: red,
        result: {
          dependencySha256: dep,
          exitCode: 1,
          reportStatus: 'valid',
          treeDrained: true,
          summary: { counts: { passed: 1, failed: 1, tests: 4 } },
        },
      })
      expect(failed.result.failures[0]).toMatchObject({
        file: 'test/fees.test.ts',
        version: expect.stringMatching(/^[0-9a-f]{40}$/),
      })
      const expected = await ws.previewFile(
        id,
        false,
        undefined,
        { path: 'test/fees.test.ts', revision: red, version: failed.result.failures[0].version },
        signal,
      )
      expect(expected.content).toContain('toBe(7)')
      const green = await change('src/fees.ts', 'return n + 3', 'return n + 2', red)
      expect((await run(green, 'test', 'green')).job.status).toBe('passed')
      const none = (await run(green, 'test:empty', 'no-match')).job
      expect(none).toMatchObject({
        status: 'incomplete',
        code: 'VERIFY_NO_TESTS',
        result: { verdict: 'no-tests' },
      })
      const guarded = (await run(green, 'test:full', 'composite')).job
      expect(guarded).toMatchObject({
        status: 'incomplete',
        code: 'TEST_RECIPE_UNSUPPORTED',
        result: { launched: false },
      })
      const next = await change('package.json', '"1.0.0"', '"1.0.1"', green)
      expect((await ws.projectTests.list(id, { revision: next }, signal, node)).dependencies).toHaveLength(0)
      const mismatch = (await run(next, 'test', 'different-install')).job
      expect(mismatch).toMatchObject({
        status: 'incomplete',
        code: 'TEST_DEPENDENCIES_REQUIRED',
        result: { launched: false },
      })
      await expect(
        ws.projectTests.start(
          id,
          { revision: green, packageDir: '.', script: 'test', operationId: 'first', dependencyId: dep },
          jobs,
          signal,
          { node },
        ),
      ).rejects.toMatchObject({ code: 'JOB_IDENTITY_MISMATCH' })
      expect(await fs.readFile(path.join(t.work, 'src/fees.ts'), 'utf8')).toContain('return n + 400')
      await expect(fs.stat(path.join(t.work, 'generated-during-suite.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    } finally {
      await t.close()
    }
    const cold = await localWorkspace(t.work, { home: t.home, runtime }),
      registry = cold.backgroundJobs()
    try {
      const again = await cold.projectTests.start(
        id,
        {
          revision: failed.revision,
          packageDir: '.',
          script: 'test',
          operationId: 'original-red',
          dependencyId: dep,
        },
        registry,
        cold.load.signal,
        { node },
      )
      expect(again.id).toBe(failed.id)
      const saved = await registry.get(id, failed.id, true)
      expect(saved.result).toEqual(failed.result)
      expect(saved.receipt.sha256).toBe(failed.receipt.sha256)
      expect(await registry.get('other', failed.id)).toBeUndefined()
    } finally {
      await registry.close()
      await cold.close()
    }
  },
  180000,
)

it.skipIf(!enabled)(
  'admits a model-selected suite only after its own approval and answers an ordinary prompt while the original Vitest job remains running',
  async () => {
    const t = await setup()
    await t.ws.projectTests.runtime.set(node, 0, t.signal)
    await t.close()
    let listed, jobId
    const peer = await startLocalModels({
      handleTool({ body, result }) {
        const user = body.messages.findLast((m) => m.role === 'user')?.content
        if (user === 'How is it going?') return { text: 'Your background test is still running.' }
        if (!result)
          return {
            tool: 'tool_search',
            id: 'discover',
            args: { names: ['list_project_tests', 'start_project_tests'] },
          }
        if (result.id === 'discover')
          return {
            tool: 'list_project_tests',
            id: 'plans',
            args: { revision: t.f.revision, packageDir: '.' },
          }
        if (result.id === 'plans') {
          listed = JSON.parse(result.content)
          return {
            tool: 'start_project_tests',
            id: 'run',
            args: {
              revision: t.f.revision,
              packageDir: '.',
              script: 'test:background',
              dependencyId: listed.dependencies[0].id,
            },
          }
        }
        jobId = JSON.parse(result.content).id
        return { text: 'I submitted the selected test.' }
      },
    })
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_MODEL', 'test-local')
    vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
    const events = [],
      bus = new EventEmitter(),
      until = async (fn) => {
        for (;;) {
          const e = events.find(fn)
          if (e) return e
          await once(bus, 'change', { signal: AbortSignal.timeout(45000) })
        }
      }
    const host = await createDesktopHost({ workspace: t.work, home: t.home, runtime, propose: true }, (e) => {
      events.push(e)
      bus.emit('change')
    })
    const req = (k, p = {}) => host.request(k, { sessionId: t.id, ...p })
    try {
      await req('open')
      const selection = await req('tests/runtime')
      await expect(req('tests/check-runtime', { revision: selection.revision - 1 })).rejects.toMatchObject({
        code: 'TEST_RUNTIME_REVISION_CHANGED',
      })
      const profile = await req('tests/check-runtime', { revision: selection.revision })
      expect(profile.runtimeSha256).toBe(selection.sha256)
      expect((await req('tests/list', { query: { revision: t.f.revision } })).runtimeProfile).toEqual(profile)
      expect(events.some((e) => e.type === 'job')).toBe(false)
      await req('submit', {
        inputId: 'testing',
        text: 'Run the background package test.',
        mode: 'proposal',
        approval: 'ask-changes',
      })
      const card = await until((e) => e.type === 'approval/pending' && e.item?.tool === 'start_project_tests')
      expect(card.item.source.testRuntime).toMatchObject({
        key: listed.runtimeKey,
        sha256: profile.runtimeSha256,
        arch: profile.arch,
      })
      expect(JSON.parse(card.item.argumentsJson)).toMatchObject({
        revision: t.f.revision,
        script: 'test:background',
        dependencyId: t.dep,
      })
      expect(events.some((e) => e.type === 'job' && e.job.kind === 'verify_project_tests')).toBe(false)
      await req('approval/decide', { token: card.item.token, decision: 'allow' })
      await until((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === 'testing')
      const running = await until((e) => e.type === 'job' && e.job.id === jobId && e.job.status === 'running')
      const removed = await req('tests/forget', {
        query: { revision: t.f.revision, packageDir: '.', dependencyId: t.dep },
      })
      expect(removed).toMatchObject({ removed: true, otherLinks: true })
      expect(
        (await req('tests/list', { query: { revision: t.f.revision, packageDir: '.' } })).dependencies,
      ).toEqual([])
      await req('submit', {
        inputId: 'ordinary',
        text: 'How is it going?',
        mode: 'proposal',
        approval: 'scoped',
      })
      await until((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === 'ordinary')
      const then = await req('job', { id: jobId })
      expect(then.status).toBe('running')
      expect(then.runId).toBe(running.job.runId)
      await until((e) => e.type === 'job' && e.job.id === jobId && e.job.status === 'passed')
      const end = await req('job', { id: jobId })
      expect(end).toMatchObject({
        parentCall: { inputId: 'testing' },
        result: { runtimeProfile: profile, treeDrained: true, summary: { counts: { tests: 1, passed: 1 } } },
      })
      expect(
        events.filter((e) => e.type === 'job' && e.job.id === jobId && e.job.status === 'passed'),
      ).toHaveLength(1)
      expect(peer.calls.length).toBe(5)
    } finally {
      await host.close()
      await peer.close()
      vi.unstubAllEnvs()
    }
  },
  120000,
)
