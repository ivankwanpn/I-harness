import { it, expect } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const gateway = process.env.IH_AUDIT_GATEWAY
it.skipIf(!gateway)(
  'continues the same Neo history through Chat, Responses, Messages, Gemini and Bedrock ConverseStream',
  async () => {
    const root = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-model-formats-'),
    )
    const workspace = path.join(root, 'repo')
    await mkdir(workspace)
    await writeFile(path.join(workspace, 'rates.txt'), 'five adapters, one journal')
    await writeFile(path.join(workspace, 'AGENTS.md'), 'PROJECT_FIXTURE_RULE: quote the observed file text.')
    const routes = ['chat', 'responses', 'messages', 'gemini', 'bedrock'],
      received = [],
      prior = []
    let incomplete = false,
      peerFailure
    let geminiCalls = 0
    const peer = await startLocalModels({
      bedrock: true,
      usage(protocol) {
        if (incomplete) return
        switch (protocol) {
          case 'chat':
            return {
              prompt_tokens: 1000,
              completion_tokens: 8,
              prompt_tokens_details: { cached_tokens: 800 },
            }
          case 'responses':
            return { input_tokens: 1000, output_tokens: 8, input_tokens_details: { cached_tokens: 600 } }
          case 'messages':
            return {
              input_tokens: 200,
              cache_read_input_tokens: 600,
              cache_creation_input_tokens: 200,
              output_tokens: 8,
            }
          case 'gemini':
            return ++geminiCalls === 1
              ? {
                  promptTokenCount: 1000,
                  cachedContentTokenCount: 0,
                  candidatesTokenCount: 8,
                  totalTokenCount: 1008,
                }
              : undefined
          case 'bedrock':
            return {
              inputTokens: 300,
              cacheReadInputTokens: 600,
              cacheWriteInputTokens: 100,
              outputTokens: 8,
              totalTokens: 1008,
            }
        }
      },
      onError: (e) => {
        peerFailure = e
      },
      handleTool({ protocol, offered, result, body, path: route, awsSigned }) {
        received.push({ protocol, route, awsSigned })
        if (incomplete) return { text: 'partial' }
        expect(JSON.stringify(body).split('PROJECT_FIXTURE_RULE').length).toBe(2)
        if (protocol === 'chat' || protocol === 'responses')
          expect(body.prompt_cache_key).toMatch(/^neo_[a-f0-9]{48}$/)
        if (protocol === 'messages') {
          expect(body.tools.at(-1).cache_control).toEqual({ type: 'ephemeral' })
          expect(body.messages.at(-1).content.at(-1).cache_control).toEqual({ type: 'ephemeral' })
        }
        const id = 'call_' + protocol
        if (!result) {
          expect(offered).toContain('read_file')
          const wire = JSON.stringify(body)
          for (const other of prior) {
            expect(wire).toContain('accepted-' + other)
            expect(wire).toContain('call_' + other)
          }
          return { tool: 'read_file', id, args: { path: 'rates.txt' } }
        }
        expect(result.id).toBe(id)
        expect(JSON.parse(result.content).content).toBe('five adapters, one journal')
        return { text: 'accepted-' + protocol }
      },
    })
    const env = {
      ...process.env,
      IH_NEO_HOME: path.join(root, 'state'),
      IH_NEO_RUNTIME: gateway,
      IH_NEO_BASE_URL: peer.baseUrl,
      IH_NEO_API_KEY: 'local-fixture',
      IH_NEO_PROMPT_CACHE: 'automatic',
      AWS_REGION: 'us-east-1',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_ACCESS_KEY_ID: 'AKIDNEOFIXTURE',
      AWS_SECRET_ACCESS_KEY: 'local-fixture-secret',
      AWS_CONFIG_FILE: path.join(root, 'absent-config'),
      AWS_SHARED_CREDENTIALS_FILE: path.join(root, 'absent-credentials'),
    }
    delete env.AWS_PROFILE
    delete env.AWS_SESSION_TOKEN
    const packaged = process.env.IH_NEO_PROTOCOL_PORTABLE
    const cli = packaged
      ? path.join(packaged, 'resources/app/cli.mjs')
      : fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
    const node = packaged ? path.join(packaged, 'resources/node/node.exe') : process.execPath
    if (packaged) env.IH_NEO_RUNTIME = path.join(root, 'absent-ambient-runtime')
    async function invoke(protocol, id, cmd, args) {
      const model =
        protocol === 'gemini'
          ? 'gemini-2.5-flash'
          : protocol === 'bedrock'
            ? 'amazon.nova-lite-v1:0'
            : 'fixture'
      try {
        const r = await promisify(execFile)(
          node,
          [
            '--no-experimental-sqlite',
            cli,
            cmd,
            '--session',
            id,
            '--workspace',
            workspace,
            '--json',
            ...args,
          ],
          {
            env: {
              ...env,
              IH_NEO_BASE_URL: protocol === 'bedrock' ? peer.bedrockUrl : peer.baseUrl,
              IH_NEO_PROTOCOL: protocol,
              IH_NEO_MODEL: model,
            },
            windowsHide: true,
            timeout: 20000,
          },
        )
        return { code: 0, data: JSON.parse(r.stdout) }
      } catch (e) {
        if (peerFailure) throw peerFailure
        if (!e.stdout?.trim()) throw e
        return { code: e.code, data: JSON.parse(e.stdout) }
      }
    }
    try {
      for (const route of routes) {
        const out = await invoke(route, 'switch', 'ask', [
          '--input-id',
          'turn_' + route,
          'Read the price file with ' + route,
        ])
        expect(out.data.input, JSON.stringify(out)).toMatchObject({
          status: 'completed',
          answer: 'accepted-' + route,
        })
        expect(out.code).toBe(0)
        prior.push(route)
      }
      expect(received.filter((x) => x.protocol === 'bedrock')).toEqual([
        expect.objectContaining({ awsSigned: true, route: expect.stringMatching(/\/converse-stream$/) }),
        expect.objectContaining({ awsSigned: true }),
      ])
      expect(received.filter((x) => x.protocol === 'gemini')[0].route).toContain(':streamGenerateContent')
      const history = (await invoke('chat', 'switch', 'history', ['--events'])).data.events.map((e) => e.fact)
      expect(history.filter((f) => f.type === 'tool/request').map((f) => f.calls[0].id)).toEqual(
        routes.map((p) => 'call_' + p),
      )
      expect(history.filter((f) => f.type === 'tool/result').map((f) => f.callId)).toEqual(
        routes.map((p) => 'call_' + p),
      )
      expect(history.filter((f) => f.type === 'turn/end').map((f) => f.answer)).toEqual(
        routes.map((p) => 'accepted-' + p),
      )
      const usage = (await invoke('chat', 'switch', 'usage', [])).data.usage
      expect(usage).toMatchObject({
        steps: 10,
        attempts: 10,
        reportedAttempts: 9,
        comparableAttempts: 9,
        cacheReadTokens: 5200,
        cacheWriteTokens: 600,
        comparableInputTokens: 9000,
        comparableCacheReadTokens: 5200,
        cacheMissTokens: 3800,
        outputTokens: 72,
        totalTokens: 9072,
        cacheHitRate: 5200 / 9000,
      })
      expect(usage.models.find((m) => m.protocol === 'gemini')).toMatchObject({
        cacheHitRate: 0,
        attempts: 2,
        comparableAttempts: 1,
      })
      incomplete = true
      peer.settings.omitExtraTerminal = true
      const incompleteTurns = []
      for (const route of ['gemini', 'bedrock']) {
        const out = await invoke(route, 'incomplete-' + route, 'ask', ['missing provider terminal'])
        expect(out.code).not.toBe(0)
        expect(out.data.input.status).toBe('failed')
        incompleteTurns.push({ route, code: out.data.input.code })
      }
      if (process.env.IH_NEO_PROTOCOL_CAPTURE)
        await writeFile(
          process.env.IH_NEO_PROTOCOL_CAPTURE,
          JSON.stringify({
            routes,
            requests: received.map((r) => ({
              protocol: r.protocol,
              path: r.route,
              ...(r.protocol === 'bedrock' && { signed: r.awsSigned }),
            })),
            turns: history.filter((f) => f.type === 'turn/end').map((f) => f.answer),
            calls: history.filter((f) => f.type === 'tool/result').map((f) => f.callId),
            incompleteTurns,
            usage,
          }),
        )
    } finally {
      await peer.close()
    }
  },
  45000,
)
