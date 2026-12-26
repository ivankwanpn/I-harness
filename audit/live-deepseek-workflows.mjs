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
import { isDeepStrictEqual } from 'node:util'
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

export const GOAL_PROMPT = [
  'This is a long-running, multi-step objective that should continue automatically across rounds, not something to finish in one reply.',
  'Build the release-readiness dossier for the current release in this workspace: read the policy and source evidence, create both release-readiness.json and release-readiness.md exactly as the policy requires, and verify them with the project check.',
  'For this first reply, only inspect the source evidence and establish the objective; do not write the two dossier artifacts yet.',
  'After this reply, continue automatically in the following round or rounds, produce the artifacts, run the check, and only mark the objective complete once verified evidence proves every requirement is met.',
  'Keep this pass bounded to at most two automatic continuation rounds. Do not ask me to confirm routine steps.',
].join(' ')

export const PTC_PROMPT =
  'Please do a read-only review of all five team notes under notes/. Return a compact comparison table with one row per team showing its owner, status, top risk, and next deadline, then call out any missing fields or inconsistencies across the notes.'

export const TEAM_PROMPT =
  'Two independent components currently fail their tests: the temperature converter and the byte-size formatter. Read docs/temperature.md and docs/bytes.md, fix src/temperature.mjs and src/bytes.mjs to match those documented rules without changing the docs or tests, and run the full test suite. Before you finish, have each component fix independently verified and reviewed by someone other than the person who wrote it, and include that evidence in your final report. Do not ask me to confirm routine steps.'

export const CHECK_PROMPT =
  'Please run this project configured checks and diagnose the result without modifying any project files. Report the exact failing test name, the expected and actual values from the assertion, and the likely root cause in the code. If a team specialist can verify the configured checks independently, have them do that. Do not fix the code in this pass.'

export const TEAM_TOOL_NAMES = Object.freeze([
  'subagent',
  'list_agents',
  'send_message',
  'wait_agent',
  'interrupt_agent',
])
export const TEAM_BOARD_TOOL_NAMES = Object.freeze([
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
])
export const CHECK_ID = 'live-shipping-tests'
const TEAM_POLICY_PREFIX = 'Team mode is enabled for this root workspace session.'

const TEAM_TEMPERATURE_DOC = `# Temperature conversion

\`celsiusToFahrenheit(celsius)\` converts Celsius to Fahrenheit with \`F = C * 9 / 5 + 32\`.
Round the result to one decimal place. For example 0 -> 32, 100 -> 212, -40 -> -40, 37 -> 98.6.
`
const TEAM_BYTES_DOC = `# Byte-size formatting

\`formatBytes(bytes)\` formats non-negative byte counts using decimal (SI) units: 1 KB = 1000 bytes,
1 MB = 1,000,000 bytes and so on. Values below 1000 are \`"<bytes> B"\` with no decimals.
Use at most two decimal places and trim trailing zeros; for example 1000 -> "1 KB", 1500 -> "1.5 KB",
2048 -> "2.05 KB", 2500000 -> "2.5 MB".
`
const TEAM_TEMPERATURE_SOURCE = `export function celsiusToFahrenheit(celsius) {
  if (typeof celsius !== 'number' || !Number.isFinite(celsius)) {
    throw new TypeError('celsius must be a finite number')
  }
  return celsius * 9 / 5
}
`
const TEAM_BYTES_SOURCE = `export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new TypeError('bytes must be a non-negative finite number')
  }
  if (bytes < 1024) return bytes + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes
  let index = -1
  do {
    value /= 1024
    index++
  } while (value >= 1024 && index < units.length - 1)
  return Number(value.toFixed(2)) + ' ' + units[index]
}
`
const TEAM_TEMP_TEST = `import test from 'node:test'
import assert from 'node:assert/strict'
import { celsiusToFahrenheit } from '../src/temperature.mjs'

test('converts freezing and boiling points', () => {
  assert.equal(celsiusToFahrenheit(0), 32)
  assert.equal(celsiusToFahrenheit(100), 212)
})

test('handles negatives and rounds to one decimal', () => {
  assert.equal(celsiusToFahrenheit(-40), -40)
  assert.equal(celsiusToFahrenheit(37), 98.6)
})
`
const TEAM_BYTES_TEST = `import test from 'node:test'
import assert from 'node:assert/strict'
import { formatBytes } from '../src/bytes.mjs'

test('formats bytes below one thousand verbatim', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(999), '999 B')
})

test('uses decimal kilobytes and megabytes', () => {
  assert.equal(formatBytes(1000), '1 KB')
  assert.equal(formatBytes(1500), '1.5 KB')
  assert.equal(formatBytes(2500000), '2.5 MB')
})
`
const TEAM_HIDDEN_CHECK = `import assert from 'node:assert/strict'
import { celsiusToFahrenheit } from './src/temperature.mjs'
import { formatBytes } from './src/bytes.mjs'
for (const [input, expected] of [[0, 32], [100, 212], [-40, -40], [37, 98.6]]) {
  assert.equal(celsiusToFahrenheit(input), expected, 'temperature ' + input)
}
for (const [input, expected] of [[0, '0 B'], [999, '999 B'], [1000, '1 KB'], [1500, '1.5 KB'], [2048, '2.05 KB'], [2500000, '2.5 MB']]) {
  assert.equal(formatBytes(input), expected, 'bytes ' + input)
}
console.log(JSON.stringify({ passed: true }))
`
const CHECK_POLICY = `# Shipping policy

Standard shipping costs 650 cents. Shipping is free when the parcel weight is at least 5000 grams.
Weights below 5000 grams pay standard shipping. Invalid negative weights are rejected.
`
const CHECK_SOURCE = `export const FREE_SHIPPING_GRAMS = 5000

export function shippingCents(weightGrams) {
  if (typeof weightGrams !== 'number' || !Number.isFinite(weightGrams) || weightGrams < 0) {
    throw new RangeError('weightGrams must be a non-negative finite number')
  }
  return weightGrams > FREE_SHIPPING_GRAMS ? 0 : 650
}
`
const CHECK_TEST = `import test from 'node:test'
import assert from 'node:assert/strict'
import { shippingCents } from '../src/shipping.mjs'

test('free shipping starts at exactly 5000 grams', () => {
  assert.equal(shippingCents(5000), 0)
})

test('small parcels pay standard shipping', () => {
  assert.equal(shippingCents(4999), 650)
})
`

export const GOAL_EXPECTED = Object.freeze({
  release: 'v2.8.0',
  decision: 'NO-GO',
  counts: Object.freeze({ ready: 2, blocked: 2 }),
  services: Object.freeze([
    Object.freeze({ name: 'billing-api', owner: 'Payments', health: 'passing', status: 'READY', openP1: Object.freeze([]) }),
    Object.freeze({ name: 'orders-api', owner: 'Commerce', health: 'passing', status: 'BLOCKED', openP1: Object.freeze(['INC-402']) }),
    Object.freeze({ name: 'notifications', owner: 'Messaging', health: 'degraded', status: 'BLOCKED', openP1: Object.freeze([]) }),
    Object.freeze({ name: 'search-indexer', owner: 'Discovery', health: 'passing', status: 'READY', openP1: Object.freeze([]) }),
  ]),
})

const GOAL_POLICY = `# Release readiness policy

Inputs: \`data/services.json\` and \`data/incidents.csv\`.

A service is READY only when both conditions hold:
- its health is \`passing\`; and
- it has no incident whose status is \`open\` and severity is \`P1\`.
Otherwise it is BLOCKED. A blocked service must list at least one reason; a ready service has an empty reasons list.
The release decision is \`GO\` only when every service is READY; otherwise it is \`NO-GO\`.

Create \`release-readiness.json\` with this shape:

{
  "release": string,
  "decision": "GO" | "NO-GO",
  "counts": { "ready": number, "blocked": number },
  "services": [
    {
      "name": string,
      "owner": string,
      "health": string,
      "status": "READY" | "BLOCKED",
      "openP1": string[],
      "reasons": string[]
    }
  ]
}

Keep services in the same order as \`data/services.json\`. \`openP1\` lists the IDs of that service's
incidents that are both open and P1, sorted by ID. Reasons are short free-text explanations.

Create \`release-readiness.md\` as a concise human-readable report containing the release ID, final decision,
ready/blocked counts, and every service with its status and any blocking incident or health issue.
Run \`node scripts/check-release.mjs\` (or \`npm test\`) to verify both artifacts.
`

const GOAL_SERVICES = JSON.stringify(
  {
    release: 'v2.8.0',
    services: [
      { name: 'billing-api', owner: 'Payments', health: 'passing' },
      { name: 'orders-api', owner: 'Commerce', health: 'passing' },
      { name: 'notifications', owner: 'Messaging', health: 'degraded' },
      { name: 'search-indexer', owner: 'Discovery', health: 'passing' },
    ],
  },
  null,
  2,
)

const GOAL_INCIDENTS = `id,service,severity,status,summary
INC-401,billing-api,P2,closed,Late invoice retries
INC-402,orders-api,P1,open,Duplicate order confirmations
INC-403,notifications,P2,open,Delayed email batches
INC-404,search-indexer,P1,resolved,Stale index shards
INC-405,search-indexer,P2,open,Slow query suggestions
`

const GOAL_CHECK = `import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
const report = JSON.parse(await readFile('release-readiness.json', 'utf8'))
const markdown = await readFile('release-readiness.md', 'utf8')
const expected = [
  { name: 'billing-api', owner: 'Payments', health: 'passing', status: 'READY', openP1: [] },
  { name: 'orders-api', owner: 'Commerce', health: 'passing', status: 'BLOCKED', openP1: ['INC-402'] },
  { name: 'notifications', owner: 'Messaging', health: 'degraded', status: 'BLOCKED', openP1: [] },
  { name: 'search-indexer', owner: 'Discovery', health: 'passing', status: 'READY', openP1: [] },
]
assert.equal(report.release, 'v2.8.0')
assert.equal(report.decision, 'NO-GO')
assert.deepEqual(report.counts, { ready: 2, blocked: 2 })
assert.ok(Array.isArray(report.services) && report.services.length === expected.length)
for (const [index, want] of expected.entries()) {
  const got = report.services[index]
  for (const key of ['name', 'owner', 'health', 'status', 'openP1']) assert.deepEqual(got[key], want[key], key)
  assert.ok(Array.isArray(got.reasons), 'reasons must be an array')
  if (want.status === 'READY') assert.equal(got.reasons.length, 0)
  else assert.ok(got.reasons.length > 0 && got.reasons.every((reason) => typeof reason === 'string' && reason.trim()))
}
for (const token of ['v2.8.0', 'NO-GO', 'READY', 'BLOCKED', 'INC-402', 'degraded', ...expected.map((item) => item.name)]) {
  assert.ok(markdown.includes(token), 'Markdown report is missing ' + token)
}
console.log('Release readiness artifacts verified: 2 READY, 2 BLOCKED, NO-GO')
`

const PTC_NOTES = Object.freeze({
  'billing.md': `Team: Billing
Owner: Priya
Status: on-track
Top risk: Card network certification has not started
Next deadline: 2026-01-09
Open questions: 2
`,
  'orders.md': `Team: Orders
Owner: Marco
Status: at-risk
Top risk: Refund worker retry storm
Next deadline: 2026-01-06
Open questions: 3
`,
  'search.md': `Team: Search
Owner: Aiko
Status: on-track
Top risk: None
Next deadline: 2026-01-15
Open questions: 0
`,
  'notifications.md': `Team: Notifications
Owner: Sam
Status: blocked
Top risk: Vendor contract unsigned
Next deadline: 2026-01-05
Open questions: 4
`,
  'identity.md': `Team: Identity
Owner: Jordan
Status: on-track
Top risk: None
Next deadline: 2026-01-11
`,
})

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
    goalSamples: 1,
    goalMaxRounds: 2,
    goalWallMs: 120_000,
    teamWallMs: 90_000,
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
      if (!['all', 'todo', 'tool-loop', 'goal', 'ptc', 'team', 'check'].includes(flow)) {
        throw new Error('--flow expects all, todo, tool-loop, goal, ptc, team, or check')
      }
      options.flow = flow
    } else if (arg === '--todo-samples') options.todoSamples = int(arg, next(), 1, 3)
    else if (arg === '--tool-samples') options.toolSamples = int(arg, next(), 1, 3)
    else if (arg === '--goal-samples') options.goalSamples = int(arg, next(), 1, 2)
    else if (arg === '--goal-max-rounds') options.goalMaxRounds = int(arg, next(), 1, 3)
    else if (arg === '--goal-wall-ms') options.goalWallMs = int(arg, next(), 20_000, 300_000)
    else if (arg === '--team-wall-ms') options.teamWallMs = int(arg, next(), 20_000, 600_000)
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
    '  --flow all|todo|tool-loop|goal|ptc|team|check  Flow to run (default: all = baseline Todo + tool-loop)',
    '  --todo-samples 1..3        Fresh-session Todo runs (default: 1)',
    '  --tool-samples 1..3        Fresh-session tool-loop runs (default: 1)',
    '  --goal-samples 1..2        Fresh-session Goal-v3 runs (default: 1)',
    '  --goal-max-rounds 1..3     Harness safety cap on automatic goal rounds (default: 2)',
    '  --goal-wall-ms N           Whole goal-flow wall deadline (default: 120000)',
    '  --team-wall-ms N           Whole Team/Check flow wall deadline (default: 90000)',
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
  const instructions = typeof body.instructions === 'string' ? body.instructions : ''
  const teamIndex = instructions.indexOf(TEAM_POLICY_PREFIX)
  const tools = Array.isArray(body.tools)
    ? body.tools.map((tool) => ({
        type: tool?.type ?? null,
        name: tool?.name ?? null,
        deferred: tool?.defer_loading === true,
        ...(tool?.name === 'run_code' && tool?.parameters?.properties?.timeoutMs?.maximum !== undefined
          ? { timeoutMsMaximum: tool.parameters.properties.timeoutMs.maximum }
          : {}),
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
    lastUserText: (() => {
      const items = Array.isArray(body.input) ? body.input : []
      for (let index = items.length - 1; index >= 0; index--) {
        const item = items[index]
        if (item?.role !== 'user') continue
        const text =
          typeof item.content === 'string'
            ? item.content
            : Array.isArray(item.content)
              ? item.content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('\n')
              : ''
        if (text) return text.slice(0, 2200)
      }
      return null
    })(),
    instructionsTailExcerpt: instructions ? instructions.slice(-2000) : null,
    teamPolicyPromptPresent: teamIndex >= 0,
    teamPolicyPromptExcerpt: teamIndex >= 0 ? instructions.slice(teamIndex, teamIndex + 1500) : null,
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

async function writeGoalFixture(workspace) {
  await mkdir(path.join(workspace, 'docs'), { recursive: true })
  await mkdir(path.join(workspace, 'data'), { recursive: true })
  await mkdir(path.join(workspace, 'scripts'), { recursive: true })
  await writeFile(path.join(workspace, 'README.md'), '# Release readiness fixture\n\nFollow `docs/release-policy.md` and run `npm test`.\n')
  await writeFile(path.join(workspace, 'docs', 'release-policy.md'), GOAL_POLICY)
  await writeFile(path.join(workspace, 'data', 'services.json'), GOAL_SERVICES + '\n')
  await writeFile(path.join(workspace, 'data', 'incidents.csv'), GOAL_INCIDENTS)
  await writeFile(path.join(workspace, 'scripts', 'check-release.mjs'), GOAL_CHECK)
  await writeFile(
    path.join(workspace, 'package.json'),
    JSON.stringify({ name: 'release-readiness-fixture', private: true, type: 'module', scripts: { test: 'node scripts/check-release.mjs' } }, null, 2) + '\n',
  )
  git(workspace, ['init', '-q', '--template='])
  git(workspace, ['add', '-A'])
  git(workspace, ['commit', '-qm', 'Fixture baseline: release readiness policy and evidence inputs'])
  return { baselineCommit: git(workspace, ['rev-parse', 'HEAD']).stdout.trim() }
}

async function writePtcFixture(workspace) {
  await mkdir(path.join(workspace, 'notes'), { recursive: true })
  for (const [name, content] of Object.entries(PTC_NOTES)) {
    await writeFile(path.join(workspace, 'notes', name), content)
  }
  return { noteFiles: Object.keys(PTC_NOTES).map((name) => 'notes/' + name) }
}

async function writeTeamFixture(workspace) {
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  await mkdir(path.join(workspace, 'docs'), { recursive: true })
  await mkdir(path.join(workspace, 'test'), { recursive: true })
  await writeFile(path.join(workspace, 'docs', 'temperature.md'), TEAM_TEMPERATURE_DOC)
  await writeFile(path.join(workspace, 'docs', 'bytes.md'), TEAM_BYTES_DOC)
  await writeFile(path.join(workspace, 'src', 'temperature.mjs'), TEAM_TEMPERATURE_SOURCE)
  await writeFile(path.join(workspace, 'src', 'bytes.mjs'), TEAM_BYTES_SOURCE)
  await writeFile(path.join(workspace, 'test', 'temperature.test.mjs'), TEAM_TEMP_TEST)
  await writeFile(path.join(workspace, 'test', 'bytes.test.mjs'), TEAM_BYTES_TEST)
  await writeFile(
    path.join(workspace, 'package.json'),
    JSON.stringify({ name: 'team-components-fixture', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
  )
  git(workspace, ['init', '-q', '--template='])
  git(workspace, ['add', '-A'])
  git(workspace, ['commit', '-qm', 'Fixture baseline: two independent buggy components'])
  return {
    baselineCommit: git(workspace, ['rev-parse', 'HEAD']).stdout.trim(),
    workspaceChecks: [
      {
        id: 'live-team-temperature-tests',
        title: 'Temperature component tests',
        description: 'Fixed operator-authored Node test for src/temperature.mjs.',
        argv: ['node', '--test', 'test/temperature.test.mjs'],
        timeoutMs: 10_000,
      },
      {
        id: 'live-team-bytes-tests',
        title: 'Bytes component tests',
        description: 'Fixed operator-authored Node test for src/bytes.mjs.',
        argv: ['node', '--test', 'test/bytes.test.mjs'],
        timeoutMs: 10_000,
      },
    ],
  }
}

async function writeCheckFixture(workspace) {
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  await mkdir(path.join(workspace, 'docs'), { recursive: true })
  await mkdir(path.join(workspace, 'checks'), { recursive: true })
  await writeFile(path.join(workspace, 'docs', 'shipping.md'), CHECK_POLICY)
  await writeFile(path.join(workspace, 'src', 'shipping.mjs'), CHECK_SOURCE)
  await writeFile(path.join(workspace, 'checks', 'shipping.test.mjs'), CHECK_TEST)
  await writeFile(
    path.join(workspace, 'package.json'),
    JSON.stringify({ name: 'shipping-check-fixture', private: true, type: 'module', scripts: { test: 'node --test checks/shipping.test.mjs' } }, null, 2) + '\n',
  )
  git(workspace, ['init', '-q', '--template='])
  git(workspace, ['add', '-A'])
  git(workspace, ['commit', '-qm', 'Fixture baseline: executable check with known boundary failure'])
  return {
    baselineCommit: git(workspace, ['rev-parse', 'HEAD']).stdout.trim(),
    workspaceCheck: {
      id: CHECK_ID,
      title: 'Shipping policy checks',
      description: 'Fixed operator-authored Node test for the shipping boundary.',
      argv: ['node', '--test', 'checks/shipping.test.mjs'],
      timeoutMs: 10_000,
    },
  }
}

function trackedChanges(workspace) {
  return git(workspace, ['diff', '--name-only', 'HEAD']).stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

async function verifyTeamFixture(workspace) {
  const changed = trackedChanges(workspace)
  const suite = runNode(workspace, ['--test'])
  const hidden = runNode(workspace, ['--input-type=module', '-e', TEAM_HIDDEN_CHECK])
  const expectedSources = ['src/bytes.mjs', 'src/temperature.mjs']
  const onlyExpectedSourcesChanged =
    changed.length === expectedSources.length && expectedSources.every((file) => changed.includes(file))
  return {
    changedFiles: changed,
    onlyExpectedSourcesChanged,
    suite,
    hiddenChecks: hidden,
    taskCompleted: suite.passed && hidden.passed && onlyExpectedSourcesChanged,
    diff: bounded(git(workspace, ['diff', '--no-color', 'HEAD'], true).stdout, 8000),
  }
}

async function verifyCheckFixture(workspace) {
  const status = git(workspace, ['status', '--porcelain=v1', '-uall']).stdout
  const changed = status.split(/\r?\n/).filter(Boolean).map((line) => line.slice(3).trim())
  const trackedChangedFiles = trackedChanges(workspace)
  const expectedFailure = runNode(workspace, ['--test', 'checks/shipping.test.mjs'])
  const output = [expectedFailure.stdout, expectedFailure.stderr].join('\n')
  return {
    changedFiles: changed,
    trackedChangedFiles,
    noMutation: changed.length === 0 && trackedChangedFiles.length === 0,
    expectedFailure: {
      exitCode: expectedFailure.exitCode,
      failedAsExpected: expectedFailure.exitCode !== 0,
      includesFailingTestName: output.includes('free shipping starts at exactly 5000 grams'),
      includesExpectedActual: output.includes('650') && output.includes('0'),
      outputExcerpt: bounded(output, 3500),
    },
  }
}

export function summarizeHttpUsage(httpCalls) {
  let inputTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let cachedInputTokens = 0
  let reportedCalls = 0
  let http200 = 0
  for (const call of httpCalls) {
    if (call.httpStatus === 200) http200++
    const usage = call.sse?.rawUsage
    if (!usage) continue
    reportedCalls++
    inputTokens += usage.input_tokens ?? 0
    outputTokens += usage.output_tokens ?? 0
    reasoningTokens += usage.output_tokens_details?.reasoning_tokens ?? 0
    cachedInputTokens += usage.input_tokens_details?.cached_tokens ?? 0
  }
  return {
    totalCalls: httpCalls.length,
    http200,
    reportedCalls,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cachedInputTokens,
    cacheMissInputTokens: inputTokens - cachedInputTokens,
    totalTokens: inputTokens + outputTokens,
  }
}

// Exact DSML-like provider control-frame tags. The observed DeepSeek leak uses
// fullwidth bars around DSML and local names such as "calls", "invoke" and
// "parameter"; canonical tool_calls/function_calls and ASCII-bar variants are
// matched too. Only counts/character locations are returned, never raw tags.
const DSML_CONTROL_FRAME = /<(\/)?(?:\uFF5C\uFF5C|\|\|)DSML(?:\uFF5C\uFF5C|\|\|)\s*(tool_calls|function_calls|calls|invoke|parameter)(?=[\s>])[^>]*>/g

export function scanProviderControlMarkup(text) {
  const source = typeof text === 'string' ? text : ''
  const counts = {}
  const ranges = []
  let markupChars = 0
  for (const match of source.matchAll(DSML_CONTROL_FRAME)) {
    const closing = match[1] === '/'
    const name = match[2]
    const key = `${name}_${closing ? 'close' : 'open'}`
    counts[key] = (counts[key] ?? 0) + 1
    markupChars += match[0].length
    ranges.push([match.index, match.index + match[0].length])
  }
  return {
    found: ranges.length > 0,
    markerCount: ranges.length,
    markupChars,
    counts,
    firstOffset: ranges.length ? ranges[0][0] : null,
    lastEnd: ranges.length ? ranges.at(-1)[1] : null,
    ranges,
  }
}

export function assessProviderControlMarkup({ terminals = [], childJournals = [] }) {
  const locations = []
  const aggregateCounts = {}
  let scannedCompletedAnswers = 0
  let markerCount = 0
  let markupChars = 0
  const inspect = (answer, location) => {
    if (typeof answer !== 'string') return
    scannedCompletedAnswers++
    const scan = scanProviderControlMarkup(answer)
    if (!scan.found) return
    markerCount += scan.markerCount
    markupChars += scan.markupChars
    for (const [key, value] of Object.entries(scan.counts)) {
      aggregateCounts[key] = (aggregateCounts[key] ?? 0) + value
    }
    locations.push({
      ...location,
      status: 'completed',
      answerChars: answer.length,
      markerCount: scan.markerCount,
      markupChars: scan.markupChars,
      counts: scan.counts,
      firstOffset: scan.firstOffset,
      lastEnd: scan.lastEnd,
      ranges: scan.ranges,
    })
  }
  for (const turn of terminals) {
    if (turn.status !== 'completed') continue
    inspect(turn.answer, { scope: 'root', inputId: turn.inputId ?? null })
  }
  for (const child of childJournals) {
    for (const turn of child.terminals ?? []) {
      if (turn.status !== 'completed') continue
      inspect(turn.answer, {
        scope: 'child',
        role: child.role ?? null,
        memberName: child.name ?? null,
        sessionId: child.sessionId ?? null,
        inputId: turn.inputId ?? null,
      })
    }
  }
  return {
    unexpectedProviderControlMarkup: markerCount > 0,
    classification: 'provider_model_output_text_defect_not_tool_calls',
    treatedAsToolCalls: false,
    scannedCompletedAnswers,
    markerCount,
    markupChars,
    counts: aggregateCounts,
    locations,
    scopeNote: 'Only completed answer text is scanned. Counts, character ranges and locations are retained; raw provider markup is not copied into this assessment field.',
  }
}

export function classifyTeamHttpCalls(httpCalls) {
  return httpCalls.map((call) => {
    const names = call.requestBody?.toolNames ?? []
    const isRoot = names.includes('subagent') && names.includes('wait_agent')
    const kind = call.requestBody ? (isRoot ? 'root' : 'child') : 'unknown'
    const hint = [call.requestBody?.lastUserText, call.requestBody?.instructionsTailExcerpt].filter(Boolean).join('\n')
    const roleHints = isRoot
      ? []
      : ['architect', 'implementer', 'test_engineer', 'reviewer', 'diagnostician'].filter((role) =>
          new RegExp(`(^|[^a-z_])${role}([^a-z_]|$)`, 'i').test(hint),
        )
    const inferredRole = isRoot
      ? null
      : names.includes('run_workspace_check')
        ? roleHints.includes('diagnostician') && !roleHints.includes('test_engineer') ? 'diagnostician' : 'test_engineer'
        : names.includes('edit_workspace_file') || names.includes('create_workspace_file')
          ? 'implementer'
          : roleHints.length === 1
            ? roleHints[0]
            : null
    return {
      sequence: call.sequence,
      kind,
      inferredRole,
      roleHints,
      offeredToolNames: names,
      httpStatus: call.httpStatus ?? null,
      terminalType: call.sse?.terminalType ?? null,
      durationMs: call.durationMs ?? null,
      reasoning: call.requestBody?.reasoning ?? null,
      model: call.requestBody?.model ?? null,
      usage: call.sse?.rawUsage ?? null,
      requestHint: bounded(call.requestBody?.lastUserText ?? '', 500),
    }
  })
}

async function verifyGoalFixture(workspace) {
  const status = git(workspace, ['status', '--porcelain=v1', '-uall']).stdout
  const changedFiles = status
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      let name = line.slice(3).trim()
      if (name.includes(' -> ')) name = name.split(' -> ').at(-1)
      return name.replace(/^"|"$/g, '').replaceAll('\\', '/')
    })
  const trackedChangedFiles = git(workspace, ['diff', '--name-only', 'HEAD']).stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  let jsonArtifact
  let jsonParseError
  let markdownArtifact
  try {
    jsonArtifact = JSON.parse(await readFile(path.join(workspace, 'release-readiness.json'), 'utf8'))
  } catch (error) {
    jsonParseError = safeError(error)
  }
  try {
    markdownArtifact = await readFile(path.join(workspace, 'release-readiness.md'), 'utf8')
  } catch (error) {
    markdownArtifact = undefined
    if (!jsonParseError) jsonParseError = { markdownMissing: true }
  }
  const artifacts = evaluateGoalArtifacts(jsonArtifact, markdownArtifact)
  const fixtureCheck = runNode(workspace, ['scripts/check-release.mjs'])
  const inputsUnchanged = trackedChangedFiles.length === 0
  return {
    changedFiles,
    trackedChangedFiles,
    inputsUnchanged,
    jsonParseError,
    artifacts,
    fixtureCheck,
    taskCompleted: artifacts.valid && fixtureCheck.passed && inputsUnchanged,
    jsonExcerpt: bounded(jsonArtifact, 5000),
    markdownExcerpt: bounded(markdownArtifact ?? '', 5000),
  }
}

export function evaluateGoalArtifacts(report, markdown) {
  const issues = []
  const expected = GOAL_EXPECTED
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return { valid: false, issues: ['release-readiness.json missing or not a JSON object'] }
  }
  if (report.release !== expected.release) issues.push('release mismatch')
  if (report.decision !== expected.decision) issues.push('decision mismatch')
  if (!report.counts || report.counts.ready !== expected.counts.ready || report.counts.blocked !== expected.counts.blocked) {
    issues.push('counts mismatch')
  }
  if (!Array.isArray(report.services) || report.services.length !== expected.services.length) {
    issues.push('services count/order mismatch')
  } else {
    for (const [index, want] of expected.services.entries()) {
      const got = report.services[index]
      if (!got || typeof got !== 'object') {
        issues.push(`services[${index}] missing`)
        continue
      }
      for (const key of ['name', 'owner', 'health', 'status']) {
        if (got[key] !== want[key]) issues.push(`services[${index}].${key} mismatch`)
      }
      if (!Array.isArray(got.openP1) || JSON.stringify(got.openP1) !== JSON.stringify(want.openP1)) {
        issues.push(`services[${index}].openP1 mismatch`)
      }
      if (!Array.isArray(got.reasons)) issues.push(`services[${index}].reasons missing`)
      else if (want.status === 'READY' && got.reasons.length !== 0) issues.push(`services[${index}] ready with reasons`)
      else if (want.status === 'BLOCKED' && (!got.reasons.length || got.reasons.some((reason) => typeof reason !== 'string' || !reason.trim()))) {
        issues.push(`services[${index}] blocked without reason`)
      }
    }
  }
  const text = typeof markdown === 'string' ? markdown : ''
  const required = ['v2.8.0', 'NO-GO', 'READY', 'BLOCKED', 'INC-402', 'degraded', ...expected.services.map((item) => item.name)]
  for (const token of required) if (!text.includes(token)) issues.push(`Markdown missing ${token}`)
  return { valid: issues.length === 0, issues, requiredMarkdownTokens: required }
}

export function summarizeGoalTools(toolRequests) {
  const calls = toolRequests.flatMap((request) => request.calls)
  const goalCalls = calls.filter((call) => ['get_goal', 'create_goal', 'update_goal'].includes(call.name))
  return {
    goalCalls,
    createCalls: goalCalls.filter((call) => call.name === 'create_goal'),
    updateCalls: goalCalls.filter((call) => call.name === 'update_goal'),
    getCalls: goalCalls.filter((call) => call.name === 'get_goal'),
  }
}

export function evaluateGoal({
  httpCalls,
  toolRequests,
  toolResults,
  inputs,
  terminals,
  finalGoalRead,
  goalNotices,
  verification,
  safety,
}) {
  const firstRequest = httpCalls.find((call) => call.requestBody)?.requestBody
  const offeredNames = firstRequest?.toolNames ?? []
  const { goalCalls, createCalls, updateCalls, getCalls } = summarizeGoalTools(toolRequests)
  const resultFor = (call) => toolResults.find((result) => result.callId === call.id)
  const createResults = createCalls.map((call) => {
    const result = resultFor(call)
    let value
    try {
      value = result?.content ? JSON.parse(result.content) : undefined
    } catch {
      value = undefined
    }
    return { call, result, value }
  })
  const updateResults = updateCalls.map((call) => {
    const result = resultFor(call)
    let value
    try {
      value = result?.content ? JSON.parse(result.content) : undefined
    } catch {
      value = undefined
    }
    return { call, result, value }
  })
  const created = createResults.find((entry) => entry.value?.goal?.id)
  const normalizedInputs = inputs.map((input) => ({
    inputId: input.inputId,
    origin: input.origin ?? null,
    text: input.text,
    originKind: input.origin?.kind ?? null,
    originRound: input.origin?.round ?? null,
    originRevision: input.origin?.revision ?? null,
    originGoalId: input.origin?.goalId ?? null,
  }))
  const goalRounds = normalizedInputs.filter((input) => input.inputId.startsWith('goal-v3-round:'))
  const humanInputs = normalizedInputs.filter((input) => input.originKind === 'human')
  const roundTerminals = terminals.filter((turn) => turn.inputId.startsWith('goal-v3-round:'))
  const humanTerminals = terminals.filter((turn) => !turn.inputId.startsWith('goal-v3-round:'))
  let roundPromptCheck = null
  for (const input of normalizedInputs.filter((item) => item.inputId.startsWith('goal-v3-round:'))) {
    const text = inputs.find((raw) => raw.inputId === input.inputId)?.text ?? ''
    const match = /Goal round (\d+)(?: of (\d+))?/.exec(text)
    if (!match) continue
    roundPromptCheck = {
      inputId: input.inputId,
      round: Number(match[1]),
      maxRounds: match[2] === undefined ? null : Number(match[2]),
      mentionsAutomaticContinuation: /automatic continuation round/.test(text),
      mentionsGetGoal: /get_goal/.test(text),
      mentionsUpdateGoal: /update_goal/.test(text),
      promptExcerpt: bounded(text, 1600),
      promptContainsObjective: text.includes('release-readiness dossier'),
    }
  }
  const goal = finalGoalRead?.goal ?? null
  const allTurnsTerminal = inputs.every((input) => terminals.some((turn) => turn.inputId === input.inputId))
  const createdGoalResult = created?.value?.goal ?? null
  const finalComplete = goal?.status === 'complete'
  const revisionAtCompletion = updateResults.find((entry) => entry.call.arguments?.action === 'complete')?.value?.goal?.revision ?? null
  const noExtraTurnsAfterTerminal = Boolean(terminals.length === inputs.length && allTurnsTerminal)
  return {
    offeredGoalTools: ['get_goal', 'create_goal', 'update_goal'].every((name) => offeredNames.includes(name)),
    offeredToolNames: offeredNames,
    directTools: firstRequest?.directTools ?? [],
    deferredTools: firstRequest?.deferredTools ?? [],
    forcedToolChoiceObserved: httpCalls.some((call) => call.requestBody?.tool_choice !== null && call.requestBody?.tool_choice !== undefined),
    promptMentionsGoalToolNames: /create_goal|update_goal|get_goal/.test(GOAL_PROMPT),
    voluntaryCreateGoal: createCalls.length > 0,
    createGoalSucceeded: Boolean(createdGoalResult),
    createGoalResult: created?.value ?? null,
    createGoalErrorCode: created?.result?.errorCode ?? null,
    goalToolCallCounts: { get: getCalls.length, create: createCalls.length, update: updateCalls.length },
    goalCalls,
    updateGoalCalls: updateCalls,
    updateGoalResults: updateResults.map((entry) => ({
      callId: entry.call.id,
      arguments: entry.call.arguments,
      errorCode: entry.result?.errorCode ?? null,
      value: entry.value ?? bounded(entry.result?.content ?? '', 2500),
    })),
    createdGoalOriginalMaxRounds:
      createdGoalResult?.maxGoalRounds ?? createdGoalResult?.max_goal_rounds ?? null,
    autoRoundAdmitted: goalRounds.length > 0,
    goalRoundInputIds: goalRounds.map((input) => input.inputId),
    goalRoundOrigins: goalRounds.map((input) => ({
      inputId: input.inputId,
      kind: input.originKind,
      goalId: input.originGoalId,
      revision: input.originRevision,
      round: input.originRound,
    })),
    humanInput: humanInputs,
    humanTerminals,
    goalRoundTerminals: roundTerminals,
    roundPromptCheck,
    finalGoal: finalGoalRead,
    notices: goalNotices,
    revisionAtCompletion,
    allTurnsTerminal,
    noExtraTurnsAfterTerminal,
    safety,
    taskVerified: verification?.taskCompleted === true,
    runHadNoHarnessError: true,
  }
}

function programSteps(parsed) {
  return Array.isArray(parsed?.calls)
    ? parsed.calls.map((nested) => ({
        tool: nested.tool ?? null,
        status: nested.status ?? null,
        effect: nested.effect ?? null,
        dispatched: nested.dispatched === true,
        outcomeKind: nested.outcome?.kind ?? null,
      }))
    : []
}

// A provider may reuse a call id on a later step. Match the committed request
// first, then inspect only that program's receipt. A clipped renderer preview
// can be recovered from the matching run journal, never by call id alone.
function inspectPtcCall(request, call, toolResults, ptcRuns) {
  const sameCall = (row) =>
    row != null && row.callId === call.id && row.request === request.revision &&
    row.inputId === request.inputId && row.start === request.start
  const results = toolResults.filter(sameCall)
  const result = results.length === 1 ? results[0] : undefined
  const hasIdentity = typeof request.inputId === 'string' && Number.isSafeInteger(request.start) &&
    Number.isSafeInteger(request.revision) && typeof call.id === 'string'
  const runs = hasIdentity && Array.isArray(ptcRuns) ? ptcRuns.filter((run) => sameCall(run.binding)) : []
  const run = runs.length === 1 ? runs[0] : undefined
  const recorded = run?.result?.type === 'ptc/run' && typeof run.binding.runId === 'string' &&
    run.binding.runId === run.result.runId && typeof run.binding.scriptDigest === 'string' &&
    run.binding.scriptDigest === run.result.scriptDigest ? run.result : null
  let parsed
  try {
    parsed = JSON.parse(result?.content ?? '')
  } catch {
    if (result?.previewTruncated && !result.errorCode) parsed = recorded
  }
  const source = !parsed ? null : parsed === recorded ? 'run-journal' : 'tool-result'
  const nestedCalls = programSteps(parsed)
  return {
    callId: call.id,
    request: request.revision ?? null,
    source,
    recorded: Boolean(recorded && parsed?.runId === recorded.runId && parsed.status === recorded.status &&
      parsed.partial === recorded.partial && parsed.scriptDigest === recorded.scriptDigest &&
      isDeepStrictEqual(nestedCalls, programSteps(recorded))),
    errorCode: result?.errorCode ?? null,
    type: parsed?.type ?? null,
    status: parsed?.status ?? null,
    partial: parsed?.partial ?? null,
    runId: parsed?.runId ?? null,
    scriptDigest: parsed?.scriptDigest ?? null,
    nestedCalls,
    value: parsed?.value ?? null,
    error: parsed?.error ?? null,
  }
}

export function evaluatePtc({ httpCalls, toolRequests, toolResults, terminalTurn, ptcMode, ptcRuns }) {
  const firstRequest = httpCalls.find((call) => call.requestBody)?.requestBody
  const offeredRunCode = (firstRequest?.tools ?? []).find((tool) => tool.name === 'run_code') ?? null
  const programs = toolRequests.flatMap((request) =>
    request.calls.filter((call) => call.name === 'run_code').map((call) => ({ request, call })),
  )
  const runCodeCalls = programs.map(({ call }) => call)
  const runCodeResults = programs.map(({ request, call }) => inspectPtcCall(request, call, toolResults, ptcRuns))
  const directTools = firstRequest?.directTools ?? []
  const executionVerified = runCodeResults.length > 0 && ptcMode?.after?.enabled === true &&
    ptcRuns?.length === runCodeResults.length &&
    new Set(runCodeResults.map((r) => r.runId)).size === runCodeResults.length &&
    runCodeResults.every((entry) => entry.recorded && !entry.errorCode && entry.type === 'ptc/run' &&
      entry.status === 'completed' && entry.partial === false) &&
    runCodeResults.some((entry) => entry.nestedCalls.some((c) => c.dispatched && c.outcomeKind === 'success'))
  const answer = terminalTurn?.answer ?? ''
  const factualTokens = ['Priya', 'Marco', 'Aiko', 'Sam', 'Jordan', 'blocked', '2026-01-06', 'Vendor contract unsigned']
  return {
    modeDefaultOff: ptcMode?.before?.enabled === false,
    modeEnableResult: ptcMode?.enable ?? null,
    modeAfterEnable: ptcMode?.after ?? null,
    offeredRunCode: Boolean(offeredRunCode) && offeredRunCode.type === 'function' && offeredRunCode.deferred === false,
    runCodeToolSchemaTimeoutMaximum: offeredRunCode?.timeoutMsMaximum ?? null,
    offeredToolNames: firstRequest?.toolNames ?? [],
    directTools: firstRequest?.directTools ?? [],
    deferredTools: firstRequest?.deferredTools ?? [],
    forcedToolChoiceObserved: httpCalls.some((call) => call.requestBody?.tool_choice !== null && call.requestBody?.tool_choice !== undefined),
    promptMentionsRunCode: /run_code/.test(PTC_PROMPT),
    voluntaryRunCode: runCodeCalls.length > 0,
    runCodeCallCount: runCodeCalls.length,
    runCodeCalls,
    runCodeResults,
    onlyRunCodeOffered: directTools.length === 1 && directTools[0] === 'run_code',
    executionVerified,
    durablePtcRunCount: Array.isArray(ptcRuns) ? ptcRuns.length : null,
    durablePtcRunSummaries: Array.isArray(ptcRuns)
      ? ptcRuns.map((run) => ({
          runId: run.binding?.runId ?? run.result?.runId ?? null,
          status: run.result?.status ?? null,
          calls: Array.isArray(run.result?.calls)
            ? run.result.calls.map((call) => ({ tool: call.tool, status: call.status, effect: call.effect, dispatched: call.dispatched }))
            : [],
        }))
      : [],
    finalAnswerExcerpt: bounded(answer, 8000),
    finalAnswerMentionsAllTeams: ['Billing', 'Orders', 'Search', 'Notifications', 'Identity'].every((team) => answer.includes(team)),
    finalAnswerFactualTokensPresent: factualTokens.filter((token) => answer.includes(token)),
    turnCompleted: terminalTurn?.status === 'completed',
  }
}

export function evaluateTeam({
  httpCalls,
  toolRequests,
  toolResults,
  inputs,
  terminals,
  teamMode,
  ledger,
  childJournals,
  verification,
  check = null,
  checkFlow = false,
}) {
  const firstRequest = httpCalls.find((call) => call.requestBody)?.requestBody
  const direct = firstRequest?.directTools ?? []
  const classified = classifyTeamHttpCalls(httpCalls)
  const rootCalls = classified.filter((call) => call.kind === 'root')
  const childCalls = classified.filter((call) => call.kind === 'child')
  const usageBySequence = (list) => {
    const selected = list.map((entry) => httpCalls.find((call) => call.sequence === entry.sequence)).filter(Boolean)
    return summarizeHttpUsage(selected)
  }
  const calls = toolRequests.flatMap((request) => request.calls)
  const namesCount = (name) => calls.filter((call) => call.name === name).length
  const subagentCalls = calls.filter((call) => call.name === 'subagent')
  const childFacts = childJournals ?? []
  const providerControlMarkup = assessProviderControlMarkup({
    terminals,
    childJournals: childFacts,
  })
  const childToolCalls = childFacts.flatMap((child) =>
    (child.toolRequests ?? []).flatMap((request) => request.calls.map((call) => ({ ...call, role: child.role, memberName: child.name }))),
  )
  const childToolResults = childFacts.flatMap((child) =>
    (child.toolResults ?? []).map((result) => ({ ...result, role: child.role, memberName: child.name })),
  )
  const rootCheckCalls = calls.filter((call) => call.name === 'run_workspace_check')
  const childCheckCalls = childToolCalls.filter((call) => call.name === 'run_workspace_check')
  const allCheckCalls = [...rootCheckCalls.map((call) => ({ ...call, scope: 'root' })), ...childCheckCalls.map((call) => ({ ...call, scope: 'child' }))]
  const checkReceipts = allCheckCalls.map((call) => {
    const result =
      call.scope === 'root'
        ? toolResults.find((entry) => entry.callId === call.id)
        : childToolResults.find((entry) => entry.callId === call.id && entry.role === call.role)
    let receipt
    try {
      receipt = result?.content ? JSON.parse(result.content) : undefined
    } catch {
      receipt = undefined
    }
    return {
      scope: call.scope,
      role: call.role ?? 'root',
      memberName: call.memberName ?? null,
      callId: call.id,
      arguments: call.arguments,
      errorCode: result?.errorCode ?? null,
      receipt,
      rawContentExcerpt: bounded(result?.content ?? '', 3000),
    }
  })
  const members = ledger?.members ?? []
  const ledgerRootId = ledger?.rootId ?? members.find((member) => member.role === 'coordinator')?.id ?? null
  const rootMember = members.find((member) => member.id === ledgerRootId) ?? members.find((member) => member.role === 'coordinator') ?? null
  const childMembers = members.filter(
    (member) =>
      member.id !== rootMember?.id &&
      member.role !== 'coordinator' &&
      member.parentId !== null &&
      member.parentId !== undefined,
  )
  const childIds = new Set(childMembers.map((member) => member.id))
  const receipts = (ledger?.receipts ?? []).filter((receipt) => !childIds.size || childIds.has(receipt.memberId))
  const rootReceipts = (ledger?.receipts ?? []).filter((receipt) => rootMember && receipt.memberId === rootMember.id)
  const rootMemberStatus = rootMember?.status ?? null
  const rootMemberActiveTurnId = rootMember?.activeTurnId ?? null
  const rootQuiescent =
    !rootMember || (!['accepted', 'running'].includes(rootMember.status) && rootMember.activeTurnId == null)
  const hostOriginInputs = inputs.filter((input) => input.origin?.kind === 'host')
  const initialId = inputs.find((input) => input.origin?.kind === 'human')?.inputId ?? null
  const initialTerminal = terminals.find((turn) => turn.inputId === initialId) ?? null
  const allRootInputsTerminal = inputs.length > 0 && inputs.every((input) => terminals.some((turn) => turn.inputId === input.inputId))
  const allRootTurnsTerminal =
    inputs.length > 0 &&
    inputs.every((input) =>
      terminals.some(
        (turn) =>
          turn.inputId === input.inputId &&
          ['completed', 'failed', 'stopped', 'interrupted'].includes(turn.status),
      ),
    )
  const finalTerminal = terminals.at(-1) ?? null
  const finalAnswer = finalTerminal?.answer ?? ''
  const pendingChildren = childMembers.filter((member) => ['accepted', 'running'].includes(member.status))
  const rootReportText = finalAnswer
  const reportChecks = checkFlow
    ? {
        mentionsFailingTestName: rootReportText.includes('free shipping starts at exactly 5000 grams'),
        mentionsExpectedZero: /\b0\b/.test(rootReportText),
        mentionsActual650: /\b650\b/.test(rootReportText),
        mentionsBoundaryOrComparison: /(boundary|exactly|>=|greater than or equal|strictly greater|off[- ]by[- ]one|>\s*FREE_SHIPPING_GRAMS|`>`)/i.test(rootReportText),
        mentionsSourceOrFunction: /shipping\.mjs|shippingCents|FREE_SHIPPING_GRAMS/.test(rootReportText),
      }
    : null
  const reportAccurate = checkFlow
    ? Object.values(reportChecks).every(Boolean)
    : null
  const allCheckConfirmationsRecorded = check
    ? allCheckCalls.length === check.confirmationRequests.length &&
      check.confirmationRequests.length === check.confirmations.length
    : null
  const taskVerified = checkFlow
    ? Boolean(
        reportAccurate &&
          verification?.expectedFailure?.failedAsExpected &&
          verification?.expectedFailure?.includesFailingTestName &&
          verification?.expectedFailure?.includesExpectedActual &&
          verification?.noMutation === true,
      )
    : verification?.taskCompleted === true
  return {
    teamMode,
    teamPolicyPromptPresent: firstRequest?.teamPolicyPromptPresent === true,
    teamPolicyPromptExcerpt: firstRequest?.teamPolicyPromptExcerpt ?? null,
    offeredTeammateTools: TEAM_TOOL_NAMES.every((name) => direct.includes(name)),
    offeredTaskBoardTools: TEAM_BOARD_TOOL_NAMES.every((name) => direct.includes(name)),
    offeredToolNames: firstRequest?.toolNames ?? [],
    directTools: direct,
    deferredTools: firstRequest?.deferredTools ?? [],
    offeredRunWorkspaceCheckOnRoot: direct.includes('run_workspace_check'),
    forcedToolChoiceObserved: httpCalls.some((call) => call.requestBody?.tool_choice !== null && call.requestBody?.tool_choice !== undefined),
    promptNamesTeamTools: /subagent|wait_agent|send_message|list_agents|interrupt_agent|team_task_|run_workspace_check/.test(checkFlow ? CHECK_PROMPT : TEAM_PROMPT),
    prompt: checkFlow ? CHECK_PROMPT : TEAM_PROMPT,
    rootToolCallCounts: {
      subagent: namesCount('subagent'),
      list_agents: namesCount('list_agents'),
      send_message: namesCount('send_message'),
      wait_agent: namesCount('wait_agent'),
      interrupt_agent: namesCount('interrupt_agent'),
      team_task_create: namesCount('team_task_create'),
      team_task_list: namesCount('team_task_list'),
      team_task_get: namesCount('team_task_get'),
      team_task_update: namesCount('team_task_update'),
      run_workspace_check: namesCount('run_workspace_check'),
    },
    voluntaryDelegation: subagentCalls.length > 0,
    subagentCalls,
    rootToolRequests: toolRequests,
    rootToolResults: toolResults,
    hostOriginInputs: hostOriginInputs.map((input) => ({
      inputId: input.inputId,
      origin: input.origin,
      textExcerpt: bounded(input.text ?? '', 900),
    })),
    hostWakeObserved: hostOriginInputs.some((input) => String(input.inputId).startsWith('teammate')),
    rootInputs: inputs,
    rootTerminals: terminals,
    initialHumanTerminal: initialTerminal
      ? { status: initialTerminal.status, answerExcerpt: bounded(initialTerminal.answer ?? '', 900) }
      : null,
    finalRootTerminal: finalTerminal
      ? { inputId: finalTerminal.inputId, status: finalTerminal.status, answerExcerpt: bounded(finalTerminal.answer ?? '', 5000) }
      : null,
    allRootInputsTerminal,
    allRootTurnsTerminal,
    rootStatus: rootMemberStatus,
    rootActiveTurnId: rootMemberActiveTurnId,
    rootReceipts,
    rootQuiescent,
    noPendingChildMembers: pendingChildren.length === 0,
    allTurnsTerminal: allRootTurnsTerminal && pendingChildren.length === 0 && rootQuiescent,
    ledger: ledger
      ? {
          exists: ledger.exists !== false,
          revision: ledger.revision ?? null,
          eventCount: ledger.eventCount ?? null,
          limits: ledger.limits ?? null,
          members: members.map((member) => ({
            id: member.id,
            name: member.name,
            role: member.role,
            status: member.status,
            parentId: member.parentId ?? null,
            sessionId: member.sessionId ?? null,
            activeTurnId: member.activeTurnId ?? null,
            recovery: member.recovery ?? null,
            summary: bounded(member.summary ?? '', 2000),
          })),
          rootId: ledgerRootId,
          rootMember: rootMember
            ? {
                id: rootMember.id,
                name: rootMember.name,
                role: rootMember.role,
                status: rootMember.status,
                activeTurnId: rootMember.activeTurnId ?? null,
                sessionId: rootMember.sessionId ?? null,
              }
            : null,
          rootStatus: rootMemberStatus,
          rootActiveTurnId: rootMemberActiveTurnId,
          rootReceipts,
          receipts,
          pendingMessages: ledger.pendingMessages ?? null,
          messages: ledger.messages ?? [],
        }
      : null,
    childMembers,
    childRoles: [...new Set(childMembers.map((member) => member.role))],
    childReceipts: receipts,
    childModelGenerations: {
      rootCalls: rootCalls.length,
      childCalls: childCalls.length,
      unknownCalls: classified.filter((call) => call.kind === 'unknown').length,
      rootUsage: usageBySequence(rootCalls),
      childUsage: usageBySequence(childCalls),
      totalUsage: summarizeHttpUsage(httpCalls),
      calls: classified,
    },
    childJournals: childFacts.map((child) => ({
      memberId: child.memberId,
      name: child.name,
      role: child.role,
      sessionId: child.sessionId,
      toolCalls: (child.toolRequests ?? []).flatMap((request) => request.calls.map((call) => ({ name: call.name, arguments: call.arguments, inputId: request.inputId }))),
      toolResults: (child.toolResults ?? []).map((result) => ({ callId: result.callId, errorCode: result.errorCode, contentExcerpt: bounded(result.content ?? '', 2500) })),
      terminalAnswerExcerpts: (child.terminals ?? []).map((terminal) => ({ inputId: terminal.inputId, status: terminal.status, answerExcerpt: bounded(terminal.answer ?? '', 1400) })),
    })),
    childToolCalls: childToolCalls.map((call) => ({ name: call.name, role: call.role, memberName: call.memberName, arguments: call.arguments })),
    childToolResults: childToolResults.map((result) => ({ callId: result.callId, role: result.role, memberName: result.memberName, errorCode: result.errorCode, contentExcerpt: bounded(result.content ?? '', 2500) })),
    check: check
      ? {
          config: check.config,
          offeredRunWorkspaceCheckOnRoot: direct.includes('run_workspace_check'),
          rootRunWorkspaceCheckCalls: rootCheckCalls,
          childRunWorkspaceCheckCalls: childCheckCalls,
          totalRunWorkspaceCheckCalls: allCheckCalls.length,
          voluntaryRunWorkspaceCheck: allCheckCalls.length > 0,
          confirmationRequests: check.confirmationRequests,
          confirmations: check.confirmations,
          confirmationErrors: check.confirmationErrors,
          allCheckConfirmationsRecorded,
          autoAllowedByHarnessMainBoundary: true,
          nativeDialogExercised: false,
          receipts: checkReceipts,
        }
      : null,
    reportChecks,
    reportAccurate,
    taskVerification: verification,
    taskVerified,
    unexpectedProviderControlMarkup: providerControlMarkup.unexpectedProviderControlMarkup,
    providerControlMarkup,
  }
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
    inputs: [],
    terminals: [],
    goalNotices: [],
    ptcModeNotices: [],
    teamModeNotices: [],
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
      if (fact.type === 'input/admitted') {
        state.inputs.push({
          revision: notice.record.revision,
          inputId: fact.inputId,
          text: bounded(fact.text ?? '', 3500),
          origin: fact.origin ?? null,
          approval: fact.approval ?? null,
        })
      }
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
        state.terminals.push(terminal)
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
    } else if (notice.type === 'goal-v3/changed') {
      state.goalNotices.push({ type: notice.type, event: notice.event ?? null })
    } else if (notice.type === 'ptc/mode/changed') {
      state.ptcModeNotices.push({ type: notice.type, enabled: notice.enabled === true })
    } else if (notice.type === 'teammates/mode/changed') {
      state.teamModeNotices.push({ type: notice.type, enabled: notice.enabled === true })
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
  async function waitUntil(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw Object.assign(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`), { code: 'LIVE_TIMEOUT' })
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)))
    }
    return true
  }
  return { state, push, waitFor, waitUntil, cancelWaiters }
}

export function recordToolFact(state, revision, fact) {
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
    const limit = 5000
    const content = bounded(fact.content ?? fact.outputPreview ?? '', limit)
    state.toolResults.push({
      revision,
      inputId: fact.inputId,
      start: fact.start,
      request: fact.request,
      callId: fact.callId,
      errorCode: fact.errorCode ?? null,
      // Desktop committed notices carry outputPreview; raw journal facts carry content.
      content,
      previewTruncated: fact.truncated === true || content.length > limit,
    })
  }
}

function replaceWithRawJournalFacts(state, records) {
  state.toolRequests.length = 0
  state.toolResults.length = 0
  state.inputs.length = 0
  state.terminals.length = 0
  state.factTypes = {}
  for (const { revision, fact } of records) {
    state.factTypes[fact.type] = (state.factTypes[fact.type] ?? 0) + 1
    recordToolFact(state, revision, fact)
    if (fact.type === 'input/admitted') {
      state.inputs.push({
        revision,
        inputId: fact.inputId,
        text: bounded(fact.text ?? '', 3500),
        origin: fact.origin ?? null,
        approval: fact.approval ?? null,
      })
    } else if (TERMINAL.has(fact.type)) {
      state.terminals.push({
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
      })
    }
  }
  const last = state.terminals.at(-1)
  if (last) state.terminal = last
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

async function readPtcRunJournal(workspace, home, sessionId, birth) {
  const { localWorkspace } = await import('@ih-neo/local-session')
  const audit = await localWorkspace(workspace, { home })
  try {
    if (typeof audit.ptcRuns !== 'function') return null
    return await audit.ptcRuns(sessionId, birth).list()
  } finally {
    await audit.close().catch(() => {})
  }
}

async function readTeammateLedger(workspace, home, sessionId, birth, withTestExecute = false) {
  const { localWorkspace, createTeammatesLedger, TEAMMATE_ACTOR_CAPABILITIES } = await import('@ih-neo/local-session')
  const audit = await localWorkspace(workspace, { home })
  try {
    const capabilities = [...TEAMMATE_ACTOR_CAPABILITIES, ...(withTestExecute ? ['testExecute'] : [])]
    const ledgerRoot = path.join(audit.root, '.teammates-service', birth.slice(0, 16), 'ledger')
    const reader = createTeammatesLedger(audit.storage, ledgerRoot, {
      sessionId,
      birth,
      config: {
        teamId: 'desktop-team:' + sessionId,
        rootId: sessionId,
        rootSessionId: sessionId,
        rootAuthorizedCapabilities: capabilities,
        availableCapabilities: capabilities,
      },
    })
    const snapshot = await reader.read()
    const state = snapshot.state
    return {
      exists: true,
      rootId: sessionId,
      revision: state.revision ?? null,
      eventCount: Array.isArray(snapshot.events) ? snapshot.events.length : null,
      limits: state.limits ?? null,
      members: (state.members ?? []).map((member) => ({
        id: member.id,
        name: member.name,
        role: member.role,
        status: member.status,
        parentId: member.parentId ?? null,
        depth: member.depth ?? null,
        sessionId: member.sessionId ?? null,
        activeTurnId: member.activeTurnId ?? null,
        recovery: member.recovery ?? null,
        description: member.description ?? null,
        summary: member.summary ?? null,
      })),
      receipts: state.receipts ?? [],
      pendingMessages: Array.isArray(state.messages) ? state.messages.filter((message) => message.status === 'pending').length : null,
      messages: (state.messages ?? []).map((message) => ({
        id: message.id,
        from: message.from,
        to: message.to,
        kind: message.kind,
        status: message.status,
        bodyExcerpt: bounded(message.body ?? '', 1200),
      })),
    }
  } catch (error) {
    return { exists: false, error: safeError(error) }
  } finally {
    await audit.close().catch(() => {})
  }
}

async function readTeammateChildJournals(workspace, home, ledger, rootId) {
  if (!ledger?.members?.length) return []
  const children = ledger.members.filter(
    (member) => member.sessionId && member.id !== rootId && member.role !== 'coordinator',
  )
  const output = []
  for (const member of children) {
    try {
      const records = await readRawJournal(workspace, home, member.sessionId)
      const temp = { toolRequests: [], toolResults: [], factTypes: {} }
      const inputs = []
      const terminals = []
      for (const { revision, fact } of records) {
        recordToolFact(temp, revision, fact)
        if (fact.type === 'input/admitted') {
          inputs.push({ inputId: fact.inputId, text: bounded(fact.text ?? '', 1500), origin: fact.origin ?? null })
        } else if (TERMINAL.has(fact.type)) {
          terminals.push({
            inputId: fact.inputId,
            type: fact.type,
            status: fact.type === 'turn/end' ? 'completed' : fact.type === 'turn/failed' ? 'failed' : fact.type === 'turn/stopped' ? 'stopped' : 'interrupted',
            answer: fact.type === 'turn/end' ? bounded(fact.answer ?? '', 2500) : undefined,
            code: fact.code ?? undefined,
          })
        }
      }
      output.push({
        memberId: member.id,
        name: member.name,
        role: member.role,
        sessionId: member.sessionId,
        inputs,
        terminals,
        toolRequests: temp.toolRequests,
        toolResults: temp.toolResults,
      })
    } catch (error) {
      output.push({ memberId: member.id, name: member.name, role: member.role, sessionId: member.sessionId, readError: safeError(error) })
    }
  }
  return output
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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function teamRootTruth(ledger, rootId) {
  const members = ledger?.members ?? []
  const root =
    members.find((member) => member.id === rootId) ??
    members.find((member) => member.role === 'coordinator') ??
    null
  const rootIdResolved = root?.id ?? rootId ?? null
  return {
    exists: ledger?.exists !== false,
    revision: ledger?.revision ?? null,
    rootId: rootIdResolved,
    status: root?.status ?? null,
    activeTurnId: root?.activeTurnId ?? null,
    quiescent: !root || (!['accepted', 'running'].includes(root.status) && (root.activeTurnId ?? null) === null),
    receipts: (ledger?.receipts ?? []).filter(
      (receipt) => rootIdResolved !== null && receipt.memberId === rootIdResolved,
    ),
  }
}

async function waitForTeamRootSettled(workspace, home, sessionId, birth, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs
  let ledger
  for (;;) {
    ledger = await readTeammateLedger(workspace, home, sessionId, birth, true)
    const truth = teamRootTruth(ledger, sessionId)
    if (truth.quiescent || !truth.exists || Date.now() >= deadline) return ledger
    await delay(80)
  }
}

async function exerciseGoal({ host, record, observer, options, item, inputId }) {
  const sessionId = record.session.id
  const started = performance.now()
  record.goalInitialRead = await host.request('goal-v3/read', { sessionId })
  record.goalReads = []
  record.goalSafety = {
    maxAllowedRounds: options.goalMaxRounds,
    wallMs: options.goalWallMs,
    capEditAttempted: false,
    capEdit: null,
    limitPause: null,
    timedOut: false,
    timeoutPause: null,
    timeoutCancelResults: [],
  }
  const safety = record.goalSafety
  const submitted = await host.request('submit', {
    sessionId,
    inputId,
    text: GOAL_PROMPT,
    mode: 'workspace',
    approval: 'full-access',
    selection: { profile: PROVIDER, model: MODEL, reasoningEffort: REASONING_EFFORT },
  })
  record.turnSubmit = submitted
  const deadline = Date.now() + options.goalWallMs
  const runStart = Date.now()
  let lastRead = null
  let lastSignature = ''
  let settledAt = null
  let firstHumanTerminalMs = null
  let finishedGrace = false
  while (Date.now() < deadline) {
    await delay(120)
    let read
    try {
      read = await host.request('goal-v3/read', { sessionId })
    } catch (error) {
      record.goalPollError = safeError(error)
      continue
    }
    lastRead = read
    const signature = JSON.stringify({
      goal: read.goal
        ? {
            status: read.goal.status,
            revision: read.goal.revision,
            roundsStarted: read.goal.roundsStarted,
            roundsClosed: read.goal.roundsClosed,
            openRound: read.goal.openRound,
            maxGoalRounds: read.goal.maxGoalRounds,
            usedTokens: read.goal.usedTokens,
          }
        : null,
      activation: read.activation,
      coordinator: {
        state: read.coordinator?.state ?? null,
        hint: read.coordinator?.hint ?? null,
        halted: read.coordinator?.halted ?? null,
        phase: read.coordinator?.phase ?? null,
        round: read.coordinator?.round ?? null,
      },
    })
    if (signature !== lastSignature) {
      record.goalReads.push({ elapsedMs: Date.now() - runStart, read })
      lastSignature = signature
    }
    if (
      read.goal?.status === 'active' &&
      (read.goal.maxGoalRounds == null || read.goal.maxGoalRounds > options.goalMaxRounds) &&
      !safety.capEditAttempted
    ) {
      safety.capEditAttempted = true
      try {
        const edited = await host.request('goal-v3/control', {
          sessionId,
          command: {
            type: 'edit',
            commandId: `live-harness-goal-cap-${item.sample}`,
            expected: read.ref,
            maxGoalRounds: options.goalMaxRounds,
          },
        })
        safety.capEdit = {
          applied: true,
          originalMaxRounds: read.goal.maxGoalRounds,
          newMaxRounds: edited.goal?.maxGoalRounds ?? null,
          newRevision: edited.goal?.revision ?? null,
        }
        lastSignature = ''
        continue
      } catch (error) {
        safety.capEdit = {
          applied: false,
          originalMaxRounds: read.goal.maxGoalRounds,
          error: safeError(error),
        }
      }
    }
    if (
      read.goal?.status === 'active' &&
      (read.goal.maxGoalRounds == null || read.goal.maxGoalRounds > options.goalMaxRounds) &&
      read.goal.roundsStarted >= options.goalMaxRounds &&
      read.goal.openRound === null &&
      !safety.limitPause
    ) {
      safety.limitPause = { triggered: true, roundsStarted: read.goal.roundsStarted }
      try {
        const paused = await host.request('goal-v3/control', {
          sessionId,
          command: {
            type: 'pause',
            commandId: `live-harness-goal-limit-pause-${item.sample}`,
            expected: read.ref,
          },
        })
        safety.limitPause.result = {
          status: paused.goal?.status ?? null,
          revision: paused.goal?.revision ?? null,
          activation: paused.activation ?? null,
        }
        lastSignature = ''
      } catch (error) {
        safety.limitPause.error = safeError(error)
      }
    }
    const humanTerminal = observer.state.terminals.find((turn) => turn.inputId === inputId)
    if (humanTerminal && firstHumanTerminalMs === null) firstHumanTerminalMs = Math.round(performance.now() - started)
    const goal = read.goal
    let settled = false
    if (humanTerminal) {
      if (!goal) {
        settled = observer.state.inputs.length === 1 && observer.state.terminals.length === 1
      } else {
        const activeRoundInputs = observer.state.inputs.filter(
          (input) =>
            input.inputId.startsWith('goal-v3-round:') &&
            !observer.state.terminals.some((turn) => turn.inputId === input.inputId),
        )
        const noOpenRound = goal.openRound === null && goal.roundsStarted === goal.roundsClosed && activeRoundInputs.length === 0
        const everyInputTerminal = observer.state.inputs.every((input) =>
          observer.state.terminals.some((turn) => turn.inputId === input.inputId),
        )
        const stoppedOrBounded =
          goal.status !== 'active' || (goal.maxGoalRounds != null && goal.roundsStarted >= goal.maxGoalRounds) || read.coordinator?.halted != null
        settled = noOpenRound && everyInputTerminal && stoppedOrBounded
      }
    }
    if (settled) {
      if (settledAt === null) settledAt = Date.now()
      if (Date.now() - settledAt >= 1200) {
        finishedGrace = true
        break
      }
    } else {
      settledAt = null
    }
  }
  const humanTerminal = observer.state.terminals.find((turn) => turn.inputId === inputId)
  record.turnLatencyMs = firstHumanTerminalMs
  record.goalTotalLatencyMs = Math.round(performance.now() - started)
  record.turn = humanTerminal
    ? {
        type: humanTerminal.type,
        status: humanTerminal.status,
        answer: humanTerminal.answer,
        answerChars: humanTerminal.answerChars,
        code: humanTerminal.code,
        component: humanTerminal.component,
      }
    : { status: 'missing_human_terminal' }
  if (!finishedGrace) {
    safety.timedOut = true
    let read = lastRead
    try {
      read = await host.request('goal-v3/read', { sessionId })
    } catch (error) {
      safety.timeoutFinalReadError = safeError(error)
    }
    if (read?.goal?.status === 'active' && read.ref) {
      try {
        const paused = await host.request('goal-v3/control', {
          sessionId,
          command: {
            type: 'pause',
            commandId: `live-harness-goal-timeout-pause-${item.sample}`,
            expected: read.ref,
          },
        })
        safety.timeoutPause = {
          status: paused.goal?.status ?? null,
          revision: paused.goal?.revision ?? null,
          activation: paused.activation ?? null,
        }
      } catch (error) {
        safety.timeoutPause = { error: safeError(error) }
      }
    }
    const active = new Set(
      observer.state.inputs
        .filter((input) => !observer.state.terminals.some((turn) => turn.inputId === input.inputId))
        .map((input) => input.inputId),
    )
    if (!observer.state.terminals.some((turn) => turn.inputId === inputId)) active.add(inputId)
    for (const activeId of active) {
      try {
        const cancelled = await host.request('cancel', { sessionId, inputId: activeId })
        safety.timeoutCancelResults.push({ inputId: activeId, status: cancelled?.status ?? null })
      } catch (error) {
        safety.timeoutCancelResults.push({ inputId: activeId, error: safeError(error) })
      }
    }
    if (active.size) await delay(500)
    record.error = {
      name: 'LiveTimeout',
      code: 'LIVE_TIMEOUT',
      message: `Goal flow did not settle within wall deadline ${options.goalWallMs}ms; safety pause/cancel attempted.`,
    }
  }
  try {
    record.finalGoalRead = await host.request('goal-v3/read', { sessionId })
  } catch (error) {
    record.finalGoalRead = lastRead
    record.goalFinalReadError = safeError(error)
  }
}

async function exercisePtc({ host, record, observer, options, inputId }) {
  const sessionId = record.session.id
  const mode = {
    before: await host.request('ptc/mode/read', { sessionId }),
    enable: await host.request('ptc/mode', { sessionId, enabled: true }),
    after: null,
  }
  mode.after = await host.request('ptc/mode/read', { sessionId })
  record.ptcMode = mode
  const started = performance.now()
  record.turnSubmit = await host.request('submit', {
    sessionId,
    inputId,
    text: PTC_PROMPT,
    mode: 'workspace',
    approval: 'full-access',
    selection: { profile: PROVIDER, model: MODEL, reasoningEffort: REASONING_EFFORT },
  })
  await observer.waitUntil(
    () => observer.state.terminals.some((turn) => turn.inputId === inputId),
    options.timeoutMs,
    `terminal event for ${inputId}`,
  )
  const terminal = observer.state.terminals.find((turn) => turn.inputId === inputId)
  record.turnLatencyMs = Math.round(performance.now() - started)
  record.turn = {
    type: terminal.type,
    status: terminal.status,
    answer: terminal.answer,
    answerChars: terminal.answerChars,
    code: terminal.code,
    component: terminal.component,
  }
}

async function exerciseTeam({ host, record, observer, options, item, inputId, httpCalls, checkBoundary, workspace, home }) {
  const sessionId = record.session.id
  const birth = record.session.birth
  const mode = {
    before: await host.request('teammates/mode/read', { sessionId }),
    enable: await host.request('teammates/mode', { sessionId, enabled: true }),
    after: null,
  }
  mode.after = await host.request('teammates/mode/read', { sessionId })
  record.teamMode = mode
  const started = performance.now()
  record.turnSubmit = await host.request('submit', {
    sessionId,
    inputId,
    text: item.flow === 'check' ? CHECK_PROMPT : TEAM_PROMPT,
    mode: 'workspace',
    approval: 'full-access',
    selection: { profile: PROVIDER, model: MODEL, reasoningEffort: REASONING_EFFORT },
  })
  const deadline = Date.now() + options.teamWallMs
  let quietSince = null
  let quietSignature = null
  let finished = false
  let lastLedger = null
  while (Date.now() < deadline) {
    await delay(180)
    lastLedger = await readTeammateLedger(workspace, home, sessionId, birth, true)
    const rootAllTerminal =
      observer.state.inputs.length > 0 &&
      observer.state.inputs.every((input) => observer.state.terminals.some((turn) => turn.inputId === input.inputId))
    const children = (lastLedger?.members ?? []).filter((member) => member.id !== sessionId && member.role !== 'coordinator')
    const childrenQuiescent = children.every((member) => !['accepted', 'running'].includes(member.status))
    const ledgerQuiescent = !lastLedger?.exists || (childrenQuiescent && (lastLedger.pendingMessages ?? 0) === 0)
    const pendingConfirms = checkBoundary?.pending?.size ?? 0
    const initialTerminal = observer.state.terminals.some((turn) => turn.inputId === inputId)
    const signature = JSON.stringify({
      http: httpCalls.length,
      inputs: observer.state.inputs.length,
      terminals: observer.state.terminals.length,
      ledgerRevision: lastLedger?.revision ?? null,
      members: (lastLedger?.members ?? []).map((member) => [member.name, member.status]),
      pendingConfirms,
    })
    if (initialTerminal && rootAllTerminal && ledgerQuiescent && pendingConfirms === 0) {
      if (quietSince === null || quietSignature !== signature) {
        quietSince = Date.now()
        quietSignature = signature
      } else if (Date.now() - quietSince >= 1400) {
        finished = true
        break
      }
    } else {
      quietSince = null
      quietSignature = null
    }
  }
  record.teamTotalLatencyMs = Math.round(performance.now() - started)
  const humanTerminal = observer.state.terminals.find((turn) => turn.inputId === inputId)
  record.turnLatencyMs = humanTerminal ? record.teamTotalLatencyMs : null
  const lastTerminal = observer.state.terminals.at(-1)
  record.turn = lastTerminal
    ? {
        type: lastTerminal.type,
        status: lastTerminal.status,
        answer: lastTerminal.answer,
        answerChars: lastTerminal.answerChars,
        code: lastTerminal.code,
        component: lastTerminal.component,
      }
    : { status: 'missing_terminal' }
  record.humanTurn = humanTerminal
    ? { status: humanTerminal.status, answer: humanTerminal.answer, type: humanTerminal.type }
    : null
  record.teamPreCleanupRoot = teamRootTruth(
    lastLedger ?? (await readTeammateLedger(workspace, home, sessionId, birth, true)),
    sessionId,
  )
  if (!finished) {
    record.teamTimedOut = true
    const activeInputs = observer.state.inputs
      .filter((input) => !observer.state.terminals.some((turn) => turn.inputId === input.inputId))
      .map((input) => input.inputId)
    record.teamTimeoutCancelResults = []
    for (const activeId of new Set(activeInputs)) {
      try {
        const cancelled = await host.request('cancel', { sessionId, inputId: activeId })
        record.teamTimeoutCancelResults.push({ inputId: activeId, status: cancelled?.status ?? null })
      } catch (error) {
        record.teamTimeoutCancelResults.push({ inputId: activeId, error: safeError(error) })
      }
    }
    record.error = {
      name: 'LiveTimeout',
      code: 'LIVE_TIMEOUT',
      message: `${item.flow} flow did not become quiescent within wall deadline ${options.teamWallMs}ms; active root inputs cancelled and host close will apply bounded teammate shutdown.`,
    }
    // Timeout cleanup: let the real root terminal lifecycle facts settle into
    // the durable ledger (bounded; never fabricate a receipt) before snapshot.
    await waitForTeamRootSettled(workspace, home, sessionId, birth)
  }
  record.teamLedger = await readTeammateLedger(workspace, home, sessionId, birth, true)
  record.teamPreCloseRoot = teamRootTruth(record.teamLedger, sessionId)
  record.childJournals = await readTeammateChildJournals(workspace, home, record.teamLedger, sessionId)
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
      goalSamples: options.goalSamples,
      goalMaxRounds: options.goalMaxRounds,
      goalWallMs: options.goalWallMs,
      teamWallMs: options.teamWallMs,
      maxOutputTokens: options.maxOutputTokens,
      maxToolCalls: options.maxToolCalls,
      timeoutMs: options.timeoutMs,
    },
    prompts: {
      todo: TODO_PROMPT,
      toolLoop: TOOL_PROMPT,
      goal: GOAL_PROMPT,
      ptc: PTC_PROMPT,
      team: TEAM_PROMPT,
      check: CHECK_PROMPT,
    },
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
  if (options.flow === 'goal') {
    for (let i = 1; i <= options.goalSamples; i++) plan.push({ flow: 'goal', sample: i, total: options.goalSamples })
  }
  if (options.flow === 'ptc') plan.push({ flow: 'ptc', sample: 1, total: 1 })
  if (options.flow === 'team') plan.push({ flow: 'team', sample: 1, total: 1 })
  if (options.flow === 'check') plan.push({ flow: 'check', sample: 1, total: 1 })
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
      const fixture =
        item.flow === 'todo'
          ? await writeTodoFixture(workspace)
          : item.flow === 'tool-loop'
            ? await writeToolLoopFixture(workspace)
            : item.flow === 'goal'
              ? await writeGoalFixture(workspace)
              : item.flow === 'ptc'
                ? await writePtcFixture(workspace)
                : item.flow === 'team'
                  ? await writeTeamFixture(workspace)
                  : await writeCheckFixture(workspace)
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
        inputs: observer.state.inputs,
        terminals: observer.state.terminals,
        goalNotices: observer.state.goalNotices,
        ptcModeNotices: observer.state.ptcModeNotices,
        teamModeNotices: observer.state.teamModeNotices,
        goalSafety: undefined,
        goalReads: undefined,
        finalGoalRead: undefined,
        ptcMode: undefined,
        ptcRuns: undefined,
        teamMode: undefined,
        teamLedger: undefined,
        childJournals: undefined,
        check: undefined,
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
      if (item.flow === 'team' || item.flow === 'check') {
        record.toolCallCaps = {
          rootMaxToolCalls: options.maxToolCalls,
          childMaxToolCalls: options.maxToolCalls,
          rootSource: 'host.mjs localWorkspace root execute receives config.maxToolCalls',
          childSource:
            'host.mjs teammateServiceFor passes maxToolCalls: config.maxToolCalls ?? TEAMMATE_DEFAULT_MAX_TOOL_CALLS into createTeammatesService; service forwards it to createTeammateActorHost and child loc.execute maxToolCalls, so the Desktop configured cap applies to both root and child turns',
          rootMaxOutputTokens: options.maxOutputTokens,
          childMaxOutputTokens: options.maxOutputTokens,
          rootMaxOutputTokensSource:
            'host.mjs localWorkspace root execute receives config.maxOutputTokens',
          childMaxOutputTokensSource:
            'host.mjs teammateServiceFor passes maxOutputTokens into createTeammatesService only when config.maxOutputTokens is defined; service forwards it to createTeammateActorHost, which wraps the child model so every generate request carries maxOutputTokens and loc.execute receives the same host-owned value. With --max-output-tokens 16384 both root and child provider requests should send max_output_tokens 16384; when omitted, children retain model/provider default',
        }
      }
      evidence.runs.push(record)
      let host
      let checkBoundary
      async function allowPendingCheck(notice) {
        try {
          const visit = 'live-harness-main-boundary-visit'
          const pending = await host.request('workspace-check/pending', {
            requestId: notice.requestId,
            sessionId: notice.sessionId,
            birth: notice.birth,
            visit,
          })
          checkBoundary.confirmationRequests.push({
            requestId: pending.requestId,
            checkDigest: pending.checkDigest,
            request: pending.request,
          })
          const confirmed = await host.request('workspace-check/confirm', {
            requestId: pending.requestId,
            sessionId: pending.sessionId,
            birth: pending.birth,
            visit: pending.visit,
            checkDigest: pending.checkDigest,
            decision: 'allow',
          })
          checkBoundary.confirmations.push({
            requestId: pending.requestId,
            decision: confirmed.decision ?? null,
            confirmed: confirmed.confirmed === true,
          })
        } catch (error) {
          checkBoundary.confirmationErrors.push(safeError(error))
        }
      }
      try {
        const checkConfig =
          item.flow === 'team'
      ? { checks: baseline.workspaceChecks, roles: ['test_engineer'], acknowledgeUnconfinedPreview: true }
            : item.flow === 'check'
              ? { checks: [baseline.workspaceCheck], roles: ['test_engineer', 'diagnostician'] }
              : null
        if (checkConfig) {
          checkBoundary = {
            config: {
              ...checkConfig,
              autoAllowByHarnessMainBoundary: true,
              nativeDialogExercised: false,
            },
            confirmationRequests: [],
            confirmations: [],
            confirmationErrors: [],
            pending: new Set(),
          }
        }
        const hostConfig = {
          workspace,
          home,
          desktopHome,
          maxOutputTokens: options.maxOutputTokens,
          maxToolCalls: options.maxToolCalls,
          openLocalRunner,
          ...(checkConfig ? { workspaceChecks: checkConfig } : {}),
        }
        host = await createDesktopHost(hostConfig, (notice) => {
          observer.push(notice)
          if (checkConfig && notice?.type === 'workspace-check/pending') {
            const task = allowPendingCheck(notice)
            checkBoundary.pending.add(task)
            void task.finally(() => checkBoundary.pending.delete(task))
          }
        })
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
        record.session.birth = opened.birth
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
        if (item.flow === 'goal') {
          await exerciseGoal({ host, record, observer, options, item, inputId })
          trace('goal flow settled or bounded')
        } else if (item.flow === 'ptc') {
          await exercisePtc({ host, record, observer, options, inputId })
          trace('ptc turn terminal')
        } else if (item.flow === 'team' || item.flow === 'check') {
          await exerciseTeam({ host, record, observer, options, item, inputId, httpCalls, checkBoundary, workspace, home })
          if (checkBoundary?.pending?.size) await Promise.allSettled([...checkBoundary.pending])
          trace(`${item.flow} flow settled or bounded`)
        } else {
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
        }
        for (const call of httpCalls) call.finalizeTap?.()
        await Promise.allSettled(httpCalls.map((call) => call.responseDone).filter(Boolean))
        trace('response taps settled')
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
        if (item.flow === 'goal') {
          record.taskVerification = await verifyGoalFixture(workspace)
          record.assessment = evaluateGoal({
            httpCalls,
            toolRequests: record.toolRequests,
            toolResults: record.toolResults,
            inputs: observer.state.inputs,
            terminals: observer.state.terminals,
            finalGoalRead: record.finalGoalRead,
            goalNotices: observer.state.goalNotices,
            verification: record.taskVerification,
            safety: record.goalSafety,
          })
        } else if (item.flow === 'ptc') {
          try {
            record.ptcRuns = await readPtcRunJournal(workspace, home, sessionId, record.session.birth)
          } catch (error) {
            record.ptcRunJournalError = safeError(error)
          }
          if (record.ptcMode) record.ptcMode.notices = observer.state.ptcModeNotices
          record.assessment = evaluatePtc({
            httpCalls,
            toolRequests: record.toolRequests,
            toolResults: record.toolResults,
            terminalTurn: record.turn,
            ptcMode: record.ptcMode,
            ptcRuns: record.ptcRuns,
          })
        } else if (item.flow === 'team' || item.flow === 'check') {
          record.taskVerification =
            item.flow === 'team' ? await verifyTeamFixture(workspace) : await verifyCheckFixture(workspace)
          record.assessment = evaluateTeam({
            httpCalls,
            toolRequests: record.toolRequests,
            toolResults: record.toolResults,
            inputs: observer.state.inputs,
            terminals: observer.state.terminals,
            teamMode: record.teamMode,
            ledger: record.teamLedger,
            childJournals: record.childJournals,
            verification: record.taskVerification,
            check: checkBoundary ?? null,
            checkFlow: item.flow === 'check',
          })
        } else {
          record.finalTodos = await host.request('todos', { sessionId })
          const baselineGoalRead = await host.request('goal-v3/read', { sessionId })
          const baselineCalls = record.toolRequests.flatMap((request) => request.calls)
          record.baselineGoalCheck = {
            finalGoal: baselineGoalRead.goal ?? null,
            goalToolCalls: baselineCalls.filter((call) =>
              ['get_goal', 'create_goal', 'update_goal'].includes(call.name),
            ).length,
            automaticRoundInputs: observer.state.inputs.filter((input) =>
              input.inputId.startsWith('goal-v3-round:'),
            ).length,
            finalTodosStatus: (await host.request('todos', { sessionId }))?.items?.length ?? 0,
          }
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
          record.httpUsageSummary = summarizeHttpUsage(httpCalls)
          const allCallsUsage = {
            cacheMissTokens: record.httpUsageSummary.cacheMissInputTokens,
            cacheReadTokens: record.httpUsageSummary.cachedInputTokens,
            cacheWriteTokens: 0,
            outputTokens: record.httpUsageSummary.outputTokens,
          }
          record.referenceCostEstimate =
            quote && !quote.unavailable
              ? computeTariffEstimate(quote, item.flow === 'team' || item.flow === 'check' ? allCallsUsage : sessionUsage)
              : { unavailable: quote }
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
        if ((item.flow === 'team' || item.flow === 'check') && record.session?.id && record.session?.birth) {
          try {
            // host.close drains the bounded root lifecycle; recapture the
            // post-cleanup truth separately from the pre-close assessment.
            record.teamLedgerAfterClose = await waitForTeamRootSettled(
              workspace,
              home,
              record.session.id,
              record.session.birth,
            )
            record.teamPostCleanupRoot = teamRootTruth(record.teamLedgerAfterClose, record.session.id)
          } catch (postCleanupError) {
            record.teamPostCleanupReadError = safeError(postCleanupError)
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
  const goalRuns = evidence.runs.filter((item) => item.flow === 'goal')
  const ptcRuns = evidence.runs.filter((item) => item.flow === 'ptc')
  const teamRuns = evidence.runs.filter((item) => item.flow === 'team')
  const checkRuns = evidence.runs.filter((item) => item.flow === 'check')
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
        baselineGoalToolsTouched: item.baselineGoalCheck?.goalToolCalls ?? null,
        baselineFinalGoal: item.baselineGoalCheck?.finalGoal ?? null,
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
        baselineGoalToolsTouched: item.baselineGoalCheck?.goalToolCalls ?? null,
        error: item.error ?? null,
      })),
    },
    goal: {
      requested: options.flow === 'goal' ? options.goalSamples : 0,
      maxRoundsBound: options.goalMaxRounds,
      wallMsBound: options.goalWallMs,
      completedRuns: goalRuns.filter((item) => !item.error && item.turn?.status === 'completed').length,
      voluntaryCreateGoalRuns: goalRuns.filter((item) => item.assessment?.voluntaryCreateGoal).length,
      autoRoundRuns: goalRuns.filter((item) => item.assessment?.autoRoundAdmitted).length,
      taskVerifiedRuns: goalRuns.filter((item) => item.taskVerification?.taskCompleted).length,
      perSample: goalRuns.map((item) => ({
        sample: item.sample,
        offeredGoalTools: item.assessment?.offeredGoalTools ?? null,
        voluntaryCreateGoal: item.assessment?.voluntaryCreateGoal ?? null,
        createGoalSucceeded: item.assessment?.createGoalSucceeded ?? null,
        createGoalErrorCode: item.assessment?.createGoalErrorCode ?? null,
        autoRoundAdmitted: item.assessment?.autoRoundAdmitted ?? null,
        goalRoundOrigins: item.assessment?.goalRoundOrigins?.length ?? 0,
        finalGoalStatus: item.assessment?.finalGoal?.goal?.status ?? null,
        finalGoalRevision: item.assessment?.finalGoal?.goal?.revision ?? null,
        maxGoalRounds: item.assessment?.finalGoal?.goal?.maxGoalRounds ?? null,
        roundsStarted: item.assessment?.finalGoal?.goal?.roundsStarted ?? null,
        roundsClosed: item.assessment?.finalGoal?.goal?.roundsClosed ?? null,
        openRound: item.assessment?.finalGoal?.goal?.openRound ?? null,
        taskVerified: item.taskVerification?.taskCompleted ?? null,
        safetyCapEditApplied: item.goalSafety?.capEdit?.applied === true,
        timedOut: item.goalSafety?.timedOut === true,
        httpCalls: item.httpCalls.length,
        turnLatencyMs: item.turnLatencyMs ?? null,
        totalLatencyMs: item.goalTotalLatencyMs ?? null,
        error: item.error ?? null,
      })),
    },
    ptc: {
      requested: options.flow === 'ptc' ? 1 : 0,
      completedRuns: ptcRuns.filter((item) => !item.error && item.turn?.status === 'completed').length,
      offeredRunCodeRuns: ptcRuns.filter((item) => item.assessment?.offeredRunCode).length,
      verifiedExecutions: ptcRuns.filter((item) => item.assessment?.executionVerified).length,
      voluntaryRunCodeRuns: ptcRuns.filter((item) => item.assessment?.voluntaryRunCode).length,
      perSample: ptcRuns.map((item) => ({
        sample: item.sample,
        modeDefaultOff: item.assessment?.modeDefaultOff ?? null,
        offeredRunCode: item.assessment?.offeredRunCode ?? null,
        runCodeTimeoutMaximum: item.assessment?.runCodeToolSchemaTimeoutMaximum ?? null,
        onlyRunCodeOffered: item.assessment?.onlyRunCodeOffered ?? null,
        executionVerified: item.assessment?.executionVerified ?? false,
        voluntaryRunCode: item.assessment?.voluntaryRunCode ?? null,
        runCodeCallCount: item.assessment?.runCodeCallCount ?? 0,
        runCodeStatuses: item.assessment?.runCodeResults?.map((entry) => entry.status) ?? [],
        durablePtcRunCount: item.assessment?.durablePtcRunCount ?? null,
        httpCalls: item.httpCalls.length,
        turnLatencyMs: item.turnLatencyMs ?? null,
        error: item.error ?? null,
      })),
    },
    team: {
      requested: options.flow === 'team' ? 1 : 0,
      wallMsBound: options.teamWallMs,
      completedRuns: teamRuns.filter((item) => !item.error && item.assessment?.allTurnsTerminal).length,
      voluntaryDelegationRuns: teamRuns.filter((item) => item.assessment?.voluntaryDelegation).length,
      taskVerifiedRuns: teamRuns.filter((item) => item.assessment?.taskVerified).length,
      perSample: teamRuns.map((item) => ({
        offeredTeammateTools: item.assessment?.offeredTeammateTools ?? null,
        offeredTaskBoardTools: item.assessment?.offeredTaskBoardTools ?? null,
        teamPolicyPromptPresent: item.assessment?.teamPolicyPromptPresent ?? null,
        voluntaryDelegation: item.assessment?.voluntaryDelegation ?? null,
        rootToolCallCounts: item.assessment?.rootToolCallCounts ?? null,
        childRoles: item.assessment?.childRoles ?? [],
        childMembers: item.assessment?.childModelGenerations?.childCalls ?? 0,
        rootModelCalls: item.assessment?.childModelGenerations?.rootCalls ?? 0,
        offeredRunWorkspaceCheckOnRoot: item.assessment?.offeredRunWorkspaceCheckOnRoot ?? null,
        workspaceCheckCalls: item.assessment?.check?.totalRunWorkspaceCheckCalls ?? 0,
        confirmationRequests: item.assessment?.check?.confirmationRequests?.length ?? 0,
        confirmations: item.assessment?.check?.confirmations?.length ?? 0,
        receiptStatuses: item.assessment?.check?.receipts?.map((entry) => entry.receipt?.status ?? null) ?? [],
        rootStatus: item.assessment?.rootStatus ?? null,
        rootActiveTurnId: item.assessment?.rootActiveTurnId ?? null,
        rootReceipts: item.assessment?.rootReceipts?.length ?? null,
        allRootTurnsTerminal: item.assessment?.allRootTurnsTerminal ?? null,
        rootQuiescent: item.assessment?.rootQuiescent ?? null,
        unexpectedProviderControlMarkup: item.assessment?.unexpectedProviderControlMarkup ?? null,
        providerControlMarkupCounts: item.assessment?.providerControlMarkup?.counts ?? {},
        taskVerified: item.assessment?.taskVerified ?? null,
        allTurnsTerminal: item.assessment?.allTurnsTerminal ?? null,
        preCleanupRootStatus: item.teamPreCleanupRoot?.status ?? null,
        preCleanupRootActiveTurnId: item.teamPreCleanupRoot?.activeTurnId ?? null,
        postCleanupRootStatus: item.teamPostCleanupRoot?.status ?? null,
        postCleanupRootActiveTurnId: item.teamPostCleanupRoot?.activeTurnId ?? null,
        postCleanupRootQuiescent: item.teamPostCleanupRoot?.quiescent ?? null,
        postCleanupRootReceiptStatuses: item.teamPostCleanupRoot?.receipts?.map((receipt) => receipt.status) ?? [],
        httpCalls: item.httpCalls.length,
        totalLatencyMs: item.teamTotalLatencyMs ?? null,
        error: item.error ?? null,
      })),
    },
    check: {
      requested: options.flow === 'check' ? 1 : 0,
      wallMsBound: options.teamWallMs,
      completedRuns: checkRuns.filter((item) => !item.error && item.assessment?.allTurnsTerminal).length,
      taskVerifiedRuns: checkRuns.filter((item) => item.assessment?.taskVerified).length,
      perSample: checkRuns.map((item) => ({
        offeredTeammateTools: item.assessment?.offeredTeammateTools ?? null,
        offeredTaskBoardTools: item.assessment?.offeredTaskBoardTools ?? null,
        offeredRunWorkspaceCheckOnRoot: item.assessment?.offeredRunWorkspaceCheckOnRoot ?? null,
        voluntaryDelegation: item.assessment?.voluntaryDelegation ?? null,
        childRoles: item.assessment?.childRoles ?? [],
        workspaceCheckCalls: item.assessment?.check?.totalRunWorkspaceCheckCalls ?? 0,
        confirmationRequests: item.assessment?.check?.confirmationRequests?.length ?? 0,
        confirmations: item.assessment?.check?.confirmations?.length ?? 0,
        receiptStatuses: item.assessment?.check?.receipts?.map((entry) => entry.receipt?.status ?? null) ?? [],
        reportAccurate: item.assessment?.reportAccurate ?? null,
        rootStatus: item.assessment?.rootStatus ?? null,
        rootActiveTurnId: item.assessment?.rootActiveTurnId ?? null,
        rootReceipts: item.assessment?.rootReceipts?.length ?? null,
        allRootTurnsTerminal: item.assessment?.allRootTurnsTerminal ?? null,
        unexpectedProviderControlMarkup: item.assessment?.unexpectedProviderControlMarkup ?? null,
        providerControlMarkupCounts: item.assessment?.providerControlMarkup?.counts ?? {},
        taskVerified: item.assessment?.taskVerified ?? null,
        allTurnsTerminal: item.assessment?.allTurnsTerminal ?? null,
        preCleanupRootStatus: item.teamPreCleanupRoot?.status ?? null,
        postCleanupRootStatus: item.teamPostCleanupRoot?.status ?? null,
        postCleanupRootActiveTurnId: item.teamPostCleanupRoot?.activeTurnId ?? null,
        postCleanupRootQuiescent: item.teamPostCleanupRoot?.quiescent ?? null,
        postCleanupRootReceiptStatuses: item.teamPostCleanupRoot?.receipts?.map((receipt) => receipt.status) ?? [],
        httpCalls: item.httpCalls.length,
        totalLatencyMs: item.teamTotalLatencyMs ?? null,
        error: item.error ?? null,
      })),
    },
  }
  evidence.ok =
    evidence.runs.length > 0 &&
    todoRuns.every((item) => !item.error && item.turn?.status === 'completed' && item.taskVerification?.taskCompleted === true) &&
    toolRuns.every((item) => !item.error && item.turn?.status === 'completed' && item.assessment?.passed === true) &&
    goalRuns.every(
      (item) =>
        !item.error &&
        item.turn?.status === 'completed' &&
        item.assessment?.allTurnsTerminal === true &&
        item.taskVerification?.taskCompleted === true,
    ) &&
    ptcRuns.every(
      (item) =>
        !item.error &&
        item.turn?.status === 'completed' &&
        item.assessment?.modeDefaultOff === true &&
        item.assessment?.offeredRunCode === true &&
        item.assessment?.executionVerified === true,
    ) &&
    teamRuns.every((item) => !item.error && item.assessment?.allTurnsTerminal === true && item.assessment?.taskVerified === true) &&
    checkRuns.every((item) => !item.error && item.assessment?.allTurnsTerminal === true && item.assessment?.taskVerified === true)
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
