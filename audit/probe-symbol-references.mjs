// Exercise an operator-provided TypeScript language server over stdio, then reopen the original job offline.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { localWorkspace } from '@ih-neo/local-session'
import { seedReferences } from './reference-fixture.mjs'
const cli = process.env.IH_NEO_QA_LANGUAGE_CLI
if (!cli || !path.isAbsolute(cli))
  throw Error('Set IH_NEO_QA_LANGUAGE_CLI to a local trusted typescript-language-server cli.mjs.')
const dir = await fs.mkdtemp(path.join(process.env.IH_NEO_TEST_ROOT ?? tmpdir(), 'real-lsp-'))
const work = path.join(dir, 'workspace'),
  opts = { home: path.join(dir, 'state'), runtime: process.env.IH_AUDIT_GATEWAY }
const { files, query: origin } = await seedReferences(work)
// The checked-out consumer and the checked-in fixture intentionally have different line endings and calls.
const uses = files['uses.ts'].replaceAll('\r\n', '\n') + 'export const physicalOnly = shipping(99)\n'
await fs.writeFile(path.join(work, 'uses.ts'), uses)
const ws = await localWorkspace(work, opts),
  registry = ws.backgroundJobs(),
  id = 'physical'
let first, recorded
try {
  await ws.services.profiles.edit({
    revision: 0,
    profile: {
      id: 'ts',
      label: 'TypeScript',
      kind: 'lsp',
      executable: process.execPath,
      args: [cli, '--stdio'],
      languageId: 'typescript',
    },
  })
  const s = await ws.services.start(id, 'ts', 1)
  assert.equal(s.capabilities.references, true)
  const query = { instanceId: s.id, ...origin }
  async function run(withDecl) {
    const job = await ws.references.start(
      id,
      withDecl ? 'definition-inclusive' : 'ordinary',
      { ...query, includeDeclaration: withDecl },
      registry,
    )
    const final = await registry.join(id, job.id)
    assert.equal(final?.status, 'completed', JSON.stringify(final?.result ?? final?.code))
    let cursor,
      all = [],
      page,
      firstPage
    do {
      page = await ws.references.page(id, { id: job.id, ...(cursor && { cursor }) }, registry)
      firstPage ??= page
      all.push(...page.matches)
      cursor = page.nextCursor
    } while (cursor)
    const checked = all.filter((h) => h.path === 'uses.ts' && h.line > 1)
    assert.equal(checked.length, 55, 'working tree includes the additional call')
    assert.ok(all.every((h) => h.path !== 'shadow.ts'))
    for (const h of all) {
      const file = await fs.readFile(path.join(work, h.path))
      assert.match(file.subarray(h.offset, h.offset + h.matchBytes).toString(), /^(?:quote|shipping)$/)
      assert.equal(
        file.subarray(h.previewOffset, h.previewOffset + Buffer.byteLength(h.preview)).toString(),
        h.preview,
      )
    }
    return { all, page: firstPage, id: job.id }
  }
  const without = await run(false),
    withDecl = await run(true)
  assert.ok(withDecl.all.some((h) => h.path === 'domain.ts'))
  assert.ok(!without.all.some((h) => h.path === 'domain.ts'))
  first = without.page
  await ws.services.stop(id, s.id)
  await fs.writeFile(path.join(work, 'uses.ts'), 'export const changed = true\n')
  recorded = {
    nativeServer: s.capabilities.references,
    workingCalls: 55,
    exclude: without.all.length,
    include: withDecl.all.length,
    pages: Math.ceil(without.all.length / 16),
    originalBytesChecked: true,
  }
} finally {
  await registry.close()
  await ws.close()
}
const cold = await localWorkspace(work, opts),
  jobs = cold.backgroundJobs()
try {
  assert.deepEqual(await cold.references.page(id, { id: first.id }, jobs), first)
  assert.equal((await cold.services.status(id)).instances.length, 0)
  assert.equal(await cold.location(id).read(true), undefined)
  console.log(
    JSON.stringify({ ...recorded, offlineIdentical: true, createdConversation: false, dir, job: first.id }),
  )
} finally {
  await jobs.close()
  await cold.close()
}
