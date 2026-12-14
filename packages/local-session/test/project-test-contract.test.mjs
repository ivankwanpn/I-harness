import { it, expect } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { localWorkspace, withResource } from '../src/index.mjs'
it.skipIf(!process.env.IH_AUDIT_GATEWAY)(
  'refuses to publish an unusable test runner and keeps operator jobs separate from model-owned calls',
  async () => {
    const d = await fs.mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'test-recipe-'),
      ),
      work = path.join(d, 'work'),
      home = path.join(d, 'state'),
      installed = path.join(work, 'node_modules', 'vitest')
    await fs.mkdir(installed, { recursive: true })
    await fs.writeFile(path.join(work, 'package.json'), '{"name":"fees","scripts":{"test":"vitest run"}}')
    await fs.writeFile(path.join(work, 'package-lock.json'), '{"lockfileVersion":3}')
    await fs.writeFile(
      path.join(installed, 'package.json'),
      '{"name":"vitest","version":"1.0.0","bin":{"vitest":"./vitest.mjs"}}',
    )
    await fs.writeFile(path.join(installed, 'vitest.mjs'), '// Not executed.\n')
    const git = (...args) =>
      execFileSync('git', args, { cwd: work, encoding: 'utf8', windowsHide: true }).trim()
    git('init', '-q')
    git('add', '--', 'package.json', 'package-lock.json')
    git('-c', 'user.name=Tester', '-c', 'user.email=qa@invalid.test', 'commit', '-qm', 'Catalog')
    const ws = await localWorkspace(work, { home, runtime: process.env.IH_AUDIT_GATEWAY }),
      jobs = ws.backgroundJobs(),
      revision = git('rev-parse', 'HEAD'),
      id = 'test'
    try {
      await withResource(await ws.location(id, { propose: true }).writer(false), () => {})
      const intent = { revision, packageDir: '.', installRoot: work, operationId: 'prepare' }
      expect(() =>
        ws.projectTests.start(id, intent, jobs, ws.load.signal, {
          prepare: true,
          parentCall: { inputId: 'not-an-operator-field' },
        }),
      ).toThrow()
      const job = await ws.projectTests.start(id, intent, jobs, ws.load.signal, { prepare: true })
      expect(await jobs.join(id, job.id)).toMatchObject({
        status: 'failed',
        code: 'VERIFY_VITEST_VERSION',
        result: { launched: false },
      })
      expect((await ws.projectTests.list(id, { revision })).dependencies).toEqual([])
      expect((await fs.readdir(home, { recursive: true })).filter((n) => n.endsWith('.tar'))).toEqual([])
    } finally {
      await jobs.close()
      await ws.close()
    }
  },
)
