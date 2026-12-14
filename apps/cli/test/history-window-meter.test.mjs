import { it, expect } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'uses an operator-enabled checkpoint for cold CLI history counts and never treats workspace guidance as dialogue',
  async () => {
    const root = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'history-checkpoint-cli-'),
    )
    const work = path.join(root, 'work'),
      home = path.join(root, 'state'),
      id = 'history-meter'
    await mkdir(work)
    await writeFile(path.join(work, 'AGENTS.md'), 'Keep the saved totals and name the reviewed source.\n')
    const body = [],
      server = await startLocalModels({
        usage: () => ({
          prompt_tokens: 421,
          prompt_tokens_details: { cached_tokens: 256 },
          completion_tokens: 3,
        }),
        handleTool({ body: packet }) {
          body.push(packet)
          return { text: 'Recorded the synthetic total.' }
        },
      })
    const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
    const env = {
      ...process.env,
      IH_NEO_HOME: home,
      IH_NEO_RUNTIME: runtime,
      IH_NEO_BASE_URL: server.baseUrl,
      IH_NEO_PROTOCOL: 'chat',
      IH_NEO_MODEL: 'qa-local',
      IH_NEO_API_KEY: 'loopback-only',
    }
    async function run(args) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [cli, ...args, '--workspace', work, '--json'],
        { cwd: work, env, windowsHide: true, timeout: 35000, maxBuffer: 2 ** 20 },
      )
      return JSON.parse(stdout.trim())
    }
    const ask = async (inputId) =>
      run(['ask', '--session', id, '--input-id', inputId, 'Continue the synthetic estimate ' + inputId])
    const read = async (inputId) =>
      (await run(['context', 'show', '--session', id, '--input-id', inputId])).reading
    try {
      expect((await run(['usage-cache', 'status'])).enabled).toBe(false)
      expect((await run(['usage-cache', 'enable'])).enabled).toBe(true)
      await ask('first')
      await ask('second')
      await ask('third')
      const a = await read('second'),
        b = await read('third')
      expect(a.inputMeter.sectionVersion).toBe(2)
      expect(a.inputMeter.messageSections.workspace.messages).toBe(1)
      expect(a.inputMeter.messageSections.history.messages).toBe(2)
      expect(b.inputMeter.messageSections.history.messages).toBe(4)
      expect(b.inputMeter.historyComparison).toMatchObject({
        kind: 'restored-count',
        scope: 'protected-checkpoint',
        commonMessages: 2,
        currentCommonJsonBytes: a.inputMeter.messageSections.history.jsonBytes,
      })
      expect(b.inputMeter.reportedTotals).toMatchObject({ input: 421, cacheRead: 256, cacheMiss: 165 })
      expect(body).toHaveLength(3)
      expect((await run(['usage-cache', 'disable'])).enabled).toBe(false)
      await ask('fourth')
      expect((await read('fourth')).inputMeter.historyComparison).toMatchObject({ kind: 'unknown' })
      expect(body).toHaveLength(4)
    } finally {
      await server.close()
    }
  },
  90000,
)
