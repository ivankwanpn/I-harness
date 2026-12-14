// All model authentication and price settings are synthetic. No public tariff is installed.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { hash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from './local-model-server.mjs'
const out = process.argv[2],
  product = process.argv[3],
  root = await fs.mkdtemp(path.join(await fs.realpath(out), 'request-prices-'))
const runtime = product ? path.join(product, 'resources/gateway') : process.env.IH_AUDIT_GATEWAY
const node = product ? path.join(product, 'resources/node/node.exe') : process.execPath,
  cli = product
    ? path.join(product, 'resources/app/cli.mjs')
    : fileURLToPath(new URL('../apps/cli/src/cli.mjs', import.meta.url))
const protocols = {
  chat: 'openai-compatible',
  responses: 'openai-responses',
  messages: 'anthropic-messages',
  gemini: 'gemini',
  bedrock: 'bedrock',
}
const models = {
  chat: 'deepseek-flash',
  responses: 'deepseek-flash',
  messages: 'deepseek-flash',
  gemini: 'gemini-2.5-flash',
  bedrock: 'amazon.nova-lite-v1:0',
}
const raw = {
  chat: {
    prompt_tokens: 1000,
    prompt_tokens_details: { cached_tokens: 800 },
    completion_tokens: 100,
    total_tokens: 1100,
  },
  responses: {
    input_tokens: 1000,
    input_tokens_details: {
      cached_tokens: 800,
      cache_write_tokens: 40,
      cache_write_tokens_details: { ttl_30m_tokens: 12, ttl_12h_tokens: 28 },
    },
    output_tokens: 100,
    total_tokens: 1100,
  },
  messages: {
    input_tokens: 160,
    cache_read_input_tokens: 800,
    cache_creation_input_tokens: 40,
    cache_creation: { ephemeral_5m_input_tokens: 12, ephemeral_1h_input_tokens: 28 },
    output_tokens: 100,
  },
  gemini: {
    promptTokenCount: 1000,
    cachedContentTokenCount: 800,
    candidatesTokenCount: 80,
    thoughtsTokenCount: 20,
    totalTokenCount: 1100,
  },
  bedrock: {
    inputTokens: 160,
    cacheReadInputTokens: 800,
    cacheWriteInputTokens: 40,
    outputTokens: 100,
    totalTokens: 1100,
  },
}
const run = promisify(execFile),
  work = path.join(root, 'books'),
  home = path.join(root, 'state'),
  cfg = path.join(root, 'empty-config')
await fs.mkdir(work)
await fs.mkdir(cfg)
const counts = {},
  result = {}
const peer = await startLocalModels({
  bedrock: true,
  usage: (p) => raw[p],
  handleTool: (r) => {
    counts[r.protocol] = (counts[r.protocol] ?? 0) + 1
    return { text: 'Synthetic invoice verified.' }
  },
})
const rate = (k, write) => ({
  profile: null,
  model: models[k],
  protocol: protocols[k],
  billing: 'api',
  rates: {
    currency: 'HKD',
    input: 5,
    output: 7,
    cacheRead: 1,
    ...(write !== undefined && { cacheWrite: write }),
  },
})
const catalog = Object.keys(models).map((k) =>
  rate(k, k === 'responses' ? undefined : ['messages', 'bedrock'].includes(k) ? 9 : 'input'),
)
async function digestSources() {
  const entries = {}
  async function walk(dir) {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name)
      if (e.isDirectory()) await walk(f)
      else if (e.isFile()) entries[path.relative(home, f)] = hash('sha256', await fs.readFile(f))
    }
  }
  for (const n of ['usage', 'sessions']) await walk(path.join(home, n))
  return entries
}
const ask = async (k, args) => {
  const base = k === 'bedrock' ? peer.bedrockUrl : peer.baseUrl
  assert.equal(new URL(base).hostname, '127.0.0.1')
  const env = {
    ...process.env,
    IH_CONFIG_DIR: cfg,
    IH_NEO_HOME: home,
    IH_NEO_MODEL: models[k],
    IH_NEO_RUNTIME: runtime,
    IH_NEO_PROTOCOL: k,
    IH_NEO_BASE_URL: base,
    IH_NEO_API_KEY: 'loopback-only',
    AWS_REGION: 'us-east-1',
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_ACCESS_KEY_ID: 'TESTONLY',
    AWS_SECRET_ACCESS_KEY: 'loopback-only',
    AWS_CONFIG_FILE: path.join(root, 'none'),
    AWS_SHARED_CREDENTIALS_FILE: path.join(root, 'none'),
  }
  delete env.AWS_PROFILE
  delete env.AWS_SESSION_TOKEN
  return JSON.parse(
    (
      await run(node, [cli, ...args, '--workspace', work, '--session', k, '--json'], {
        env,
        windowsHide: true,
        timeout: 45000,
        maxBuffer: 1e6,
      })
    ).stdout,
  )
}
try {
  await withResource(await localWorkspace(work, { home, runtime }), (ws) => ws.prices.save(0, catalog))
  for (const k of Object.keys(raw)) await ask(k, ['ask', '--input-id', 'invoice', 'Check the book subtotal.'])
  const before = await digestSources()
  for (const k of Object.keys(raw)) {
    const page = await ask(k, ['usage', '--requests', '--public-prices', 'deepseek']),
      r = page.rows[0],
      p = r.pricing
    assert.equal(r.totals.input, 1000, k)
    assert.equal(r.totals.cacheRead, 800, k)
    assert.equal(r.totals.output, 100, k)
    const expected = k === 'responses' ? 0.0023 : ['messages', 'bedrock'].includes(k) ? 0.00266 : 0.0025
    assert.equal(p.cost, expected, JSON.stringify(r))
    assert.equal(p.state, k === 'responses' ? 'partial' : 'complete')
    assert.equal(p.cacheReadDifference, 0.0032)
    assert.equal(p.attempts.length, 1)
    assert.equal(p.currency, 'HKD')
    if (['chat', 'responses', 'messages'].includes(k)) {
      assert.equal(r.publicReference.scenarios[0].cost, 0.0000924)
      assert.equal(r.publicReference.scenarios[1].cost, 0.0001848)
    } else assert.equal(r.publicReference, undefined)
    const aggregate = await ask(k, ['usage'])
    assert.deepEqual(aggregate.pricing.costs, [{ currency: 'HKD', amount: expected }])
    result[k] = {
      reported: r.totals,
      state: p.state,
      currency: p.currency,
      cost: p.cost,
      cacheReadDifference: p.cacheReadDifference,
      publicScenarios: r.publicReference?.scenarios.map((s) => s.cost) ?? null,
    }
  }
  // Repricing cannot manufacture a write-retention split or a second original model call.
  await withResource(await localWorkspace(work, { home, runtime }), (ws) =>
    ws.prices.save(
      1,
      catalog.map((r) => (r.protocol === 'anthropic-messages' ? rate('messages', undefined) : r)),
    ),
  )
  const partial = (await ask('messages', ['usage', '--requests', '--prices'])).rows[0].pricing
  assert.equal(partial.state, 'partial')
  assert.equal(partial.cost, 0.0023)
  assert.ok(partial.attempts[0].issues.includes('missing-rate'))
  const after = await digestSources()
  for (const [file, original] of Object.entries(before))
    assert.equal(after[file], original, 'Changed original file: ' + file)
  const readerLocks = Object.keys(after).filter((f) => !Object.hasOwn(before, f))
  for (const f of readerLocks) {
    assert.ok(/(?:^|[\\/])\.i-harness-locks[\\/][a-f0-9]{24}\.lock$/.test(f), f)
    assert.equal(after[f], hash('sha256', ''))
  }
  assert.deepEqual(counts, { chat: 1, responses: 1, messages: 1, gemini: 1, bedrock: 1 })
  const proof = {
    mode: product ? 'portable' : 'dev',
    modelCalls: counts,
    receiptsUnchanged: true,
    newEmptyNativeReaderLocks: readerLocks.length,
    flatRatesAreSynthetic: true,
    afterRemovingWriteRate: { state: partial.state, known: partial.cost },
    routes: result,
  }
  await fs.writeFile(path.join(root, 'result.json'), JSON.stringify(proof, null, 2))
  console.log(JSON.stringify(proof))
} finally {
  await peer.close()
}
