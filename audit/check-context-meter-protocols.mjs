import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { startLocalModels } from './local-model-server.mjs'

const usage =
  'node audit/check-context-meter-protocols.mjs (--runtime DEV_GATEWAY | --portable PORTABLE_DIR) [--out QA_PARENT]'
const { values } = parseArgs({
  options: {
    runtime: { type: 'string' },
    portable: { type: 'string' },
    out: { type: 'string' },
    help: { type: 'boolean' },
  },
})
if (values.help) {
  console.log(usage)
  process.exit(0)
}
assert.notEqual(Boolean(values.runtime), Boolean(values.portable), usage)

const run = promisify(execFile)
const repo = fileURLToPath(new URL('../', import.meta.url))
const artifact = await fs.realpath(values.portable ?? values.runtime)
const mode = values.portable ? 'portable' : 'dev'
const node = values.portable ? path.join(artifact, 'resources/node/node.exe') : process.execPath
const cli = values.portable
  ? path.join(artifact, 'resources/app/cli.mjs')
  : path.join(repo, 'apps/cli/src/cli.mjs')
await Promise.all([fs.access(node), fs.access(cli)])

const parent = await fs.realpath(values.out ?? os.tmpdir())
for (const source of [repo, artifact]) {
  const relative = path.relative(source, parent)
  assert.ok(
    relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative),
    'Use an existing --out directory outside the checkout and input artifact',
  )
}
const root = await fs.mkdtemp(path.join(parent, 'neo-meter-protocols-' + mode + '-'))

const routes = {
  chat: {
    model: 'fixture',
    partial: { prompt_tokens: 600 },
    known: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens: 100 },
  },
  responses: {
    model: 'fixture',
    partial: { input_tokens: 600 },
    known: { input_tokens: 1000, input_tokens_details: { cached_tokens: 800 }, output_tokens: 100 },
  },
  messages: {
    model: 'fixture',
    partial: { input_tokens: 70, cache_creation_input_tokens: 30 },
    known: {
      input_tokens: 160,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 40,
      output_tokens: 100,
    },
    cacheWrite: true,
  },
  gemini: {
    model: 'gemini-2.5-flash',
    partial: { promptTokenCount: 600 },
    known: {
      promptTokenCount: 1000,
      cachedContentTokenCount: 800,
      candidatesTokenCount: 83,
      thoughtsTokenCount: 17,
      totalTokenCount: 1100,
    },
  },
  bedrock: {
    model: 'amazon.nova-lite-v1:0',
    partial: { inputTokens: 70, cacheWriteInputTokens: 30 },
    known: {
      inputTokens: 160,
      cacheReadInputTokens: 800,
      cacheWriteInputTokens: 40,
      outputTokens: 100,
      totalTokens: 1100,
    },
    cacheWrite: true,
  },
}
const components = [
  'system',
  'toolSchemas',
  'visibleText',
  'toolArguments',
  'toolResults',
  'replayedReasoning',
  'opaqueContinuation',
  'images',
  'otherInput',
  'framing',
]
const prior = 'Seed ledger 歷史：讀取四月資料 🌱.'
const saved = 'April fixture 已核對 🧾.'
const followup = 'Compare with the prior ledger；本月運費是多少？🚚'
const final = 'Fixture comparison 合成核對完成。'
const filename = 'ledger.txt'
const data = 'fixture-april-row 運費=42\n'
const toolId = 'read_fixture'
const protocolMessages = { responses: 'input', gemini: 'contents' }
const count = (n) => Number.isSafeInteger(n) && n >= 0

function failure(phase, error) {
  const line = error.stderr?.trim() ?? ''
  const cliError = /^([A-Z][A-Z0-9_]+|[A-Z][A-Za-z]+Error)(?: · |$)/.exec(line)?.[1]
  const code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.code) ? error.code : null
  return { phase, ...(cliError && { cliError }), ...(code && { code }) }
}

const inherited = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(PATH|SystemRoot|WINDIR|SystemDrive|ComSpec|PATHEXT|ProgramFiles|ProgramData)$/i.test(key),
  ),
)
function fixtureEnv(dir, protocol, endpoint, model) {
  const home = path.join(dir, 'user')
  return {
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'roaming'),
    LOCALAPPDATA: path.join(home, 'local'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_DATA_HOME: path.join(home, 'data'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    TEMP: path.join(dir, 'temp'),
    TMP: path.join(dir, 'temp'),
    TMPDIR: path.join(dir, 'temp'),
    IH_CONFIG_DIR: path.join(dir, 'config'),
    IH_NEO_HOME: path.join(dir, 'state'),
    // Portable's CLI launcher selects its bundled Gateway even with a stale environment.
    IH_NEO_RUNTIME: values.portable ? path.join(dir, 'unused-gateway') : artifact,
    IH_NEO_PROTOCOL: protocol,
    IH_NEO_BASE_URL: endpoint,
    IH_NEO_MODEL: model,
    IH_NEO_API_KEY: 'loopback-only',
    NO_PROXY: '127.0.0.1',
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'AKIDNEOFIXTURE',
    AWS_SECRET_ACCESS_KEY: 'loopback-only',
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_CONFIG_FILE: path.join(dir, 'no-aws-config'),
    AWS_SHARED_CREDENTIALS_FILE: path.join(dir, 'no-aws-credentials'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(dir, 'no-git-config'),
    GIT_OPTIONAL_LOCKS: '0',
  }
}

function verifyReading(reading, inputId, expected, wire, protocol, historyMessages, currentMessages, check) {
  assert.ok(reading?.inputMeter, 'missing-input-meter')
  const meter = reading.inputMeter
  check(
    'completed-request',
    reading.inputId === inputId &&
      reading.model === routes[protocol].model &&
      reading.status === 'completed' &&
      meter.version === 1 &&
      meter.attempts === 1 &&
      meter.outcome === 'end',
  )
  const provider = Object.fromEntries(
    Object.keys(expected).map((key) => {
      const value = meter.reportedTotals?.[key]
      check('reported-' + key, value === expected[key])
      return [key, count(value) ? value : null]
    }),
  )

  const breakdown = meter.breakdown
  assert.ok(breakdown?.components && Array.isArray(breakdown.missing), 'missing-native-breakdown')
  const coverage = ['complete', 'incomplete', 'neutral-only', 'unknown'].includes(breakdown.coverage)
    ? breakdown.coverage
    : null
  const known = Object.fromEntries(
    components
      .filter((key) => count(breakdown.components[key]))
      .map((key) => [key, breakdown.components[key]]),
  )
  const missing = components.filter((key) => !Object.hasOwn(known, key))
  const subtotal = Object.values(known).reduce((sum, n) => sum + n, 0)
  check('native-coverage', coverage === 'complete')
  check('native-known-components', Object.keys(breakdown.components).length === Object.keys(known).length)
  check('native-missing-components', JSON.stringify(breakdown.missing) === JSON.stringify(missing))
  check('native-subtotal', count(subtotal) && breakdown.knownSubtotal === subtotal)
  const total = coverage === 'complete' && !missing.length ? subtotal : undefined
  check('native-total', breakdown.total === total && total !== undefined)
  for (const key of ['system', 'toolSchemas', 'visibleText', 'toolArguments', 'toolResults', 'framing'])
    check('native-nonzero-' + key, known[key] > 0)
  for (const key of ['images', 'replayedReasoning', 'opaqueContinuation'])
    check('native-zero-' + key, known[key] === 0)

  const comparison = meter.comparison
  const errorTokens = total === undefined || expected.input === null ? undefined : total - expected.input
  check('calibration-estimated', comparison?.estimated === total)
  check('calibration-reported', comparison?.reported === (expected.input ?? undefined))
  check('calibration-error', comparison?.errorTokens === errorTokens)
  check(
    'calibration-relative-error',
    comparison?.relativeError === (errorTokens === undefined ? undefined : errorTokens / expected.input),
  )

  const sections = {}
  for (const [key, size] of [
    ['history', historyMessages],
    ['current', currentMessages],
  ]) {
    const part = meter.messageSections?.[key]
    check(
      'section-' + key,
      part?.messages === size &&
        count(part?.jsonBytes) &&
        (size === 0 ? part.jsonBytes === 2 : part.jsonBytes > 2) &&
        part.imageReferences === 0 &&
        part.imageBytes === 0,
    )
    sections[key] = {
      messages: count(part?.messages) ? part.messages : null,
      jsonBytes: count(part?.jsonBytes) ? part.jsonBytes : null,
    }
  }
  const sdk = protocol === 'bedrock'
  check('http-body-bytes', sdk ? !Object.hasOwn(meter, 'bodyBytes') : meter.bodyBytes === wire.bytes)
  return {
    provider,
    native: {
      coverage,
      components: known,
      missing,
      knownSubtotal: count(breakdown.knownSubtotal) ? breakdown.knownSubtotal : null,
      total: count(breakdown.total) ? breakdown.total : null,
    },
    calibration: {
      estimated: count(comparison?.estimated) ? comparison.estimated : null,
      reported: count(comparison?.reported) ? comparison.reported : null,
      errorTokens: Number.isSafeInteger(comparison?.errorTokens) ? comparison.errorTokens : null,
      relativeError: Number.isFinite(comparison?.relativeError) ? comparison.relativeError : null,
    },
    sections,
    httpBody: {
      capturedBytes: wire.bytes,
      meterBytes: count(meter.bodyBytes) ? meter.bodyBytes : null,
      status:
        sdk && !Object.hasOwn(meter, 'bodyBytes')
          ? 'sdk-unreported'
          : meter.bodyBytes === wire.bytes
            ? 'matched'
            : 'mismatch',
    },
  }
}

async function verifyRoute(protocol, spec) {
  const dir = path.join(root, protocol)
  const workspace = path.join(dir, 'workspace')
  await Promise.all(
    [
      'workspace',
      'config',
      'temp',
      'user/roaming',
      'user/local',
      'user/config',
      'user/data',
      'user/cache',
    ].map((name) => fs.mkdir(path.join(dir, name), { recursive: true })),
  )
  await fs.writeFile(path.join(workspace, filename), data)
  const sent = []
  const problems = []
  const report = { status: 'failed', issues: problems, failures: [] }
  const check = (label, pass) => {
    if (!pass) problems.push(label)
  }
  let peerErrors = 0
  const peer = await startLocalModels({
    bedrock: protocol === 'bedrock',
    usage: () => (sent.length < 2 ? spec.partial : spec.known),
    onError() {
      peerErrors++
    },
    handleTool({ protocol: actual, offered, result, body, bytes, path: requestPath, awsSigned }) {
      assert.equal(actual, protocol)
      const pathParts = requestPath.split('/')
      const model =
        protocol === 'bedrock'
          ? decodeURIComponent(pathParts.at(-2))
          : protocol === 'gemini'
            ? pathParts.at(-1).split(':')[0]
            : body.model
      assert.equal(model, spec.model)
      if (protocol === 'bedrock') assert.ok(awsSigned)
      assert.ok(offered.includes('read_file'))
      const messages = body[protocolMessages[protocol] ?? 'messages']
      assert.ok(Array.isArray(messages))
      const wire = JSON.stringify(messages)
      sent.push({ bytes })
      if (sent.length === 1) {
        assert.ok(wire.includes(prior))
        assert.equal(result, undefined)
        return { tool: 'read_file', id: toolId, args: { path: filename } }
      }
      if (sent.length === 2) {
        assert.equal(result?.id, toolId)
        assert.ok(result.content.includes('fixture-april-row'))
        return { text: saved }
      }
      assert.equal(sent.length, 3, 'Unexpected extra model request')
      const markers = [prior, filename, 'fixture-april-row', saved, followup].map((value) =>
        wire.indexOf(value),
      )
      assert.ok(markers.every((position, i) => position >= 0 && (i === 0 || position > markers[i - 1])))
      return { text: final }
    },
  })

  let phase = 'loopback-endpoint'
  try {
    const endpoint = protocol === 'bedrock' ? peer.bedrockUrl : peer.baseUrl
    const url = new URL(endpoint)
    assert.equal(url.protocol, 'http:')
    assert.equal(url.hostname, '127.0.0.1')
    const env = fixtureEnv(dir, protocol, endpoint, spec.model)
    async function call(...args) {
      const { stdout } = await run(
        node,
        [
          '--no-experimental-sqlite',
          cli,
          ...args,
          '--workspace',
          workspace,
          '--session',
          'meter-fixture',
          '--json',
        ],
        { cwd: workspace, env, timeout: 45_000, windowsHide: true, maxBuffer: 1e6 },
      )
      return JSON.parse(stdout)
    }

    phase = 'seed-ask'
    const seed = await call('ask', '--input-id', 'seed', prior)
    check('seed-completed', seed.input?.status === 'completed')
    check('seed-dispatch-count', sent.length === 2)

    phase = 'followup-ask'
    const follow = await call('ask', '--input-id', 'followup', followup)
    check('followup-completed', follow.input?.status === 'completed')
    const before = peer.calls.length
    check('original-dispatch-count', before === 3)

    const readings = {}
    for (const inputId of ['seed', 'followup']) {
      try {
        readings[inputId] = (await call('context', 'show', '--input-id', inputId)).reading
        assert.ok(readings[inputId]?.inputMeter, 'missing-input-meter')
      } catch (error) {
        report.failures.push(failure(inputId + '-context-show', error))
        delete readings[inputId]
      }
    }
    const after = peer.calls.length
    check('context-show-dispatch-count', after === before)
    report.requests = { beforeContextShow: before, afterContextShow: after }
    check('peer-errors', peerErrors === 0)

    const expected = {
      seed: {
        input: spec.cacheWrite ? null : 600,
        cacheRead: null,
        cacheMiss: spec.cacheWrite ? 100 : null,
        cacheWrite: spec.cacheWrite ? 30 : null,
        output: null,
        total: null,
      },
      followup: {
        input: 1000,
        cacheRead: 800,
        cacheMiss: 200,
        cacheWrite: spec.cacheWrite ? 40 : null,
        output: 100,
        total: 1100,
      },
    }
    for (const [inputId, wireIndex, history, current] of [
      ['seed', 1, 0, 3],
      ['followup', 2, 4, 1],
    ]) {
      if (!readings[inputId]) continue
      phase = inputId + '-meter'
      report[inputId] = verifyReading(
        readings[inputId],
        inputId,
        expected[inputId],
        sent[wireIndex],
        protocol,
        history,
        current,
        (label, pass) => check(inputId + '-' + label, pass),
      )
    }
  } catch (error) {
    report.failures.push(failure(phase, error))
  } finally {
    report.peerErrors = peerErrors
    report.capturedRequests = peer.calls.length
    report.capturedBodyBytes = sent.map(({ bytes }) => bytes)
    await peer.close()
  }
  if (!report.failures.length && !problems.length) report.status = 'passed'
  return report
}

const report = { version: 1, mode, routes: {} }
for (const [protocol, spec] of Object.entries(routes))
  report.routes[protocol] = await verifyRoute(protocol, spec)
report.passed = Object.values(report.routes).every((route) => route.status === 'passed')
await fs.writeFile(path.join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report))
if (!report.passed) process.exitCode = 1
