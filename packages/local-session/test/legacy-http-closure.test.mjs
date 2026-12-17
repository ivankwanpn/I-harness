import { expect, it, vi } from 'vitest'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { closeLegacyHttpTransport } from '@ih-neo/local-session'
import { openRuntime } from '../src/runtime-modules.mjs'

it('closes the legacy gateway http-transport singleton through the separate transition hook', async () => {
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
        'export let closed = 0',
        'export function closeSystemFetch() { closed += 1 }',
        'export function systemFetch() { throw new Error("legacy transport must not serve new consumers") }',
      ].join('\n'),
    )
    const load = await openRuntime(root.path)
    await closeLegacyHttpTransport(load)
    const legacy = await import(pathToFileURL(path.join(directory, 'index.mjs')).href)
    expect(legacy.closed).toBe(1)
    await closeLegacyHttpTransport(load)
    expect(legacy.closed).toBe(2)
    await closeLegacyHttpTransport(undefined)
    expect(legacy.closed).toBe(2)
    await load.close()
  } finally {
    await root.remove()
  }
})

it('delegates the hook to injected runtimes and tolerates a runtime without the legacy module', async () => {
  const closed = vi.fn()
  const load = await openRuntime({
    load: (id) => (id === 'http-transport' ? { closeSystemFetch: closed } : undefined),
  })
  await closeLegacyHttpTransport(load)
  expect(closed).toHaveBeenCalledTimes(1)
  await load.close()

  const missing = await openRuntime({
    load: () => {
      throw new Error('entry unavailable')
    },
  })
  await expect(closeLegacyHttpTransport(missing)).resolves.toBeUndefined()
  await missing.close()
})
