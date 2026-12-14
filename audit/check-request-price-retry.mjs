// One real HTTP 503 and one successful SSE response, both confined to a loopback listener.
import { createServer } from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { localWorkspace, withResource } from '@ih-neo/local-session'
const [out, product] = process.argv.slice(2),
  base = await fs.mkdtemp(path.join(await fs.realpath(out), 'retry-charge-')),
  work = path.join(base, 'books'),
  home = path.join(base, 'state'),
  cfg = path.join(base, 'config')
await fs.mkdir(work)
await fs.mkdir(cfg)
const runtime = product ? path.join(product, 'resources/gateway') : process.env.IH_AUDIT_GATEWAY,
  node = product ? path.join(product, 'resources/node/node.exe') : process.execPath,
  cli = product
    ? path.join(product, 'resources/app/cli.mjs')
    : fileURLToPath(new URL('../apps/cli/src/cli.mjs', import.meta.url))
const calls = [],
  server = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    calls.push(req.url)
    if (calls.length === 1) {
      res
        .writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' })
        .end(JSON.stringify({ error: { message: 'Synthetic temporary failure' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (v) => res.write('data: ' + JSON.stringify(v) + '\n\n')
    send({ choices: [{ index: 0, delta: { content: 'The fixture is available.' }, finish_reason: null }] })
    send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    send({
      choices: [],
      usage: {
        prompt_tokens: 1000,
        prompt_tokens_details: { cached_tokens: 800 },
        completion_tokens: 100,
        total_tokens: 1100,
      },
    })
    res.end('data: [DONE]\n\n')
  })
await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
try {
  const url = 'http://127.0.0.1:' + server.address().port,
    model = 'deepseek-flash',
    profile = 'control'
  await fs.writeFile(
    path.join(cfg, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          control: {
            protocol: 'openai-completions',
            displayName: 'Local retry',
            baseURL: url,
            apiKeyEnv: 'QA_RETRY',
            models: [{ id: model, contextWindow: 32768 }],
          },
        },
        defaultProvider: profile,
        defaultModel: model,
      },
    }),
  )
  await fs.writeFile(
    path.join(cfg, 'credentials.json'),
    JSON.stringify({ refs: { QA_RETRY: 'loopback-only' } }),
  )
  await withResource(await localWorkspace(work, { home, runtime }), (ws) =>
    ws.prices.save(0, [
      {
        model,
        profile,
        protocol: 'openai-compatible',
        billing: 'api',
        rates: { currency: 'HKD', input: 5, output: 7, cacheRead: 1, cacheWrite: 'input' },
      },
    ]),
  )
  const call = async (args) =>
    JSON.parse(
      (
        await promisify(execFile)(node, [cli, ...args, '--session', 'book', '--workspace', work, '--json'], {
          windowsHide: true,
          timeout: 55000,
          maxBuffer: 1000000,
          env: { ...process.env, IH_NEO_HOME: home, IH_NEO_RUNTIME: runtime, IH_CONFIG_DIR: cfg },
        })
      ).stdout,
    )
  await call([
    'ask',
    '--model',
    model,
    '--ih-profile',
    profile,
    '--input-id',
    'one',
    'Review the synthetic invoice.',
  ])
  const p = await call(['usage', '--requests', '--public-prices', 'deepseek']),
    r = p.rows[0]
  assert.equal(calls.length, 2)
  assert.equal(p.totalRequests, 1)
  assert.equal(r.attempts.length, 2)
  assert.equal(r.pricing.attempts.length, 2)
  assert.equal(r.pricing.state, 'partial')
  assert.equal(r.pricing.cost, 0.0025)
  assert.equal(r.pricing.cacheReadDifference, null)
  assert.equal(r.pricing.attempts[0].cost, null)
  assert.equal(r.pricing.attempts[1].state, 'complete')
  assert.equal(r.pricing.attempts[1].cacheReadDifference, 0.0032)
  assert.equal(r.publicReference.scenarios[1].cost, 0.0001848)
  assert.equal(r.publicReference.scenarios[1].state, 'partial')
  assert.equal(r.publicReference.scenarios[1].cacheReadDifference, null)
  const result = {
    mode: product ? 'portable' : 'dev',
    httpCalls: calls.length,
    originalReceipts: p.totalRequests,
    physicalAttempts: r.attempts.length,
    firstCharge: r.pricing.attempts[0].cost,
    secondKnown: r.pricing.attempts[1].cost,
    state: r.pricing.state,
    knownSubtotal: r.pricing.cost,
    readDifference: r.pricing.cacheReadDifference,
  }
  await fs.writeFile(path.join(base, 'result.json'), JSON.stringify(result))
  console.log(JSON.stringify(result))
} finally {
  await new Promise((resolve) => server.close(resolve))
}
