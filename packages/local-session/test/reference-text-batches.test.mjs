import { it, expect } from 'vitest'
import { visitReferenceTexts } from '../src/reference-locations.mjs'
const version = '9'.repeat(40),
  signal = new AbortController().signal
function sample(names, send) {
  const visits = []
  return {
    visits,
    files: new Set(names),
    async visit(paths, sink) {
      visits.push(paths)
      await send(sink)
    },
  }
}
it('reads all requested authenticated target texts in one snapshot visit and preserves the BOM and split multibyte input', async () => {
  const values = { 'a.ts': '\uFEFF// 費😀\r\nconst price=1', 'b.ts': '/* 😀 */price' }
  const entries = Object.entries(values)
  const source = sample(
    entries.map(([n]) => n),
    (sink) => {
      for (const [name, text] of entries) {
        const body = Buffer.from(text)
        sink.begin(name, version, body.length)
        for (const b of body) sink.data(Buffer.from([b]))
        sink.end()
      }
    },
  )
  const hits = []
  await visitReferenceTexts(source, ['b.ts', 'a.ts'], 4096, signal, (d) => {
    const text = values[d.path],
      off = Buffer.byteLength(text.split('price')[0]),
      p = d.index.positionAtByte(off)
    hits.push({ path: d.path, bom: d.bom, offset: d.index.offsetAt(p.line, p.column) })
  })
  expect(source.visits).toEqual([['b.ts', 'a.ts']])
  expect(hits).toEqual([
    { path: 'a.ts', bom: true, offset: Buffer.byteLength(values['a.ts'].split('price')[0]) },
    { path: 'b.ts', bom: false, offset: Buffer.byteLength('/* 😀 */') },
  ])
})
it('refuses an unavailable UTF-8 range, malformed framing, stale identity or a file larger than the existing compiler limit', async () => {
  const attempt = (send, limit = 20, old) =>
    visitReferenceTexts(sample(['a'], send), ['a'], limit, signal, () => {}, old)
  await expect(
    attempt((s) => {
      s.begin('a', version, 1)
      s.data(Buffer.from([0xc3]))
      s.end()
    }),
  ).rejects.toMatchObject({ code: 'INVALID_TEXT_RANGE' })
  await expect(
    attempt((s) => {
      s.begin('a', version, 1)
      s.data(Buffer.from([0]))
      s.end()
    }),
  ).rejects.toMatchObject({ code: 'NOT_A_TEXT_FILE' })
  await expect(
    attempt((s) => {
      s.begin('a', version, 100)
    }),
  ).rejects.toMatchObject({ code: 'REFERENCE_SNAPSHOT' })
  await expect(
    attempt((s) => {
      s.begin('a', version, 2)
      s.end()
    }),
  ).rejects.toMatchObject({ code: 'REFERENCE_SOURCE_UNCONFIRMED' })
  await expect(attempt((s) => s.begin('a', version, 1), 20, '1'.repeat(40))).rejects.toMatchObject({
    code: 'STALE_PROPOSAL',
  })
  await expect(attempt(() => {})).rejects.toMatchObject({ code: 'REFERENCE_SOURCE_UNCONFIRMED' })
})
