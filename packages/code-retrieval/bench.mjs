import assert from 'node:assert/strict'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createCodeIndex } from '@ih-neo/code-retrieval'

const root = await mkdtemp(join(process.env.CODE_RETRIEVAL_TMPDIR ?? tmpdir(), 'code-retrieval-bench-'))
const index = createCodeIndex()
const files = 1000

function fixture(number) {
  const label = 'ticket' + String(number).padStart(4, '0')
  return {
    label,
    path: 'module-' + number + '.mjs',
    text:
      '// SPDX-License-Identifier: MIT\n' +
      Array.from(
        { length: 8 },
        (_, part) =>
          'export function ' +
          label +
          'Stage' +
          part +
          '(input) {\n' +
          '  const operation_result = input.validate(jobOptions)\n' +
          '  return commitTicket(operation_result, input)\n}\n',
      ).join('\n'),
  }
}

try {
  const fixtures = Array.from({ length: files }, (_, number) => fixture(number))
  for (const file of fixtures) await writeFile(join(root, file.path), file.text)
  const before = performance.now()
  let chunks = 0
  for (const file of fixtures) {
    const result = await index.upsert({
      path: file.path,
      version: 'fixture-v1',
      bytes: createReadStream(join(root, file.path)),
    })
    chunks += result.chunks.length
  }
  const ingestMs = performance.now() - before

  function measure(text, runs, verify) {
    const times = []
    for (let i = 0; i < runs; i++) {
      const beforeQuery = performance.now()
      const { hits } = index.search({ text, limit: 5 })
      times.push(performance.now() - beforeQuery)
      verify(hits)
    }
    times.sort((a, b) => a - b)
    return { runs, p50: times[Math.floor(runs * 0.5)], p95: times[Math.floor(runs * 0.95)] }
  }

  const repeated = measure('ticket0321Stage3', 200, (hits) => {
    assert.equal(hits[0].path, 'module-321.mjs')
    assert.equal(hits[0].symbol, 'ticket0321Stage3')
  })
  const broad = measure('operation result', 100, (hits) => assert.equal(hits.length, 5))
  const beforeUpdate = performance.now()
  await index.upsert({
    path: 'module-321.mjs',
    version: 'fixture-v2',
    bytes: Buffer.from('export function refreshedTicket() {}\n'),
  })
  const updateMs = performance.now() - beforeUpdate
  assert.ok(index.search({ text: 'ticket0321Stage3' }).hits.every(({ path }) => path !== 'module-321.mjs'))
  assert.equal(index.search({ text: 'refreshed ticket' }).hits[0].version, 'fixture-v2')
  console.log(
    JSON.stringify(
      { files, chunks, ingestMs, updateMs, repeatedQueryMs: repeated, broadQueryMs: broad },
      null,
      2,
    ),
  )
} finally {
  await rm(root, { recursive: true, force: true })
}
