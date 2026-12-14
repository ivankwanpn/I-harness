import { expect, it } from 'vitest'
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  saveDiagnosticFile,
  projectSessionDiagnostics,
  serializeSessionDiagnostics,
} from '../src/diagnostics-main.mjs'

it('saves only the displayed fields and never replaces an existing destination', async () => {
  const folder = await mkdtemp(
    path.join(process.env.IH_NEO_TEST_ROOT || tmpdir(), 'local-diagnostic-export-'),
  )
  const file = path.join(folder, 'report.json'),
    protectedFile = path.join(folder, 'existing.json')
  const evidence = {
    observer: 'journal-only',
    active: 'tool-result-pending',
    queuedCount: 7,
    composer: 'unknown',
    draftText: 'private input',
    provider: 'private endpoint',
    path: 'private path',
  }
  const safe = projectSessionDiagnostics(evidence)
  await saveDiagnosticFile(file, { ...safe, freeText: 'another private value' })
  const bytes = await readFile(file, 'utf8')
  expect(bytes).toBe(serializeSessionDiagnostics(safe))
  expect(bytes).not.toContain('private')
  expect(JSON.parse(bytes)).toMatchObject({ queuedCount: 7, completedWork: 'not-checked' })
  await writeFile(protectedFile, 'existing secret outside the report')
  await expect(saveDiagnosticFile(protectedFile, evidence)).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await readFile(protectedFile, 'utf8')).toBe('existing secret outside the report')
  expect((await readdir(folder)).sort()).toEqual(['existing.json', 'report.json'])
})
