/** Exercise the same host goal and receipts through both CLIs, exclusively against local synthetic transports. */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { startLocalModels } from './local-model-server.mjs'

const exec = promisify(execFile),
  repo = fileURLToPath(new URL('../', import.meta.url))
const [output, gateway, portable] = process.argv.slice(2)
if (!output || !gateway)
  throw Error('Usage: node audit/check-goal-protocols.mjs QA_OUTPUT DEV_GATEWAY [PORTABLE_DIR]')
const root = await fs.mkdtemp(path.join(await fs.realpath(output), 'goal-protocols-')),
  quote = 'assert.equal(monthEnd("🦊"), 30)'
const usage = (p) =>
  ({
    chat: {
      prompt_tokens: 100,
      prompt_tokens_details: { cached_tokens: 70 },
      completion_tokens: 10,
      total_tokens: 110,
    },
    responses: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 70 },
      output_tokens: 10,
      total_tokens: 110,
    },
    messages: {
      input_tokens: 20,
      cache_read_input_tokens: 70,
      cache_creation_input_tokens: 10,
      output_tokens: 10,
    },
    gemini: {
      promptTokenCount: 100,
      cachedContentTokenCount: 70,
      candidatesTokenCount: 10,
      totalTokenCount: 110,
    },
    bedrock: {
      inputTokens: 20,
      cacheReadInputTokens: 70,
      cacheWriteInputTokens: 10,
      outputTokens: 10,
      totalTokens: 110,
    },
  })[p]
function packet(value) {
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try {
      const o = JSON.parse(value)
      if (o?.reported && Array.isArray(o.evidence)) return o
    } catch {}
  }
  if (value && typeof value === 'object')
    for (const v of Object.values(value)) {
      const found = packet(v)
      if (found) return found
    }
}
const reports = {}
for (const mode of portable ? ['dev', 'portable'] : ['dev']) {
  const cli =
    mode === 'dev' ? path.join(repo, 'apps/cli/src/cli.mjs') : path.join(portable, 'resources/app/cli.mjs')
  const node = mode === 'dev' ? process.execPath : path.join(portable, 'resources/node/node.exe')
  reports[mode] = {}
  for (const protocol of ['chat', 'responses', 'messages', 'gemini', 'bedrock']) {
    const home = await fs.mkdtemp(path.join(root, mode + '-' + protocol + '-')),
      workspace = path.join(home, 'ledger')
    await fs.mkdir(workspace)
    await fs.writeFile(
      path.join(workspace, 'ledger.mjs'),
      '// first line\r\n' + quote + '\r\n// final line\r\n',
    )
    const phases = []
    let readId, issue
    const model =
      protocol === 'bedrock'
        ? 'amazon.nova-lite-v1:0'
        : protocol === 'gemini'
          ? 'gemini-2.5-flash'
          : 'fixture'
    const peer = await startLocalModels({
      usage,
      bedrock: protocol === 'bedrock',
      onError: (e) => {
        issue = e
      },
      handleTool({ protocol: received, body, result, offered, awsSigned }) {
        assert.equal(received, protocol)
        if (protocol === 'bedrock') assert(awsSigned)
        if (JSON.stringify(body).includes('independently check progress')) {
          phases.push('verify')
          const p = packet(body)
          assert(p)
          assert.equal(offered.length, 0)
          const evidence = p.evidence.find((e) => e.coverage?.kind === 'exact-bytes')
          assert(evidence?.summary.endsWith('\n' + quote))
          assert.equal(evidence.coverage.bytes, Buffer.byteLength(quote))
          assert(p.reported.evidence.includes(evidence.id))
          return {
            text: JSON.stringify({
              status: 'complete',
              reason: 'The exact recorded assertion supports the requested explanation.',
              evidence: [evidence.id, 'answer'],
            }),
          }
        }
        if (!result) {
          phases.push('read')
          assert(offered.includes('read_file'))
          return { tool: 'read_file', id: 'read_' + protocol, args: { path: 'ledger.mjs' } }
        }
        const response = JSON.parse(result.content)
        if (response.recorded === true) {
          phases.push('answer')
          return { text: 'The assertion checks a monthly closing value of 30.' }
        }
        phases.push('report')
        assert(response.content.includes(quote))
        readId = response.modelContext?.goalEvidence?.id
        assert(readId)
        return {
          tool: 'report_goal_round',
          id: 'report_' + protocol,
          args: {
            status: 'complete',
            reason: 'The assertion was observed.',
            citations: [{ id: readId, quote }],
            evidence: ['answer'],
          },
        }
      },
    })
    const endpoint = protocol === 'bedrock' ? peer.bedrockUrl : peer.baseUrl
    assert.equal(new URL(endpoint).hostname, '127.0.0.1')
    const env = {
      ...process.env,
      IH_NEO_HOME: path.join(home, 'state'),
      IH_CONFIG_DIR: path.join(home, 'config'),
      IH_NEO_RUNTIME: mode === 'dev' ? gateway : path.join(portable, 'resources/gateway'),
      IH_NEO_MODEL: model,
      IH_NEO_PROTOCOL: protocol,
      IH_NEO_BASE_URL: endpoint,
      IH_NEO_API_KEY: 'loopback',
      IH_NEO_PROMPT_CACHE: 'automatic',
      AWS_REGION: 'us-east-1',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_ACCESS_KEY_ID: 'AKIDNEOFIXTURE',
      AWS_SECRET_ACCESS_KEY: 'loopback',
      AWS_CONFIG_FILE: path.join(home, 'no-aws-config'),
      AWS_SHARED_CREDENTIALS_FILE: path.join(home, 'no-aws-credentials'),
    }
    delete env.AWS_PROFILE
    delete env.AWS_SESSION_TOKEN
    const call = async (args, offline = false) =>
      JSON.parse(
        (
          await exec(
            node,
            [
              '--no-experimental-sqlite',
              cli,
              'goal',
              ...args,
              '--workspace',
              workspace,
              '--session',
              'ledger',
              '--json',
            ],
            {
              windowsHide: true,
              cwd: repo,
              env: offline ? { ...env, IH_NEO_MODEL: '', IH_NEO_BASE_URL: '' } : env,
              timeout: 30000,
              maxBuffer: 1024 * 1024,
            },
          )
        ).stdout,
      )
    try {
      await call([
        'create',
        '--operation-id',
        'report',
        '--objective',
        'Use the exact ledger assertion to explain the monthly close.',
      ])
      assert.equal(peer.calls.length, 0)
      const runArgs = ['run', '--operation-id', 'start', '--model', model]
      const finished = await call(runArgs)
      assert.equal(finished.phase, 'complete')
      const lookup = await call(['status', '--lookup', 'start'], true),
        again = await call(runArgs, true)
      assert.equal(lookup.run.phase, 'complete')
      assert.deepEqual(again.usage, finished.usage)
      assert.deepEqual(phases, ['read', 'report', 'answer', 'verify'])
      const fact = finished.completion.facts.find((e) => e.coverage?.kind === 'exact-bytes')
      assert.equal(fact.source.focus.bytes, Buffer.byteLength(quote))
      assert.equal(finished.usage.knownTokens, 440)
      assert.equal(finished.usage.missing, 0)
      const details = JSON.parse(
        (
          await exec(
            node,
            [
              '--no-experimental-sqlite',
              cli,
              'usage',
              '--requests',
              '--workspace',
              workspace,
              '--session',
              'ledger',
              '--json',
            ],
            {
              env: { ...env, IH_NEO_MODEL: '', IH_NEO_BASE_URL: '', IH_NEO_PROTOCOL: '' },
              windowsHide: true,
              timeout: 30000,
            },
          )
        ).stdout,
      )
      assert.equal(details.totalRequests, 4)
      assert.equal(details.unconfirmedJobs, 0)
      assert.equal(details.rows.filter((r) => r.origin === 'goal-review').length, 1)
      assert(
        details.rows.every(
          (r) =>
            r.attempts.length === 1 &&
            r.totals.cacheRead === 70 &&
            r.totals.cacheMiss === 30 &&
            r.totals.output === 10 &&
            r.inputComparison,
        ),
      )
      assert.equal(
        details.rows.reduce((n, r) => n + r.totals.total, 0),
        finished.usage.knownTokens,
      )
      reports[mode][protocol] = {
        rounds: finished.round,
        knownTokens: finished.usage.knownTokens,
        attempts: finished.usage.attempts,
        phases,
        verifiedBytes: fact.source.focus.bytes,
        offlineReplay: true,
        detailedRequests: details.totalRequests,
        observedAttempts: details.rows.reduce((n, r) => n + r.attempts.length, 0),
      }
    } catch (e) {
      throw new Error(mode + ' ' + protocol + ' ' + (issue?.message ?? e.message), { cause: issue ?? e })
    } finally {
      await peer.close()
    }
  }
}
if (portable) assert.deepEqual(reports.dev, reports.portable)
await fs.writeFile(path.join(root, 'result.json'), JSON.stringify(reports, null, 2) + '\n')
console.log(JSON.stringify({ directory: root, reports }))
