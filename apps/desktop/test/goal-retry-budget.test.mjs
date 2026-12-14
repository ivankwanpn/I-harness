import { once } from 'node:events'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const selection = { profile: 'loopback', model: 'probe' }
const post = 'POST /v1/chat/completions'
const turn = { ...selection, protocol: 'openai-compatible', purpose: 'turn' }
const first = { attempt: 1, input: 137, cacheRead: 96, cacheMiss: 41, output: 3, total: 140 }
const second = { attempt: 2, input: 153, cacheRead: 128, cacheMiss: 25, output: 7, total: 160 }

function usage(input, cached, output) {
  return {
    prompt_tokens: input,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens: output,
    total_tokens: input + output,
  }
}

async function runGoal(budget, scenario = 'turn') {
  const root = await mkdtempDisposable(join(await realpath(tmpdir()), 'neo-goal-retry-'))
  onTestFinished(async () => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await root.remove()
  })
  const workspace = join(root.path, 'project')
  const home = join(root.path, 'state')
  const config = join(root.path, 'config')
  await mkdir(workspace)
  await mkdir(config)
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(key, root.path)
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_RETRY_FIXTURE', 'fixture')
  vi.stubEnv('NO_PROXY', '*')

  const calls = []
  const server = createServer((req, res) => {
    calls.push(req.method + ' ' + req.url)
    req.resume()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (frame) => res.write('data: ' + JSON.stringify(frame) + '\n\n')
    if (calls.length === (scenario === 'review' ? 2 : 1)) {
      // Report a billable attempt before a transient error with ordinary Gateway backoff.
      if (scenario !== 'unknown') send({ choices: [], usage: usage(137, 96, 3) })
      send({ error: { code: 'server_error', message: 'Synthetic transient failure' } })
      return res.end()
    }
    // A recovered answer is followed by a separate goal review.
    const review = calls.length === 3
    const content = review
      ? JSON.stringify({ status: 'complete', reason: 'The answer gives the date.', evidence: ['answer'] })
      : 'April 30.'
    send({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })
    send({
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: review ? usage(20, 0, 5) : usage(153, 128, 7),
    })
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => server[Symbol.asyncDispose]())
  const baseURL = 'http://127.0.0.1:' + server.address().port
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', (url, init) => {
    if (String(url) !== baseURL + '/v1/chat/completions' || init?.dispatcher)
      throw Error('Blocked unexpected transport')
    return fetch(url, { ...init, redirect: 'error' })
  })
  const loopback = {
    displayName: 'Local retry',
    protocol: 'openai-completions',
    baseURL,
    apiKeyEnv: 'IH_NEO_RETRY_FIXTURE',
    models: [{ id: selection.model, contextWindow: 32768 }],
  }
  await writeFile(
    join(config, 'settings.json'),
    JSON.stringify({ llm: { providers: { loopback }, defaultProvider: 'loopback', defaultModel: 'probe' } }),
  )
  const host = await createDesktopHost({ workspace, home, runtime, ...selection }, () => {})
  onTestFinished(() => host.close())
  const rpc = (method, params) => host.request(method, { sessionId: 'main', ...params })
  await rpc('open')
  const goal = await rpc('goal/edit', {
    command: {
      type: 'create',
      actor: 'user',
      commandId: 'goal-retry',
      expected: null,
      objective: 'Give the closing date of April.',
      ...budget,
    },
  })
  await rpc('goal-run/start', {
    request: { operationId: 'run-retry', expected: goal.ref, selection, mode: 'read', approval: 'scoped' },
  })
  const run = await vi.waitFor(
    async () => {
      const state = await rpc('goal-run/read')
      expect(['budget-exhausted', 'complete', 'blocked', 'paused']).toContain(state?.phase)
      return state
    },
    { timeout: 10000, interval: 25 },
  )
  return { calls, run, goal: await rpc('goal/read'), page: await rpc('usage/requests') }
}

it.skipIf(!runtime)(
  'stops before retrying a goal request whose first attempt spent the exact token budget',
  async () => {
    const { calls, run, goal, page } = await runGoal({ budgetTokens: 140 })
    expect({ calls, usage: run.usage, usedTokens: goal.usedTokens }).toMatchObject({
      calls: [post],
      usage: { attempts: 1, knownTokens: 140, missing: 0, partial: 0, complete: true },
      usedTokens: 140,
    })
    expect(run.phase).toBe('budget-exhausted')
    expect(goal).toMatchObject({ status: 'budget-exhausted', budgetTokens: 140 })
    expect(page).toMatchObject({ totalRequests: 1, rows: [{ ...turn, attempts: [first] }] })
    expect(['failed', 'stopped']).toContain(page.rows[0].outcome)
  },
  15000,
)

it.skipIf(!runtime).each([
  ['with sufficient budget', { budgetTokens: 326 }],
  ['without a budget', {}],
])(
  'recovers the same goal request %s and counts both attempts and the review once',
  async (_, budget) => {
    const { calls, run, goal, page } = await runGoal(budget)
    expect(calls).toEqual([post, post, post])
    expect(run).toMatchObject({
      phase: 'complete',
      round: 1,
      usage: { attempts: 3, knownTokens: 325, missing: 0, partial: 0, complete: true },
    })
    expect(goal).toMatchObject({ status: 'complete', usedTokens: 325, ...budget })
    expect(page.totalRequests).toBe(2)
    expect(page.rows.find((r) => r.purpose === 'turn')).toMatchObject({
      ...turn,
      outcome: 'end',
      attempts: [first, second],
    })
    expect(page.rows.find((r) => r.purpose === 'review')).toMatchObject({
      origin: 'goal-review',
      outcome: 'end',
      attempts: [{ attempt: 1, total: 25 }],
    })
  },
  15000,
)

it.skipIf(!runtime)(
  'settles the first review attempt when it spends the balance and sends no extra review',
  async () => {
    const { calls, run, goal, page } = await runGoal({ budgetTokens: 300 }, 'review')
    expect(calls).toEqual([post, post])
    expect(page.rows.find((r) => r.purpose === 'review')).toMatchObject({
      origin: 'goal-review',
      attempts: [first],
    })
    expect(run.usage).toMatchObject({ attempts: 2, knownTokens: 300, complete: true, missing: 0 })
    expect(goal).toMatchObject({ status: 'budget-exhausted', budgetTokens: 300, usedTokens: 300 })
    expect(run.phase).toBe('budget-exhausted')
  },
  15000,
)

it.skipIf(!runtime)(
  'lets a fully measured review retry when the goal still has capacity',
  async () => {
    const { calls, run, goal, page } = await runGoal({ budgetTokens: 326 }, 'review')
    expect(calls).toEqual([post, post, post])
    expect(run).toMatchObject({ phase: 'complete', usage: { knownTokens: 325, attempts: 3, missing: 0 } })
    expect(goal.usedTokens).toBe(325)
    expect(page.rows.find((r) => r.purpose === 'review')).toMatchObject({
      attempts: [first, { attempt: 2, total: 25 }],
    })
  },
  15000,
)

it.skipIf(!runtime)(
  'does not finance a retry from an unknown attempt when the user specified a budget',
  async () => {
    const { calls, run, goal } = await runGoal({ budgetTokens: 326 }, 'unknown')
    expect(calls).toEqual([post])
    expect(run).toMatchObject({
      phase: 'blocked',
      code: 'GOAL_USAGE_UNCONFIRMED',
      usage: { complete: false, partial: 1 },
    })
    expect(goal.usedTokens).toBe(0)
  },
  15000,
)
