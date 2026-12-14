import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ask, journalBytes } from './probe-model-history.mjs'
import { startLocalModels } from './local-model-server.mjs'

const hash = (s) => createHash('sha256').update(s).digest('hex')

/** Each following file name is learned from the previous result. None of the effects can be batched. */
export async function qualifyResultPages({
  referencePortable,
  links = 6,
  protocols = ['chat', 'responses', 'messages'],
} = {}) {
  const gateway = process.env.IH_AUDIT_GATEWAY
  if (!gateway || !process.env.IH_LONG_GROWTH_EVIDENCE_DIR)
    throw Error('Run through scripts/test-env.mjs with a qualified runtime.')
  const root = await mkdtemp(path.join(process.env.IH_LONG_GROWTH_EVIDENCE_DIR, 'neo-dependent-reads-'))
  const workspace = path.join(root, 'project')
  await mkdir(workspace)
  const files = Array.from({ length: links }, () => 'entry-' + randomBytes(9).toString('hex') + '.txt')
  const end = 'DONE-' + randomBytes(10).toString('hex')
  const needle = 'HANDOFF '
  const report = 'x'.repeat(41000) + needle + files[0] + '\n' + 'y'.repeat(12000)
  await writeFile(path.join(workspace, 'report.txt'), report)
  for (let i = 0; i < files.length; i++)
    await writeFile(path.join(workspace, files[i]), i + 1 === files.length ? end : files[i + 1])
  const runs = []
  for (const protocol of protocols) {
    for (const reference of referencePortable ? [true, false] : [false]) {
      const home = path.join(root, protocol + (reference ? '-full' : '-pages'))
      const packets = [],
        observedTools = [],
        sourceViews = new Set()
      let firstView,
        excerpt,
        originalPassage,
        readFiles = 0,
        peerFailure
      const peer = await startLocalModels({
        onError: (cause) => {
          peerFailure = cause
        },
        handleTool({ result, offered, bytes, body }) {
          packets.push(bytes)
          if (!result) {
            assert.ok(!offered.includes('read_tool_result'))
            return { tool: 'read_file', id: 'report', args: { path: 'report.txt', maxBytes: 65536 } }
          }
          const data = JSON.parse(result.content)
          if (result.id === 'report') firstView = result.content
          // All original client encodings contain the same public content string for this call ID.
          assert.ok(
            JSON.stringify(body).includes(JSON.stringify(firstView)),
            'A previously sent result changed',
          )
          sourceViews.add(hash(firstView))
          observedTools.push(result.id)
          if (result.id === 'report' && !reference) {
            excerpt = data
            assert.equal(data.reader, 'read_tool_result')
            assert.ok(offered.includes(data.reader))
            assert.ok(!JSON.stringify(body).includes(files[0]), 'Original tail was already delivered')
            return {
              tool: data.reader,
              id: 'receipt',
              args: { revision: data.revision, find: needle, limit: 64 },
            }
          }
          if (result.id === 'receipt') originalPassage = data
          if (result.id === 'report' || result.id === 'receipt') {
            const value = result.id === 'report' ? data.content : data.text
            const next = /HANDOFF (entry-[a-f0-9]+\.txt)/u.exec(value)?.[1]
            assert.equal(next, files[0])
            return { tool: 'read_file', id: 'link-0', args: { path: next } }
          }
          assert.equal(result.id, 'link-' + readFiles)
          assert.equal(data.path, files[readFiles])
          readFiles++
          if (readFiles === files.length) {
            assert.equal(data.content, end)
            return { text: data.content }
          }
          assert.equal(data.content, files[readFiles])
          return { tool: 'read_file', id: 'link-' + readFiles, args: { path: data.content } }
        },
      })
      try {
        const runtime = reference ? path.join(referencePortable, 'resources', 'gateway') : gateway
        const entry = reference ? path.join(referencePortable, 'resources', 'app', 'cli.mjs') : undefined
        const node = reference ? path.join(referencePortable, 'resources', 'node', 'node.exe') : undefined
        const env = {
          ...process.env,
          IH_NEO_HOME: home,
          IH_NEO_RUNTIME: runtime,
          IH_NEO_PROTOCOL: protocol,
          IH_NEO_MODEL: 'fixture',
          IH_NEO_BASE_URL: peer.baseUrl,
          IH_NEO_API_KEY: 'synthetic',
        }
        const args = [
          '--workspace',
          workspace,
          '--session',
          'serial',
          '--input-id',
          'follow',
          '--stream-json',
          'Read the report and follow each handoff to the terminal value.',
        ]
        const events = await ask(args, env, entry, node)
        const final = events.at(-1)
        assert.equal(final.input.answer, end)
        assert.deepEqual(
          events.filter((e) => e.type === 'model/size').map((e) => e.measurement.bodyBytes),
          packets,
        )
        const journal = await journalBytes(home)
        const records = journal
          .toString('utf8')
          .trimEnd()
          .split('\n')
          .slice(1)
          .map((line, i) => ({
            revision: i + 1,
            ...JSON.parse(line).ops[0].patch.neoTextFact,
          }))
        const originals = records.filter((r) => r.type === 'tool/result' && r.callId === 'report')
        assert.equal(originals.length, 1)
        const raw = originals[0].content
        assert.equal(JSON.parse(raw).content, report)
        if (!reference) {
          assert.equal(originals[0].revision, excerpt.revision)
          assert.equal(hash(JSON.stringify(raw)), excerpt.contentJsonSha256)
          assert.equal(originalPassage.contentJsonSha256, excerpt.contentJsonSha256)
          assert.equal(originalPassage.text, raw.slice(originalPassage.offset, originalPassage.nextOffset))
        }
        assert.deepEqual(await ask(args, { ...env, IH_NEO_MODEL: '', IH_NEO_BASE_URL: '' }, entry, node), [
          final,
        ])
        assert.equal(hash(await journalBytes(home)), hash(journal))
        assert.equal(peer.calls.length, links + (reference ? 2 : 3))
        assert.equal(sourceViews.size, 1)
        runs.push({
          protocol,
          source: reference ? 'prior portable' : 'current',
          originalResultBytes: Buffer.byteLength(raw),
          firstViewBytes: Buffer.byteLength(firstView),
          totalBytes: packets.reduce((a, b) => a + b, 0),
          lastBytes: packets.at(-1),
          requests: packets.length,
          tools: observedTools,
          sourceReadCount: originals.length,
          originalReceiptSha256: hash(JSON.stringify(raw)),
          finalSha256: hash(end),
          offlineDuplicateRequests: 0,
        })
      } catch (cause) {
        throw peerFailure ?? cause
      } finally {
        await peer.close()
      }
    }
  }
  return { links, reportBytes: Buffer.byteLength(report), runs }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(
    JSON.stringify(await qualifyResultPages({ referencePortable: process.env.IH_NEO_REFERENCE_PORTABLE })),
  )
