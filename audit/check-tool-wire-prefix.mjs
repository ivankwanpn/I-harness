import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { startLocalModels } from './local-model-server.mjs'
const exec = promisify(execFile),
  repo = fileURLToPath(new URL('../', import.meta.url)),
  [parent, gateway, portable, baseline] = process.argv.slice(2)
if (!parent || !gateway)
  throw Error('Usage: node audit/check-tool-wire-prefix.mjs QA_OUTPUT DEV_GATEWAY [PORTABLE_DIR] [baseline]')
const root = await fs.mkdtemp(path.join(await fs.realpath(parent), 'wire-tool-ids-')),
  reports = {}
for (const protocol of ['chat', 'responses', 'messages', 'gemini', 'bedrock']) {
  const home = path.join(root, protocol),
    work = path.join(home, 'work'),
    model =
      protocol === 'gemini'
        ? 'gemini-2.5-flash'
        : protocol === 'bedrock'
          ? 'amazon.nova-lite-v1:0'
          : 'fixture'
  await fs.mkdir(work, { recursive: true })
  await fs.writeFile(path.join(work, 'a.txt'), 'April')
  await fs.writeFile(path.join(work, 'b.txt'), 'May')
  const sent = []
  let issue, review
  const peer = await startLocalModels({
    bedrock: protocol === 'bedrock',
    onError: (e) => {
      issue = e
    },
    handleTool({ body, result, offered }) {
      if (review) return review({ body, result, offered })
      const list =
        protocol === 'gemini' ? body.contents : protocol === 'responses' ? body.input : body.messages
      assert(Array.isArray(list))
      sent.push(list)
      const i = sent.length
      if (i === 1 || i === 3)
        return { tool: 'read_file', id: 'call_shared', args: { path: i === 1 ? 'a.txt' : 'b.txt' } }
      if (i === 2 || i === 4) {
        assert.equal(result.id, 'call_shared')
        assert.equal(JSON.parse(result.content).content, i === 2 ? 'April' : 'May')
      }
      return {
        text: i === 2 ? 'April confirmed.' : i === 4 ? 'May confirmed.' : 'Both source records retained.',
      }
    },
  })
  const endpoint = protocol === 'bedrock' ? peer.bedrockUrl : peer.baseUrl
  assert.equal(new URL(endpoint).hostname, '127.0.0.1')
  const env = {
    ...process.env,
    IH_NEO_HOME: home + '/state',
    IH_CONFIG_DIR: home + '/config',
    IH_NEO_PROTOCOL: protocol,
    IH_NEO_BASE_URL: endpoint,
    IH_NEO_MODEL: model,
    IH_NEO_API_KEY: 'loopback',
    IH_NEO_PROMPT_CACHE: 'off',
    IH_NEO_RUNTIME: portable ? path.join(portable, 'resources/gateway') : gateway,
    AWS_REGION: 'us-east-1',
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_ACCESS_KEY_ID: 'AKIDNEOFIXTURE',
    AWS_SECRET_ACCESS_KEY: 'loopback',
    AWS_CONFIG_FILE: home + '/no-config',
    AWS_SHARED_CREDENTIALS_FILE: home + '/no-credentials',
  }
  delete env.AWS_PROFILE
  delete env.AWS_SESSION_TOKEN
  const node = portable ? path.join(portable, 'resources/node/node.exe') : process.execPath,
    cli = portable ? path.join(portable, 'resources/app/cli.mjs') : path.join(repo, 'apps/cli/src/cli.mjs')
  try {
    for (const [id, text] of [
      ['one', 'Read the April ledger.'],
      ['two', 'Read the May ledger.'],
      ['three', 'Summarize the two recorded closing dates.'],
    ]) {
      const r = await exec(
        node,
        [
          '--no-experimental-sqlite',
          cli,
          'ask',
          '--workspace',
          work,
          '--session',
          'ledger',
          '--input-id',
          id,
          '--json',
          text,
        ],
        { env, windowsHide: true, timeout: 28000 },
      )
      assert.equal(JSON.parse(r.stdout).input.status, 'completed')
    }
    assert.equal(sent.length, 5)
    const before = sent[2],
      after = sent[4]
    let common = 0
    while (common < before.length && JSON.stringify(before[common]) === JSON.stringify(after[common]))
      common++
    const sr = home + '/state/sessions',
      file = (await fs.readdir(sr, { recursive: true })).find((n) =>
        n.endsWith(path.join('ledger', 'session.v15.jsonl')),
      )
    const facts = (await fs.readFile(path.join(sr, file), 'utf8'))
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l).ops[0]?.patch?.neoTextFact)
    const requests = facts.filter((f) => f?.type === 'tool/request'),
      results = facts.filter((f) => f?.type === 'tool/result')
    assert.equal(requests.length, 2)
    assert.equal(results.length, 2)
    assert(requests.every((r) => r.calls[0].id === 'call_shared'))
    assert(results.every((r) => r.callId === 'call_shared'))
    if (baseline !== 'baseline')
      assert.equal(common, before.length, protocol + ' changed earlier public replay')
    reports[protocol] = {
      previousMessages: before.length,
      sharedMessages: common,
      sharedSerializedBytes: before
        .slice(0, common)
        .reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m)), 0),
      wireRequests: sent.length,
      originalIdsKeptInJournal: true,
      liveRepliesMatched: true,
    }
    if (baseline !== 'baseline') {
      let stage = 0
      review = ({ body, result, offered }) => {
        stage++
        assert.deepEqual([...offered].sort(), stage < 3 ? ['review_read', 'review_search'] : [])
        const packet = JSON.stringify(body)
        assert(!packet.includes('May confirmed.'), 'the parent conversation leaked into the child')
        if (stage === 1) {
          assert(packet.includes('a.txt') && !packet.includes('April'))
          return { tool: 'review_search', id: 'call_find', args: { query: 'pril' } }
        }
        if (stage === 2) {
          const match = JSON.parse(result.content).matches[0]
          assert.equal(match.offset, 1)
          return { tool: 'review_read', id: 'call_check', args: { id: match.id, offset: 0 } }
        }
        assert.equal(stage, 3)
        assert.equal(JSON.parse(result.content).content, 'April')
        return { text: 'Checked selected month.' }
      }
      const args = [
        '--no-experimental-sqlite',
        cli,
        'model-work',
        '--workspace',
        work,
        '--session',
        'ledger',
        '--operation-id',
        'inspect-ledger',
        '--model',
        model,
        '--review',
        'Check the selected month.',
        '--review-attempts',
        '3',
        '--file',
        'a.txt',
        '--json',
      ]
      async function once() {
        const { stdout } = await exec(node, args, { env, windowsHide: true, timeout: 28000 })
        const job = JSON.parse(stdout)
        assert.equal(job.status, 'completed', job.code)
        assert.equal(job.result.text, 'Checked selected month.')
        const steps = [...job.earlierSteps.map((s) => s.receipt), job.usageReceipt]
        assert.deepEqual(
          steps.map((r) => [r.inputId === job.id, r.step, r.attempts.length, r.outcome]),
          [
            [true, 1, 1, 'tools'],
            [true, 2, 1, 'tools'],
            [true, 3, 1, 'end'],
          ],
        )
        return job.id
      }
      const original = await once()
      assert.equal(await once(), original)
      assert.equal(stage, 3)
      reports[protocol].scopedReview = {
        requests: stage,
        tools: ['review_search', 'review_read'],
        replayRequests: 0,
      }
    }
  } catch (e) {
    throw new Error(protocol + ' ' + (issue?.message ?? e.message), { cause: issue ?? e })
  } finally {
    await peer.close()
  }
}
await fs.writeFile(root + '/result.json', JSON.stringify(reports, null, 2))
console.log(JSON.stringify({ directory: root, reports }))
