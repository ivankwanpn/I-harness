// Disposable workspace, local synthetic providers and real released protocol adapters. No cloud account is used.
import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { startLocalModels } from './local-model-server.mjs'
const exec = promisify(execFile),
  repo = fileURLToPath(new URL('../', import.meta.url)),
  [output, gateway, product] = process.argv.slice(2)
if (!output || !gateway)
  throw Error('Usage: node audit/check-repeat-protocols.mjs QA_OUTPUT DEV_GATEWAY [PORTABLE_DIRECTORY]')
const root = await fs.mkdtemp(path.join(await fs.realpath(output), 'repeat-protocols-')),
  report = {}
const usage = (p) =>
  ({
    chat: { prompt_tokens: 100, completion_tokens: 7 },
    responses: { input_tokens: 100, output_tokens: 7, input_tokens_details: { cached_tokens: 60 } },
    messages: {
      input_tokens: 40,
      cache_read_input_tokens: 60,
      cache_creation_input_tokens: 0,
      output_tokens: 7,
    },
    gemini: {
      promptTokenCount: 100,
      cachedContentTokenCount: 60,
      candidatesTokenCount: 7,
      totalTokenCount: 107,
    },
    bedrock: {
      inputTokens: 40,
      cacheReadInputTokens: 60,
      cacheWriteInputTokens: 0,
      outputTokens: 7,
      totalTokens: 107,
    },
  })[p]
for (const mode of product ? ['dev', 'portable'] : ['dev']) {
  report[mode] = {}
  const exe = mode === 'dev' ? process.execPath : path.join(product, 'resources/node/node.exe'),
    cli =
      mode === 'dev' ? path.join(repo, 'apps/cli/src/cli.mjs') : path.join(product, 'resources/app/cli.mjs')
  for (const proto of ['chat', 'responses', 'messages', 'gemini', 'bedrock']) {
    const home = await fs.mkdtemp(path.join(root, mode + '-' + proto + '-')),
      project = path.join(home, 'book'),
      model =
        proto === 'bedrock' ? 'amazon.nova-lite-v1:0' : proto === 'gemini' ? 'gemini-2.5-flash' : 'fixture'
    await fs.mkdir(project)
    await fs.writeFile(path.join(project, 'ledger.txt'), 'May closes on the 31st.')
    let purpose = 'ordinary',
      human = 0,
      goal = 0,
      restores = 0,
      issue
    const notices = []
    const peer = await startLocalModels({
      bedrock: proto === 'bedrock',
      usage,
      onError: (e) => {
        issue = e
      },
      handleTool({ result, protocol, awsSigned }) {
        assert.equal(protocol, proto)
        if (proto === 'bedrock') assert(awsSigned)
        const body = result ? JSON.parse(result.content) : null,
          n = body?.modelContext?.toolNotice
        if (n) {
          assert.equal(n.kind, 'repeat-tool')
          assert.equal(n.count, 3)
          assert.equal(n.level, 'remind')
          assert.equal(body.content, 'May closes on the 31st.')
          assert(!JSON.stringify(n).includes('ledger.txt'))
          notices.push(purpose)
        }
        if (purpose === 'ordinary') {
          human++
          if (n) return { text: 'The original receipt already answers the question.' }
          if (human > 4) throw Error('Missing ordinary reminder')
        } else if (purpose === 'goal') {
          if (n) assert(body.modelContext.goalEvidence.id)
          if (++goal > 5) throw Error('Sixth paid goal call')
        } else {
          restores++
          return { text: 'You can continue.' }
        }
        return {
          tool: 'read_file',
          id: 'read_' + (purpose === 'goal' ? goal : human),
          args: { path: 'ledger.txt' },
        }
      },
    })
    const endpoint = proto === 'bedrock' ? peer.bedrockUrl : peer.baseUrl
    assert.equal(new URL(endpoint).hostname, '127.0.0.1')
    const env = {
      ...process.env,
      IH_NEO_HOME: home + '/state',
      IH_CONFIG_DIR: home + '/config',
      IH_NEO_RUNTIME: mode === 'dev' ? gateway : path.join(product, 'resources/gateway'),
      IH_NEO_PROTOCOL: proto,
      IH_NEO_MODEL: model,
      IH_NEO_BASE_URL: endpoint,
      IH_NEO_API_KEY: 'loopback',
      AWS_REGION: 'us-east-1',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_ACCESS_KEY_ID: 'AKIDNEOFIXTURE',
      AWS_SECRET_ACCESS_KEY: 'loopback',
      AWS_CONFIG_FILE: home + '/no-config',
      AWS_SHARED_CREDENTIALS_FILE: home + '/no-keys',
    }
    delete env.AWS_PROFILE
    delete env.AWS_SESSION_TOKEN
    const call = async (args, { exit = 0, offline = false } = {}) => {
      let out, code
      try {
        ;({ stdout: out } = await exec(
          exe,
          ['--no-experimental-sqlite', cli, ...args, '--workspace', project, '--session', 'ledger'],
          {
            env: offline ? { ...env, IH_NEO_MODEL: '', IH_NEO_BASE_URL: '', IH_NEO_PROTOCOL: '' } : env,
            cwd: repo,
            timeout: 30000,
            maxBuffer: 3e6,
            windowsHide: true,
          },
        ))
        code = 0
      } catch (e) {
        if (!e.stdout?.trim()) throw issue ?? e
        out = e.stdout
        code = e.code
      }
      assert.equal(code, exit, out.slice(-550))
      return out
    }
    try {
      const raw = await call(['ask', '--stream-json', '--input-id', 'operator', 'Read the ledger.'])
      const events = raw
        .trimEnd()
        .split('\n')
        .map((l) => JSON.parse(l))
      assert.deepEqual(
        events.filter((e) => e.type === 'tool/notice').map((e) => e.repeat.count),
        [3],
      )
      assert.equal(human, 4)
      await call([
        'goal',
        'create',
        '--operation-id',
        'create',
        '--objective',
        'Check the recorded closing date.',
        '--json',
      ])
      purpose = 'goal'
      const start = ['goal', 'run', '--operation-id', 'run', '--model', model, '--json'],
        finished = JSON.parse(await call(start, { exit: 2 }))
      assert.equal(finished.phase, 'blocked')
      assert.equal(finished.code, 'TOOL_REPEAT_NO_PROGRESS')
      assert.equal(finished.usage.knownTokens, 535)
      assert.equal(goal, 5)
      const again = JSON.parse(await call(start, { exit: 2, offline: true }))
      assert.deepEqual(again.usage, finished.usage)
      assert.equal(peer.calls.length, 9)
      const gen = (await fs.readdir(home + '/state/sessions', { recursive: true })).find((f) =>
          f.endsWith(path.join('ledger', 'session.v15.jsonl')),
        ),
        facts = (await fs.readFile(path.join(home, 'state/sessions', gen), 'utf8'))
          .trimEnd()
          .split('\n')
          .map((l) => JSON.parse(l).ops[0]?.patch?.neoTextFact)
          .filter(Boolean)
      const reads = facts.filter((f) => f.type === 'tool/result'),
        marks = reads.flatMap((f) => {
          const n = JSON.parse(f.modelContext ?? '{}').toolNotice
          return n ? [[n.count, n.level]] : []
        })
      assert.equal(reads.length, 8)
      assert(
        reads.every(
          (f) =>
            JSON.parse(f.content).content === 'May closes on the 31st.' &&
            JSON.parse(f.content).modelContext === undefined,
        ),
      )
      assert.deepEqual(marks, [
        [3, 'remind'],
        [3, 'remind'],
        [5, 'pause'],
      ])
      assert.deepEqual(notices, ['ordinary', 'goal'])
      purpose = 'new input'
      const next = JSON.parse(await call(['ask', '--input-id', 'after', '--json', 'Can we continue?']))
      assert.equal(next.input.status, 'completed')
      assert.equal(restores, 1)
      report[mode][proto] = {
        ordinaryCalls: human,
        automaticCalls: goal,
        goalTokens: finished.usage.knownTokens,
        marks,
        coldReplayFree: true,
        ordinaryAfterStop: restores,
      }
    } finally {
      await peer.close()
    }
  }
}
if (product) assert.deepEqual(report.dev, report.portable)
await fs.writeFile(root + '/result.json', JSON.stringify(report, null, 2))
console.log(JSON.stringify({ directory: root, report }))
