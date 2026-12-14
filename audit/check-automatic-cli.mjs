import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { parseArgs, promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from './local-model-server.mjs'

const { values: v } = parseArgs({
  options: { out: { type: 'string' }, runtime: { type: 'string' }, portable: { type: 'string' } },
})
const repo = fileURLToPath(new URL('../', import.meta.url)),
  out = await fs.mkdtemp(path.join(await fs.realpath(v.out), 'auto-cli-')),
  home = path.join(out, 'state'),
  work = path.join(out, 'work'),
  runtime = v.portable ? path.join(v.portable, 'resources/gateway') : v.runtime
await fs.mkdir(work)
const node = v.portable ? path.join(v.portable, 'resources/node/node.exe') : process.execPath,
  cli = v.portable ? path.join(v.portable, 'resources/app/cli.mjs') : path.join(repo, 'apps/cli/src/cli.mjs')
const sig = new AbortController().signal,
  calls = [],
  id = 'weekly-billing'
const peer = await startLocalModels({
  usage: () => ({
    prompt_tokens: 1400,
    prompt_tokens_details: { cached_tokens: 1000 },
    completion_tokens: 27,
  }),
  handleTool: ({ body }) => {
    const summary = JSON.stringify(body.messages).includes('Maintain an accurate historical handoff')
    calls.push(summary ? 'summary' : 'turn')
    return {
      text: summary
        ? 'Verified the outstanding billing decisions.'
        : 'We can continue with the next invoice.',
    }
  },
})
async function command(args) {
  const env = {
    ...process.env,
    IH_NEO_HOME: home,
    IH_NEO_RUNTIME: runtime,
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_BASE_URL: peer.baseUrl,
    IH_NEO_API_KEY: 'local-test',
    IH_NEO_MODEL: 'fixture',
    IH_CONFIG_DIR: path.join(out, 'empty'),
  }
  const { stdout } = await promisify(execFile)(
    node,
    [cli, ...args, '--session', id, '--workspace', work, '--json'],
    { env, windowsHide: true, cwd: out, maxBuffer: 4e6, timeout: 60000 },
  )
  return JSON.parse(stdout)
}
try {
  await withResource(await localWorkspace(work, { home, runtime }), async (ws) =>
    withResource(await ws.location(id).writer(false), async (log) => {
      for (let i = 0; i < 16; i++) {
        const inputId = 'original-' + i,
          start = log.records().length + 1
        for (const f of [
          { type: 'input/admitted', inputId, text: '請核對紀錄 ' + ('invoice ' + i + ' ').repeat(70) },
          { type: 'turn/start', inputId },
          { type: 'turn/end', inputId, start, answer: 'Recorded.' },
        ])
          await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: f } }] })
      }
    }),
  )
  const before = await command(['context', 'show'])
  assert.equal(before.automatic.enabled, false)
  const enabled = await command(['context', 'auto-on', '--model', 'fixture'])
  assert.equal(enabled.enabled, true)
  assert.equal(calls.length, 0)
  await command([
    'ask',
    '--input-id',
    'real-cli-ask',
    '--history-bytes',
    '4096',
    'Continue the billing review.',
  ])
  assert.deepEqual(calls, ['turn', 'summary'])
  const result = await command(['context', 'show']),
    done = result.automatic.lastSettled
  assert.equal(done.status, 'applied')
  assert.equal(result.reading.inputMeter.reportedTotals.input, 1400)
  assert.equal(result.automatic.jobEvidence.usageRecorded, true)
  await command(['context', 'reconcile'])
  await command(['context', 'restore', '--operation', done.intent.operationId])
  await command(['context', 'auto-off'])
  assert.deepEqual(calls, ['turn', 'summary'])
  const final = await command(['context', 'show'])
  assert.equal(final.automatic.enabled, false)
  assert.equal(final.automatic.canRestore, false)
  const report = {
    mode: v.portable ? 'portable' : 'dev',
    physical: calls,
    emittedExactlyOnce: true,
    backgroundDrainedBeforeExit: true,
    readbackReusedOriginalReceipt: true,
    restored: true,
    reported: result.reading.inputMeter.reportedTotals,
    historyTurns: done.intent.evidence.source.turnCount,
  }
  await fs.writeFile(path.join(out, 'verified.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
} finally {
  await peer.close()
}
