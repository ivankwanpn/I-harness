import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { cp, mkdtemp, mkdir, readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openTextSession } from '@ih-neo/core'
import { commitLogJournal } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from './local-model-server.mjs'

const exec = promisify(execFile),
  cli = fileURLToPath(new URL('../apps/cli/src/cli.mjs', import.meta.url))
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
export async function journalBytes(home) {
  const root = path.join(home, 'sessions'),
    files = (await readdir(root, { recursive: true })).filter((f) => f.endsWith('.jsonl'))
  assert.equal(files.length, 1)
  return readFile(path.join(root, files[0]))
}
export async function ask(args, env, entry = cli, node = process.execPath) {
  const { stdout } = await exec(node, ['--no-experimental-sqlite', entry, 'ask', ...args], {
    env,
    windowsHide: true,
    timeout: 40000,
    maxBuffer: 2 * 1024 * 1024,
  })
  return stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

export async function qualifyBatchedReads({ turns = 2048, count = 80, compareSerial = true } = {}) {
  const root = await mkdtemp(path.join(process.env.IH_LONG_GROWTH_EVIDENCE_DIR, 'neo-independent-reads-'))
  const gateway = process.env.IH_AUDIT_GATEWAY
  if (!gateway || count > turns || count < 1) throw Error('Choose a qualified runtime and valid seed size.')
  const workspace = path.join(root, 'project'),
    seed = path.join(root, 'seed'),
    id = 'archive'
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, { runtime: gateway, home: seed })
  const revisions = [],
    expectedText = []
  const first = Math.floor((turns - count) / 2)
  await withResource(await ws.location(id).writer(false), async (writer) => {
    const session = await openTextSession(commitLogJournal(writer), {
      async generate(_request, emit) {
        emit('Recorded.')
        return { type: 'end' }
      },
    })
    await withResource(session, async (s) => {
      for (let i = 0; i < turns; i++) {
        const inputId = 'old-' + i,
          text = randomBytes(12).toString('hex') + ' · 歷史原文😀'
        const admission = await s.submit(inputId, text)
        assert.equal((await s.settled(inputId)).status, 'completed')
        if (i >= first && i < first + count) {
          revisions.push(admission.admitted)
          expectedText.push(text.slice(0, 24))
        }
      }
    })
  })
  const original = await journalBytes(seed),
    checksum = sha(JSON.stringify(expectedText)),
    runs = []
  for (const protocol of ['chat', 'responses', 'messages']) {
    for (const batch of compareSerial ? [false, true] : [true]) {
      const home = path.join(root, protocol + (batch ? '-batch' : '-serial'))
      await cp(seed, home, { recursive: true, errorOnExist: true, force: false })
      const texts = [],
        packets = []
      let peerFailure
      const peer = await startLocalModels({
        onError: (error) => {
          peerFailure = error
        },
        handleTool({ result, bytes, offered, body }) {
          packets.push(bytes)
          assert.ok(offered.includes('read_history'))
          if (!result) assert.ok(expectedText.every((t) => !JSON.stringify(body).includes(t)))
          else {
            const page = JSON.parse(result.content)
            const rows = batch ? page.records : [page]
            assert.ok(rows.length > 0)
            for (const row of rows) {
              assert.equal(row.revision, revisions[texts.length])
              assert.equal(row.role, 'user')
              assert.equal(row.text, expectedText[texts.length])
              texts.push(row.text)
            }
            if (batch) assert.equal(page.nextIndex, texts.length === count ? null : rows.length)
          }
          if (texts.length === count) return { text: sha(JSON.stringify(texts)) }
          return {
            tool: 'read_history',
            id: 'read' + texts.length,
            args: batch
              ? { revisions: revisions.slice(texts.length), limit: 24 }
              : { revision: revisions[texts.length], limit: 24 },
          }
        },
      })
      try {
        const env = {
          ...process.env,
          IH_NEO_RUNTIME: gateway,
          IH_NEO_HOME: home,
          IH_NEO_PROTOCOL: protocol,
          IH_NEO_MODEL: 'fixture',
          IH_NEO_BASE_URL: peer.baseUrl,
          IH_NEO_API_KEY: 'synthetic',
        }
        const args = [
          '--workspace',
          workspace,
          '--session',
          id,
          '--history-bytes',
          '2',
          '--input-id',
          'read-many',
          '--stream-json',
          'Verify the selected independent archive receipts.',
        ]
        const events = await ask(args, env)
        const final = events.at(-1)
        assert.equal(final.input.answer, checksum)
        assert.deepEqual(
          events.filter((e) => e.type === 'model/size').map((e) => e.measurement.bodyBytes),
          packets,
        )
        assert.equal(packets.length, (batch ? Math.ceil(count / 12) : count) + 1)
        const after = await journalBytes(home)
        assert.ok(after.subarray(0, original.length).equals(original))
        assert.deepEqual(await ask(args, { ...env, IH_NEO_MODEL: '', IH_NEO_BASE_URL: '' }), [final])
        assert.equal(sha(await journalBytes(home)), sha(after))
        assert.equal(peer.calls.length, packets.length)
        runs.push({
          protocol,
          batch,
          records: texts.length,
          requests: packets.length,
          firstBytes: packets[0],
          lastBytes: packets.at(-1),
          totalBytes: packets.reduce((a, b) => a + b, 0),
          checksum,
          prefixPreserved: true,
          duplicateNetworkRequests: 0,
        })
      } catch (error) {
        throw peerFailure ?? error
      } finally {
        await peer.close()
      }
    }
  }
  return { turns, count, prefixSha256: sha(original), checksum, runs }
}

export async function qualifyHistory({
  turns = 2048,
  budgetBytes = 96 * 1024,
  maxRequestBytes,
  protocols = ['chat', 'responses', 'messages'],
} = {}) {
  const gateway = process.env.IH_AUDIT_GATEWAY,
    evidence = process.env.IH_LONG_GROWTH_EVIDENCE_DIR
  if (!gateway || !evidence) throw Error('Select IH_AUDIT_GATEWAY and run through scripts/test-env.mjs.')
  const directory = await mkdtemp(path.join(evidence, 'neo-query-history-')),
    workspace = path.join(directory, 'workspace'),
    seed = path.join(directory, 'seed')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, { runtime: gateway, home: seed }),
    id = 'coding'
  const locator = ws.location(id),
    mark = 'CTX-' + randomBytes(16).toString('hex'),
    anchor = 'HISTORY_ANCHOR_7',
    latest = 'LATEST_HANDOFF_4'
  const middle = Math.ceil(turns * 0.41)
  const fixtureReceipt = JSON.stringify({
    preface: 'R'.repeat(440),
    stamp: mark,
    bulk: 'z'.repeat(Math.max(131072, budgetBytes * 2)),
  })
  const fixtureTool = {
    definition: {
      name: 'fixture_receipt',
      description: 'Return a synthetic qualification receipt.',
      inputSchema: { type: 'object', properties: {} },
    },
    async execute() {
      return { content: fixtureReceipt }
    },
  }
  const model = {
    async generate(request, emit) {
      if (request.inputId === 'turn-' + middle && request.messages.at(-1).role === 'user')
        return {
          type: 'tools',
          calls: [{ id: 'original-observation', name: 'fixture_receipt', argumentsJson: '{}' }],
        }
      // A hard body cap includes tool schemas and both lookup receipts. Keep the first
      // acknowledgement concise so that the original instruction and last full turn fit.
      if (maxRequestBytes !== undefined && request.inputId === 'turn-1') emit('I will keep the evidence.')
      else
        emit(
          request.inputId === 'turn-' + middle
            ? 'The original tool recorded the evidence.'
            : 'Receipt ' + request.inputId + ' ' + 'Agent model output. 測試 code. '.repeat(32),
        )
      return { type: 'end' }
    },
  }
  await withResource(await locator.writer(false), async (log) =>
    withResource(
      await openTextSession(commitLogJournal(log), model, { tools: [fixtureTool] }),
      async (session) => {
        for (let i = 1; i <= turns; i++) {
          const text =
            i === 1
              ? anchor + ' Keep archived evidence in its original session.'
              : i === turns
                ? latest + ' The next request will follow this handoff.'
                : i === middle
                  ? 'Record the calibration in its tool receipt.'
                  : 'Request ' + i + ' ' + '程式碼與工具回合。'.repeat(15)
          await session.submit('turn-' + i, text)
          assert.equal((await session.settled('turn-' + i)).status, 'completed')
        }
      },
    ),
  )
  const original = await journalBytes(seed),
    results = []
  for (const protocol of protocols)
    for (const bounded of [false, true]) {
      const home = path.join(directory, protocol + (bounded ? '-bounded' : '-full'))
      await cp(seed, home, { recursive: true, errorOnExist: true, force: false })
      const packets = [],
        steps = []
      let peerFailure
      const peer = await startLocalModels({
        onError(error) {
          peerFailure = error
        },
        async handleTool({ offered, result, body, bytes }) {
          const payload = JSON.stringify(body)
          assert.ok(payload.includes(anchor), 'The original task was omitted')
          assert.ok(payload.includes(latest), 'The latest handoff was omitted')
          packets.push(bytes)
          if (!result) {
            assert.equal(payload.includes(mark), !bounded)
            assert.equal(offered.includes('search_history'), bounded)
            if (!bounded) return { text: 'Recovered ' + payload.match(/CTX-[a-f0-9]{32}/)[0] }
            return { tool: 'search_history', id: 'find', args: { tool: 'fixture_receipt', limit: 2 } }
          }
          steps.push(result.id)
          const data = JSON.parse(result.content)
          if (result.id === 'find') {
            assert.equal(data.matches.length, 1)
            assert.equal(data.matches[0].tool, 'fixture_receipt')
            assert.equal(payload.includes(mark), false)
            return {
              tool: 'read_history',
              id: 'read',
              args: { revision: data.matches[0].revision, limit: 1024 },
            }
          }
          assert.equal(result.id, 'read')
          assert.equal(data.role, 'tool')
          assert.equal(data.tool, 'fixture_receipt')
          const recovered = data.text.match(/CTX-[a-f0-9]{32}/)?.[0]
          assert.equal(recovered, mark)
          assert.ok(data.nextOffset !== null)
          return { text: 'Recovered ' + recovered }
        },
      })
      try {
        const env = {
          ...process.env,
          IH_NEO_HOME: home,
          IH_NEO_RUNTIME: gateway,
          IH_NEO_PROTOCOL: protocol,
          IH_NEO_MODEL: 'fixture',
          IH_NEO_BASE_URL: peer.baseUrl,
          IH_NEO_API_KEY: 'synthetic',
        }
        const args = ['--workspace', workspace, '--session', id, '--input-id', 'recover', '--stream-json']
        if (!bounded || budgetBytes !== 96 * 1024)
          args.push('--history-bytes', String(bounded ? budgetBytes : 16 * 1024 * 1024))
        if (bounded && maxRequestBytes !== undefined) args.push('--request-bytes', String(maxRequestBytes))
        args.push('請從當時的工具原文查回那份校驗記錄的識別字。')
        const events = await ask(args, env),
          settled = events.at(-1)
        assert.equal(settled.input.answer, 'Recovered ' + mark)
        const windows = events.filter((e) => e.type === 'context/window')
        const sizes = events.filter((e) => e.type === 'model/size')
        assert.deepEqual(
          sizes.map((e) => e.measurement.bodyBytes),
          packets,
        )
        assert.ok(
          sizes.every(
            (e) => e.decision === 'selected' && e.preparations >= 1 && e.measurement.estimatedInputTokens > 0,
          ),
        )
        if (bounded && maxRequestBytes !== undefined)
          assert.ok(packets.every((bytes) => bytes <= maxRequestBytes))
        assert.equal(windows.length, bounded ? 1 : 0)
        if (bounded) {
          assert.ok(windows[0].window.selectedBytes <= budgetBytes)
          assert.equal(windows[0].window.completedTurns, turns)
          assert.deepEqual(steps, ['find', 'read'])
        }
        const after = await journalBytes(home)
        assert.ok(after.subarray(0, original.length).equals(original))
        const duplicate = await ask(args, { ...env, IH_NEO_MODEL: '', IH_NEO_BASE_URL: '' })
        assert.deepEqual(duplicate, [settled])
        assert.equal(sha(await journalBytes(home)), sha(after))
        assert.equal(peer.calls.length, bounded ? 3 : 1)
        results.push({
          protocol,
          bounded,
          packetBytes: packets,
          preparedBytes: sizes.map((e) => e.measurement.bodyBytes),
          localPreparations: sizes.map((e) => e.preparations),
          estimatedInputTokens: sizes.map((e) => e.measurement.estimatedInputTokens),
          totalBytes: packets.reduce((a, b) => a + b, 0),
          toolResults: steps,
          window: windows[0]?.window,
          seedPrefixPreserved: true,
          offlineDuplicateRequests: 0,
        })
      } catch (cause) {
        throw peerFailure ?? cause
      } finally {
        await peer.close()
      }
    }
  for (const p of protocols) {
    const [full, smaller] = results.filter((r) => r.protocol === p)
    assert.ok(smaller.totalBytes < full.totalBytes)
  }
  return { turns, seedBytes: original.length, seedSha256: sha(original), budgetBytes, results }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(process.argv.includes('--batch-reads') ? await qualifyBatchedReads() : await qualifyHistory()))
