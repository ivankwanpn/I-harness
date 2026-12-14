import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { ask, journalBytes } from './probe-model-history.mjs'
import { startLocalModels } from './local-model-server.mjs'

const gateway = process.env.IH_AUDIT_GATEWAY
const evidence = process.env.IH_LONG_GROWTH_EVIDENCE_DIR
if (!gateway || !evidence) throw Error('Select IH_AUDIT_GATEWAY and run through scripts/test-env.mjs.')
const root = await mkdtemp(path.join(evidence, 'neo-committed-source-'))
const original = 'Original data '.repeat(3800) + '末尾😀'
const replacement = 'The current workspace revision has new data.'
const digest = (text) => createHash('sha256').update(text).digest('hex')
const runs = []
for (const protocol of ['chat', 'responses', 'messages']) {
  const workspace = path.join(root, protocol),
    home = path.join(root, protocol + '-state')
  await mkdir(workspace)
  const file = path.join(workspace, 'report.txt')
  await writeFile(file, original, { flag: 'wx' })
  let excerpt, failure
  const peer = await startLocalModels({
    onError: (cause) => {
      failure = cause
    },
    async handleTool({ result }) {
      if (!result) return { tool: 'read_file', id: 'capture', args: { path: 'report.txt', maxBytes: 65536 } }
      const data = JSON.parse(result.content)
      if (result.id === 'capture') {
        excerpt = data
        assert.equal(excerpt.excerpt, true)
        // The fixture owns this file. The source really changes before the model requests its saved result.
        await writeFile(file, replacement)
        return { tool: data.reader, id: 'archived', args: { revision: data.revision, whole: true } }
      }
      if (result.id === 'archived') {
        assert.equal(data.revision, excerpt.revision)
        assert.equal(data.contentJsonSha256, excerpt.contentJsonSha256)
        assert.equal(digest(JSON.stringify(data.text)), excerpt.contentJsonSha256)
        assert.equal(JSON.parse(data.text).content, original)
        assert.equal(data.nextOffset, null)
        return { tool: 'read_file', id: 'current', args: { path: 'report.txt', inline: true } }
      }
      assert.equal(result.id, 'current')
      assert.equal(data.content, replacement)
      return { text: 'The saved result and the current workspace were independently verified.' }
    },
  })
  try {
    const args = [
      '--workspace',
      workspace,
      '--session',
      'compare',
      '--input-id',
      'read',
      '--stream-json',
      'Compare the originally committed tool result and the current workspace.',
    ]
    const env = {
      ...process.env,
      IH_NEO_HOME: home,
      IH_NEO_RUNTIME: gateway,
      IH_NEO_PROTOCOL: protocol,
      IH_NEO_MODEL: 'fixture',
      IH_NEO_API_KEY: 'synthetic',
      IH_NEO_BASE_URL: peer.baseUrl,
    }
    const packageRoot = process.env.IH_NEO_AUDIT_PORTABLE
    const entry = packageRoot ? path.join(packageRoot, 'resources', 'app', 'cli.mjs') : undefined
    const node = packageRoot ? path.join(packageRoot, 'resources', 'node', 'node.exe') : undefined
    const final = (await ask(args, env, entry, node)).at(-1)
    assert.equal(final.input.status, 'completed')
    const bytes = await journalBytes(home)
    const facts = bytes
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .slice(1)
      .map((line) => JSON.parse(line).ops[0].patch.neoTextFact)
    const results = facts.filter((f) => f.type === 'tool/result')
    assert.deepEqual(
      results.map((r) => r.callId),
      ['capture', 'archived', 'current'],
    )
    assert.equal(JSON.parse(results[1].content).text, results[0].content)
    assert.equal(await readFile(file, 'utf8'), replacement)
    assert.deepEqual(await ask(args, { ...env, IH_NEO_MODEL: '', IH_NEO_BASE_URL: '' }, entry, node), [final])
    assert.equal(peer.calls.length, 4)
    assert.equal(digest(await journalBytes(home)), digest(bytes))
    runs.push({
      protocol,
      requests: 4,
      savedFileSha256: digest(original),
      currentFileSha256: digest(replacement),
      savedReceiptSha256: excerpt.contentJsonSha256,
      sourceChangedBeforeReadback: true,
      offlineRepeat: true,
    })
  } catch (cause) {
    throw failure ?? cause
  } finally {
    await peer.close()
  }
}
console.log(JSON.stringify(runs))
