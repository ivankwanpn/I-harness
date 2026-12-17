import { expect, it } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { localWorkspace } from '@ih-neo/local-session'
import * as neoCommitLog from '@ih-neo/session-commit-log'

it('loads only selected Gateway entries and reports a missing dependency even when another installation has it', async () => {
  const base = await mkdtemp(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-runtime-boundary-'),
  )
  const runtime = path.join(base, 'selected'),
    workspace = path.join(base, 'project')
  await mkdir(workspace)
  async function moduleAt(root, name, body) {
    const directory = path.join(root, 'node_modules', '@i-harness', name)
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: '@i-harness/' + name, type: 'module', exports: './index.mjs' }),
    )
    await writeFile(path.join(directory, 'index.mjs'), body)
  }
  await moduleAt(runtime, 'session-commit-log', 'export const COMMIT_LOG_GENERATION=1')
  await moduleAt(runtime, 'unused-feature', 'export const description="available in the source distribution"')
  await moduleAt(base, 'settings', 'export const description="from a different distribution"')
  await moduleAt(base, 'image-validation', 'export const description="retired legacy validator"')
  const ws = await localWorkspace(workspace, { runtime, home: path.join(base, 'state') })
  expect(ws.storage).toBe(neoCommitLog)
  expect(ws.storage.COMMIT_LOG_GENERATION).toBe(15)
  await expect(ws.load('session-commit-log')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  await expect(ws.load('settings')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  await expect(ws.load('image-validation')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  await expect(ws.load('unused-feature')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
})
import { tmpdir } from 'node:os'
