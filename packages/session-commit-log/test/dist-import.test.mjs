import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { beforeAll, expect, it } from 'vitest'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)

beforeAll(() => {
  const tsc = require.resolve('typescript/lib/tsc.js')
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
    cwd: packageRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
}, 60000)

it('runs the built package with real filesystem state', async () => {
  const dist = await import(pathToFileURL(join(packageRoot, 'dist', 'index.js')).href)
  expect(dist.COMMIT_LOG_GENERATION).toBe(15)
  expect(dist.COMMIT_FORMAT_VERSION).toBe(15)
  expect(dist.canonicalJsonData({ b: 1, a: [2, undefined] })).toBe('{"a":[2,null],"b":1}')
  const root = await mkdtemp(join(tmpdir(), 'neo-commit-dist-'))
  try {
    const writer = await dist.createCommitLog({ root, sessionId: 'dist-session', now: () => new Date('2026-04-05T06:07:08.009Z') }, {
      header: { kind: 'dist-smoke', schema: 1 },
      entries: [{ type: 'note', text: 'dist 🦊' }],
    })
    const sidecar = await writer.writeSidecar(Buffer.from('dist sidecar'))
    const appended = await writer.append({
      entries: [{ type: 'note', text: 'second' }],
      ops: [{ kind: 'doc', key: 'doc', side: sidecar }, { kind: 'batch', id: 'batch', prefixDigest: sidecar.digest }],
    })
    expect(appended.seq).toBe(2)
    await writer.close()
    const reader = await dist.openCommitLog({ root, sessionId: 'dist-session' }, 'read')
    try {
      expect(reader.mode).toBe('read')
      expect(reader.header()).toEqual({ kind: 'dist-smoke', schema: 1 })
      expect(reader.entryCount()).toBe(2)
      expect(reader.lastBatchDigest()).toBe(sidecar.digest)
      expect(Buffer.from(await reader.readSidecar(sidecar.digest)).toString('utf8')).toBe('dist sidecar')
    } finally {
      await reader.close()
    }
    const path = join(root, 'dist-session', 'session.v15.jsonl')
    const lines = (await readFile(path, 'utf8')).trimEnd().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[1]).digest).toBe(appended.digest)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
