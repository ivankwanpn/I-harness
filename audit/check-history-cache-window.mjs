import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { crc32, deflateSync } from 'node:zlib'
import {
  capturePeer,
  dialogue,
  environment,
  json,
  patchArgs,
  routes,
  sha,
  workspace,
} from './active-turn-fixture.mjs'
import { guidanceWitness } from './history-cache-guidance.mjs'

const help =
  'node audit/check-history-cache-window.mjs (--portable DIR | --runtime GATEWAY) --out QA_DIR\n' +
  '  [--baseline RESULT_JSON] [--route NAME]\n' +
  '  --guidance-only --guidance-mode baseline|comparison --guidance-execution cold-cli|live-workspace\n' +
  '  --batch-only'
const { values } = parseArgs({
  options: {
    portable: { type: 'string' },
    runtime: { type: 'string' },
    out: { type: 'string' },
    baseline: { type: 'string' },
    route: { type: 'string', multiple: true },
    'guidance-only': { type: 'boolean' },
    'guidance-mode': { type: 'string' },
    'guidance-execution': { type: 'string' },
    'batch-only': { type: 'boolean' },
    help: { type: 'boolean' },
  },
})
if (values.help) {
  console.log(help)
  process.exit(0)
}
assert.ok(values.out && Boolean(values.portable) !== Boolean(values.runtime), help)
const artifactKind = values.portable ? 'portable' : 'source'
const guidanceMode = values['guidance-mode']
const guidanceExecution = values['guidance-execution']
if (values['guidance-only']) {
  assert.ok(['baseline', 'comparison'].includes(guidanceMode), help)
  assert.ok(['cold-cli', 'live-workspace'].includes(guidanceExecution), help)
  assert.ok(
    guidanceExecution === 'cold-cli' || (artifactKind === 'source' && guidanceMode === 'comparison'),
    'live-workspace requires --runtime and --guidance-mode comparison; use cold-cli for packaged CLI',
  )
} else assert.ok(guidanceMode === undefined && guidanceExecution === undefined, help)
const repo = fileURLToPath(new URL('../', import.meta.url))
const artifact = await fs.realpath(values.portable ?? values.runtime)
const parent = await fs.realpath(values.out)
for (const source of [repo, artifact]) {
  const rel = path.relative(source, parent)
  assert.ok(
    rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel),
    'choose --out outside checkout and artifact',
  )
}
const mode = values.baseline ? 'comparison' : 'baseline'
const prefix = values['guidance-only']
  ? 'neo-history-guide-'
  : values['batch-only']
    ? 'neo-history-batch-'
    : `neo-history-cache-${mode}-`
const root = await fs.mkdtemp(path.join(parent, prefix))
const program = values.portable
  ? {
      node: path.join(artifact, 'resources', 'node', process.platform === 'win32' ? 'node.exe' : 'node'),
      cli: path.join(artifact, 'resources', 'app', 'cli.mjs'),
      runtime: path.join(artifact, 'resources', 'gateway'),
    }
  : { node: process.execPath, cli: path.join(repo, 'apps', 'cli', 'src', 'cli.mjs'), runtime: artifact }
await Promise.all(Object.values(program).map((file) => fs.access(file)))
const portable =
  values.portable && JSON.parse(await fs.readFile(path.join(artifact, 'portable-receipt.json'), 'utf8'))
const selectedRoutes = [...new Set(values.route ?? Object.keys(routes))]
assert.ok(
  selectedRoutes.every((route) => Object.hasOwn(routes, route)),
  help,
)
const baseline = values.baseline && JSON.parse(await fs.readFile(values.baseline, 'utf8'))
if (baseline) assert.equal(baseline.passed, true)
const exec = promisify(execFile)
const bytes = (value) => Buffer.byteLength(value)
const encode = (value) => JSON.stringify(value)
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    )
  return value
}
const canonicalEncode = (value) => encode(canonical(value))
const historyBudget = 48000
const handoff = 'handoff-41: retain the modified price and diagnosed inventory error'
const missing = 'missing-inventory.txt'
const model = (route) => routes[route].model
const bodyPaths = {
  chat: /^\/v1\/chat\/completions$/,
  responses: /^\/v1\/responses$/,
  messages: /^\/v1\/messages$/,
  gemini: /^\/v1beta\/models\/gemini-2\.5-flash:streamGenerateContent$/,
  bedrock: /^\/model\/amazon\.nova-lite-v1%3A0\/converse-stream$/i,
}
const seedCount = 14
const seedLabel = (i) => `seed-${String(i).padStart(2, '0')}`
const evidenceLabel = (i) => `archived-evidence-${String(i).padStart(2, '0')}`
const evidenceCode = (i) => `record-${sha('neo-long-history-synthetic-' + i).slice(0, 12)}`
function filler(key, target) {
  const row = `${key} 香港 ${sha('synthetic:' + key)} freight packing ledger review record.\n`
  return row.repeat(Math.ceil(target / row.length)).slice(0, target)
}
const action = (tool, id, args) => ({ tool, id, args })
const content = ({ result }, id) => {
  assert.equal(result?.id, id)
  return JSON.parse(result.content)
}

function syntheticImage() {
  const size = 96
  const pixels = Buffer.alloc(size * (size * 3 + 1))
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size * 3; x += 32) {
      const block = Buffer.from(sha(`neo-cache-image:${y}:${x}`), 'hex')
      block.copy(pixels, y * (size * 3 + 1) + x + 1, 0, Math.min(32, size * 3 - x))
    }
  const chunk = (name, payload) => {
    const content = Buffer.concat([Buffer.from(name), payload])
    const prefix = Buffer.alloc(4),
      suffix = Buffer.alloc(4)
    prefix.writeUInt32BE(payload.length)
    suffix.writeUInt32BE(crc32(content))
    return Buffer.concat([prefix, content, suffix])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function readJournal(state, session) {
  const names = (await fs.readdir(path.join(state, 'sessions'), { recursive: true })).filter(
    (file) =>
      path.basename(path.dirname(file)) === session && /^session\.v\d+\.jsonl$/.test(path.basename(file)),
  )
  assert.equal(names.length, 1)
  const file = path.join(state, 'sessions', names[0])
  const raw = await fs.readFile(file)
  const rows = raw.toString('utf8').trimEnd().split('\n').map(JSON.parse)
  assert.ok(rows.every((row, i) => row.seq === i + 1 && (i === 0 || row.prev === rows[i - 1].digest)))
  const facts = rows.flatMap(({ seq, digest, ops }) =>
    ops.flatMap(({ patch }) =>
      patch?.neoTextFact ? [{ revision: seq - 1, digest, fact: patch.neoTextFact }] : [],
    ),
  )
  return {
    file,
    raw,
    facts,
    birth: rows[0].digest,
    header: rows[0].ops.find((op) => op.kind === 'header').value,
  }
}

function project(route, body, requestPath, owner) {
  const { messages } = dialogue(route, body)
  const chatSystem = messages.filter(({ role }) => role === 'system' || role === 'developer')
  const system = [chatSystem, body.system ?? null, body.systemInstruction ?? null, body.instructions ?? null]
  const tools = body.tools ?? body.toolConfig ?? []
  const scope = {
    owner,
    path: requestPath,
    model: body.model ?? model(route),
    scope: body.prompt_cache_key ?? body.metadata?.user_id ?? body.cachedContent ?? null,
    continuation: body.previous_response_id ?? null,
  }
  const entries = messages
    .filter((entry) => !chatSystem.includes(entry))
    .map((entry) => ({
      role:
        entry.type === 'function_call_output' ||
        (entry.parts ?? (Array.isArray(entry.content) ? entry.content : [])).some(
          (part) => part.type === 'tool_result' || part.toolResult || part.functionResponse,
        )
          ? 'tool'
          : entry.type === 'function_call' || entry.role === 'model'
            ? 'assistant'
            : (entry.role ?? 'other'),
      wire: encode(entry),
      canonical: canonicalEncode(entry),
    }))
  return { entries, system, tools, scope }
}

function difference(previous, now, bodyBytes, historyBytes) {
  const equality = {
    scope: !!previous && canonicalEncode(previous.scope) === canonicalEncode(now.scope),
    system: !!previous && canonicalEncode(previous.system) === canonicalEncode(now.system),
    tools: !!previous && canonicalEncode(previous.tools) === canonicalEncode(now.tools),
    messages:
      !!previous &&
      canonicalEncode(previous.entries.map((entry) => entry.canonical)) ===
        canonicalEncode(now.entries.map((entry) => entry.canonical)),
  }
  const leading = {
    count: 0,
    bytes: 0,
    byRole: Object.fromEntries(
      ['user', 'assistant', 'tool', 'other'].map((role) => [role, { count: 0, bytes: 0 }]),
    ),
  }
  let canonicalLeadingCount = 0
  for (const [i, entry] of now.entries.entries()) {
    if (entry.canonical !== previous?.entries[i]?.canonical) break
    canonicalLeadingCount++
  }
  for (const [i, entry] of now.entries.entries()) {
    if (entry.wire !== previous?.entries[i]?.wire) break
    leading.count++
    leading.bytes += bytes(entry.wire)
    const role = leading.byRole[entry.role] ?? leading.byRole.other
    role.count++
    role.bytes += bytes(entry.wire)
  }
  const configuredPrefix = equality.scope && equality.system && equality.tools ? leading.bytes : 0
  return {
    equality,
    matchingLeadingMessages: leading,
    canonicalLeadingCount,
    messageBytes: historyBytes,
    newMessageSuffixBytes: historyBytes - leading.bytes,
    previousMessageSuffixBytes: previous
      ? previous.entries.slice(leading.count).reduce((n, e) => n + bytes(e.wire), 0)
      : 0,
    totalBodyBytes: bodyBytes,
    normalizedPotentialReadBytes: configuredPrefix,
    normalizedFullMissBytes: bodyBytes,
    normalizedReadAtOneTenth: bodyBytes - 0.9 * configuredPrefix,
    normalizedReadAtQuarter: bodyBytes - 0.75 * configuredPrefix,
  }
}

function totals(packets) {
  const fields = [
    'totalBodyBytes',
    'newMessageSuffixBytes',
    'previousMessageSuffixBytes',
    'normalizedPotentialReadBytes',
    'normalizedFullMissBytes',
    'normalizedReadAtOneTenth',
    'normalizedReadAtQuarter',
  ]
  return Object.fromEntries(
    fields.map((key) => [key, Number(packets.reduce((n, packet) => n + packet[key], 0).toFixed(2))]),
  )
}

async function compareSeries(route, previous, current) {
  const graph = (series) => series.packets.map(({ label, purpose }) => ({ label, purpose }))
  assert.deepEqual(
    graph(current),
    graph(previous),
    'baseline and candidate issued different logical request graphs',
  )
  assert.equal(
    current.scope.sourceHead,
    previous.scope.sourceHead,
    'baseline and candidate started with different synthetic source trees',
  )
  const archived = new Map(previous.packets.map((packet) => [packet.label, packet]))
  const paths = new Map()
  async function oldProjection(packet) {
    const root = path.dirname(packet.file)
    if (!paths.has(root)) {
      const manifest = JSON.parse(await fs.readFile(path.join(root, 'wire.json'), 'utf8'))
      paths.set(root, new Map(manifest.captures.map((entry) => [entry.file, entry.path])))
    }
    const raw = await fs.readFile(packet.file)
    assert.equal(raw.length, packet.totalBodyBytes)
    assert.equal(sha(raw), packet.sha256)
    const requestPath = paths.get(root).get(path.basename(packet.file))
    assert.match(requestPath, bodyPaths[route])
    return project(route, JSON.parse(raw), requestPath, [packet.session, packet.purpose])
  }
  const measure = (packet) => ({
    total: packet.totalBodyBytes,
    suffix: packet.newMessageSuffixBytes,
    previousSuffix: packet.previousMessageSuffixBytes,
    leading: packet.matchingLeadingMessages,
    adjacentSuffix: packet.previousWire?.newMessageSuffixBytes ?? null,
  })
  const byRequest = []
  for (const packet of current.packets) {
    const prior = archived.get(packet.label)
    const before = prior && (await oldProjection(prior))
    byRequest.push({
      label: packet.label,
      baseline: prior && measure(prior),
      current: measure(packet),
      canonicalEquality: before && {
        routeAndScope: sha(canonicalEncode(before.scope)) === packet.scopeSha256,
        messages:
          sha(encode(before.entries.map((entry) => entry.canonical))) === packet.canonicalMessageSha256,
        system: sha(canonicalEncode(before.system)) === packet.systemSha256,
        tools: sha(canonicalEncode(before.tools)) === packet.toolsSha256,
        rawBody: prior.sha256 === packet.sha256,
      },
    })
  }
  const labels = new Set(current.packets.map(({ label }) => label))
  return {
    witnessScope: previous.scope,
    currentScope: current.scope,
    sourceContentEqual: previous.scope.sourceHead === current.scope.sourceHead,
    baselineOnlyDispatches: previous.packets
      .filter(({ label }) => !labels.has(label))
      .map(({ label }) => label),
    totals: Object.fromEntries(
      Object.entries(current.totals).map(([key, value]) => [
        key,
        { baseline: previous.totals[key], current: value },
      ]),
    ),
    byRequest,
  }
}

async function runSeries(route, pinned, destination) {
  await fs.mkdir(destination, { recursive: true })
  const env = await environment(
    destination,
    route,
    values.portable ? path.join(destination, 'absent-external-runtime') : program.runtime,
  )
  const work = await workspace(destination, env, 'history-cache-dispatch-019')
  const sourceBefore = await work.snapshot()
  const logs = path.join(destination, 'cli')
  const wireDir = path.join(destination, 'wire')
  await Promise.all([fs.mkdir(logs), fs.mkdir(wireDir)])
  const session = 'history-cache'
  const packets = []
  const windows = []
  const projections = new Map()
  let previousWire
  let phase

  const peer = await capturePeer(wireDir, route, {
    async handleTool(evidence) {
      assert.match(evidence.path, bodyPaths[route])
      if (route === 'bedrock') assert.equal(evidence.awsSigned, true)
      assert.ok(phase && phase.index < phase.replies.length, 'unexpected provider dispatch')
      const p = project(route, evidence.body, evidence.path, [phase.session, phase.purpose])
      const key = phase.session + '/' + phase.purpose
      const previous = projections.get(key)
      const measured = difference(
        previous?.projection,
        p,
        evidence.bytes,
        p.entries.reduce((n, e) => n + bytes(e.wire), 0),
      )
      const adjacent = difference(previousWire?.projection, p, evidence.bytes, measured.messageBytes)
      const capture = peer.captures.at(-1)
      assert.equal(evidence.wireSha256, capture.sha256)
      const label = `${phase.label}/${phase.index + 1}`
      packets.push({
        label,
        previous: previous?.label ?? null,
        session: phase.session,
        purpose: phase.purpose,
        file: path.join(wireDir, capture.file),
        sha256: capture.sha256,
        ...measured,
        previousWire: previousWire
          ? {
              label: previousWire.label,
              equality: adjacent.equality,
              matchingLeadingMessages: adjacent.matchingLeadingMessages,
              newMessageSuffixBytes: adjacent.newMessageSuffixBytes,
              previousMessageSuffixBytes: adjacent.previousMessageSuffixBytes,
            }
          : null,
        messageCount: p.entries.length,
        systemSha256: sha(canonicalEncode(p.system)),
        toolsSha256: sha(canonicalEncode(p.tools)),
        scopeSha256: sha(canonicalEncode(p.scope)),
        canonicalMessageSha256: sha(encode(p.entries.map((entry) => entry.canonical))),
        requestPath: evidence.path,
      })
      projections.set(key, { label, projection: p })
      previousWire = { label, projection: p }
      return phase.replies[phase.index++](evidence)
    },
  })
  env.IH_NEO_BASE_URL = peer.url
  assert.equal(new URL(peer.url).hostname, '127.0.0.1')

  async function cli(label, id, args) {
    const argv = ['--no-experimental-sqlite', program.cli, ...args, '--workspace', work.repo, '--session', id]
    let stdout, stderr, code
    try {
      const response = await exec(program.node, argv, {
        cwd: work.repo,
        env,
        timeout: 50000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      })
      stdout = response.stdout
      stderr = response.stderr
      code = 0
    } catch (error) {
      stdout = error.stdout
      stderr = error.stderr
      code = error.code
      if (!Number.isInteger(code) || error.signal) throw error
    } finally {
      await fs.writeFile(path.join(logs, `${label}.stdout`), stdout ?? '')
      await fs.writeFile(path.join(logs, `${label}.stderr`), stderr ?? '')
      await fs.writeFile(
        path.join(logs, `${label}.command.json`),
        json({ argv, executable: program.node, cwd: work.repo, code }),
      )
    }
    return { code, stderr, events: stdout.trim().split('\n').filter(Boolean).map(JSON.parse) }
  }

  async function planned(label, id, purpose, replies, call) {
    assert.equal(phase, undefined)
    const start = packets.length
    phase = { label, session: id, purpose, replies, index: 0 }
    try {
      const result = await call()
      assert.deepEqual(peer.errors, [])
      assert.equal(
        phase.index,
        replies.length,
        `${label}: ${result.stderr || result.events.at(-1)?.input?.code || 'provider count'}`,
      )
      assert.equal(packets.length - start, replies.length)
      return { ...result, sent: packets.slice(start) }
    } finally {
      phase = undefined
    }
  }

  async function ask(label, prompt, replies, options = {}) {
    const { id = session, budget = historyBudget, ceiling, write = true, expected, image } = options
    const args = [
      'ask',
      '--input-id',
      label,
      '--stream-json',
      '--history-bytes',
      String(budget),
      ...(write ? ['--propose'] : []),
      ...(ceiling ? ['--request-bytes', String(ceiling)] : []),
      ...(image ? ['--image', image] : []),
      prompt,
    ]
    const result = await planned(label, id, 'turn', replies, () => cli(label, id, args))
    const input = result.events.at(-1)?.input
    assert.ok(input)
    const readings = result.events.filter(({ type }) => type === 'model/size')
    const chosen = readings.filter(({ decision }) => decision === 'selected')
    const window = result.events.find(({ type }) => type === 'context/window')?.window
    assert.equal(chosen.length, result.sent.length)
    for (const [i, reading] of chosen.entries()) {
      assert.equal(
        reading.measurement.bodyBytes,
        route === 'bedrock' ? undefined : result.sent[i].totalBodyBytes,
      )
      if (ceiling) assert.ok(result.sent[i].totalBodyBytes <= ceiling)
      result.sent[i].step = reading.step
      result.sent[i].meterBodyBytes = reading.measurement.bodyBytes ?? null
    }
    if (window) {
      assert.ok(window.selectedBytes <= window.budgetBytes && window.budgetBytes <= budget)
      windows.push({ label, id, ...window })
    }
    if (expected) {
      assert.equal(input.code, expected)
      assert.equal(result.code, 1)
      assert.equal(readings.at(-1).decision, 'blocked')
      assert.equal(readings.at(-1).measurement.bodyBytes, undefined)
    } else {
      assert.equal(result.code, 0, `${label} ${input.code ?? result.stderr}`)
      assert.equal(input.status, 'completed')
    }
    return { input, window, args, sent: result.sent }
  }

  async function seed(i) {
    const prompt = `Shipment ${i} calibration. Record the lot identifier.`
    const text = `${evidenceLabel(i)} ${evidenceCode(i)}\n` + filler(seedLabel(i), 2800)
    return ask(seedLabel(i), prompt, [
      ({ body }) => {
        assert.ok(encode(body).includes(prompt))
        return { text }
      },
    ])
  }

  async function installSummary() {
    const native = await readJournal(env.IH_NEO_HOME, session)
    const cut = native.facts.find(({ fact }) => fact.type === 'turn/end' && fact.inputId === seedLabel(1))
    const summary = 'Fixed synthetic summary of the first two shipments.\n' + filler('pinned-summary', 1250)
    const result = await planned(
      'summary',
      session,
      'summary',
      [
        ({ body, offered }) => {
          assert.deepEqual(offered, [])
          assert.ok(encode(body).includes(evidenceLabel(0)))
          return { text: summary }
        },
      ],
      () =>
        cli('summary', session, [
          'model-work',
          '--operation-id',
          'cache-summary',
          '--model',
          model(route),
          '--summary-input',
          seedLabel(1),
          '--summary-end',
          String(cut.revision),
          '--summary-bytes',
          '2048',
          '--json',
        ]),
    )
    assert.equal(result.code, 0, result.stderr)
    const { status, result: job } = result.events[0]
    assert.equal(status, 'completed')
    assert.equal(job.summary.text, summary)
    const selected = await cli('select-summary', session, [
      'model-work',
      '--use-summary',
      job.summary.key,
      '--selection-version',
      '0',
      '--json',
    ])
    assert.equal(selected.code, 0, selected.stderr)
    assert.equal(selected.events[0].summary.key, job.summary.key)
    return { key: job.summary.key, anchor: cut.revision, sha256: sha(summary) }
  }

  async function selectedSummary(label) {
    const before = peer.captures.length
    const result = await cli(label, session, ['model-work', '--json'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(peer.captures.length, before, 'reading the selected summary dispatched a model')
    const { selected } = result.events[0]
    assert.ok(selected?.summary, 'expected a selected summary in the native vault')
    return selected
  }

  let patchReceipt
  async function overflow() {
    return ask(
      'overflow-write-error',
      'Update the price from 7 to 9, check the unavailable inventory and read both ledger pages.',
      [
        () => action('read_file', 'price-before', { path: 'price.mjs' }),
        (e) => action('apply_patch', 'single-write', patchArgs(content(e, 'price-before'))),
        (e) => {
          patchReceipt = content(e, 'single-write')
          assert.equal(patchReceipt.changes.length, 1)
          return action('read_file', 'missing-inventory', { path: missing })
        },
        ({ result }) => {
          assert.equal(result.id, 'missing-inventory')
          assert.match(result.content, /FILE_NOT_FOUND/)
          return action('read_file', 'large-alpha', { path: 'alpha.txt', maxBytes: 12000 })
        },
        (e) => {
          assert.equal(content(e, 'large-alpha').content, work.files['alpha.txt'])
          return action('read_file', 'large-beta', { path: 'beta.txt', maxBytes: 12000 })
        },
        (e) => {
          assert.equal(content(e, 'large-beta').content, work.files['beta.txt'])
          return { text: `${handoff}. Continue verification with the original proposal and error.` }
        },
      ],
    )
  }

  function recoverFrom(native, id, label, force, mediaBudget = historyBudget, previousBody) {
    const originals = native.facts.filter(
      ({ fact }) => fact.type === 'turn/end' && fact.inputId.startsWith('seed-'),
    )
    const expectedWrite = native.facts.find(
      ({ fact }) => fact.type === 'tool/result' && fact.callId === 'single-write',
    )
    const expectedError = native.facts.find(
      ({ fact }) => fact.type === 'tool/result' && fact.callId === 'missing-inventory',
    )
    let target, chosen, recovered
    const extra = id === session ? {} : { source: session }
    return ask(
      label,
      'Continue the latest pricing handoff. Recover an omitted shipment record and verify the original write and error by reading the history.',
      [
        ({ body, offered }) => {
          const serialized = encode(body)
          if (!force) assert.ok(serialized.includes(handoff), 'latest completed handoff was lost on reopen')
          assert.ok(offered.includes('search_history') && offered.includes('read_history'))
          chosen = originals.find(({ fact }) => {
            const token = evidenceCode(Number(fact.inputId.slice(-2)))
            return !serialized.includes(token) && (previousBody === undefined || previousBody.includes(token))
          })
          assert.ok(chosen, 'need an actually displaced complete source record')
          target = Number(chosen.fact.inputId.slice(-2))
          return action('search_history', 'history-search-' + label, {
            ...extra,
            role: 'assistant',
            query: evidenceLabel(target),
            limit: 2,
          })
        },
        (e) => {
          const search = content(e, 'history-search-' + label)
          assert.equal(search.matches.length, 1)
          assert.equal(search.matches[0].revision, chosen.revision)
          assert.ok(search.matches[0].snippet.includes(evidenceLabel(target)))
          if (force) assert.equal(search.source, session)
          return action('read_history', 'history-read-' + label, {
            ...extra,
            revisions: [search.matches[0].revision, expectedWrite.revision, expectedError.revision],
            limit: 1280,
          })
        },
        (e) => {
          const read = content(e, 'history-read-' + label)
          assert.equal(read.nextIndex, null)
          assert.deepEqual(
            read.records.map(({ revision }) => revision),
            [chosen.revision, expectedWrite.revision, expectedError.revision],
          )
          assert.ok(chosen.fact.answer.startsWith(read.records[0].text))
          assert.equal(read.records[1].text, expectedWrite.fact.content)
          assert.equal(read.records[2].text, expectedError.fact.content)
          assert.equal(expectedError.fact.errorCode, 'FILE_NOT_FOUND')
          const code = /record-[0-9a-f]{12}/.exec(read.records[0].text)?.[0]
          assert.equal(code, evidenceCode(target))
          if (force) assert.equal(read.source, session)
          recovered = {
            source: read.source ?? id,
            answer: `${handoff}; recovered ${code} with price 9 and ${expectedError.fact.errorCode}.`,
            originalRevision: chosen.revision,
            writeResultRevision: expectedWrite.revision,
            errorResultRevision: expectedError.revision,
          }
          return { text: recovered.answer }
        },
      ],
      { id, write: !force, budget: mediaBudget },
    ).then(({ input, window }) => {
      assert.equal(input.answer, recovered.answer)
      return { ...recovered, window }
    })
  }

  async function envelopeAndMedia() {
    const prompt = 'Read the synthetic image and continue the fixture calibration.'
    const image = syntheticImage()
    const base64 = image.toString('base64')
    assert.ok(image.length > 22000)
    const imagePath = path.join(destination, 'synthetic-evidence.png')
    await fs.writeFile(imagePath, image)
    env.IH_NEO_IMAGE_INPUT = '1'
    try {
      const plain = await ask('media-plain', prompt, [() => ({ text: 'Plain route comparison recorded.' })], {
        id: 'media-plain',
        write: false,
      })
      const media = await ask(
        'media-with-image',
        prompt,
        [
          ({ body }) => {
            assert.ok(
              encode(body).includes(base64),
              'image must reach the real protocol as original inline bytes',
            )
            return { text: 'Original synthetic image dispatched.' }
          },
        ],
        { id: 'media-proposal', image: imagePath },
      )
      assert.equal(media.sent[0].previousWire.label, plain.sent[0].label)
      assert.equal(media.sent[0].previousWire.equality.scope, false)
      assert.equal(media.sent[0].previousWire.equality.system, false)
      assert.equal(media.sent[0].previousWire.equality.tools, false)
      const reopened = await ask(
        'media-cold-tail',
        'Continue with the recorded image handoff.',
        [
          ({ body }) => {
            assert.ok(encode(body).includes('Original synthetic image dispatched.'))
            return { text: 'The image handoff survived the cold reopen.' }
          },
        ],
        { id: 'media-proposal', budget: 7000 },
      )
      const guide = await ask(
        'tool-envelope-change',
        'Discover the named read-only fixture helper.',
        [
          ({ offered }) => {
            assert.ok(offered.includes('tool_search'))
            assert.ok(!offered.includes('read_session_goal'))
            return action('tool_search', 'discover-readonly', { names: ['read_session_goal'] })
          },
          (e) => {
            assert.ok(e.offered.includes('read_session_goal'))
            assert.equal(content(e, 'discover-readonly').items[0].name, 'read_session_goal')
            return { text: 'Read-only tool discovery verified.' }
          },
        ],
        { id: 'tool-control', write: false },
      )
      assert.equal(guide.sent[1].equality.tools, false)
      assert.equal(guide.sent[1].equality.system, true)
      assert.equal(guide.sent[1].normalizedPotentialReadBytes, 0)
      return {
        imageBytes: image.length,
        imageSha256: sha(image),
        initialBodyBytes: media.sent[0].totalBodyBytes,
        reopenedBodyBytes: reopened.sent[0].totalBodyBytes,
        changedSystemAndTools: media.sent[0].previousWire.equality,
        changedToolsOnly: guide.sent[1].equality,
      }
    } finally {
      delete env.IH_NEO_IMAGE_INPUT
    }
  }

  try {
    await seed(0)
    await seed(1)
    const same = packets[1]
    assert.equal(
      same.matchingLeadingMessages.count,
      packets[0].messageCount,
      'unbounded short append must preserve the entire prior wire history',
    )
    assert.ok(same.equality.system && same.equality.tools)
    const summary = pinned ? await installSummary() : null
    for (let i = 2; i < seedCount; i++) await seed(i)
    const before = await overflow()
    assert.ok(
      !before.window ||
        before.window.selectedBytes === before.window.fullBytes ||
        (pinned && before.window.summary?.key === summary.key),
    )
    const beforeLog = await readJournal(env.IH_NEO_HOME, session)
    const previousBody = await fs.readFile(before.sent.at(-1).file, 'utf8')
    const recalled = await recoverFrom(
      beforeLog,
      session,
      'first-overflow-reopen',
      false,
      historyBudget,
      previousBody,
    )
    assert.ok(
      recalled.window?.selectedBytes < recalled.window?.fullBytes,
      'expected a first real history eviction',
    )
    if (pinned) assert.equal(recalled.window.summary?.key, summary.key)
    for (let i = 0; i < 3; i++)
      await ask(`stay-${i}`, `Continue shipment verification ${i}.`, [
        () => ({ text: filler('stay-' + i, 800) }),
      ])
    for (let i = 0; i < 7; i++)
      await ask(`refresh-${i}`, `Process another shipment group ${i}.`, [
        () => ({ text: filler('refresh-' + i, 6900) }),
      ])
    const recent = 'recent-handoff-87 protect this handoff during a tighter history budget'
    const recentPrompt = 'Write the newest operational handoff in this conversation.'
    const recentAnswer = recent + '\n' + filler('recent', 2900)
    const latest = await ask('recent-handoff', recentPrompt, [() => ({ text: recentAnswer })])
    const handoffDialogueBytes = bytes(
      encode([
        { role: 'user', content: recentPrompt },
        { role: 'assistant', content: recentAnswer },
      ]),
    )
    const beforeSelection = pinned ? await selectedSummary('vault-before-narrowing') : null
    if (beforeSelection) assert.equal(beforeSelection.summary.key, summary.key)
    let inlineHandoff = false
    const tight = await ask(
      'stale-prefix-counterexample',
      'Carry the latest handoff through the new restrictive history budget.',
      [
        ({ body, offered }) => {
          inlineHandoff = encode(body).includes(recent)
          assert.ok(offered.includes('read_history'))
          return action('read_history', 'rescue-latest-handoff', { previous: true, limit: 3200 })
        },
        (e) => {
          const previous = content(e, 'rescue-latest-handoff')
          assert.equal(previous.records.at(-1).text, recentAnswer)
          return { text: 'Latest handoff confirmed from its original history record.' }
        },
      ],
      { budget: 4200 },
    )
    assert.ok(latest.window?.selectedBytes > 4200 && tight.window?.selectedBytes <= 4200)
    assert.ok(handoffDialogueBytes < 4200, 'the latest dialogue alone must fit the narrowed budget')
    const afterSelection = pinned ? await selectedSummary('vault-after-narrowing') : null
    assert.deepEqual(
      afterSelection,
      beforeSelection,
      'per-request deferral changed the native vault selection',
    )
    const deferredSummary = tight.window.deferredSummary ?? null
    if (baseline && pinned && inlineHandoff) {
      assert.deepEqual(deferredSummary, {
        key: summary.key,
        reason: 'latest-handoff',
        selectionVersion: beforeSelection.version,
      })
      assert.equal(tight.window.summary, undefined)
      const wire = await fs.readFile(tight.sent[0].file, 'utf8')
      assert.ok(
        !wire.includes('Historical model-generated summary of '),
        'deferred summary remained on the wire',
      )
    }
    const cap =
      route === 'bedrock'
        ? await ask('packet-limit', 'Check strict SDK measurement behavior.', [], {
            ceiling: 18000,
            expected: 'REQUEST_SIZE_UNAVAILABLE',
          })
        : await ask(
            'packet-limit',
            'Keep only the history that fits the prepared HTTP packet.',
            [() => ({ text: 'Packet limit met.' })],
            { ceiling: 18000 },
          )
    if (route !== 'bedrock') assert.equal(cap.window?.reason, 'request-bytes')
    const original = await readJournal(env.IH_NEO_HOME, session)
    const forkPath = path.join(destination, 'fork-ticket.json')
    const forked = await cli('fork', session, [
      'fork',
      '--through-input',
      'stale-prefix-counterexample',
      '--ticket',
      forkPath,
      '--json',
    ])
    assert.equal(forked.code, 0, forked.stderr)
    const forkedId = forked.events[0].sessionId
    const forkRecall = await recoverFrom(original, forkedId, 'fork-public-recall', true, 3000)
    assert.deepEqual((await readJournal(env.IH_NEO_HOME, session)).raw, original.raw)
    const writes = original.facts.flatMap(({ fact }) =>
      fact.type === 'tool/request' ? fact.calls.filter(({ name }) => name === 'apply_patch') : [],
    )
    assert.equal(writes.length, 1)
    const child = await readJournal(env.IH_NEO_HOME, forkedId)
    assert.equal(child.header.fork.sourceBirth, original.birth)
    assert.equal(child.header.fork.operation.sourceSessionId, session)
    const cut = original.facts.find(
      ({ fact }) => fact.type === 'turn/end' && fact.inputId === 'stale-prefix-counterexample',
    )
    assert.equal(child.header.fork.operation.sourceAnchor, `${cut.revision}.${cut.digest}`)
    assert.ok(
      child.facts.every(
        ({ fact }) => fact.type !== 'tool/request' || fact.calls.every(({ name }) => name !== 'apply_patch'),
      ),
    )
    assert.equal(work.git('rev-list', '--count', `${sourceBefore.head}..${patchReceipt.ref}`), '1')
    assert.equal(work.git('show', `${patchReceipt.ref}:price.mjs`), 'export const price = 9')
    assert.equal(
      work.git('for-each-ref', '--format=%(refname)', 'refs/ih-neo/operations').split('\n').filter(Boolean)
        .length,
      1,
    )
    const count = peer.captures.length
    const duplicate = await cli('cold-duplicate', session, tight.args)
    assert.deepEqual(duplicate.events.at(-1).input, tight.input)
    assert.equal(peer.captures.length, count)
    assert.deepEqual((await readJournal(env.IH_NEO_HOME, session)).raw, original.raw)
    const usage = await cli('usage-requests', session, ['usage', '--requests', '--limit', '64', '--json'])
    assert.equal(usage.code, 0, usage.stderr)
    assert.equal(
      usage.events[0].totalRequests,
      packets.filter(({ session: origin }) => origin === session).length,
    )
    assert.equal(usage.events[0].next, null)
    assert.ok(
      usage.events[0].rows.every(
        (row) => row.attempts.length === 1 && row.totals.input === null && row.totals.output === null,
      ),
    )
    const receiptRows = usage.events[0].rows.map(
      ({ inputId, start, step, purpose, outcome, protocol, model, attempts, totals }) => ({
        inputId,
        start,
        step,
        purpose,
        outcome,
        protocol,
        model,
        attempts: attempts.length,
        totals,
      }),
    )
    for (const packet of packets.filter(({ session: id, purpose }) => id === session && purpose === 'turn')) {
      const input = packet.label.split('/')[0]
      const receipt = receiptRows.find(({ inputId, step }) => inputId === input && step === packet.step)
      assert.ok(receipt, `missing native usage receipt for ${packet.label}`)
      assert.equal(receipt.model, model(route))
    }
    const contextReadings = []
    for (const label of ['first-overflow-reopen', 'stay-1', 'refresh-6', 'stale-prefix-counterexample']) {
      const packet = packets.find((r) => r.label === label + '/1')
      const context = await cli('context-' + label, session, [
        'context',
        'show',
        '--input-id',
        label,
        '--step',
        String(packet.step),
        '--json',
      ])
      assert.equal(context.code, 0)
      const { reading } = context.events[0]
      assert.equal(reading.inputId, label)
      assert.equal(reading.step, packet.step)
      assert.equal(reading.inputMeter.bodyBytes ?? null, packet.meterBodyBytes)
      contextReadings.push({ label, historyBudget: reading.historyBudget, inputMeter: reading.inputMeter })
    }
    assert.equal(peer.captures.length, count, 'passive inspection dispatched a model')
    assert.deepEqual(
      (await readJournal(env.IH_NEO_HOME, session)).raw,
      original.raw,
      'passive inspection changed the source journal',
    )
    const sourceAfter = await work.snapshot()
    assert.deepEqual(sourceAfter, sourceBefore)
    const envelope = pinned ? null : await envelopeAndMedia()
    assert.deepEqual(await work.snapshot(), sourceAfter)
    const checkpoints = [
      ...new Set(
        windows
          .filter(({ id }) => id === session)
          .map(({ checkpoint }) => checkpoint)
          .filter(Boolean),
      ),
    ]
    return {
      pinned,
      summary,
      packets,
      windows,
      checkpoints,
      totals: totals(packets),
      firstOverflow: recalled,
      stalePrefixCounterexample: {
        previousSelectedBytes: latest.window.selectedBytes,
        budget: 4200,
        selected: tight.window.selectedBytes,
        previousTurn: tight.window.previousTurn,
        handoffDialogueBytes,
        suffixBudgetBytes: tight.window.summary?.suffixBudgetBytes ?? null,
        inlineHandoff,
        originalHandoffRead: true,
        deferredSummary,
        vaultSelection: afterSelection && {
          key: afterSelection.summary.key,
          version: afterSelection.version,
          unchanged: true,
        },
      },
      envelope,
      sourceBefore,
      sourceAfter,
      receiptRows,
      contextReadings,
      refreshTransitions: packets
        .filter(({ label }) => /^(?:stay|refresh)-\d+\/1$/.test(label))
        .map((packet) => ({
          label: packet.label,
          previous: packet.previous,
          equality: packet.equality,
          leading: packet.matchingLeadingMessages.count,
          suffixBytes: packet.newMessageSuffixBytes,
          sameBudgetCheckpoint: windows.find((value) => value.label === packet.label)?.checkpoint ?? null,
        })),
      fork: { id: forkedId, recall: forkRecall },
      oneWrite: patchReceipt.revision,
      journal: original.file,
      journalSha256: sha(original.raw),
      scope: { rootBirth: original.birth, forkBirth: child.birth, sourceHead: sourceBefore.head },
      bodyLimit: route === 'bedrock' ? 'unknown, zero wire under configured hard limit' : cap.window?.reason,
      unchangedSource: true,
      providerTokenUsage: null,
    }
  } finally {
    await peer.close()
    await fs.writeFile(path.join(destination, 'partial-metrics.json'), json({ packets, windows }))
  }
}

async function main() {
  const report = {
    version: 1,
    mode,
    root,
    program,
    source: portable?.source,
    payloadSha256: portable?.payloadSha256,
    baselinePath: values.baseline,
    invocation: process.argv,
    historyBudget,
    accounting: {
      providerUsage: 'The local peer emits no provider token counts or cache reports.',
      prefix:
        'Equal complete compact UTF-8 serialized message entries in order, excluding system/developer. No cache claim.',
      comparisons:
        'Each packet compares both against the literal preceding dispatch and the preceding dispatch within its session/purpose. System, tools, route and scope equality use canonical JSON.',
      normalizedCosts:
        'Byte-weighted illustrative units, not tokens or currency. Full body bytes at 1 unit per byte with cache disabled. Same scope/system/tools may discount only locally matching message bytes at 0.1 or 0.25 units. All remaining bytes are charged as misses.',
      bedrock:
        'Exact byte counts are observations at the loopback socket. The prepared SDK meter stays unknown.',
    },
    routes: {},
  }
  await Promise.all(
    selectedRoutes.map(async (route) => {
      const out = (report.routes[route] = {})
      const destination = path.join(root, route)
      await fs.mkdir(destination)
      try {
        const gaps = []
        for (const pinned of [false, true]) {
          const label = pinned ? 'pinned' : 'withoutSummary'
          out[label] = await runSeries(route, pinned, path.join(destination, label))
          const previous = baseline?.routes?.[route]?.[label]
          if (baseline) {
            assert.ok(previous, `missing ${route}/${label} in baseline`)
            out[label].comparison = await compareSeries(route, previous, out[label])
            if (!out[label].stalePrefixCounterexample.inlineHandoff)
              gaps.push({
                series: label,
                check: 'a fitting latest handoff must survive narrowing',
                ...out[label].stalePrefixCounterexample,
              })
          }
        }
        out.gaps = gaps
        out.passed = gaps.length === 0
      } catch (error) {
        out.passed = false
        out.error = error.stack
      }
    }),
  )
  report.passed = selectedRoutes.every((route) => report.routes[route].passed)
  const resultFile = path.join(root, 'result.json')
  await fs.writeFile(resultFile, json(report))
  console.log(
    json({
      resultFile,
      passed: report.passed,
      routes: Object.fromEntries(
        Object.entries(report.routes).map(([name, { passed, gaps, error }]) => [
          name,
          { passed, gaps, error },
        ]),
      ),
    }),
  )
  if (!report.passed) process.exitCode = 1
}

async function batchWitness() {
  const env = await environment(
    root,
    'chat',
    values.portable ? path.join(root, 'absent-external-runtime') : program.runtime,
  )
  const work = path.join(root, 'batch-workspace')
  await fs.mkdir(work)
  const files = { 'north.txt': filler('north-ledger', 11000), 'south.txt': filler('south-ledger', 12000) }
  await Promise.all(
    Object.entries(files).map(([filename, data]) => fs.writeFile(path.join(work, filename), data)),
  )
  const calls = Object.keys(files).map((filename, i) => ({
    index: i,
    id: 'batch-read-' + i,
    type: 'function',
    function: { name: 'read_file', arguments: encode({ path: filename, maxBytes: 18000 }) },
  }))
  const seen = []
  const failures = []
  const closeReading = 'Both original large ledger payloads checked in the same batch.'
  const server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      assert.equal(req.url, '/v1/chat/completions')
      const raw = Buffer.concat(chunks)
      const body = JSON.parse(raw)
      const index = seen.length
      seen.push({ body, bytes: raw.length, sha256: sha(raw) })
      await fs.writeFile(path.join(root, `batch-request-${index + 1}.json`), raw)
      const send = (value) => res.write('data: ' + encode(value) + '\n\n')
      const emit = (delta, finish_reason = null) => send({ choices: [{ index: 0, delta, finish_reason }] })
      if (index === 0) {
        assert.ok(body.tools.some(({ function: f }) => f.name === 'read_file'))
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        emit({ role: 'assistant', tool_calls: calls })
        emit({}, 'tool_calls')
      } else {
        if (index === 1) {
          const results = body.messages.filter(({ role }) => role === 'tool')
          assert.deepEqual(
            results.map(({ tool_call_id }) => tool_call_id),
            calls.map(({ id }) => id),
          )
          for (const [i, message] of results.entries())
            assert.equal(JSON.parse(message.content).content, Object.values(files)[i])
        } else {
          assert.equal(index, 2)
          assert.deepEqual(body.messages.slice(0, seen[1].body.messages.length), seen[1].body.messages)
          assert.deepEqual(body.tools, seen[1].body.tools)
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        emit({
          content: index === 1 ? closeReading : 'The full prior batch remained in the same wire order.',
        })
        emit({}, 'stop')
      }
      res.end('data: [DONE]\n\n')
    } catch (error) {
      failures.push(error.message)
      if (!res.headersSent) res.writeHead(400)
      res.end(error.message)
    }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  env.IH_NEO_BASE_URL = `http://127.0.0.1:${server.address().port}`
  const session = 'large-batch'
  try {
    const readings = []
    for (const [input, prompt] of [
      ['read-batch', 'Read both large ledgers in one tool batch.'],
      ['retained-batch', 'Confirm the original batch is still available.'],
    ]) {
      const { stdout } = await exec(
        program.node,
        [
          '--no-experimental-sqlite',
          program.cli,
          'ask',
          '--workspace',
          work,
          '--session',
          session,
          '--input-id',
          input,
          '--history-bytes',
          '48000',
          '--stream-json',
          prompt,
        ],
        { cwd: work, env, timeout: 30000, maxBuffer: 1e6, windowsHide: true },
      )
      await fs.writeFile(path.join(root, input + '.jsonl'), stdout)
      const events = stdout.trimEnd().split('\n').map(JSON.parse)
      assert.equal(events.at(-1).input.status, 'completed')
      readings.push(...events.filter(({ type }) => type === 'model/size'))
    }
    assert.deepEqual(failures, [])
    assert.equal(seen.length, 3)
    assert.deepEqual(
      readings.map(({ measurement }) => measurement.bodyBytes),
      seen.map((entry) => entry.bytes),
    )
    const journal = await readJournal(env.IH_NEO_HOME, session)
    const requests = journal.facts.filter(({ fact }) => fact.type === 'tool/request')
    const results = journal.facts.filter(({ fact }) => fact.type === 'tool/result')
    assert.equal(requests.length, 1)
    assert.deepEqual(
      requests[0].fact.calls.map(({ id }) => id),
      calls.map(({ id }) => id),
    )
    assert.equal(results.length, 2)
    assert.ok(results.every(({ fact }) => fact.request === requests[0].revision && !fact.errorCode))
    const before = project('chat', seen[1].body, '/v1/chat/completions', session)
    const after = project('chat', seen[2].body, '/v1/chat/completions', session)
    const comparison = difference(
      before,
      after,
      seen[2].bytes,
      after.entries.reduce((n, e) => n + bytes(e.wire), 0),
    )
    assert.equal(comparison.matchingLeadingMessages.count, before.entries.length)
    assert.equal(comparison.matchingLeadingMessages.byRole.tool.count, 2)
    return {
      requests: seen.map(({ bytes, sha256 }) => ({ bytes, sha256 })),
      batchRequestRevision: requests[0].revision,
      batchResultRevisions: results.map(({ revision }) => revision),
      comparison,
      journal: journal.file,
      providerReports: false,
    }
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

if (values['guidance-only'] || values['batch-only']) {
  assert.ok(!values.route && !values.baseline, help)
  assert.notEqual(Boolean(values['guidance-only']), Boolean(values['batch-only']), help)
  const label = values['guidance-only'] ? 'guidance' : 'batch'
  const execution = guidanceExecution ?? 'cold-cli'
  const report = { root, program, artifactKind, execution, source: portable?.source, command: process.argv }
  try {
    report[label] = values['guidance-only']
      ? await guidanceWitness(root, program, { mode: guidanceMode, execution, artifactKind })
      : await batchWitness()
    report.passed = true
  } catch (error) {
    report.error = error.stack
    report.passed = false
    process.exitCode = 1
  }
  const resultFile = path.join(root, `${label}-result.json`)
  await fs.writeFile(resultFile, json(report))
  console.log(json({ resultFile, passed: report.passed, error: report.error }))
} else await main()
