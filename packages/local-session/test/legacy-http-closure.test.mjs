import { expect, it } from 'vitest'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openRuntime } from '../src/runtime-modules.mjs'
import * as localSession from '@ih-neo/local-session'

it('opens and closes a runtime without loading any legacy gateway module, even when the fixture directory stores old packages', async () => {
  const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-legacy-http-closure-'))
  try {
    const directory = path.join(root.path, 'node_modules', '@i-harness', 'http-transport')
    await mkdir(directory, { recursive: true })
    await writeFile(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: '@i-harness/http-transport', type: 'module', exports: './index.mjs' }),
    )
    await writeFile(
      path.join(directory, 'index.mjs'),
      [
        'globalThis.__neoLegacyTransportLoaded = true',
        'export function closeSystemFetch() { throw new Error("legacy transport must never be closed by the host") }',
        'export function systemFetch() { throw new Error("legacy transport must not serve new consumers") }',
      ].join('\n'),
    )
    delete globalThis.__neoLegacyTransportLoaded
    const load = await openRuntime(root.path)
    expect(Object.keys(localSession)).not.toContain('closeLegacyHttpTransport')
    for (const id of ['http-transport', 'llm-openai', 'llm-openai-compatible', 'llm-anthropic', 'llm-gemini', 'llm-bedrock'])
      await expect(load(id)).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
    expect(globalThis.__neoLegacyTransportLoaded).toBeUndefined()
    await load.close()
    expect(globalThis.__neoLegacyTransportLoaded).toBeUndefined()
    expect('closeLegacyHttpTransport' in load).toBe(false)
  } finally {
    delete globalThis.__neoLegacyTransportLoaded
    await root.remove()
  }
})

it('never delegates http-transport to an injected legacy loader on open, load or close', async () => {
  const requested = []
  const load = await openRuntime({
    load: async (id) => {
      requested.push(id)
      return { closeSystemFetch() { throw new Error('legacy close must not run') } }
    },
  })
  await expect(load('http-transport')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  await load.close()
  expect(requested).toEqual([])
  expect('closeLegacyHttpTransport' in load).toBe(false)
})
