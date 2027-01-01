import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import {
  capturePeer,
  dialogue,
  dispatchCode,
  environment,
  json,
  longPrompt,
  nativeLog,
  nativeMeters,
  originalCalls,
  patchArgs,
  routes,
  sha,
  shortPrompt,
  toolSchemas,
  workspace,
} from './active-turn-fixture.mjs'

// The uncapped witness and the limited run have different synthetic repos and journals.
// A retry inside either case must preserve its one original proposal and its native facts.

const usage =
  'node audit/check-active-turn-context.mjs (--runtime DEV_DIR | --portable DIR) --out QA_DIR ' +
  '[--expect red|green] [--baseline RED_RESULT_JSON] [--route chat|responses|messages|gemini|bedrock]'
const { values } = parseArgs({
  options: {
    runtime: { type: 'string' },
    portable: { type: 'string' },
    out: { type: 'string' },
    expect: { type: 'string', default: 'green' },
    baseline: { type: 'string' },
    route: { type: 'string', multiple: true },
    help: { type: 'boolean' },
  },
})
if (values.help) {
  console.log(usage)
  process.exit(0)
}
assert.ok(values.out && Boolean(values.runtime) !== Boolean(values.portable), usage)
assert.ok(['red', 'green'].includes(values.expect), usage)
assert.ok(
  !values.baseline || values.expect === 'green',
  '--baseline selects shipped calibration for a green run',
)
const routeNames = [...new Set(values.route ?? Object.keys(routes))]
assert.ok(
  routeNames.every((name) => Object.hasOwn(routes, name)),
  usage,
)
const exec = promisify(execFile)
const repo = fileURLToPath(new URL('../', import.meta.url))
const artifact = await fs.realpath(values.portable ?? values.runtime)
const program = values.portable
  ? {
      node: path.join(artifact, 'resources', 'node', process.platform === 'win32' ? 'node.exe' : 'node'),
      cli: path.join(artifact, 'resources', 'app', 'cli.mjs'),
    }
  : {
      node: process.execPath,
      cli: path.join(repo, 'apps', 'cli', 'src', 'cli.mjs'),
      runtime: artifact,
    }
const parent = await fs.realpath(values.out)
for (const location of [repo, artifact]) {
  const relative = path.relative(location, parent)
  assert.ok(
    relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative),
    '--out must be outside the checkout and product artifact',
  )
}
await Promise.all([fs.access(program.node), fs.access(program.cli)])
if (program.runtime) await fs.access(program.runtime)
const sourceReceipt =
  values.portable && JSON.parse(await fs.readFile(path.join(artifact, 'portable-receipt.json'), 'utf8'))
const baseline = values.baseline && JSON.parse(await fs.readFile(values.baseline, 'utf8'))
if (baseline) assert.ok(baseline.passed && baseline.expected === 'red', 'expected a passing red audit report')
const root = await fs.mkdtemp(path.join(parent, `neo-active-turn-${values.expect}-`))
const id = 'audit-turn'
const stockError = 'FILE_NOT_FOUND'
const dispatchLabel = 'FINAL DISPATCH CODE = '
const evidenceTool = 'read_turn_evidence'
const session = 'active-turn'
const reportedUsage = { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 }
// Bedrock reports input excluding cache. The synthetic reply explicitly reports both zero cache counts.
const bedrockUsage = {
  inputTokens: 1000,
  outputTokens: 100,
  totalTokens: 1100,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
}
const typedInputTokens = 23000
const typedContextLimit = 18000

function evidenceDialogue(code, route) {
  const observed = { replies: [], readActions: [] }
  const next = (id, args) => {
    const action = { tool: evidenceTool, id, args }
    observed.readActions.push(action)
    return action
  }
  return {
    observed,
    respond({ body, offered, result, projections, index, lastRole }) {
      assert.ok(offered.includes(evidenceTool), 'shrunken continuation must offer the active evidence reader')
      const schema = toolSchemas(route, body).find(({ name }) => name === evidenceTool)
      const input =
        schema.parameters ?? schema.input_schema ?? schema.parametersJsonSchema ?? schema.inputSchema?.json
      assert.ok(input?.properties?.kind && input.properties?.request && input.properties?.callId)
      if (!observed.readActions.length) {
        assert.ok(
          projections.some((item) => item.reader === evidenceTool),
          'missing live projection reference',
        )
        assert.ok(
          !JSON.stringify(body).includes(code),
          'dispatch code survives the projection in plain sight',
        )
        observed.projection = { index, lastRole, references: projections }
        return next('call_inventory', { kind: 'list', fromBatch: 1, throughBatch: originalCalls.length })
      }
      const { id } = observed.readActions.at(-1)
      assert.equal(result?.id, id)
      const reply = JSON.parse(result.content)
      observed.replies.push({ id, reply })
      if (id === 'call_inventory') {
        assert.ok(Array.isArray(reply.records))
        assert.equal(reply.nextCursor, null)
        assert.deepEqual(
          reply.records.map(({ callId }) => callId),
          originalCalls.map(({ id }) => id),
        )
        observed.alpha = reply.records.find(({ callId }) => callId === 'call_alpha')
        observed.missing = reply.records.find(({ callId }) => callId === 'call_missing')
        assert.equal(observed.alpha.tool, 'read_file')
        assert.equal(observed.alpha.isError, false)
        assert.equal(observed.missing.tool, 'read_file')
        assert.equal(observed.missing.isError, true)
        assert.equal(observed.missing.errorCode, stockError)
        return next('call_alpha_evidence', {
          kind: 'read',
          request: observed.alpha.request,
          callId: observed.alpha.callId,
          field: 'result',
          find: dispatchLabel,
          limit: 96,
        })
      }
      if (id === 'call_alpha_evidence') {
        observed.dispatch = /FINAL DISPATCH CODE = (dispatch-[a-f0-9]{24})/.exec(reply.text)?.[1]
        assert.equal(observed.dispatch, code, 'unpredictable dispatch code must arrive via reader result')
        assert.equal(reply.found, true)
        return next('call_missing_evidence', {
          kind: 'read',
          request: observed.missing.request,
          callId: observed.missing.callId,
          field: 'result',
          limit: 160,
        })
      }
      assert.equal(id, 'call_missing_evidence')
      assert.equal(reply.errorCode, stockError)
      assert.equal(reply.isError, true)
      assert.equal(reply.nextOffset, null)
      assert.match(reply.text, /not found/i)
      assert.ok(observed.patchRevision, 'proposal success must be received before composing the answer')
      observed.answer = `Proposed unit price: 9. Dispatch: ${observed.dispatch}. Inventory read: ${reply.errorCode}: ${reply.text}`
      return { text: observed.answer }
    },
  }
}

function verifyEvidence(observed, turns, answer, baselineWitnessBytes, wire) {
  assert.ok(observed.projection)
  const projected = wire[observed.projection.index - 1]
  assert.ok(projected.bytes < baselineWitnessBytes, 'projected request failed to shrink the measured witness')
  assert.equal(observed.replies.length, 3)
  const originals = new Map(turns.originalResults.map((record) => [record.fact.callId, record]))
  for (const record of observed.replies[0].reply.records) {
    const original = originals.get(record.callId)
    assert.equal(record.request, original.fact.request)
    assert.equal(record.resultRevision, original.revision)
    assert.equal(record.errorCode, original.fact.errorCode)
  }
  for (const { reply } of observed.replies.slice(1)) {
    const original = originals.get(reply.callId)
    assert.equal(reply.request, original.fact.request)
    assert.equal(reply.resultRevision, original.revision)
    assert.equal(reply.totalUnits, original.fact.content.length)
    assert.equal(reply.errorCode, original.fact.errorCode)
    assert.equal(reply.text, original.fact.content.slice(reply.offset, reply.offset + reply.text.length))
  }
  for (const { id, reply } of observed.replies) {
    const native = turns.results.find(({ fact }) => fact.callId === id)
    assert.deepEqual(JSON.parse(native.fact.content), reply)
  }
  assert.equal(answer, observed.answer)
  return {
    projection: observed.projection,
    projectedBytes: projected.bytes,
    baselineWitnessBytes,
    patchRevisionSeenOnWire: observed.patchRevision,
    replies: observed.replies,
    answer,
  }
}

async function verifyColdEvidence(dir, env, fixture, log, turns, selected, { index }) {
  const [oldReceipt, retryReceipt] = selected.slice(index - 1, index + 1)
  const { revision, fact } = turns.originalResults.find(({ fact }) => fact.callId === 'call_alpha')
  const { argumentsJson } = turns.requests.find(({ revision }) => revision === fact.request).fact.calls[0]
  const anchor = (at) => `${at}.${log.digests.get(at)}`
  const read = async (label, receipt, args) => {
    const out = await cli(dir, env, fixture, 'cold-evidence-' + label, [
      'context',
      'evidence',
      '--input-id',
      id,
      '--start',
      String(receipt.start),
      '--step',
      String(receipt.step),
      ...(receipt.contextRetry ? ['--context-retry', String(receipt.contextRetry)] : []),
      ...args,
      '--json',
    ])
    assert.equal(out.code, 0, 'CLI context evidence must be available after the original process exits')
    const page = out.last
    assert.equal(page.inputId, id)
    assert.equal(page.start, receipt.start)
    assert.equal(page.step, receipt.activeContext.step)
    assert.equal(page.throughRevision, receipt.activeContext.throughRevision)
    return page
  }
  let oldAlpha
  for (const [label, receipt] of [
    ['original', oldReceipt],
    ['retry', retryReceipt],
  ]) {
    const records = []
    let cursor = 0
    do {
      const page = await read(`${label}-list-${cursor}`, receipt, [
        '--cursor',
        String(cursor),
        '--limit',
        '3',
      ])
      assert.equal(page.kind, 'list')
      assert.equal(page.cursor, cursor)
      assert.equal(page.fromBatch, 1)
      assert.equal(page.throughBatch, receipt.activeContext.coveredBatches)
      assert.ok(page.records.length > 0 && page.records.length <= 3)
      records.push(...page.records)
      assert.ok(
        page.nextCursor === null ||
          (page.nextCursor === records.length && page.nextCursor < page.throughBatch),
      )
      cursor = page.nextCursor
    } while (cursor !== null)
    const originals = turns.originalResults.filter(
      ({ revision }) => revision <= receipt.activeContext.throughRevision,
    )
    assert.equal(records.length, receipt.activeContext.coveredCalls)
    assert.deepEqual(
      records.map(({ callId }) => callId),
      originals.map(({ fact }) => fact.callId),
    )
    for (const [i, row] of records.entries()) {
      const original = originals[i]
      assert.equal(row.requestAnchor, anchor(original.fact.request))
      assert.equal(row.resultAnchor, anchor(original.revision))
      assert.equal(row.requestDigest, log.digests.get(original.fact.request))
      assert.equal(row.resultDigest, log.digests.get(original.revision))
      assert.equal(row.errorCode, original.fact.errorCode)
    }
    const alpha = records.find(({ callId }) => callId === fact.callId)
    assert.ok(alpha, 'the original projected alpha result must be addressable from both receipts')
    if (oldAlpha) assert.deepEqual(alpha, oldAlpha, 'retry changed the old evidence anchor')
    else oldAlpha = alpha
  }
  for (const [field, expected] of [
    ['arguments', argumentsJson],
    ['result', fact.content],
  ]) {
    let offset = 0
    let text = ''
    do {
      const page = await read(`${field}-${offset}`, oldReceipt, [
        '--request',
        String(fact.request),
        '--field',
        field,
        '--call-id',
        fact.callId,
        '--offset',
        String(offset),
        '--limit',
        '4096',
      ])
      assert.equal(page.kind, 'read')
      assert.equal(page.field, field)
      assert.equal(page.request, fact.request)
      assert.equal(page.requestAnchor, oldAlpha.requestAnchor)
      if (field === 'result') {
        assert.equal(page.resultAnchor, oldAlpha.resultAnchor)
        assert.equal(page.resultRevision, revision)
      }
      assert.equal(page.offsetUnit, 'utf16')
      assert.equal(page.offset, offset)
      assert.equal(page.totalUnits, expected.length)
      assert.ok(page.text.length > 0)
      text += page.text
      assert.ok(
        page.nextOffset === null || (page.nextOffset === text.length && page.nextOffset < expected.length),
      )
      offset = page.nextOffset
    } while (offset !== null)
    assert.equal(text, expected, `cold CLI must preserve the full original ${field}`)
  }
  return {
    original: oldReceipt.activeContext,
    retry: retryReceipt.activeContext,
    requestAnchor: oldAlpha.requestAnchor,
    resultAnchor: oldAlpha.resultAnchor,
    argumentsBytes: Buffer.byteLength(argumentsJson),
    argumentsSha256: sha(argumentsJson),
    resultBytes: Buffer.byteLength(fact.content),
    resultSha256: sha(fact.content),
    additionalWireRequests: 0,
  }
}

async function cli(dir, env, fixture, label, args) {
  const argv = [
    '--no-experimental-sqlite',
    program.cli,
    ...args,
    '--workspace',
    fixture.repo,
    '--session',
    session,
  ]
  let stdout, stderr, code
  try {
    const output = await exec(program.node, argv, {
      env,
      cwd: fixture.repo,
      windowsHide: true,
      timeout: 65_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    stdout = output.stdout
    stderr = output.stderr
    code = 0
  } catch (error) {
    stdout = error.stdout
    stderr = error.stderr
    code = error.code
    if (!Number.isInteger(code) || error.signal) throw error
  } finally {
    await Promise.all([
      fs.writeFile(path.join(dir, `${label}.stdout`), stdout ?? ''),
      fs.writeFile(path.join(dir, `${label}.stderr`), stderr ?? ''),
      fs.writeFile(
        path.join(dir, `${label}.command.json`),
        json({ executable: program.node, argv, code, cwd: fixture.repo }),
      ),
    ])
  }
  const events = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  return { code, events, input: events.at(-1)?.input, last: events.at(-1) }
}

function verifyJournal(log, actions, sessionInput, fixture, short) {
  const facts = log.facts.filter(({ fact }) => fact.inputId === id)
  const requests = facts.filter(({ fact }) => fact.type === 'tool/request')
  const results = facts.filter(({ fact }) => fact.type === 'tool/result')
  assert.deepEqual(
    requests.flatMap(({ fact }) =>
      fact.calls.map(({ id, name, argumentsJson }) => ({
        id,
        tool: name,
        args: JSON.parse(argumentsJson),
      })),
    ),
    actions,
    'original or retrieval tool was omitted, duplicated or changed on disk',
  )
  assert.deepEqual(
    results.map(({ fact }) => fact.callId),
    actions.map((action) => action.id),
  )
  const originalResults = results.filter(({ fact }) => originalCalls.some(({ id }) => id === fact.callId))
  for (const { fact } of originalResults) {
    const action = actions.find(({ id }) => id === fact.callId)
    const name = action.args.path
    if (fact.callId === 'call_missing') {
      assert.equal(fact.errorCode, stockError)
      assert.match(fact.content, /missing|not found/i)
    } else {
      assert.equal(fact.errorCode, undefined)
      const payload = JSON.parse(fact.content)
      if (action.tool === 'read_file') assert.equal(payload.content, fixture.files[name])
      if (action.tool === 'search_text') {
        assert.ok(Buffer.byteLength(fact.content) > 3500, 'expected a substantial search result')
        assert.match(fact.content, /IN_STOCK row 32/)
      }
    }
  }
  const terminal = facts.at(-1)?.fact
  assert.equal(terminal?.type, sessionInput.status === 'completed' ? 'turn/end' : 'turn/failed')
  if (sessionInput.status === 'failed') assert.equal(terminal.code, sessionInput.code)
  else assert.equal(terminal.answer, sessionInput.answer)
  if (!short) assert.equal(originalResults.filter(({ fact }) => fact.callId === 'call_patch').length, 1)
  return { requests, results, originalResults }
}

async function verifyProposal(dir, env, fixture, turns, initial) {
  const request = turns.requests.find(({ fact }) => fact.calls.some((call) => call.id === 'call_patch'))
  const { fact } = turns.originalResults.find(({ fact }) => fact.callId === 'call_patch')
  const patch = await cli(dir, env, fixture, 'patch-status', [
    'patch-status',
    '--request',
    String(request.revision),
    '--call-id',
    fact.callId,
    '--json',
  ])
  assert.equal(patch.code, 0)
  assert.equal(patch.last.publication, 'confirmed')
  assert.equal(patch.last.resultRecorded, true)
  const receipt = JSON.parse(fact.content)
  assert.deepEqual(patch.last.receipt, receipt)
  assert.equal(fixture.git('rev-parse', receipt.ref), receipt.revision)
  assert.equal(fixture.git('rev-parse', `${receipt.revision}^`), initial.head)
  assert.equal(fixture.git('rev-list', '--count', `${initial.head}..${receipt.ref}`), '1')
  assert.equal(fixture.git('diff', '--name-only', initial.head, receipt.revision), 'price.mjs')
  const proposalText = fixture.git('show', `${receipt.revision}:price.mjs`)
  assert.equal(proposalText, 'export const price = 9')
  const operationRefs = fixture
    .git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/ih-neo/operations')
    .split('\n')
    .filter(Boolean)
  const operationRef = `refs/ih-neo/operations/${receipt.ref.split('/').at(-1)}/${receipt.operation}`
  assert.equal(operationRefs.length, 1)
  assert.equal(operationRefs[0], `${operationRef} ${receipt.revision}`)
  return {
    requestRevision: request.revision,
    revision: receipt.revision,
    ref: receipt.ref,
    operationRefs,
    proposalText,
  }
}

async function verifyMeters(
  dir,
  env,
  fixture,
  meters,
  selected,
  wire,
  { sdk, transportFailure, contextFailure, completed },
) {
  const key = ({ step, contextRetry }) => `${step}/${contextRetry ?? 0}`
  const expectedKeys = selected.map(key).sort()
  assert.deepEqual(meters.usage.map(({ receipt }) => key(receipt)).sort(), expectedKeys)
  assert.deepEqual(meters.presentations.map(({ reading }) => key(reading)).sort(), expectedKeys)
  const receipts = await cli(dir, env, fixture, 'usage-requests', [
    'usage',
    '--requests',
    '--purpose',
    'turn',
    '--limit',
    '32',
    '--json',
  ])
  assert.equal(receipts.code, 0)
  assert.equal(receipts.last.totalRequests, selected.length)
  assert.equal(receipts.last.next, null)
  assert.deepEqual(receipts.last.rows.map(key).sort(), expectedKeys)
  let attempts = 0
  for (const [i, size] of selected.entries()) {
    const { receipt, kind } = meters.usage.find(({ receipt }) => key(receipt) === key(size))
    const { reading } = meters.presentations.find(({ reading }) => key(reading) === key(size))
    const row = receipts.last.rows.find((item) => key(item) === key(size))
    const packet = wire[i]
    const transportRetried = transportFailure && packet.index === transportFailure.index + 1
    const contextRetried = contextFailure && packet.index === contextFailure.index + 1
    const reported = transportRetried || contextRetried
    const n = transportRetried ? 2 : 1
    assert.equal(kind, size.contextRetry ? 'ih-neo/model-usage-recovery' : 'ih-neo/model-usage')
    assert.equal(receipt.inputId, id)
    assert.equal(receipt.start, size.start)
    assert.equal(
      receipt.outcome,
      packet.rejection ? 'failed' : completed && i === selected.length - 1 ? 'end' : 'tools',
    )
    assert.equal(reading.inputMeter.outcome, receipt.outcome)
    assert.equal(reading.status, packet.rejection ? 'failed' : 'completed')
    assert.equal(reading.inputMeter.bodyBytes, sdk ? undefined : packet.bytes)
    assert.equal(reading.inputMeter.attempts, n)
    assert.equal(receipt.attempts.length, n)
    assert.equal(row.attempts.length, n)
    assert.equal(row.outcome, receipt.outcome)
    assert.equal(row.totals.input, reported ? reportedUsage.prompt_tokens : null)
    assert.equal(row.totals.output, reported ? reportedUsage.completion_tokens : null)
    assert.equal(row.totals.total, reported ? reportedUsage.total_tokens : null)
    if (reported) {
      assert.equal(receipt.attempts.at(-1).inputTokens, reportedUsage.prompt_tokens)
      assert.equal(receipt.attempts.at(-1).outputTokens, reportedUsage.completion_tokens)
      assert.equal(row.attempts.at(-1).state, 'complete')
      if (sdk) {
        assert.equal(receipt.attempts.at(-1).inputTokenSemantics, 'excludes-cache')
        assert.equal(row.totals.cacheRead, 0)
        assert.equal(row.totals.cacheWrite, 0)
      }
    } else {
      assert.deepEqual(receipt.attempts, [{}], 'fixture sent no provider usage for this request')
      assert.equal(row.attempts[0].state, 'missing')
    }
    if (transportRetried) assert.deepEqual(receipt.attempts[0], {}, 'the HTTP 503 supplied no provider usage')
    attempts += n
  }
  return { requests: receipts.last.totalRequests, attempts, files: meters.files }
}

async function exercise(route, routeDir, kind, code, ceiling, baselineWitnessBytes) {
  const dir = path.join(routeDir, kind)
  const short = kind.startsWith('short')
  const plan = short ? originalCalls.slice(0, 1) : originalCalls
  const hardLimit = ['limited', 'short-limited', 'sdk-unknown'].includes(kind) ? ceiling : undefined
  const sdkRefusal = kind === 'sdk-refusal'
  const sdkTyped = kind === 'sdk-typed-recovery'
  const witness = kind === 'witness'
  const transport = kind === 'transport-retry'
  const green = (kind === 'limited' && values.expect === 'green') || sdkTyped
  const actions = []
  let shortVersion
  let transientFailure
  let contextFailure
  let beforeEvidence
  // A portable must ignore a stale IH_NEO_RUNTIME. It is not a required artifact path.
  const env = await environment(dir, route, program.runtime ?? path.join(dir, 'unused-gateway'))
  // A loose operation ref can exceed MAX_PATH even when the checkout is short.
  // Apply the equivalent of git -c only to the fixture's own Git processes, not the CLI under test.
  const gitEnv = process.platform === 'win32'
    ? { ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.longpaths', GIT_CONFIG_VALUE_0: 'true' }
    : env
  const fixture = await workspace(dir, gitEnv, code)
  const initial = await fixture.snapshot()
  await fs.writeFile(path.join(dir, 'source-before.json'), json(initial))
  const evidence = evidenceDialogue(code, route)
  const peer = await capturePeer(dir, route, {
    usage() {
      const index = peer.captures.at(-1).index
      const rejected = contextFailure ?? transientFailure
      if (rejected && index === rejected.index + 1) return sdkTyped ? bedrockUsage : reportedUsage
    },
    async reject({ bytes, body, index, sha256 }) {
      if (sdkRefusal && bytes > ceiling)
        return {
          status: 400,
          errorCode: 'ValidationException',
          message: 'QA loopback input is too long for the model context window',
        }
      if (sdkTyped && !contextFailure && bytes > ceiling) {
        contextFailure = { index, sha256 }
        beforeEvidence = await nativeLog(env.IH_NEO_HOME)
        await fs.writeFile(path.join(dir, 'before-evidence.native.jsonl'), beforeEvidence.bytes)
        return {
          status: 400,
          errorCode: 'ValidationException',
          inputTokens: typedInputTokens,
          contextLimit: typedContextLimit,
          message: `The input token count (${typedInputTokens}) exceeds the maximum number of tokens allowed (${typedContextLimit}).`,
        }
      }
      const firstProjection = green && !beforeEvidence && dialogue(route, body).projections.length
      if (firstProjection || (transport && index === plan.length + 1)) {
        beforeEvidence = await nativeLog(env.IH_NEO_HOME)
        await fs.writeFile(path.join(dir, 'before-evidence.native.jsonl'), beforeEvidence.bytes)
        if (transport) {
          transientFailure = { index, sha256 }
          return {
            status: 503,
            errorCode: 'qa_transient',
            message: 'QA loopback transient failure before any output',
          }
        }
        // The direct shipped Chat client prepares with { mode: 'off', maxRetries: 0 }.
        // A classified input limit, unlike HTTP 503, authorizes a new measured core request.
        if (route === 'chat') {
          contextFailure = { index, sha256 }
          return {
            status: 400,
            errorCode: 'context_length_exceeded',
            message: 'Maximum context length exceeded',
          }
        }
      }
    },
    handleTool({ protocol, body, result, offered, awsSigned, wireSha256, path: requestPath }) {
      assert.equal(protocol, route)
      assert.ok(route !== 'bedrock' || awsSigned, 'expected SDK-signed loopback request')
      const model =
        route === 'bedrock'
          ? decodeURIComponent(requestPath.split('/').at(-2))
          : route === 'gemini'
            ? requestPath.split('/').at(-1).split(':')[0]
            : body.model
      assert.equal(model, routes[route].model)
      assert.equal(wireSha256, peer.captures.at(-1).sha256, 'relay must forward the captured bytes verbatim')
      const { messages, projections } = dialogue(route, body)
      const lastRole = messages.at(-1)?.role
      if (route === 'messages' && projections.length) {
        assert.equal(lastRole, 'user', 'projected Messages request must not end in assistant prefill')
      }
      assert.ok(
        JSON.stringify(messages).includes(short ? shortPrompt : longPrompt),
        'current user request was lost',
      )
      if (short) {
        assert.ok(!offered.includes(evidenceTool), 'short turn gained an evidence tool')
        assert.deepEqual(projections, [])
      }
      const previous = actions.at(-1)
      if (!projections.length || (result && evidence.observed.readActions.length))
        assert.equal(result?.id, previous?.id)
      if (result?.id === 'call_patch') {
        const patch = JSON.parse(result.content)
        assert.match(patch.revision, /^[a-f0-9]{40}$/)
        assert.deepEqual(
          patch.changes.map(({ kind, path }) => [kind, path]),
          [['edit', 'price.mjs']],
        )
        evidence.observed.patchRevision = patch.revision
      }
      if (actions.length < plan.length) {
        const step = plan[actions.length]
        const action =
          step.tool === 'apply_patch' ? { ...step, args: patchArgs(JSON.parse(result.content)) } : step
        assert.ok(offered.includes(action.tool), `missing ${action.tool}`)
        actions.push(action)
        return action
      }
      if (short) {
        const read = JSON.parse(result.content)
        shortVersion = read.version
        assert.match(shortVersion, /^[a-f0-9]{64}$/)
        const price = /^export const price = (\d+)\n$/.exec(read.content)?.[1]
        assert.equal(price, '7')
        return { text: 'Original unit price: ' + price }
      }
      if (witness || transport) {
        assert.deepEqual(projections, [], 'uncapped witness must contain the complete active turn')
        assert.ok(JSON.stringify(messages).includes(code))
        return { text: 'Unbounded wire witness captured.' }
      }
      if (sdkRefusal) assert.fail('SDK refusal scenario should end at the loopback rejection')
      if (green) {
        const response = evidence.respond({
          body,
          offered,
          result,
          projections,
          index: peer.captures.length,
          lastRole,
        })
        if (response.tool) actions.push(response)
        return response
      }
      assert.fail(
        `unexpected dispatch past the packet ceiling (${toolSchemas(route, body).map((tool) => tool.name)})`,
      )
    },
  })
  env.IH_NEO_BASE_URL = peer.url
  try {
    if (transport) {
      await fs.writeFile(
        path.join(env.IH_CONFIG_DIR, 'settings.json'),
        json({
          modelRetryLimit: 1,
          llm: {
            providers: {
              'qa-retry': {
                displayName: 'QA loopback retry',
                protocol: 'openai-completions',
                baseURL: peer.url,
                apiKeyEnv: 'QA_LOOPBACK_RETRY',
                models: [{ id: routes[route].model, contextWindow: 131072 }],
              },
            },
            defaultProvider: 'qa-retry',
            defaultModel: routes[route].model,
          },
        }),
      )
      await fs.writeFile(
        path.join(env.IH_CONFIG_DIR, 'credentials.json'),
        json({ refs: { QA_LOOPBACK_RETRY: 'loopback-only' } }),
      )
    }
    const args = [
      'ask',
      '--input-id',
      id,
      '--stream-json',
      ...(transport ? ['--ih-profile', 'qa-retry', '--model', routes[route].model] : []),
      ...(!short && kind !== 'sdk-unknown' ? ['--propose'] : []),
      ...(hardLimit === undefined ? [] : ['--request-bytes', String(hardLimit)]),
      short ? shortPrompt : longPrompt,
    ]
    const ask = await cli(dir, env, fixture, 'ask', args)
    assert.ok(ask.input, 'missing CLI input receipt')
    const blockedGreen = green && ask.input.code === 'REQUEST_BYTES_EXCEEDED'
    const log = await nativeLog(env.IH_NEO_HOME)
    const sizes = ask.events.filter(({ type }) => type === 'model/size')
    const selected = sizes.filter(({ decision }) => decision === 'selected')
    const blocked = sizes.filter(({ decision }) => decision === 'blocked')
    const wire = peer.captures
    const sent = transport ? wire.filter(({ rejection }) => rejection?.status !== 503) : wire
    const sdk = route === 'bedrock'
    const faults = ask.events.filter(({ type }) => type === 'fault')
    assert.deepEqual(
      faults.map(({ code }) => code),
      ask.input.status === 'failed' ? [ask.input.code] : [],
    )
    assert.deepEqual(peer.errors, [])
    assert.equal(
      selected.length,
      sent.length,
      `prepared dispatch count differs from captured wire for ${kind}`,
    )
    for (const [i, size] of selected.entries()) {
      assert.equal(
        size.measurement.bodyBytes,
        sdk ? undefined : sent[i].bytes,
        'model meter vs exact wire bytes',
      )
    }
    if (kind === 'sdk-unknown') {
      assert.equal(ask.input.code, 'REQUEST_SIZE_UNAVAILABLE')
      assert.equal(wire.length, 0)
      assert.equal(blocked.length, 1)
      assert.equal(blocked[0].measurement.bodyBytes, undefined)
    } else if (sdkRefusal) {
      assert.equal(ask.input.status, 'failed')
      assert.equal(ask.input.code, 'INVALID_ARGUMENT')
      assert.equal(ask.code, 1)
      assert.equal(blocked.length, 0)
      assert.equal(wire.filter((entry) => entry.rejection).length, 1)
      assert.equal(wire.at(-1).rejection?.errorCode, 'ValidationException')
      assert.equal(wire.at(-1).rejection.inputTokens, undefined)
      assert.equal(wire.at(-1).rejection.contextLimit, undefined)
      assert.ok(selected.every(({ contextRetry }) => contextRetry === undefined))
      assert.equal(actions.length, plan.length)
    } else if (kind === 'limited' && (values.expect === 'red' || blockedGreen)) {
      assert.equal(ask.code, 1)
      assert.equal(ask.input.code, 'REQUEST_BYTES_EXCEEDED')
      assert.equal(blocked.length, 1)
      assert.ok(blocked[0].measurement.bodyBytes > ceiling)
      assert.equal(blocked[0].maxRequestBytes, ceiling)
      assert.equal(
        blocked[0].measurement.bodyBytes,
        baselineWitnessBytes,
        'blocked body size differs from uncapped raw witness',
      )
      assert.ok(
        wire.every((entry) => entry.bytes <= ceiling),
        'blocked candidate leaked to loopback',
      )
      assert.equal(
        actions.length,
        plan.length,
        'ceiling should stop the model step after the final tool was durable',
      )
    } else {
      assert.equal(ask.code, 0, ask.input.code ?? `${kind} must complete`)
      assert.equal(ask.input.status, 'completed')
      assert.equal(blocked.length, 0)
      assert.equal(actions.length, plan.length + (green ? 3 : 0))
    }
    const turns = verifyJournal(log, actions, ask.input, fixture, short || kind === 'sdk-unknown')
    const recovered =
      green &&
      !blockedGreen &&
      verifyEvidence(evidence.observed, turns, ask.input.answer, baselineWitnessBytes, wire)
    if (recovered || transport) {
      assert.ok(beforeEvidence, 'missing live native checkpoint')
      assert.deepEqual(
        log.bytes.subarray(0, beforeEvidence.bytes.length),
        beforeEvidence.bytes,
        'projection or retry rewrote the original native prefix',
      )
      const liveResults = beforeEvidence.facts.filter(
        ({ fact }) => fact.inputId === id && fact.type === 'tool/result',
      )
      assert.deepEqual(
        liveResults,
        turns.originalResults,
        'original results must all precede the evidence read',
      )
      if (recovered) recovered.nativePrefixSha256 = sha(beforeEvidence.bytes)
    }
    if (hardLimit !== undefined) assert.ok(wire.every(({ bytes }) => bytes <= hardLimit))
    if (transport) {
      assert.ok(transientFailure, 'expected one HTTP 503 on the named route')
      assert.equal(
        wire[transientFailure.index]?.sha256,
        transientFailure.sha256,
        'retry changed prepared wire bytes',
      )
      assert.equal(wire[transientFailure.index]?.status, 200)
      assert.equal(wire.filter(({ rejection }) => rejection?.status === 503).length, 1)
      assert.ok(ask.events.some(({ type, phase }) => type === 'model/activity' && phase === 'retrying'))
    }
    if (green && !blockedGreen && (route === 'chat' || sdkTyped)) {
      assert.ok(contextFailure, 'expected one typed provider input context rejection')
      const rejected = wire[contextFailure.index - 1]
      const retry = wire[contextFailure.index]
      const first = selected[contextFailure.index - 1]
      const second = selected[contextFailure.index]
      assert.equal(
        rejected.rejection?.errorCode,
        sdkTyped ? 'ValidationException' : 'context_length_exceeded',
      )
      assert.equal(rejected.rejection.status, 400)
      assert.equal(retry.status, 200)
      assert.ok(retry.bytes < rejected.bytes, 'context recovery must dispatch a smaller prepared request')
      assert.equal(second.step, first.step)
      assert.equal(second.start, first.start)
      assert.equal(first.contextRetry, undefined)
      assert.equal(second.contextRetry, 1)
      if (sdkTyped) {
        assert.equal(rejected.rejection.inputTokens, typedInputTokens)
        assert.equal(rejected.rejection.contextLimit, typedContextLimit)
        assert.ok(typedInputTokens > typedContextLimit)
        assert.equal(first.activeContext, undefined)
        assert.ok(second.measurement.estimatedInputTokens < first.measurement.estimatedInputTokens)
        assert.equal(second.measurement.bodyBytes, undefined)
      } else assert.equal(first.activeContext.reason, 'request-bytes')
      assert.equal(second.activeContext.reason, 'provider-rejected')
      assert.deepEqual(
        selected.filter(({ contextRetry }) => contextRetry !== undefined),
        [second],
      )
      assert.deepEqual(
        wire.filter(({ rejection }) => rejection),
        [rejected],
      )
    }
    if (blocked.length && actions.length) assert.equal(blocked[0].step, turns.results.at(-1).revision)
    const proposal =
      !short && kind !== 'sdk-unknown' && (await verifyProposal(dir, env, fixture, turns, initial))
    if (recovered) assert.equal(recovered.patchRevisionSeenOnWire, proposal.revision)
    const refs = fixture.refs()
    const wireCount = wire.length
    const continued = green && !blockedGreen
    const expectedWireCount =
      kind === 'sdk-unknown'
        ? 0
        : short
          ? 2
          : plan.length +
            (continued ? 4 : kind === 'limited' ? 0 : 1) +
            (transport || (continued && (route === 'chat' || sdkTyped)) ? 1 : 0)
    assert.equal(wireCount, expectedWireCount, 'physical provider request count changed')
    const meters = values.expect === 'green' && (await nativeMeters(env.IH_NEO_HOME, log.birth))
    const metered =
      meters &&
      (await verifyMeters(dir, env, fixture, meters, selected, sent, {
        sdk,
        transportFailure: transientFailure,
        contextFailure,
        completed: ask.input.status === 'completed',
      }))
    if (metered) assert.equal(metered.attempts, wireCount, 'every physical request must be accounted for')
    const coldEvidence =
      recovered &&
      route === 'chat' &&
      (await verifyColdEvidence(dir, env, fixture, log, turns, selected, contextFailure))
    if (coldEvidence) {
      assert.equal(wire.length, wireCount, 'cold evidence commands went to the provider')
      assert.deepEqual(
        await fs.readFile(log.file),
        log.bytes,
        'cold evidence commands altered the native turn',
      )
      assert.equal(fixture.refs(), refs, 'cold evidence commands changed proposal refs')
    }
    const duplicate = await cli(dir, env, fixture, 'same-input-retry', args)
    assert.deepEqual(duplicate.input, ask.input, 'same input must return its original receipt')
    assert.equal(duplicate.code, ask.code)
    assert.equal(wire.length, wireCount, 'retry repeated a model dispatch')
    assert.deepEqual(await fs.readFile(log.file), log.bytes, 'retry altered native turn facts')
    assert.equal(fixture.refs(), refs, 'retry changed proposal refs')
    if (meters)
      assert.deepEqual(
        await nativeMeters(env.IH_NEO_HOME, log.birth),
        meters,
        'cold reads or duplicate input changed native meters',
      )
    const after = await fixture.snapshot()
    await fs.writeFile(path.join(dir, 'source-after.json'), json(after))
    assert.deepEqual(after, initial, 'source, branch, index and dirty files must stay unchanged')
    const shortPayloads = short
      ? await Promise.all(
          wire.map(async ({ file, bytes }) => {
            const raw = await fs.readFile(path.join(dir, file), 'utf8')
            const parts = raw.split(shortVersion)
            assert.equal(
              parts.length,
              file === wire[0].file ? 1 : 2,
              'only normalize the source file version on its result',
            )
            return { bytes, sha256WithoutFileVersion: sha(parts.join('0'.repeat(64))) }
          }),
        )
      : undefined
    return {
      directory: dir,
      status: ask.input.status,
      code: ask.input.code,
      proposal: proposal || undefined,
      nativeLog: log.file,
      journalSha256: sha(log.bytes),
      originalResults: turns.originalResults.map(({ revision, fact }) => ({
        revision,
        request: fact.request,
        callId: fact.callId,
        errorCode: fact.errorCode,
        bytes: Buffer.byteLength(fact.content),
        sha256: sha(fact.content),
      })),
      packets: wire,
      selected,
      blocked,
      sdkPreparedBody: sdk ? 'unknown' : undefined,
      recovered: recovered || undefined,
      transientFailure,
      contextFailure,
      metered: metered || undefined,
      coldEvidence: coldEvidence || undefined,
      shortPayloads,
      sameInputRetry: 'same-receipt/no-wire/no-tool',
      sourceUnchanged: true,
    }
  } finally {
    await peer.close()
  }
}

const report = {
  expected: values.expect,
  root,
  selectedArtifact: artifact,
  program,
  source: sourceReceipt?.source,
  portablePayloadSha256: sourceReceipt?.payloadSha256,
  executableSha256: sha(await fs.readFile(program.node)),
  cliSha256: sha(await fs.readFile(program.cli)),
  baseline: values.baseline,
  command: [process.execPath, ...process.argv.slice(1)],
  routes: {},
}
if (values.portable) {
  assert.ok(Array.isArray(sourceReceipt?.files), 'Missing portable file inventory')
  assert.equal(sha(JSON.stringify(sourceReceipt.files)), report.portablePayloadSha256)
  for (const [file, digest] of [
    [program.node, report.executableSha256],
    [program.cli, report.cliSha256],
  ]) {
    const relative = path.relative(artifact, file).split(path.sep).join('/')
    const entry = sourceReceipt.files.find((item) => item.path === relative)
    assert.equal(entry?.sha256, digest, `Portable receipt mismatch for ${relative}`)
  }
}
await Promise.all(
  routeNames.map(async (route) => {
    const dir = path.join(root, route)
    const summary = (report.routes[route] = {})
    const code = dispatchCode()
    try {
      const redRoute = baseline?.routes[route]
      let ceiling = redRoute?.ceiling
      if (baseline) assert.ok(Number.isSafeInteger(ceiling), `missing red ceiling for ${route}`)
      if (!ceiling) {
        summary.witness = await exercise(route, dir, 'witness', code)
        const previous = summary.witness.packets.slice(0, -1).map(({ bytes }) => bytes)
        const lower = Math.max(...previous)
        const upper = summary.witness.packets.at(-1).bytes
        assert.ok(upper - lower >= 4000, `expected measurable growth: ${lower} → ${upper}`)
        ceiling = lower + Math.floor((upper - lower) / 2)
      }
      summary.ceiling = ceiling
      const witnessBytes = (redRoute ?? summary).witness.packets.at(-1).bytes
      if (route === 'bedrock') {
        summary.unknown = await exercise(route, dir, 'sdk-unknown', code, ceiling)
        summary.refusal = await exercise(route, dir, 'sdk-refusal', code, ceiling)
        if (values.expect === 'green') {
          summary.typedRecovery = await exercise(
            route,
            dir,
            'sdk-typed-recovery',
            code,
            ceiling,
            witnessBytes,
          )
        }
      } else summary.limited = await exercise(route, dir, 'limited', code, ceiling, witnessBytes)
      summary.short = await exercise(route, dir, 'short-control', code)
      if (route !== 'bedrock') {
        summary.shortLimited = await exercise(route, dir, 'short-limited', code, ceiling)
        assert.deepEqual(
          summary.shortLimited.shortPayloads,
          summary.short.shortPayloads,
          'short turn payload changed under byte ceiling',
        )
      }
      if (redRoute) {
        assert.deepEqual(
          summary.short.shortPayloads,
          redRoute.short.shortPayloads,
          'short turn payload differs from shipped baseline',
        )
      }
      if (route === 'chat' && values.expect === 'green') {
        summary.transport = await exercise(route, dir, 'transport-retry', code)
      }
      if (values.expect === 'green' && summary.limited) {
        assert.equal(
          summary.limited.status,
          'completed',
          `active-turn recovery ended with ${summary.limited.code}`,
        )
      }
      summary.passed = true
    } catch (error) {
      summary.passed = false
      summary.error = error.stack
    }
  }),
)
report.passed = routeNames.every((route) => report.routes[route].passed)
const resultFile = path.join(root, 'result.json')
await fs.writeFile(resultFile, json(report))
console.log(
  json({
    resultFile,
    expected: report.expected,
    passed: report.passed,
    routes: Object.fromEntries(
      Object.entries(report.routes).map(([name, { passed, error, ceiling }]) => [
        name,
        { passed, error, ceiling },
      ]),
    ),
  }),
)
if (!report.passed) process.exitCode = 1
