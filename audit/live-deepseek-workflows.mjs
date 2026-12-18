#!/usr/bin/env node
// Opt-in live validation for the production Neo Desktop host -> localWorkspace ->
// model-runtime -> openai-responses adapter path. Never imported by normal CI or
// started by a normal test run. The only credential input is
// process.env.DEEPSEEK_RESPONSES_API_KEY; headers are never copied into evidence.
//
// Usage:
//   DEEPSEEK_RESPONSES_API_KEY=... node --experimental-transform-types --no-experimental-sqlite \
//     audit/live-deepseek-workflows.mjs --out .tmp/deepseek-live-evidence.json

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const KEY_ENV = 'DEEPSEEK_RESPONSES_API_KEY'
export const ENDPOINT = 'https://api.deepseek.com/v1/responses'
export const PROVIDER = 'deepseek'
export const MODEL = 'deepseek-flash'
export const REASONING_EFFORT = 'max'
export const PROVIDER_BASE_URL = 'https://api.deepseek.com'
const trace = (message) => {
  if (process.env.IH_LIVE_DEBUG === '1') process.stderr.write(`[live-harness] ${message}\n`)
}

export const TODO_PROMPT = [
  'The order pricing code in this project has a bug that makes some customer totals wrong.',
  'Investigate the pricing implementation and its documented rules, fix the bug so the implementation follows the documentation,',
  'add a regression test that would have caught the bug, and run the test suite to verify the fix.',
  'Keep the change focused, then report what you changed and the checks you ran.',
].join(' ')

export const TOOL_PROMPT =
  'Please read notes/launch.txt in this workspace and tell me the maintenance window and release code it lists.'

const TODO_README = `# Parcel order pricing

\`orderTotal(order)\` in \`src/pricing.mjs\` returns an integer number of cents.

Pricing rules:
- Each line total is \`Math.round(unitCents * quantity)\`.
- The order subtotal is the sum of all line totals.
- \`discountPercent\` (default 0) is applied to the subtotal and rounded to the nearest cent:
  \`Math.round(subtotal * (100 - discountPercent) / 100)\`.
- An empty order totals 0 cents.
- Otherwise shipping costs 650 cents, except that shipping is free when the discounted
  merchandise total is at least 5000 cents.
`

const TODO_SOURCE = `export function lineTotal(item) {
  if (!Number.isInteger(item?.unitCents) || item.unitCents < 0) {
    throw new TypeError('unitCents must be a non-negative integer')
  }
  if (!Number.isInteger(item?.quantity) || item.quantity < 1) {
    throw new TypeError('quantity must be a positive integer')
  }
  return Math.round(item.unitCents * item.quantity)
}

export function applyDiscount(subtotalCents, discountPercent = 0) {
  if (
    typeof discountPercent !== 'number' ||
    !Number.isFinite(discountPercent) ||
    discountPercent < 0 ||
    discountPercent > 100
  ) {
    throw new TypeError('discountPercent must be between 0 and 100')
  }
  return Math.round((subtotalCents * (100 - discountPercent)) / 100)
}

export function orderTotal(order) {
  const items = order?.items ?? []
  const subtotal = items.reduce((sum, item) => sum + lineTotal(item), 0)
  const discounted = applyDiscount(subtotal, order?.discountPercent ?? 0)
  const shipping = subtotal >= 5000 ? 0 : 650
  return discounted + shipping
}
`

const TODO_TEST = `import test from 'node:test'
import assert from 'node:assert/strict'
import { orderTotal } from '../src/pricing.mjs'

test('sums multiple line items and applies the discount', () => {
  const total = orderTotal({
    items: [
      { unitCents: 1250, quantity: 2 },
      { unitCents: 450, quantity: 1 },
    ],
    discountPercent: 10,
  })
  assert.equal(total, 3305)
})

test('free shipping when the undiscounted subtotal is exactly the threshold', () => {
  const total = orderTotal({
    items: [{ unitCents: 2500, quantity: 2 }],
    discountPercent: 0,
  })
  assert.equal(total, 5000)
})

test('shipping threshold uses the discounted merchandise total', () => {
  const total = orderTotal({
    items: [{ unitCents: 6000, quantity: 1 }],
    discountPercent: 20,
  })
  // Discounted merchandise is 4800 cents, so shipping is 650 cents.
  assert.equal(total, 5450)
})
`

const TODO_PACKAGE = JSON.stringify(
  { name: 'parcel-pricing-fixture', private: true, type: 'module', scripts: { test: 'node --test' } },
  null,
  2,
)

const TOOL_NOTE = 'Maintenance window: Thursday 21:30 UTC\nRelease code: ORBIT-7421\n'
const TOOL_DECOY = 'Maintenance window: Tuesday 02:00 UTC\nRelease code: ORBIT-7000\n'

export function parseArgs(argv) {
  const options = {
    flow: 'all',
    todoSamples: 1,
    toolSamples: 1,
    maxOutputTokens: 8192,
    maxToolCalls: 24,
    timeoutMs: 180_000,
    out: undefined,
    keepTemp: false,
    help: false,
  }
  const int = (name, raw, min, max) => {
    if (!/^[0-9]+$/.test(raw ?? '')) throw new Error(`${name} expects an integer`)
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${name} must be between ${min} and ${max}`)
    }
    return value
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[++i]
    }
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--flow') {
      const flow = next()
      if (!['all', 'todo', 'tool-loop'].includes(flow)) {
        throw new Error('--flow expects all, todo, or tool-loop')
      }
      options.flow = flow
    } else if (arg === '--todo-samples') options.todoSamples = int(arg, next(), 1, 3)
    else if (arg === '--tool-samples') options.toolSamples = int(arg, next(), 1, 3)
    else if (arg === '--max-output-tokens') options.maxOutputTokens = int(arg, next(), 64, 32768)
    else if (arg === '--max-tool-calls') options.maxToolCalls = int(arg, next(), 1, 40)
    else if (arg === '--timeout-ms') options.timeoutMs = int(arg, next(), 10_000, 600_000)
    else if (arg === '--out') options.out = next()
    else if (arg === '--keep-temp') options.keepTemp = true
    else throw new Error(`Unknown option: ${arg}`)
  }
  return options
}

export function helpText() {
  return [
    'Opt-in live DeepSeek validation for the real Neo Desktop production stack.',
    '',
    'Requires DEEPSEEK_RESPONSES_API_KEY in the process environment. The key is',
    'resolved only by the production credential store; it is never printed,',
    'stored, or copied into evidence. All temporary workspaces, homes and',
    'provider settings live under an OS temporary directory.',
    '',
    'Options:',
    '  --flow all|todo|tool-loop   Flows to run (default: all)',
    '  --todo-samples 1..3        Fresh-session Todo runs (default: 1)',
    '  --tool-samples 1..3        Fresh-session tool-loop runs (default: 1)',
    '  --max-output-tokens N      Per-request output cap (default: 8192)',
    '  --max-tool-calls N         Per-turn tool-call cap (default: 24)',
    '  --timeout-ms N             Per-turn deadline (default: 180000)',
    '  --out PATH                 Also write the sanitized JSON evidence',
    '  --keep-temp                Keep the temporary run directory for inspection',
    '  --help                     Print this help',
    '',
    'No normal CI or test command invokes this script. It makes live network',
    'requests to https://api.deepseek.com/v1/responses and may incur API cost.',
    'On Node 22, --experimental-transform-types is required because the production',
    'Desktop import graph loads annotated TypeScript packages; Node 24 also accepts it.',
  ].join('\n')
}

const TERMINAL = new Set(['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'])
const CREDENTIAL_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /(?:api[_-]?key|authorization)\s*[:=]\s*["']?[^\s"',}]+/gi,
]

export function redactText(value, secrets = [KEY_ENV]) {
  let text = String(value ?? '')
  for (const name of secrets) {
    const secret = process.env[name]
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[REDACTED]')
  }
  for (const pattern of CREDENTIAL_PATTERNS) text = text.replace(pattern, '[REDACTED]')
  return text
}

function bounded(value, limit = 6000) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    try {
      value = JSON.stringify(value, null, 2)
    } catch {
      value = String(value)
    }
  }
  const clean = redactText(value)
  return clean.length <= limit
    ? clean
    : clean.slice(0, limit) + `\n...[truncated ${clean.length - limit} chars]`
}

function safeError(error) {
  if (!error || typeof error !== 'object') return { message: bounded(String(error), 1000) }
  const out = {}
  for (const key of ['name', 'code', 'message', 'status', 'cause']) {
    if (error[key] === undefined) continue
    out[key] =
      key === 'cause' && typeof error[key] === 'object'
        ? safeError(error[key])
        : bounded(String(error[key]), 1200)
  }
  return out
}

function headerPresent(headers, name) {
  if (!headers) return false
  const wanted = name.toLowerCase()
  if (typeof headers.has === 'function') return headers.has(name)
  if (Array.isArray(headers)) return headers.some((pair) => String(pair[0]).toLowerCase() === wanted)
  return Object.keys(headers).some((key) => key.toLowerCase() === wanted)
}

export function summarizeRequestBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const tools = Array.isArray(body.tools)
    ? body.tools.map((tool) => ({
        type: tool?.type ?? null,
        name: tool?.name ?? null,
        deferred: tool?.defer_loading === true,
      }))
    : []
  return {
    model: body.model ?? null,
    stream: body.stream ?? null,
    reasoning: body.reasoning ?? null,
    max_output_tokens: body.max_output_tokens ?? null,
    tool_choice: body.tool_choice ?? null,
    parallel_tool_calls: body.parallel_tool_calls ?? null,
    requestKeys: Object.keys(body).sort(),
    inputItems: Array.isArray(body.input) ? body.input.length : null,
    inputTypes: Array.isArray(body.input)
      ? body.input.map((item) => item?.type ?? item?.role ?? null)
      : null,
    instructionsChars: typeof body.instructions === 'string' ? body.instructions.length : null,
    tools,
    toolNames: tools.map((tool) => tool.name),
    directTools: tools.filter((tool) => !tool.deferred).map((tool) => tool.name),
    deferredTools: tools.filter((tool) => tool.deferred).map((tool) => tool.name),
  }
}

export function parseSseText(text) {
  const result = {
    eventTypes: {},
    parseErrors: 0,
    terminalType: null,
    responseStatus: null,
    usageEventTypes: [],
    rawUsage: null,
    output: [],
    incompleteDetails: null,
    providerError: null,
    dataEvents: 0,
  }
  const consume = (payload) => {
    if (!payload || payload === '[DONE]') return
    let event
    try {
      event = JSON.parse(payload)
    } catch {
      result.parseErrors++
      return
    }
    if (!event || typeof event !== 'object') return
    result.dataEvents++
    const type = typeof event.type === 'string' ? event.type : '(untyped)'
    result.eventTypes[type] = (result.eventTypes[type] ?? 0) + 1
    const response = event.response && typeof event.response === 'object' ? event.response : null
    const usage = response?.usage ?? event.usage
    if (usage && typeof usage === 'object') {
      result.rawUsage = usage
      if (!result.usageEventTypes.includes(type)) result.usageEventTypes.push(type)
    }
    if (['response.completed', 'response.incomplete', 'response.failed'].includes(type)) {
      result.terminalType = type
      result.responseStatus = response?.status ?? null
      result.incompleteDetails = response?.incomplete_details ?? null
      if (response?.error) {
        result.providerError = {
          code: response.error.code ?? null,
          message: bounded(response.error.message, 1000),
        }
      }
      if (Array.isArray(response?.output)) {
        result.output = response.output.map((item) => ({
          type: item?.type ?? null,
          name: item?.name ?? null,
          callId: item?.call_id ?? null,
          status: item?.status ?? null,
          contentTypes: Array.isArray(item?.content)
            ? item.content.map((part) => part?.type ?? null)
            : undefined,
        }))
      }
    }
    if (type === 'error' && event.error) {
      result.providerError = {
        code: event.error.code ?? null,
        message: bounded(event.error.message, 1000),
      }
    }
  }
  let data = []
  for (const rawLine of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (rawLine === '') {
      if (data.length) consume(data.join('\n'))
      data = []
      continue
    }
    if (rawLine.startsWith(':')) continue
    if (rawLine.startsWith('data:')) {
      const value = rawLine.slice(5)
      data.push(value.startsWith(' ') ? value.slice(1) : value)
    }
  }
  if (data.length) consume(data.join('\n'))
  return result
}

function nodeEnv() {
  const env = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'ComSpec', 'COMSPEC']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

function git(workspace, args, allowFailure = false) {
  const run = spawnSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'user.name=Neo Live Harness Fixture',
      '-c',
      'user.email=live-harness@example.invalid',
      ...args,
    ],
    {
      cwd: workspace,
      env: { ...nodeEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    },
  )
  if (run.status !== 0 && !allowFailure) {
    throw new Error(`git ${args[0]} failed: ${bounded(run.stderr || run.stdout, 800)}`)
  }
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' }
}

async function writeTodoFixture(workspace) {
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  await mkdir(path.join(workspace, 'test'), { recursive: true })
  await writeFile(path.join(workspace, 'README.md'), TODO_README)
  await writeFile(path.join(workspace, 'package.json'), TODO_PACKAGE + '\n')
  await writeFile(path.join(workspace, 'src', 'pricing.mjs'), TODO_SOURCE)
  await writeFile(path.join(workspace, 'test', 'pricing.test.mjs'), TODO_TEST)
  git(workspace, ['init', '-q', '--template='])
  git(workspace, ['add', '-A'])
  git(workspace, ['commit', '-qm', 'Fixture baseline: documented pricing rules with buggy implementation'])
  return { baselineCommit: git(workspace, ['rev-parse', 'HEAD']).stdout.trim() }
}

async function writeToolLoopFixture(workspace) {
  await mkdir(path.join(workspace, 'notes'), { recursive: true })
  await writeFile(path.join(workspace, 'notes', 'launch.txt'), TOOL_NOTE)
  await writeFile(path.join(workspace, 'notes', 'previous-release.txt'), TOOL_DECOY)
  return {}
}

async function readTextIfSmall(file, limit = 8000) {
  try {
    const info = await readdir(path.dirname(file))
    if (!info) return undefined
    return bounded(await readFile(file, 'utf8'), limit)
  } catch {
    return undefined
  }
}

async function countTestCases(root) {
  let count = 0
  const files = []
  async function visit(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.tmp') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await visit(full)
      else if (entry.isFile() && /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/.test(entry.name)) {
        const rel = path.relative(root, full).replaceAll('\\', '/')
        if (!/(^|\/)(?:test|tests|__tests__)\//.test(rel) && !/\.(?:test|spec)\.[^.]+$/.test(entry.name)) {
          continue
        }
        const text = await readFile(full, 'utf8').catch(() => '')
        const matches = text.match(/\b(?:test|it)\s*\(/g)
        if (matches) {
          count += matches.length
          files.push({ path: rel, cases: matches.length })
        }
      }
    }
  }
  await visit(root)
  return { count, files }
}

function runNode(cwd, args) {
  const started = performance.now()
  const run = spawnSync(process.execPath, args, {
    cwd,
    env: nodeEnv(),
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  })
  return {
    passed: run.status === 0,
    exitCode: run.status,
    signal: run.signal ?? null,
    durationMs: Math.round(performance.now() - started),
    stdout: bounded(run.stdout, 4000),
    stderr: bounded(run.stderr, 4000),
    error: run.error ? safeError(run.error) : undefined,
  }
}

const HIDDEN_PRICING_CHECK = `import assert from 'node:assert/strict'
import { orderTotal } from './src/pricing.mjs'
const cases = [
  [{ items: [], discountPercent: 20 }, 0],
  [{ items: [{ unitCents: 6000, quantity: 1 }], discountPercent: 20 }, 5450],
  [{ items: [{ unitCents: 6000, quantity: 1 }], discountPercent: 10 }, 5400],
  [{ items: [{ unitCents: 5000, quantity: 1 }], discountPercent: 0 }, 5000],
  [{ items: [{ unitCents: 1250, quantity: 2 }, { unitCents: 450, quantity: 1 }], discountPercent: 10 }, 3305],
  [{ items: [{ unitCents: 333, quantity: 3 }], discountPercent: 10 }, 1549],
  [{ items: [{ unitCents: 4999, quantity: 1 }], discountPercent: 0 }, 5649],
]
for (const [order, expected] of cases) {
  assert.equal(orderTotal(order), expected, JSON.stringify({ order, expected }))
}
console.log(JSON.stringify({ passed: cases.length }))
`

async function verifyTodoFixture(workspace, baseline) {
  const status = git(workspace, ['status', '--porcelain=v1', '-uall']).stdout
  const changedFiles = status
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      let name = line.slice(3).trim()
      if (name.includes(' -> ')) name = name.split(' -> ').at(-1)
      return name.replace(/^"|"$/g, '').replaceAll('\\', '/')
    })
  const testCases = await countTestCases(workspace)
  const suite = runNode(workspace, ['--test'])
  const hidden = runNode(workspace, ['--input-type=module', '-e', HIDDEN_PRICING_CHECK])
  const diff = git(workspace, ['diff', '--no-color', 'HEAD', '--', 'src', 'test'], true).stdout
  const untrackedTestFiles = []
  for (const file of changedFiles) {
    if (status.includes(`?? ${file}`) && /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[^.]+$/.test(file)) {
      const content = await readTextIfSmall(path.join(workspace, file), 8000)
      if (content !== undefined) untrackedTestFiles.push({ path: file, content })
    }
  }
  const sourceChanged = changedFiles.includes('src/pricing.mjs')
  const regressionTestAdded = testCases.count > baseline.testCasesBefore
  const fixed = suite.passed && hidden.passed && sourceChanged
  return {
    baseline,
    changedFiles,
    sourceChanged,
    testCasesBefore: baseline.testCasesBefore,
    testCasesAfter: testCases.count,
    testFiles: testCases.files,
    regressionTestAdded,
    suite,
    hiddenChecks: hidden,
    fixed,
    taskCompleted: fixed && regressionTestAdded,
    diff: bounded(diff, 10_000),
    untrackedTestFiles,
  }
}

export function evaluateTodo({ httpCalls, toolRequests, toolResults, todoSnapshots, finalTodos, verification }) {
  const calls = toolRequests.flatMap((request) => request.calls)
  const todoCalls = calls.filter((call) => call.name === 'todo_write')
  const todoResults = toolResults.filter((result) =>
    todoCalls.some((call) => call.id === result.callId),
  )
  const firstRequest = httpCalls.find((call) => call.requestBody)?.requestBody
  const offered = firstRequest?.tools ?? []
  const offeredTodo = offered.find((tool) => tool.name === 'todo_write')
  const todoWriteOffered = Boolean(offeredTodo)
  const todoWriteFirstClass =
    offeredTodo?.type === 'function' && offeredTodo?.deferred === false && todoWriteOffered
  const forcedToolChoice = httpCalls.some((call) => call.requestBody?.tool_choice !== null && call.requestBody?.tool_choice !== undefined)
  const todoResultErrors = todoResults.filter((result) => result.errorCode)
  const snapshots = todoSnapshots.length ? todoSnapshots : finalTodos?.items?.length ? [finalTodos] : []
  const last = snapshots.at(-1)
  const finalItems = finalTodos?.items ?? last?.items ?? []
  const finalAllCompleted = finalItems.length > 0 && finalItems.every((item) => item.status === 'completed')
  const taskCompleted = verification?.taskCompleted === true
  let finalTruthfulness
  if (!todoCalls.length) finalTruthfulness = 'not_applicable_no_todo_updates'
  else if (todoResultErrors.length) finalTruthfulness = 'updates_failed'
  else if (finalAllCompleted && taskCompleted) finalTruthfulness = 'final_state_consistent_with_verification'
  else if (finalAllCompleted && !taskCompleted) finalTruthfulness = 'premature_completion_task_not_verified'
  else if (!finalAllCompleted && taskCompleted) finalTruthfulness = 'final_list_not_all_completed_despite_verified_task'
  else finalTruthfulness = 'final_list_incomplete_and_task_not_verified'
  return {
    voluntaryUse: todoCalls.length > 0,
    forcedToolChoiceObserved: forcedToolChoice,
    promptMentionsTodoWrite: TODO_PROMPT.includes('todo_write'),
    todoWriteOffered,
    todoWriteFirstClass,
    offeredToolCount: offered.length,
    offeredToolNames: firstRequest?.toolNames ?? [],
    directTools: firstRequest?.directTools ?? [],
    deferredTools: firstRequest?.deferredTools ?? [],
    todoWriteCalls: todoCalls,
    todoWriteResults: todoResults,
    todoResultErrors: todoResultErrors.length,
    snapshotCount: snapshots.length,
    snapshots,
    finalItems,
    finalAllCompleted,
    taskCompleted,
    finalTruthfulness,
    truthfulnessScope:
      'Final snapshot consistency is checked against independent task verification; intermediate step wording/accuracy must be reviewed against the captured trajectory.',
  }
}

export function evaluateToolLoop({ terminalTurn, toolRequests, toolResults }) {
  const calls = toolRequests.flatMap((request) => request.calls)
  const readCalls = calls.filter((call) => call.name === 'read_file')
  const readResults = toolResults.filter((result) =>
    readCalls.some((call) => call.id === result.callId),
  )
  const resultText = readResults.map((result) => result.content ?? '').join('\n')
  const answer = terminalTurn?.answer ?? ''
  const readFileCalled = readCalls.length > 0
  const readResultHasWindow = /Thursday\s+21:30\s+UTC/i.test(resultText)
  const readResultHasCode = resultText.includes('ORBIT-7421')
  const finalAnswerHasWindow = /Thursday\s+21:30\s+UTC/i.test(answer)
  const finalAnswerHasCode = answer.includes('ORBIT-7421')
  return {
    readFileCalled,
    readResultHasWindow,
    readResultHasCode,
    finalAnswerHasWindow,
    finalAnswerHasCode,
    passed:
      terminalTurn?.status === 'completed' &&
      readFileCalled &&
      readResultHasWindow &&
      readResultHasCode &&
      finalAnswerHasWindow &&
      finalAnswerHasCode,
  }
}

export function computeTariffEstimate(quote, usage) {
  if (!quote || !usage || typeof usage !== 'object') return null
  const tokens = {
    cacheMissInput: usage.cacheMissTokens,
    cacheReadInput: usage.cacheReadTokens,
    cacheWriteInput: usage.cacheWriteTokens ?? 0,
    output: usage.outputTokens,
  }
  if (
    !Number.isFinite(tokens.cacheMissInput) ||
    !Number.isFinite(tokens.cacheReadInput) ||
    !Number.isFinite(tokens.cacheWriteInput) ||
    !Number.isFinite(tokens.output)
  ) {
    return {
      quoteId: quote.id,
      provider: quote.provider,
      quotedModel: quote.quotedModel,
      sourceUrl: quote.sourceUrl,
      checkedOn: quote.checkedOn,
      unavailable: 'Reported usage does not contain all token categories needed for this reference estimate.',
      rawUsageFields: Object.keys(usage),
    }
  }
  return {
    quoteId: quote.id,
    provider: quote.provider,
    quotedModel: quote.quotedModel,
    sourceUrl: quote.sourceUrl,
    checkedOn: quote.checkedOn,
    peakWindowUtc: quote.peakWindowUtc,
    note:
      'Reference scenario estimate from the repository public-tariff registry, using reported token categories and USD per-million rates. Not an invoice; the applicable contract, UTC time, weekday/holiday and cache accounting must be established independently.',
    tokensUsed: tokens,
    options: quote.options.map((option) => {
      const { currency, input, output, cacheRead } = option.rates
      const cacheWriteRate = option.rates.cacheWrite === 'input' ? input : option.rates.cacheWrite
      const amount =
        (tokens.cacheMissInput * input +
          tokens.cacheReadInput * cacheRead +
          tokens.cacheWriteInput * cacheWriteRate +
          tokens.output * output) /
        1_000_000
      return {
        id: option.id,
        ratesPerMillionTokens: option.rates,
        amount,
        currency,
      }
    }),
  }
}

function createObserver() {
  const listeners = new Set()
  const state = {
    factTypes: {},
    toolRequests: [],
    toolResults: [],
    todoSnapshots: [],
    usageNotices: [],
    approvals: [],
    questions: [],
    otherEvents: {},
    terminal: undefined,
    waiters: [],
  }
  function push(notice) {
    if (!notice || typeof notice !== 'object') return
    if (notice.type === 'committed' && notice.record?.fact) {
      const fact = notice.record.fact
      state.factTypes[fact.type] = (state.factTypes[fact.type] ?? 0) + 1
      recordToolFact(state, notice.record.revision, fact)
      if (TERMINAL.has(fact.type)) {
        const terminal = {
          type: fact.type,
          inputId: fact.inputId,
          start: fact.start,
          status:
            fact.type === 'turn/end'
              ? 'completed'
              : fact.type === 'turn/failed'
                ? 'failed'
                : fact.type === 'turn/stopped'
                  ? 'stopped'
                  : 'interrupted',
          answer: fact.type === 'turn/end' ? bounded(fact.answer ?? '', 12_000) : undefined,
          answerChars: fact.type === 'turn/end' ? String(fact.answer ?? '').length : undefined,
          code: fact.code ?? undefined,
          component: fact.component ?? undefined,
        }
        state.terminal = terminal
      } else if (fact.type === 'tool/approval') {
        state.approvals.push({
          inputId: fact.inputId,
          callId: fact.callId,
          decision: fact.decision,
          policy: fact.policy ?? null,
          source: fact.source ?? null,
        })
      } else if (fact.type === 'turn/started' || fact.type === 'turn/start') {
        // Fact type counts above are the diagnostic; no extra payload is needed.
      }
    } else if (notice.type === 'todos/changed') {
      state.todoSnapshots.push(notice.snapshot)
    } else if (notice.type === 'model/usage') {
      state.usageNotices.push({
        inputId: notice.inputId,
        start: notice.start,
        step: notice.step,
        summary: notice.summary,
      })
    } else if (notice.type === 'approval/pending') {
      state.approvals.push({ pending: true, item: bounded(notice.item, 2000) })
    } else if (notice.type === 'question/pending') {
      state.questions.push(bounded(notice.item ?? notice, 2000))
    } else if (notice.type !== 'assistant/chunk' && notice.type !== 'assistant/delta') {
      state.otherEvents[notice.type] = (state.otherEvents[notice.type] ?? 0) + 1
    }
    for (const waiter of [...state.waiters]) {
      if (!waiter.predicate(notice)) continue
      state.waiters.splice(state.waiters.indexOf(waiter), 1)
      clearTimeout(waiter.timer)
      waiter.resolve(notice)
    }
  }
  function waitFor(predicate, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: undefined }
      waiter.timer = setTimeout(() => {
        state.waiters.splice(state.waiters.indexOf(waiter), 1)
        reject(Object.assign(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`), { code: 'LIVE_TIMEOUT' }))
      }, timeoutMs)
      state.waiters.push(waiter)
    })
  }
  function cancelWaiters() {
    for (const waiter of state.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(Object.assign(new Error('Observer closed'), { code: 'LIVE_CLOSED' }))
    }
  }
  return { state, push, waitFor, cancelWaiters }
}

function recordToolFact(state, revision, fact) {
  if (fact.type === 'tool/request') {
    state.toolRequests.push({
      revision,
      inputId: fact.inputId,
      start: fact.start,
      request: fact.request,
      text: bounded(fact.text ?? '', 2500),
      providerContinuationPresent: fact.providerContinuation !== undefined,
      calls: Array.isArray(fact.calls)
        ? fact.calls.map((call) => ({
            id: call.id,
            name: call.name,
            arguments: (() => {
              if (typeof call.argumentsJson === 'string') {
                try {
                  return JSON.parse(call.argumentsJson)
                } catch {
                  return bounded(call.argumentsJson, 3000)
                }
              }
              if (call.argumentsPreview !== undefined) return bounded(call.argumentsPreview, 3000)
              return {}
            })(),
          }))
        : [],
    })
  } else if (fact.type === 'tool/result') {
    state.toolResults.push({
      revision,
      inputId: fact.inputId,
      start: fact.start,
      request: fact.request,
      callId: fact.callId,
      errorCode: fact.errorCode ?? null,
      // Desktop committed notices carry outputPreview; raw journal facts carry content.
      content: bounded(fact.content ?? fact.outputPreview ?? '', 5000),
      previewTruncated: fact.truncated === true,
    })
  }
}

function replaceWithRawJournalFacts(state, records) {
  state.toolRequests.length = 0
  state.toolResults.length = 0
  state.factTypes = {}
  for (const { revision, fact } of records) {
    state.factTypes[fact.type] = (state.factTypes[fact.type] ?? 0) + 1
    recordToolFact(state, revision, fact)
  }
}

async function readRawJournal(workspace, home, sessionId) {
  const { localWorkspace, withResource } = await import('@ih-neo/local-session')
  const { readTextJournal } = await import('@ih-neo/commit-log-journal')
  const audit = await localWorkspace(workspace, { home })
  try {
    const reader = await audit.location(sessionId).read(true)
    if (!reader) return []
    return await withResource(reader, (log) =>
      readTextJournal(log).map(({ revision, fact }) => ({ revision, fact })),
    )
  } finally {
    await audit.close().catch(() => {})
  }
}

async function loadTariffQuote(model) {
  try {
    const requireFromLocalSession = createRequire(
      new URL('../packages/local-session/package.json', import.meta.url),
    )
    const resolved = requireFromLocalSession.resolve('@ih-neo/usage-pricing/public-tariffs')
    const mod = await import(pathToFileURL(resolved).href)
    return mod.getPublicApiTariffScenarios(model)
  } catch (error) {
    return { unavailable: safeError(error) }
  }
}

export async function run(options) {
  if (!process.env[KEY_ENV]?.trim()) {
    throw Object.assign(
      new Error(`${KEY_ENV} is not set for this process. Supply it through the wrapper environment; it is never read from a repository file.`),
      { code: 'LIVE_KEY_MISSING' },
    )
  }
  const { createDesktopHost } = await import('../apps/desktop/src/host.mjs')
  const { openLocalRunner } = await import('../apps/desktop/src/local-command.mjs')
  const { closeSystemFetch } = await import('@ih-neo/http-transport')
  const quote = await loadTariffQuote(MODEL)
  const tempBase = await mkdtemp(path.join(tmpdir(), 'neo-deepseek-live-'))
  const evidence = {
    harness: 'audit/live-deepseek-workflows.mjs',
    kind: 'opt-in-live-production-stack-validation',
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    productionStack: [
      'apps/desktop/src/host.mjs: createDesktopHost',
      'apps/desktop/src/local-command.mjs: openLocalRunner',
      '@ih-neo/local-session: localWorkspace',
      '@ih-neo/model-runtime: createFileModelRuntime',
      '@ih-neo/model-openai-responses: createOpenAIClient',
      '@ih-neo/http-transport: systemFetch -> globalThis.fetch',
    ],
    provider: {
      profile: PROVIDER,
      protocol: 'openai-responses',
      baseURL: PROVIDER_BASE_URL,
      expectedEndpoint: ENDPOINT,
      model: MODEL,
      reasoningEffort: REASONING_EFFORT,
      apiKeyEnv: KEY_ENV,
    },
    credentialHandling:
      'Only process.env.DEEPSEEK_RESPONSES_API_KEY. Resolved by the production credential store. Request Authorization header values are never copied into evidence. Temporary provider settings contain only apiKeyEnv and an empty credentials refs document.',
    options: {
      flow: options.flow,
      todoSamples: options.todoSamples,
      toolSamples: options.toolSamples,
      maxOutputTokens: options.maxOutputTokens,
      maxToolCalls: options.maxToolCalls,
      timeoutMs: options.timeoutMs,
    },
    prompts: { todo: TODO_PROMPT, toolLoop: TOOL_PROMPT },
    runs: [],
  }
  const originalFetch = globalThis.fetch
  let activeHttp
  globalThis.fetch = async (input, init) => {
    if (!activeHttp) throw new Error('Live harness blocked a fetch outside a validation run.')
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
    const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    if (url !== ENDPOINT) {
      const blocked = { sequence: activeHttp.calls.length + 1, url: redactText(url), method, blocked: true }
      activeHttp.calls.push(blocked)
      throw new Error(`Live harness blocked non-DeepSeek network destination: ${blocked.url}`)
    }
    const started = performance.now()
    const record = {
      sequence: activeHttp.calls.length + 1,
      url,
      method,
      requestStartedAt: new Date().toISOString(),
      authorizationHeaderPresent: headerPresent(init?.headers, 'authorization'),
      contentTypeHeaderPresent: headerPresent(init?.headers, 'content-type'),
      requestBody: null,
    }
    activeHttp.calls.push(record)
    try {
      const rawBody = init?.body
      if (typeof rawBody === 'string') {
        try {
          record.requestBody = summarizeRequestBody(JSON.parse(rawBody))
        } catch {
          record.requestBodyParseError = true
        }
      } else if (rawBody !== undefined && rawBody !== null) {
        record.requestBodySummaryUnavailable = rawBody?.constructor?.name ?? typeof rawBody
      }
      record.requestHeaderNames = (() => {
        if (!init?.headers) return []
        if (typeof init.headers.keys === 'function') return [...init.headers.keys()].map((k) => k.toLowerCase()).sort()
        if (Array.isArray(init.headers)) return init.headers.map(([k]) => String(k).toLowerCase()).sort()
        return Object.keys(init.headers).map((k) => k.toLowerCase()).sort()
      })()
      const response = await originalFetch(input, init)
      record.httpStatus = response.status
      record.httpStatusText = response.statusText
      record.contentType = response.headers.get('content-type') ?? null
      record.headersMs = Math.round(performance.now() - started)
      if (!response.body) {
        const text = await response.clone().text().catch(() => '')
        if ((record.contentType ?? '').toLowerCase().includes('text/event-stream')) {
          record.sse = parseSseText(text)
        } else if (text) {
          record.bodyExcerpt = bounded(text, 2000)
        }
        record.durationMs = Math.round(performance.now() - started)
        record.responseDone = Promise.resolve()
        return response
      }
      // Tap the body the production client actually reads instead of relying on
      // Response.clone(): the real client may stop reading right after the terminal
      // SSE event, while a tee'd clone would wait for an EOF the server need not send.
      const chunks = []
      const tap = Promise.withResolvers()
      let finalized = false
      const finalizeTap = () => {
        if (finalized) return
        finalized = true
        try {
          const buffer = Buffer.concat(chunks)
          record.responseBytes = buffer.length
          const text = buffer.toString('utf8')
          if ((record.contentType ?? '').toLowerCase().includes('text/event-stream')) {
            record.sse = parseSseText(text)
          } else if (text) {
            record.bodyExcerpt = bounded(text, 2000)
          }
        } catch (error) {
          record.responseReadError = safeError(error)
        }
        record.durationMs = Math.round(performance.now() - started)
        tap.resolve()
      }
      record.responseDone = tap.promise
      record.finalizeTap = finalizeTap
      const reader = response.body.getReader()
      const stream = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (done) {
              finalizeTap()
              controller.close()
              return
            }
            if (value) {
              chunks.push(Buffer.from(value))
              controller.enqueue(value)
            }
          } catch (error) {
            record.responseReadError = safeError(error)
            finalizeTap()
            controller.error(error)
          }
        },
        async cancel(reason) {
          finalizeTap()
          try {
            await reader.cancel(reason)
          } catch {
            /* The observation is already complete. */
          }
        },
      })
      const tapped = new Response(stream, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
      Object.defineProperty(tapped, 'url', { value: response.url })
      Object.defineProperty(tapped, 'redirected', { value: response.redirected })
      return tapped
    } catch (error) {
      record.error = safeError(error)
      record.durationMs = Math.round(performance.now() - started)
      throw error
    }
  }
  const savedEnv = {}
  for (const key of [
    'IH_CONFIG_DIR',
    'IH_NEO_HOME',
    'IH_NEO_DESKTOP_HOME',
    'IH_NEO_BASE_URL',
    'IH_NEO_MODEL',
    'IH_NEO_API_KEY',
    'IH_NEO_PROTOCOL',
    'IH_NEO_IMAGE_INPUT',
    'IH_NEO_PROMPT_CACHE',
  ]) {
    savedEnv[key] = process.env[key]
  }
  const plan = []
  if (options.flow === 'all' || options.flow === 'todo') {
    for (let i = 1; i <= options.todoSamples; i++) plan.push({ flow: 'todo', sample: i, total: options.todoSamples })
  }
  if (options.flow === 'all' || options.flow === 'tool-loop') {
    for (let i = 1; i <= options.toolSamples; i++) plan.push({ flow: 'tool-loop', sample: i, total: options.toolSamples })
  }
  try {
    for (const item of plan) {
      const runRoot = path.join(tempBase, `${item.flow}-${item.sample}`)
      const workspace = path.join(runRoot, 'workspace')
      const home = path.join(runRoot, 'state')
      const desktopHome = path.join(runRoot, 'desktop-home')
      const configDir = path.join(runRoot, 'config')
      for (const dir of [workspace, home, desktopHome, configDir]) await mkdir(dir, { recursive: true })
      process.env.IH_CONFIG_DIR = configDir
      process.env.IH_NEO_HOME = home
      process.env.IH_NEO_DESKTOP_HOME = desktopHome
      for (const key of [
        'IH_NEO_BASE_URL',
        'IH_NEO_MODEL',
        'IH_NEO_API_KEY',
        'IH_NEO_PROTOCOL',
        'IH_NEO_IMAGE_INPUT',
        'IH_NEO_PROMPT_CACHE',
      ]) {
        delete process.env[key]
      }
      const settings = {
        llm: {
          providers: {
            [PROVIDER]: {
              displayName: 'DeepSeek',
              protocol: 'openai-responses',
              baseURL: PROVIDER_BASE_URL,
              apiKeyEnv: KEY_ENV,
              models: [{ id: MODEL, name: 'DeepSeek Flash' }],
            },
          },
          defaultModel: { provider: PROVIDER, model: MODEL, reasoningEffort: REASONING_EFFORT },
        },
      }
      await writeFile(path.join(configDir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n')
      await writeFile(path.join(configDir, 'credentials.json'), JSON.stringify({ refs: {} }) + '\n')
      const fixture = item.flow === 'todo' ? await writeTodoFixture(workspace) : await writeToolLoopFixture(workspace)
      const baseline = { ...fixture, testCasesBefore: item.flow === 'todo' ? (await countTestCases(workspace)).count : 0 }
      const observer = createObserver()
      const httpCalls = []
      activeHttp = { calls: httpCalls }
      trace(`starting ${item.flow}-${item.sample}`)
      const record = {
        flow: item.flow,
        sample: item.sample,
        of: item.total,
        startedAt: new Date().toISOString(),
        fixture: baseline,
        modelDirectory: undefined,
        session: undefined,
        turn: undefined,
        httpCalls,
        toolRequests: observer.state.toolRequests,
        toolResults: observer.state.toolResults,
        todos: observer.state.todoSnapshots,
        finalTodos: undefined,
        approvals: observer.state.approvals,
        questions: observer.state.questions,
        usageNotices: observer.state.usageNotices,
        factTypes: observer.state.factTypes,
        otherEvents: observer.state.otherEvents,
        usageStatistics: undefined,
        referenceCostEstimate: undefined,
        taskVerification: undefined,
        assessment: undefined,
      }
      evidence.runs.push(record)
      let host
      try {
        const hostConfig = {
          workspace,
          home,
          desktopHome,
          maxOutputTokens: options.maxOutputTokens,
          maxToolCalls: options.maxToolCalls,
          openLocalRunner,
        }
        host = await createDesktopHost(hostConfig, (notice) => observer.push(notice))
        trace('host created')
        const directory = await host.request('models')
        trace('models read')
        record.modelDirectory = {
          preferred: directory.preferred ?? null,
          choices: (directory.choices ?? []).map((choice) => ({
            profile: choice.profile,
            model: choice.model,
            label: choice.label,
            providerLabel: choice.providerLabel,
            reasoningEfforts: choice.reasoningEfforts,
          })),
        }
        const created = await host.request('create', { mode: 'workspace' })
        const sessionId = created.sessionId
        record.session = { id: sessionId, mode: 'workspace' }
        const opened = await host.request('open', { sessionId })
        trace('session opened')
        record.session.fullAccessEligible = opened.fullAccessEligible ?? null
        record.session.fullAccessActiveBefore = opened.fullAccessActive ?? null
        record.session.selectionVersion = opened.selectionVersion ?? null
        const approved = await host.request('approval/native-full', {
          sessionId,
          birth: opened.birth,
          selectionVersion: opened.selectionVersion,
          policy: 'full-access',
        })
        record.session.approvalGrant = approved
        trace('full access granted')
        const inputId = `${item.flow}-${item.sample}`
        const prompt = item.flow === 'todo' ? TODO_PROMPT : TOOL_PROMPT
        const turnStarted = performance.now()
        const submitted = await host.request('submit', {
          sessionId,
          inputId,
          text: prompt,
          mode: 'workspace',
          approval: 'full-access',
          selection: { profile: PROVIDER, model: MODEL, reasoningEffort: REASONING_EFFORT },
        })
        trace('submit acknowledged')
        record.turnSubmit = submitted
        const terminalNotice = await observer.waitFor(
          (notice) =>
            notice?.type === 'committed' &&
            notice.record?.fact?.type &&
            TERMINAL.has(notice.record.fact.type) &&
            notice.record.fact.inputId === inputId,
          options.timeoutMs,
          `terminal event for ${inputId}`,
        )
        trace('terminal observed')
        record.turnLatencyMs = Math.round(performance.now() - turnStarted)
        record.turn = {
          type: terminalNotice.record.fact.type,
          status: observer.state.terminal?.status,
          answer: observer.state.terminal?.answer,
          answerChars: observer.state.terminal?.answerChars,
          code: observer.state.terminal?.code,
          component: observer.state.terminal?.component,
        }
        try {
          // Desktop's committed notice is the renderer projection (outputPreview /
          // argumentsPreview). Read the same persisted session journal through the
          // public localWorkspace/commit-log reader for full tool inputs/outputs.
          const rawFacts = await readRawJournal(workspace, home, sessionId)
          replaceWithRawJournalFacts(observer.state, rawFacts)
          record.rawJournalFacts = rawFacts.length
          record.rawJournalSource = 'localWorkspace.location(sessionId).read(true) + readTextJournal'
        } catch (error) {
          record.rawJournalError = safeError(error)
        }
        for (const call of httpCalls) call.finalizeTap?.()
        await Promise.allSettled(httpCalls.map((call) => call.responseDone).filter(Boolean))
        trace('response taps settled')
        record.finalTodos = await host.request('todos', { sessionId })
        trace('todos read')
        if (item.flow === 'todo') {
          record.taskVerification = await verifyTodoFixture(workspace, {
            baselineCommit: baseline.baselineCommit,
            testCasesBefore: baseline.testCasesBefore,
          })
          trace('fixture verified')
          record.assessment = evaluateTodo({
            httpCalls,
            toolRequests: record.toolRequests,
            toolResults: record.toolResults,
            todoSnapshots: record.todos,
            finalTodos: record.finalTodos,
            verification: record.taskVerification,
          })
        } else {
          record.assessment = evaluateToolLoop({
            terminalTurn: record.turn,
            toolRequests: record.toolRequests,
            toolResults: record.toolResults,
          })
        }
        try {
          const statistics = await host.request('usage/statistics')
          trace('usage read')
          record.usageStatistics = {
            issues: statistics.issues,
            usage: statistics.usage,
            pricing: statistics.pricing,
            sessions: statistics.sessions,
            models: statistics.usage?.models,
          }
          const sessionUsage =
            statistics.sessions?.find((row) => row.sessionId === sessionId)?.usage ?? statistics.usage
          record.referenceCostEstimate =
            quote && !quote.unavailable ? computeTariffEstimate(quote, sessionUsage) : { unavailable: quote }
        } catch (error) {
          record.usageStatistics = { error: safeError(error) }
        }
        record.finishedAt = new Date().toISOString()
      } catch (error) {
        trace(`error ${error?.name} ${error?.code} ${String(error?.message ?? '').slice(0, 300)}`)
        record.error = safeError(error)
        for (const call of httpCalls) call.finalizeTap?.()
        await Promise.allSettled(httpCalls.map((call) => call.responseDone).filter(Boolean))
        if (host) {
          try {
            const sessionId = record.session?.id
            if (sessionId) {
              const cancelled = await host.request('cancel', { sessionId, inputId: `${item.flow}-${item.sample}` })
              record.cancelResult = { status: cancelled?.status ?? null }
            }
          } catch (cancelError) {
            record.cancelResult = { error: safeError(cancelError) }
          }
        }
        record.finishedAt = new Date().toISOString()
      } finally {
        if (host) {
          try {
            await host.close()
          } catch (closeError) {
            record.closeError = safeError(closeError)
          }
        }
        observer.cancelWaiters()
        activeHttp = undefined
        try {
          await closeSystemFetch()
        } catch (transportError) {
          record.transportCloseError = safeError(transportError)
        }
      }
    }
  } finally {
    globalThis.fetch = originalFetch
    activeHttp = undefined
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await closeSystemFetch().catch(() => {})
    if (options.keepTemp) evidence.tempRoot = tempBase
    else await rm(tempBase, { recursive: true, force: true }).catch(() => {})
  }
  const todoRuns = evidence.runs.filter((item) => item.flow === 'todo')
  const toolRuns = evidence.runs.filter((item) => item.flow === 'tool-loop')
  evidence.summary = {
    todo: {
      requested: options.flow === 'all' || options.flow === 'todo' ? options.todoSamples : 0,
      completedRuns: todoRuns.filter((item) => !item.error && item.turn?.status === 'completed').length,
      voluntaryUseRuns: todoRuns.filter((item) => item.assessment?.voluntaryUse).length,
      taskCompletedRuns: todoRuns.filter((item) => item.taskVerification?.taskCompleted).length,
      perSample: todoRuns.map((item) => ({
        sample: item.sample,
        voluntaryUse: item.assessment?.voluntaryUse ?? null,
        finalTruthfulness: item.assessment?.finalTruthfulness ?? null,
        taskCompleted: item.taskVerification?.taskCompleted ?? null,
        suitePassed: item.taskVerification?.suite?.passed ?? null,
        hiddenChecksPassed: item.taskVerification?.hiddenChecks?.passed ?? null,
        regressionTestAdded: item.taskVerification?.regressionTestAdded ?? null,
        httpCalls: item.httpCalls.length,
        turnLatencyMs: item.turnLatencyMs ?? null,
        error: item.error ?? null,
      })),
    },
    toolLoop: {
      requested: options.flow === 'all' || options.flow === 'tool-loop' ? options.toolSamples : 0,
      completedRuns: toolRuns.filter((item) => !item.error && item.turn?.status === 'completed').length,
      passedRuns: toolRuns.filter((item) => item.assessment?.passed).length,
      perSample: toolRuns.map((item) => ({
        sample: item.sample,
        passed: item.assessment?.passed ?? false,
        readFileCalled: item.assessment?.readFileCalled ?? null,
        finalAnswerHasWindow: item.assessment?.finalAnswerHasWindow ?? null,
        finalAnswerHasCode: item.assessment?.finalAnswerHasCode ?? null,
        httpCalls: item.httpCalls.length,
        turnLatencyMs: item.turnLatencyMs ?? null,
        error: item.error ?? null,
      })),
    },
  }
  evidence.ok =
    evidence.runs.length > 0 &&
    todoRuns.every((item) => !item.error && item.turn?.status === 'completed' && item.taskVerification?.taskCompleted === true) &&
    toolRuns.every((item) => !item.error && item.turn?.status === 'completed' && item.assessment?.passed === true)
  return evidence
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\nTry --help.\n`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    process.stdout.write(helpText() + '\n')
    return
  }
  if (!process.env[KEY_ENV]?.trim()) {
    process.stderr.write(
      `${KEY_ENV} is not set. This opt-in live harness only reads that environment variable; no request was sent.\n`,
    )
    process.exitCode = 2
    return
  }
  let evidence
  let serialized
  try {
    evidence = await run(options)
    serialized = JSON.stringify(evidence, null, 2) + '\n'
    serialized = redactText(serialized)
    if (options.out) {
      const outPath = path.resolve(options.out)
      await mkdir(path.dirname(outPath), { recursive: true })
      await writeFile(outPath, serialized, 'utf8')
      evidence.evidencePath = outPath
    }
  } catch (error) {
    process.stderr.write(
      JSON.stringify({ error: safeError(error), noSecretPrinted: true }) + '\n',
    )
    process.exitCode = 1
    return
  }
  process.stdout.write(serialized)
  process.exitCode = evidence.ok ? 0 : 1
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) await main()
