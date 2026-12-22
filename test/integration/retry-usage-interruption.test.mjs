import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'

const runtime = process.env.IH_AUDIT_GATEWAY
const entry = pathToFileURL(createRequire(import.meta.url).resolve('@ih-neo/local-session')).href

// Both processes run in the empty project with only the fixture's settings and home.
const worker = `
  const [, entry, port, mode] = process.argv
  const fetch = globalThis.fetch
  let retry
  globalThis.fetch = async (url, init) => {
    if (String(url) !== 'http://127.0.0.1:' + port + '/v1/chat/completions' || init?.dispatcher)
      throw Error('Blocked unexpected transport')
    const response = await fetch(url, { ...init, redirect: 'error' })
    // The local server has received the second request and flushed HTTP
    // headers only. No tokens or final receipt exist for this attempt.
    if (mode === 'attempting' && response.ok)
      process.send({ phase: 'in-flight', retry, inputId: retry?.inputId })
    return response
  }
  const { localWorkspace, selectModel, withResource } = await import(entry)
  const result = await withResource(await localWorkspace(process.cwd()), async ws => {
    const location = ws.location('interruption')
    const named = await selectModel(ws.load, { profile: 'loopback', model: 'probe' })
    if (mode === 'cold') {
      const usage = await withResource(await location.read(), reader => location.usage(reader))
      const retry = await withResource(await location.read(), reader => location.retryProgress(reader, 'one'))
      const { totalRequests, rows } = await ws.usageRequests('interruption')
      const unconfirmed = await withResource(await location.writer(true), async writer =>
        withResource(await location.execute(writer, named), ({ session }) => session.unconfirmedTurn))
      return { usage, totalRequests, rows, unconfirmed, retry }
    }

    // Observe the public Gateway stream without changing frames or synthesizing receipts.
    const observed = []
    async function* observe(frames) {
      for await (const frame of frames) {
        if (frame.type === 'usage') observed.push(frame.usage)
        if (frame.type === 'retry') observed.push(frame.retry.phase)
        yield frame
      }
    }
    const client = {
      ...named,
      stream: request => observe(named.stream(request)),
      async prepare(request) {
        const prepared = await named.prepare(request)
        return { ...prepared, stream: () => observe(prepared.stream()) }
      },
    }
    return withResource(await location.writer(false), async writer =>
      withResource(await location.execute(writer, client, {
        onModelUsage(event) { if (event.type === 'model/retry-progress') retry = event.retry },
      }), async ({ session, submit }) => {
        session.subscribe(({ type, phase, inputId, start, step }) => {
          if (mode === 'waiting' && type === 'model/activity' && phase === 'retry-wait')
            process.send({ phase, inputId, start, step, observed, retry })
        })
        await submit('one', 'Report the local test result.')
        const { status } = await session.settled('one')
        return { status, observed }
      }))
  })
  process.send(result)
`

async function runWorker(mode, port, cwd, env) {
  const args = ['--input-type=module', '--eval', worker, entry, String(port), mode]
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    timeout: 12000,
    killSignal: 'SIGKILL',
  })
  const closed = once(child, 'close')
  try {
    const [message] = await Promise.race([
      once(child, 'message'),
      closed.then(([code, signal]) => {
        throw Error(mode + ' worker exited before reporting (' + (signal ?? code) + ')')
      }),
    ])
    if (mode !== 'cold') {
      expect(message).toMatchObject({ phase: mode === 'waiting' ? 'retry-wait' : 'in-flight', inputId: 'one' })
      expect(child.kill('SIGKILL')).toBe(true)
    } else {
      expect(await closed).toEqual([0, null])
    }
    return message
  } finally {
    if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill('SIGKILL')
    await closed
  }
}

it.skipIf(!runtime).each(['waiting', 'attempting'])(
  'retains the reported prefix after death while %s without sending another request on either cold open',
  async mode => {
    const calls = []
    const server = createServer((req, res) => {
      calls.push([req.method, req.url])
      req.resume()
      if (mode === 'attempting') {
        if (calls.length === 1) {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end('{}')
        } else {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.flushHeaders()
        }
        return
      }
      const usage = {
        prompt_tokens: 137,
        prompt_tokens_details: { cached_tokens: 96 },
        completion_tokens: 3,
        total_tokens: 140,
      }
      // Capacity failures give the parent time to stop the worker before the next attempt.
      const error = { code: 'server_is_overloaded', message: 'Synthetic capacity limit' }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ choices: [], usage }) + '\n\n')
      res.end('data: ' + JSON.stringify({ error }) + '\n\n')
    })
    const root = await mkdtemp(join(tmpdir(), 'neo-retry-usage-'))
    try {
      const cwd = join(root, 'project')
      const config = join(root, 'config')
      await mkdir(cwd)
      await mkdir(config)
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const { port } = server.address()
      const loopback = {
        displayName: 'Local retry',
        protocol: 'openai-completions',
        baseURL: 'http://127.0.0.1:' + port,
        apiKeyEnv: 'SYNTHETIC_RETRY',
        models: [{ id: 'probe', contextWindow: 32768 }],
      }
      await writeFile(
        join(config, 'settings.json'),
        JSON.stringify({
          modelRetryLimit: 1,
          llm: { providers: { loopback }, defaultProvider: 'loopback', defaultModel: 'probe' },
        }),
      )
      await writeFile(
        join(config, 'credentials.json'),
        JSON.stringify({ refs: { SYNTHETIC_RETRY: 'fixture' } }),
      )
      const env = {
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        USERPROFILE: root,
        APPDATA: root,
        LOCALAPPDATA: root,
        TEMP: root,
        TMP: root,
        TMPDIR: root,
        NO_PROXY: '*',
        IH_NEO_RUNTIME: resolve(runtime),
        IH_NEO_HOME: join(root, 'state'),
        IH_CONFIG_DIR: config,
      }
      const live = await runWorker(mode, port, cwd, env)
      const sent = mode === 'waiting' ? 1 : 2
      expect(calls).toHaveLength(sent)
      const cold = await runWorker('cold', port, cwd, env)
      expect(calls).toHaveLength(sent)
      const reopened = await runWorker('cold', port, cwd, env)
      expect(calls).toHaveLength(sent)
      expect(reopened).toEqual(cold)
      expect(cold.retry).toEqual(live.retry)
      expect(cold.unconfirmed).toBe('one')
      if (mode === 'attempting') {
        expect(cold.retry).toMatchObject({
          inputId: 'one', phase: 'attempting', retriesUsed: 1, maxRetries: 1, stopped: false,
          code: 'SERVER', httpStatus: 503, nextAttemptAt: expect.any(Number),
        })
        expect(cold.usage).toMatchObject({ attempts: 1, pendingRetrySteps: 1 })
        return
      }
      expect(live.observed).toMatchObject([
        { inputTokens: 137, cacheReadTokens: 96, outputTokens: 3, inputTokenSemantics: 'includes-cache' },
        'waiting',
      ])
      expect(cold.retry).toMatchObject({
        inputId: 'one', start: live.start, step: live.step, phase: 'waiting', retriesUsed: 0,
        maxRetries: 1, stopped: false, code: 'CAPACITY', nextAttemptAt: expect.any(Number),
      })
      expect(calls).toEqual([['POST', '/v1/chat/completions']])
      expect(cold).toMatchObject({
        usage: {
          pendingRetrySteps: 1,
          attempts: 1,
          reportedAttempts: 1,
          knownInputTokens: 137,
          cacheReadTokens: 96,
          outputTokens: 3,
          totalTokens: 140,
        },
        totalRequests: 1,
        rows: [
          {
            inputId: 'one',
            outcome: 'retry-pending',
            start: live.start,
            step: live.step,
            purpose: 'turn',
            profile: 'loopback',
            protocol: 'openai-compatible',
            model: 'probe',
            attempts: [{ attempt: 1, input: 137, cacheRead: 96, cacheMiss: 41, output: 3, total: 140 }],
          },
        ],
      })
    } finally {
      const closed = new Promise((done) => server.close(done))
      server.closeAllConnections()
      await closed
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  30000,
)
