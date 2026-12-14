import { it, expect } from 'vitest'
import { discoverGuides, guideMetadata, modelGuides, guideDirectories } from '@ih-neo/project-instructions'
const signal = new AbortController().signal
function fixture(values) {
  const reads = []
  return {
    reads,
    kind: 'proposal',
    revision: 'one',
    existing: async (paths) => new Set(paths.filter((p) => Object.hasOwn(values, p))),
    async read(path, offset, maximum, expected) {
      reads.push(path)
      let value = values[path]
      if (value instanceof Error) throw value
      if (value === undefined) return
      const bytes = Buffer.from(value),
        buffer = bytes.subarray(offset, offset + maximum)
      const content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(buffer, {
        stream: offset + buffer.length < bytes.length,
      })
      return {
        path,
        offset,
        totalBytes: bytes.length,
        version: 'blob ' + path,
        content,
        ...(offset + Buffer.byteLength(content) < bytes.length && {
          nextOffset: offset + Buffer.byteLength(content),
        }),
      }
    },
  }
}
it('selects one nonempty file per applicable directory and presents the root first', async () => {
  const src = fixture({
    'AGENTS.override.md': ' \n',
    'AGENTS.md': 'root',
    'CLAUDE.md': 'unused',
    'src/AGENTS.override.md': '\ufeffnear',
    'src/AGENTS.md': 'unused',
    'src/lib/CLAUDE.md': 'nearest',
    'other/AGENTS.md': 'sibling',
  })
  const chain = await discoverGuides(src, [{ path: 'src/lib/a.ts' }, { path: 'src/lib/b.ts' }], { signal })
  expect(chain.files.map((f) => [f.scope, f.path, f.text])).toEqual([
    ['.', 'AGENTS.md', 'root'],
    ['src', 'src/AGENTS.override.md', 'near'],
    ['src/lib', 'src/lib/CLAUDE.md', 'nearest'],
  ])
  expect(src.reads).not.toContain('other/AGENTS.md')
  expect(src.reads).not.toContain('src/AGENTS.md')
  expect(guideMetadata(chain).files[0]).not.toHaveProperty('text')
  expect(modelGuides(chain.files)[0]).toEqual({ scope: '.', path: 'AGENTS.md', text: 'root' })
})
it('gives closer scopes first claim on a finite UTF-8 budget without breaking a character', async () => {
  const src = fixture({ 'AGENTS.md': 'root guide', 'src/AGENTS.md': 'a😀b😀' })
  const chain = await discoverGuides(src, [{ path: 'src/a' }], { signal, maxBytes: 6 })
  expect(chain.files.map((f) => [f.status, f.bytes, f.text])).toEqual([
    ['omitted', 0, undefined],
    ['partial', 6, 'a😀b'],
  ])
  expect(chain.files[1].totalBytes).toBe(10)
  const zero = fixture({ 'AGENTS.md': 'body' })
  expect((await discoverGuides(zero, [], { maxBytes: 0, signal })).files).toEqual([])
  expect(zero.reads).toEqual([])
})
it('omits an oversized automatic source and reports its source size', async () => {
  const src = fixture({ 'AGENTS.md': 'X'.repeat(1024 * 1024 + 1) })
  const r = await discoverGuides(src, [], { signal })
  expect(r.files).toMatchObject([
    {
      path: 'AGENTS.md',
      status: 'omitted',
      bytes: 0,
      totalBytes: 1048577,
      code: 'INSTRUCTION_SOURCE_TOO_LARGE',
    },
  ])
  expect(src.reads).toEqual(['AGENTS.md'])
})
it('keeps an unreadable higher priority source observable and limits lookup to relative scopes', async () => {
  const src = fixture({
    'AGENTS.override.md': Object.assign(Error('fixture'), { code: 'FILE_ACCESS_DENIED' }),
    'AGENTS.md': 'fallback',
  })
  const chain = await discoverGuides(src, [], { signal })
  expect(chain.files).toMatchObject([
    { path: 'AGENTS.override.md', status: 'unavailable', code: 'FILE_ACCESS_DENIED' },
  ])
  expect(src.reads).toEqual(['AGENTS.override.md'])
  expect(() => guideDirectories([{ path: '../place/file.js' }])).toThrow()
  expect(guideDirectories([{ path: 'src\\lib', directory: true }], false)).toEqual(['src', 'src/lib'])
})
