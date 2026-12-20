import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'
const runtime = process.env.IH_AUDIT_GATEWAY,
  exec = promisify(execFile),
  cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
async function fixture(handle) {
  const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-preflight-'))
  const workspace = path.join(root, 'project'),
    home = path.join(root, 'state'),
    config = path.join(root, 'config')
  await mkdir(workspace)
  await mkdir(config)
  const peer = await startLocalModels({ handleTool: handle })
  const env = {
    ...process.env,
    IH_NEO_HOME: home,
    IH_NEO_RUNTIME: runtime,
    IH_NEO_PROTOCOL: 'chat',
    IH_NEO_MODEL: 'fixture',
    IH_NEO_BASE_URL: peer.baseUrl,
    IH_NEO_API_KEY: 'synthetic',
    IH_CONFIG_DIR: config,
  }
  async function command(kind, rest, environment = env) {
    const args = [
      '--no-experimental-sqlite',
      cli,
      kind,
      '--workspace',
      workspace,
      '--session',
      'size',
      ...rest,
    ]
    try {
      const { stdout } = await exec(process.execPath, args, {
        env: environment,
        windowsHide: true,
        timeout: 30000,
        maxBuffer: 2 * 1024 * 1024,
      })
      return { rc: 0, events: stdout.trim().split('\n').map(JSON.parse) }
    } catch (e) {
      return {
        rc: e.code,
        events: e.stdout?.trim() ? e.stdout.trim().split('\n').map(JSON.parse) : [],
        error: e.stderr,
      }
    }
  }
  async function seed() {
    const w = await localWorkspace(workspace, { home, runtime })
    await withResource(await w.location('size').writer(false), async (log) => {
      let revision = 0
      const add = async (fact) => {
        await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: fact } }] })
        return ++revision
      }
      for (let i = 0; i < 47; i++) {
        const inputId = 'seed-' + i
        await add({ type: 'input/admitted', inputId, text: '任務 ' + i + ' ' + '舊訊息。'.repeat(11) })
        const start = await add({ type: 'turn/start', inputId })
        await add({ type: 'turn/end', inputId, start, answer: 'Previously reviewed. '.repeat(27) })
      }
    })
  }
  return { root, workspace, home, config, peer, env, command, seed }
}
it.skipIf(!runtime)(
  'prices local candidates and issues only the exact fitting JSON body, with the current prompt unchanged',
  async () => {
    const bodies = []
    const f = await fixture(({ bytes, body }) => {
      bodies.push({ bytes, last: body.messages.at(-1).content })
      return { text: 'received' }
    })
    try {
      await f.seed()
      const prompt = '本回合原文不變。',
        out = await f.command('ask', ['--stream-json', '--request-bytes', '10000', prompt])
      expect(out.rc, out.error).toBe(0)
      expect(bodies).toHaveLength(1)
      expect(bodies[0].last).toBe(prompt)
      const size = out.events.find((e) => e.type === 'model/size'),
        window = out.events.find((e) => e.type === 'context/window').window
      expect(window.reason).toBe('request-bytes')
      expect(window.includedTurns).toBeGreaterThan(0)
      expect(window.includedTurns).toBeLessThan(47)
      expect(size.preparations).toBe(3)
      expect(size.decision).toBe('selected')
      expect(size.measurement.bodyBytes).toBe(bodies[0].bytes)
      expect(bodies[0].bytes).toBeLessThanOrEqual(10000)
    } finally {
      await f.peer.close()
    }
  },
)
it.skipIf(!runtime)(
  'uses the named profile input ceiling as an estimate; reserved output is not guessed for an unknown coupling',
  async () => {
    const packets = []
    const f = await fixture(({ bytes, body }) => {
      packets.push({ bytes, last: body.input.at(-1).content })
      return { text: 'ok' }
    })
    try {
      await f.seed()
      await writeFile(
        path.join(f.config, 'settings.json'),
        JSON.stringify({
          llm: {
            providers: {
              small: {
                protocol: 'openai-responses',
                baseURL: f.peer.baseUrl,
                apiKeyEnv: 'NEO_BUDGET_FIXTURE',
                models: [{ id: 'fixture', contextWindow: 3800 }],
              },
            },
            defaultModel: { provider: 'small', model: 'fixture' },
          },
        }),
      )
      await writeFile(
        path.join(f.config, 'credentials.json'),
        JSON.stringify({ refs: { NEO_BUDGET_FIXTURE: 'fixture' } }),
      )
      const out = await f.command('ask', [
        '--stream-json',
        '--ih-profile',
        'small',
        '--model',
        'fixture',
        '--max-output-tokens',
        '800',
        'Continue the current work.',
      ])
      expect(out.rc, out.error).toBe(0)
      const m = out.events.find((e) => e.type === 'model/size'),
        w = out.events.find((e) => e.type === 'context/window')
      expect(packets).toHaveLength(1)
      expect(m.measurement).toMatchObject({
        bodyBytes: packets[0].bytes,
        inputCeilingTokens: 3800,
        effectiveOutputCap: 800,
      })
      expect(m.measurement.estimatedInputTokens).toBeLessThanOrEqual(3800)
      expect(m.preparations).toBeGreaterThan(1)
      expect(w.window.reason).toBe('estimated-input')
    } finally {
      await f.peer.close()
    }
  },
)
it.skipIf(!runtime)(
  'never sends an oversized protected tool follow-up and keeps the exact committed result across offline retry',
  async () => {
    let calls = 0
    const f = await fixture(({ result }) => {
      calls++
      if (result) return { text: 'unexpected second send' }
      return { tool: 'read_file', id: 'read', args: { path: 'large.txt' } }
    })
    try {
      await writeFile(path.join(f.workspace, 'large.txt'), 'Z'.repeat(12000))
      // Measure the first frame locally. Its exact size depends on the
      // current tool catalog. A one-byte limit must never contact the peer.
      const prompt = 'Read the file.'
      const priced = await f.command('ask', ['--input-id', 'measure', '--stream-json', '--request-bytes', '1', prompt])
      const first = priced.events.find((e) => e.type === 'model/size')
      expect(first.decision).toBe('blocked')
      expect(priced.events.at(-1).input.code).toBe('REQUEST_BYTES_EXCEEDED')
      expect(calls).toBe(0)
      const limit = first.measurement.bodyBytes
      expect(limit).toBeLessThan(12000)
      const ask = ['--input-id', 'limited', '--stream-json', '--request-bytes', String(limit), prompt]
      const out = await f.command('ask', ask)
      expect(out.rc).toBe(1)
      const sizes = out.events.filter((e) => e.type === 'model/size')
      expect(sizes.map((s) => s.decision)).toEqual(['selected', 'blocked'])
      expect(sizes[0].measurement.bodyBytes).toBe(limit)
      expect(sizes[1].measurement.bodyBytes).toBeGreaterThan(12000)
      expect(sizes[1].preparations).toBe(1)
      expect(out.events.at(-1).input).toMatchObject({ status: 'failed', code: 'REQUEST_BYTES_EXCEEDED' })
      const cold = await f.command('history', ['--events', '--json'])
      const facts = cold.events[0].events.map((r) => r.fact)
      expect(JSON.parse(facts.find((e) => e.type === 'tool/result').content).content).toBe('Z'.repeat(12000))
      const replay = await f.command('ask', ask, { ...f.env, IH_NEO_BASE_URL: '', IH_NEO_MODEL: '' })
      expect(replay.events).toEqual([out.events.at(-1)])
      expect(calls).toBe(1)
    } finally {
      await f.peer.close()
    }
  },
)
it.skipIf(!runtime)(
  'keeps an explicitly requested whole receipt under the same packet guard without repeating its producer',
  async () => {
    const sent = []
    const f = await fixture(({ result, bytes }) => {
      sent.push(bytes)
      if (!result) return { tool: 'read_file', id: 'source', args: { path: 'large.txt', maxBytes: 65536 } }
      const ref = JSON.parse(result.content)
      if (result.id === 'source')
        return { tool: ref.reader, id: 'complete', args: { revision: ref.revision, whole: true } }
      return { text: 'unexpected over-budget HTTP request' }
    })
    try {
      const text = 'Z'.repeat(48000)
      await writeFile(path.join(f.workspace, 'large.txt'), text)
      const args = [
        '--input-id',
        'whole',
        '--stream-json',
        '--request-bytes',
        '12000',
        'Read the entire report.',
      ]
      const out = await f.command('ask', args)
      expect(out.events.at(-1).input).toMatchObject({ status: 'failed', code: 'REQUEST_BYTES_EXCEEDED' })
      expect(out.events.filter((e) => e.type === 'model/size').map((e) => e.decision)).toEqual([
        'selected',
        'selected',
        'blocked',
      ])
      expect(sent).toHaveLength(2)
      expect(sent.every((n) => n <= 12000)).toBe(true)
      const cold = await f.command('history', ['--events', '--json'])
      const receipts = cold.events[0].events.map((r) => r.fact).filter((f) => f.type === 'tool/result')
      expect(receipts.map((r) => r.callId)).toEqual(['source', 'complete'])
      expect(JSON.parse(receipts[0].content).content).toBe(text)
      expect(JSON.parse(receipts[1].content).text).toBe(receipts[0].content)
      const repeat = await f.command('ask', args, { ...f.env, IH_NEO_MODEL: '', IH_NEO_BASE_URL: '' })
      expect(repeat.events).toEqual([out.events.at(-1)])
      expect(sent).toHaveLength(2)
    } finally {
      await f.peer.close()
    }
  },
)
it.skipIf(!runtime)(
  'delivers an explicitly inline file page on the next request and keeps delivery policy out of durable facts',
  async () => {
    const text = 'a'.repeat(37000) + ' 結尾😀'
    const sent = []
    const f = await fixture(({ bytes, offered, result }) => {
      sent.push(bytes)
      if (!result)
        return { tool: 'read_file', id: 'source', args: { path: 'large.txt', maxBytes: 65536, inline: true } }
      expect(offered).not.toContain('read_tool_result')
      expect(JSON.parse(result.content).content).toBe(text)
      return { text: 'full page received' }
    })
    try {
      await writeFile(path.join(f.workspace, 'large.txt'), text)
      const out = await f.command('ask', [
        '--input-id',
        'inline',
        '--stream-json',
        'Read the complete file page.',
      ])
      expect(out.rc, out.error).toBe(0)
      expect(out.events.at(-1).input.answer).toBe('full page received')
      expect(sent).toHaveLength(2)
      const cold = await f.command('history', ['--events', '--json'])
      const [receipt] = cold.events[0].events.map((r) => r.fact).filter((f) => f.type === 'tool/result')
      expect(receipt).not.toHaveProperty('inline')
      expect(JSON.parse(receipt.content).content).toBe(text)
    } finally {
      await f.peer.close()
    }
  },
)
it.skipIf(!runtime)(
  'blocks an individually oversized first input before HTTP and preserves its full text',
  async () => {
    const f = await fixture(() => ({ text: 'unexpected' }))
    try {
      const prompt = '不可被無聲截短。'.repeat(20)
      const out = await f.command('ask', ['--stream-json', '--request-bytes', '32', prompt])
      expect(out.rc).toBe(1)
      expect(f.peer.calls).toEqual([])
      expect(out.events.find((e) => e.type === 'model/size')).toMatchObject({
        preparations: 1,
        decision: 'blocked',
        maxRequestBytes: 32,
      })
      expect(out.events.at(-1).input).toMatchObject({
        text: prompt,
        status: 'failed',
        code: 'REQUEST_BYTES_EXCEEDED',
      })
    } finally {
      await f.peer.close()
    }
  },
)
it.skipIf(!runtime)(
  'reports estimated pressure without rejecting a protected input solely on an unverified token estimate',
  async () => {
    const f = await fixture(() => ({ text: 'provider accepted' }))
    try {
      await writeFile(
        path.join(f.config, 'settings.json'),
        JSON.stringify({
          llm: {
            providers: {
              tiny: {
                protocol: 'openai-responses',
                baseURL: f.peer.baseUrl,
                apiKeyEnv: 'NEO_TINY_KEY',
                models: [{ id: 'fixture', contextWindow: 64 }],
              },
            },
            defaultModel: { provider: 'tiny', model: 'fixture' },
          },
        }),
      )
      await writeFile(
        path.join(f.config, 'credentials.json'),
        JSON.stringify({ refs: { NEO_TINY_KEY: 'fixture' } }),
      )
      const prompt = '保留原始輸入。'.repeat(70)
      const out = await f.command('ask', [
        '--stream-json',
        '--ih-profile',
        'tiny',
        '--model',
        'fixture',
        prompt,
      ])
      expect(out.rc, out.error).toBe(0)
      expect(f.peer.calls).toEqual(['responses'])
      const selected = out.events.find((e) => e.type === 'model/size')
      expect(selected.measurement.estimatedInputTokens).toBeGreaterThan(
        selected.measurement.inputCeilingTokens,
      )
      expect(selected).toMatchObject({
        decision: 'selected',
        preparations: 1,
        measurement: { inputCeilingTokens: 64 },
      })
      expect(out.events.at(-1).input).toMatchObject({ text: prompt, answer: 'provider accepted' })
    } finally {
      await f.peer.close()
    }
  },
)
