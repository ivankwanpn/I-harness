import { afterEach, it, expect, vi } from 'vitest'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { modelInput } from '@ih-neo/contracts'
import { selectModel } from '@ih-neo/local-session'

const runtime = process.env.IH_AUDIT_GATEWAY
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})
it.skipIf(!runtime)(
  'retains the root subscription affinity across turns and the opaque server token only in its owning live turn',
  async () => {
    const from = createRequire(path.join(runtime, 'cli/package.json'))
    const { createOpenAIClient } = await import(pathToFileURL(from.resolve('@i-harness/llm-openai')).href)
    const packets = []
    let account = 'synthetic-account-a'
    // No network connection or account files. Validate the adapter's real subscription request before generating a fixture response.
    vi.stubGlobal('fetch', async (url, init) => {
      expect(String(url)).toBe('https://chatgpt.com/backend-api/codex/responses')
      const headers = new Headers(init.headers),
        body = JSON.parse(init.body),
        index = packets.length
      packets.push({
        body,
        thread: headers.get('thread-id'),
        session: headers.get('session-id'),
        token: headers.get('x-codex-turn-state'),
      })
      const frames = [
        { type: 'response.output_text.delta', delta: 'ok' },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 1536 }, output_tokens: 1 },
          },
        },
      ]
      return new Response(frames.map((v) => 'data: ' + JSON.stringify(v) + '\n\n').join(''), {
        headers: { 'content-type': 'text/event-stream', 'x-codex-turn-state': 'fixture-turn-' + index },
      })
    })
    const native = createOpenAIClient({
      model: 'gpt-6.2-astra',
      codexSubscription: true,
      resolveCodexAuth: async () => ({ accessToken: 'synthetic-unusable', accountId: account }),
    })
    const model = ihTextModel(native, 'Stable workspace instructions', undefined, {
      namespace: 'workspace-one',
    })
    const notes = [],
      first = new AbortController(),
      next = new AbortController()
    const base = {
      sessionId: 'private workspace / main',
      inputId: 'one',
      start: 2,
      messages: [{ role: 'user', content: 'read a file' }],
      tools: [],
      historyWindow: { throughRevision: 15, checkpoint: 7 },
      signal: first.signal,
      onUsage: (r) => notes.push(r),
    }
    async function send(client, req) {
      expect(await client.generate(req, () => {})).toMatchObject({ type: 'end' })
    }
    await send(model, base)
    await send(model, { ...base, step: 4, toolBudgetExhausted: true })
    await send(model, {
      ...base,
      inputId: 'two',
      start: 6,
      historyWindow: { throughRevision: 19, checkpoint: 7 },
      signal: next.signal,
    })
    account = 'synthetic-account-b'
    await send(model, { ...base, inputId: 'two', start: 6, signal: next.signal })
    await send(
      ihTextModel(native, 'Stable workspace instructions', undefined, { namespace: 'workspace-two' }),
      base,
    )
    await send(
      ihTextModel(native, 'Stable workspace instructions', undefined, {
        namespace: 'workspace-one',
        disabled: true,
      }),
      base,
    )
    const [a, b, c, changed, other, off] = packets
    expect(a.body.prompt_cache_key).toMatch(/^neo_[a-f0-9]{48}$/)
    expect(a.session).toBe(a.body.prompt_cache_key)
    expect(a.thread).toBe(a.session)
    expect([a.body.prompt_cache_key, b.body.prompt_cache_key, c.body.prompt_cache_key]).toEqual(
      Array(3).fill(a.session),
    )
    expect([a.token, b.token, c.token, changed.token]).toEqual([null, 'fixture-turn-0', null, null])
    expect(other.session).not.toBe(a.session)
    expect(off.body.prompt_cache_key).toBeUndefined()
    expect(off.session).toBeNull()
    expect(a.body.store).toBe(false)
    expect(a.body.input[0]).toEqual(b.body.input[0])
    expect(a.body.input[0].role).toBe('developer')
    expect(c.body.input[0]).toEqual(a.body.input[0])
    expect(a.body).not.toHaveProperty('prompt_cache_options')
    expect(JSON.stringify(a.body)).not.toContain('private workspace')
    expect(JSON.stringify(modelInput(base))).not.toContain('fixture-turn')
    expect(notes[0].usage).toMatchObject({
      inputTokens: 2000,
      cacheReadTokens: 1536,
      inputTokenSemantics: 'includes-cache',
    })
  },
)

it(
  'sends a stable body key on official Chat and on opted-in compatible routes only',
  async () => {
    const packets = []
    vi.stubGlobal('fetch', async (url, init) => {
      packets.push({ url: String(url), body: JSON.parse(init.body) })
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      )
    })
    const load = vi.fn(async () => {
      throw new Error('Direct Chat must use the Neo adapter without loading a legacy runtime entry')
    })
    vi.stubEnv('NO_PROXY', '*')
    vi.stubEnv('no_proxy', '*')
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_API_KEY', 'fixture')
    for (const [base, mode] of [
      ['https://api.openai.com', 'default'],
      ['https://example.invalid', 'default'],
      ['https://example.invalid', 'automatic'],
      ['https://api.openai.com', 'off'],
    ]) {
      vi.stubEnv('IH_NEO_BASE_URL', base)
      vi.stubEnv('IH_NEO_PROMPT_CACHE', mode)
      const native = await selectModel(load, { model: 'fixture' })
      const model = ihTextModel(native, 'stable', undefined, { namespace: 'same' })
      await model.generate(
        {
          sessionId: 'one',
          inputId: 'q',
          start: 2,
          messages: [{ role: 'user', content: 'hi' }],
          signal: new AbortController().signal,
        },
        () => {},
      )
    }
    expect(load).not.toHaveBeenCalled()
    expect(packets.map((packet) => packet.url)).toEqual([
      'https://api.openai.com/v1/chat/completions',
      'https://example.invalid/v1/chat/completions',
      'https://example.invalid/v1/chat/completions',
      'https://api.openai.com/v1/chat/completions',
    ])
    const [official, compatible, enabled, off] = packets.map((packet) => packet.body)
    expect(official.prompt_cache_key).toMatch(/^neo_[a-f0-9]{48}$/)
    expect(enabled.prompt_cache_key).toBe(official.prompt_cache_key)
    expect(compatible).not.toHaveProperty('prompt_cache_key')
    expect(off).not.toHaveProperty('prompt_cache_key')
  },
)
