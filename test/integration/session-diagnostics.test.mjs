import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../../apps/desktop/src/host.mjs'
import { setModelRuntimeFactoryForTest } from '../../packages/local-session/src/model-runtime-host.mjs'

const native = process.env.IH_AUDIT_GATEWAY
const test = it.skipIf(!native)
const sessionId = 'diagnostics'
const selection = { profile: 'PRIVATE_CANARY_DIAGNOSTICS_PROFILE', model: 'PRIVATE_CANARY_DIAGNOSTICS_MODEL' }
const text = {
  input: 'PRIVATE_CANARY_ADMITTED_INPUT',
  draft: 'PRIVATE_CANARY_UNSENT_DRAFT',
  model: 'PRIVATE_CANARY_PROVISIONAL_MODEL_TEXT',
  toolArgs: 'PRIVATE_CANARY_TOOL_ARGUMENT',
  toolValue: 'PRIVATE_CANARY_TOOL_VALUE',
  malformed: 'PRIVATE_CANARY_MALFORMED_NATIVE_RECORD',
}
const fingerprint = 'e'.repeat(64)
const reportFields = [
  'schema',
  'observer',
  'queuedCount',
  'active',
  'queueDormant',
  'hold',
  'composer',
  'draftReceipt',
  'modelStage',
  'fault',
  'completedWork',
].sort()
const safeFaults = [
  'unknown',
  'admission',
  'session',
  'journal',
  'observer',
  'host',
  'model',
  'tool',
  'tool-timeout',
  'tool-outcome-unconfirmed',
  'unclassified',
]
const until = (action) => vi.waitFor(action, { timeout: 7000, interval: 20 })
const eventCall = (id, name) => ({ type: 'tool_call', call: { id, name, args: { target: text.toolArgs } } })
const append = (log, neoTextFact) => log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

function safe(report, { sdk = false } = {}) {
  expect(report).toEqual(expect.objectContaining({ schema: 1, observer: expect.any(String) }))
  expect(Object.keys(report).sort()).toEqual(reportFields)
  expect(
    Object.values(report).every(
      (value) => value === null || ['string', 'number', 'boolean'].includes(typeof value),
    ),
  ).toBe(true)
  expect(safeFaults).toContain(report.fault)
  expect(['empty', 'editing', 'attempted', 'unknown']).toContain(report.composer)
  expect(report.completedWork).toBe('not-checked')
  if (sdk) expect(report.composer).toBe('unknown')
  const publicJson = JSON.stringify(report)
  for (const canary of [...Object.values(text), ...Object.values(selection), fingerprint])
    expect(publicJson).not.toContain(canary)
  return report
}

function unavailable(report) {
  expect(report).toMatchObject({
    observer: 'unavailable',
    queuedCount: null,
    active: 'unknown',
    queueDormant: null,
    hold: 'unknown',
    draftReceipt: 'unknown',
    modelStage: 'unknown',
  })
}

async function fixture(t, { proposal = false, stream, tools = [], mount } = {}) {
  const root =
    process.env.IH_SESSION_DIAGNOSTICS_TEST_ROOT ?? process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir()
  const scratch = await mkdtemp(path.join(root, 'neo-session-diagnostics-'))
  const home = path.join(scratch, 'state')
  const workspace = path.join(scratch, 'primary')
  const requests = [],
    invocations = [],
    releases = [],
    hosts = [],
    workspaces = []
  const gate = () => {
    const value = Promise.withResolvers()
    releases.push(value.resolve)
    return value
  }
  t.onTestFinished(async () => {
    releases.forEach((release) => release())
    try {
      for (const host of hosts) await host.close()
      for (const ws of workspaces) await ws.close()
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  })
  await mkdir(workspace)
  if (proposal) {
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Diagnostics QA',
          '-c',
          'user.email=fixture@local.invalid',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'core.hooksPath=' + path.join(scratch, 'empty-hooks'),
          ...args,
        ],
        { cwd: workspace, windowsHide: true },
      )
    git('init', '--quiet', '--template=')
    await writeFile(path.join(workspace, 'fixture.txt'), 'Synthetic workspace fixture.\n')
    git('add', '--', 'fixture.txt')
    git('commit', '--quiet', '-m', 'Fixture')
  }

  const fromNative = createRequire(path.join(native, 'cli', 'package.json'))
  const runtime = {
    async load(entry) {
      return import(pathToFileURL(fromNative.resolve('@i-harness/' + entry)).href)
    },
  }
  const restoreRuntime = setModelRuntimeFactoryForTest(async () => ({
    async resolveModel() {
      return {
        status: 'ready',
        binding: {
          providerId: selection.profile,
          modelId: selection.model,
          protocol: 'openai-compatible',
          contextMetadata: { identityCoverage: 'complete', bindingConfigFingerprint: fingerprint },
          client: {
            async *stream(request) {
              const number = requests.push(request)
              if (stream) yield* stream({ request, number, gate })
              else yield { type: 'end' }
            },
          },
        },
      }
    },
    async directory() {
      return [{ id: selection.profile, configured: true, models: [{ id: selection.model }] }]
    },
  }))
  t.onTestFinished(restoreRuntime)
  const toolPackages = tools.length
    ? [
        {
          id: 'diagnostics-synthetic-tools',
          tools,
          mount() {
            return {
              execute(name, args, context, operation) {
                invocations.push({ name, operation })
                return mount({ name, args, context, operation, gate, scratch })
              },
            }
          },
        },
      ]
    : []
  const options = { home, runtime, toolPackages }
  async function sdk(directory = workspace) {
    const result = await localWorkspace(directory, options)
    workspaces.push(result)
    return result
  }
  async function desktop(directory = workspace, id = sessionId) {
    const notices = []
    const host = await createDesktopHost(
      { ...options, workspace: directory, propose: proposal, session: id, ...selection },
      (notice) => notices.push(notice),
    )
    hosts.push(host)
    const request = (method, params) => host.request(method, { sessionId: id, ...params })
    return { notices, request, diagnostics: (query) => request('diagnostics/read', query) }
  }
  return { scratch, home, workspace, sdk, desktop, requests, invocations }
}

async function seed(ws, id, { input = true } = {}) {
  const birth = await withResource(await ws.location(id).writer(false), async (log) => {
    if (input) await append(log, { type: 'input/admitted', inputId: 'seeded', text: text.input })
    return log.records()[0].digest
  })
  return { birth, generation: await generationAt(ws, id) }
}

async function generationAt(ws, id) {
  const storage = ws.storage
  return path.join(ws.root, id, `session.v${storage.COMMIT_LOG_GENERATION}.jsonl`)
}

async function artifacts(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const files = []
  for (const entry of entries) {
    const file = path.join(entry.parentPath, entry.name)
    const relative = path.relative(root, file)
    // Native snapshot lease bookkeeping is outside the conversation data under test.
    if (relative.split(path.sep).includes('.i-harness-locks')) continue
    files.push([relative, entry.isDirectory() ? 'directory' : sha(await readFile(file))])
  }
  return files.sort(([a], [b]) => a.localeCompare(b))
}

test('reports one active model dispatch and seven queued inputs without opening the local composer to SDK readers', async (t) => {
  let finishModel
  const f = await fixture(t, {
    async *stream({ number, gate, request }) {
      if (number === 1) {
        const held = gate()
        finishModel = held.resolve
        request.onStreamActivity?.('response-start')
        yield { type: 'text/chunk', text: text.model }
        await held.promise
      }
      yield { type: 'end' }
    },
  })
  const ws = await f.sdk()
  const host = await f.desktop()
  await host.request('open')
  await host.request('submit', { inputId: 'live-input', text: text.input, selection })
  await until(() => expect(host.notices.some((notice) => notice.type === 'assistant/chunk')).toBe(true))
  for (let i = 0; i < 7; i++) {
    expect(
      await host.request('submit', { inputId: 'queued-' + i, text: text.input + i, selection }),
    ).toMatchObject({ status: 'queued' })
  }
  const { birth } = await host.request('open')
  expect(birth).toMatch(/^[a-f0-9]{64}$/)
  const generation = await generationAt(ws, sessionId)
  const original = await readFile(generation)
  const matched = { inputId: 'queued-0', text: text.input + '0', selection, attemptBirth: birth }
  const changed = { ...matched, text: text.draft }
  const missing = { ...changed, inputId: 'not-admitted' }
  const journal = safe(await ws.diagnostics(sessionId, { birth, draft: matched }), { sdk: true })
  const live = safe(await host.diagnostics({ birth, draft: matched, composer: 'attempted' }))
  for (const report of [journal, live]) {
    expect(report.queuedCount).toBe(7)
    expect(report.active).toBe('started')
  }
  expect(journal.queueDormant).toBeNull()
  expect(live.queueDormant).toBe(false)
  expect(journal.observer).toBe('journal-only')
  expect(journal.modelStage).toBe('unknown')
  expect(live).toMatchObject({ observer: 'live', composer: 'attempted', draftReceipt: 'matched' })
  expect(live.modelStage).not.toEqual(journal.modelStage)
  expect(live.draftReceipt).toEqual(journal.draftReceipt)
  const different = safe(await host.diagnostics({ birth, draft: changed, composer: 'editing' }))
  const absent = safe(await host.diagnostics({ birth, draft: missing }))
  expect(different).toMatchObject({ composer: 'editing', draftReceipt: 'mismatch' })
  expect(absent.draftReceipt).toBe('no-admission-observed')
  expect(different.draftReceipt).not.toEqual(live.draftReceipt)
  expect(absent.draftReceipt).not.toEqual(different.draftReceipt)
  expect(absent.draftReceipt).not.toEqual(live.draftReceipt)
  for (const draft of [changed, missing]) {
    const sdk = safe(await ws.diagnostics(sessionId, { birth, draft }), { sdk: true })
    expect(sdk.draftReceipt).toEqual(draft === changed ? different.draftReceipt : absent.draftReceipt)
  }
  const staleBirth = 'a'.repeat(64)
  const staleAttempt = { ...matched, attemptBirth: staleBirth }
  for (const report of [
    safe(await ws.diagnostics(sessionId, { birth, draft: staleAttempt }), { sdk: true }),
    safe(await host.diagnostics({ birth, draft: staleAttempt })),
  ]) {
    expect(report.queuedCount).toBe(7)
    expect(report.draftReceipt).toBe('unknown')
  }
  unavailable(safe(await host.diagnostics({ birth: staleBirth, draft: matched })))
  const local = safe(
    await ws.diagnostics(sessionId, { birth: staleBirth, draft: matched, composer: 'attempted' }),
  )
  unavailable(local)
  expect(local.composer).toBe('attempted')
  expect(f.requests).toHaveLength(1)
  expect(await readFile(generation)).toEqual(original)

  finishModel()
  await until(() =>
    expect(
      host.notices.filter((notice) => notice.type === 'committed' && notice.record.fact.type === 'turn/end'),
    ).toHaveLength(8),
  )
  const after = safe(await host.diagnostics({ birth, composer: 'empty' }))
  expect(after).toMatchObject({
    active: 'idle',
    queuedCount: 0,
    composer: 'empty',
    completedWork: 'not-checked',
  })
  expect(f.requests).toHaveLength(8)
}, 30000)

test('observes an uncertain write during live verification without reissuing the tool or model request', async (t) => {
  const readStarted = Promise.withResolvers()
  const writeStarted = Promise.withResolvers()
  const checking = Promise.withResolvers()
  const describe = (name, effect, other = {}) => ({
    effect,
    ...other,
    definition: { name, description: 'Synthetic diagnostic operation', inputSchema: { type: 'object' } },
  })
  let completeRead
  const f = await fixture(t, {
    proposal: true,
    tools: [
      describe('fixture_read', 'read'),
      describe('fixture_write', 'write', { confirmEachCall: true, timeoutMs: 60000 }),
    ],
    async *stream({ number, request, gate }) {
      if (number === 1) {
        yield eventCall('reading', 'fixture_read')
        yield eventCall('writing', 'fixture_write')
      } else if (number === 2) {
        const hold = gate()
        request.onStreamActivity?.('response-start')
        checking.resolve(hold.resolve)
        await hold.promise
        yield { type: 'text/chunk', text: text.model }
      } else throw Error('Diagnostics started an unexpected model call')
      yield { type: 'end' }
    },
    async mount({ name, operation, gate, scratch }) {
      if (name === 'fixture_read') {
        const hold = gate()
        completeRead = hold.resolve
        readStarted.resolve()
        await hold.promise
        return { content: text.toolValue }
      }
      await appendFile(path.join(scratch, 'synthetic-effect.txt'), 'One local effect.\n')
      writeStarted.resolve(operation)
      // Simulate a dispatched write whose external outcome cannot be confirmed.
      return {
        errorCode: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN',
        outcomeUnknown: true,
        content: JSON.stringify({ status: 'outcome-unknown', cleanup: 'unconfirmed' }),
      }
    },
  })
  const ws = await f.sdk()
  const host = await f.desktop()
  await host.request('open')
  await host.request('submit', {
    inputId: 'tool-input',
    text: text.input,
    selection,
    approval: 'ask-changes',
  })
  await readStarted.promise
  const { birth } = await host.request('open')
  const reading = safe(await host.diagnostics({ birth }))
  expect(reading.active).toBeTruthy()
  const pendingRead = safe(await ws.diagnostics(sessionId, { birth }), { sdk: true })
  expect(pendingRead).toMatchObject({
    observer: 'journal-only',
    active: 'tool-result-pending',
    modelStage: 'unknown',
  })
  expect(pendingRead.fault).not.toBe('tool-outcome-unconfirmed')
  expect(f.invocations.map(({ name }) => name)).toEqual(['fixture_read'])
  expect(host.notices.some((notice) => notice.type === 'approval/pending')).toBe(false)

  completeRead()
  const pending = await until(() => {
    const item = host.notices.find(
      (notice) => notice.type === 'approval/pending' && notice.item?.tool === 'fixture_write',
    )?.item
    expect(item).toBeDefined()
    return item
  })
  const approval = safe(await host.diagnostics({ birth }))
  expect(approval.active).toBeTruthy()
  expect(approval.hold).toBe('approval')
  expect(approval.fault).not.toBe('tool-outcome-unconfirmed')
  expect(JSON.stringify(approval)).not.toContain(pending.token)
  expect({ stage: approval.modelStage, hold: approval.hold, active: approval.active }).not.toEqual({
    stage: reading.modelStage,
    hold: reading.hold,
    active: reading.active,
  })
  expect(f.invocations.map(({ name }) => name)).toEqual(['fixture_read'])
  expect(f.requests).toHaveLength(1)
  await host.request('approval/decide', { token: pending.token, decision: 'allow' })
  const operation = await writeStarted.promise
  // The original turn starts its second step before either observer reads it.
  const finish = await checking.promise
  const facts = () => host.notices.filter(n => n.type === 'committed').map(n => n.record.fact)
  expect(facts().filter(f => f.type === 'tool/result' && f.callId === 'writing'))
    .toMatchObject([{ errorCode: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN' }])
  expect(f.requests).toHaveLength(2)
  expect(f.requests[1].messages.find(m => m.toolCallId === 'writing')).toMatchObject({
    role: 'tool', content: expect.stringContaining('TOOL_TIMEOUT_OUTCOME_UNKNOWN'),
  })
  expect(operation.aborted).toBe(false)
  const generation = await generationAt(ws, sessionId)
  const before = await readFile(generation)
  const live = safe(await host.diagnostics({ birth }))
  expect(live).toMatchObject({
    observer: 'live',
    active: 'started',
    hold: 'none',
    modelStage: 'receiving',
    queuedCount: 0,
    fault: 'tool-outcome-unconfirmed',
  })
  const journal = safe(await ws.diagnostics(sessionId, { birth }), { sdk: true })
  expect(journal).toMatchObject({
    observer: 'journal-only',
    active: 'outcome-unconfirmed',
    hold: 'held',
    modelStage: 'unknown',
    queuedCount: 0,
    fault: 'tool-outcome-unconfirmed',
  })
  expect(safe(await host.diagnostics({ birth }))).toEqual(live)
  expect(await readFile(generation)).toEqual(before)
  expect(f.requests).toHaveLength(2)
  finish()
  await until(() => expect(facts().at(-1)).toMatchObject({
    type: 'turn/end', inputId: 'tool-input', answer: text.model,
  }))
  expect(facts().filter(f => f.type === 'turn/start')).toHaveLength(1)
  expect(safe(await host.diagnostics({ birth }))).toMatchObject({
    active: 'idle', modelStage: 'unknown', queuedCount: 0, fault: 'tool-outcome-unconfirmed',
  })
  expect(f.invocations.map(({ name }) => name)).toEqual(['fixture_read', 'fixture_write'])
  expect(f.requests).toHaveLength(2)
  expect(await readFile(path.join(f.scratch, 'synthetic-effect.txt'), 'utf8')).toBe('One local effect.\n')
}, 30000)

test('scopes same-ID draft receipts to the physical workspace and the current native birth', async (t) => {
  const f = await fixture(t)
  const ws = await f.sdk()
  const account = await seed(ws, sessionId)
  const otherWorkspace = path.join(f.scratch, 'secondary')
  await mkdir(otherWorkspace)
  const other = await f.sdk(otherWorkspace)
  const otherBirth = await seed(other, sessionId, { input: false })
  expect(otherBirth.birth).not.toBe(account.birth)
  const first = await f.desktop()
  const second = await f.desktop(otherWorkspace)
  await first.request('open')
  await second.request('open')
  const draft = { inputId: 'seeded', text: text.input, attemptBirth: account.birth }
  const own = safe(await ws.diagnostics(sessionId, { birth: account.birth, draft }), { sdk: true })
  expect(own).toMatchObject({ observer: 'journal-only', active: 'idle', queuedCount: 1, queueDormant: null })
  const cold = safe(await first.diagnostics({ birth: account.birth, draft }))
  expect(cold).toMatchObject({ observer: 'journal-only', active: 'idle', queuedCount: 1, queueDormant: true })
  expect(cold.draftReceipt).toEqual(own.draftReceipt)
  const beforeCli = await artifacts(f.home)
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(path|systemroot|windir|systemdrive|comspec|pathext|programfiles|programdata|temp|tmp|tmpdir)$/i.test(
        name,
      ),
    ),
  )
  const cli = safe(
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          fileURLToPath(new URL('../../apps/cli/src/cli.mjs', import.meta.url)),
          'diagnostics',
          '--workspace',
          f.workspace,
          '--session',
          sessionId,
          '--json',
        ],
        {
          cwd: f.scratch,
          encoding: 'utf8',
          windowsHide: true,
          env: {
            ...env,
            IH_NEO_HOME: f.home,
            IH_NEO_RUNTIME: native,
            IH_CONFIG_DIR: path.join(f.scratch, 'cli-settings'),
          },
        },
      ),
    ),
    { sdk: true },
  )
  expect(cli).toMatchObject({
    observer: 'journal-only',
    queuedCount: 1,
    queueDormant: null,
    draftReceipt: 'unknown',
    modelStage: 'unknown',
    composer: 'unknown',
    completedWork: 'not-checked',
  })
  expect(await artifacts(f.home)).toEqual(beforeCli)
  unavailable(safe(await other.diagnostics(sessionId, { birth: account.birth, draft }), { sdk: true }))
  unavailable(safe(await second.diagnostics({ birth: account.birth, draft })))
  expect(
    safe(await other.diagnostics(sessionId, { birth: otherBirth.birth, draft }), { sdk: true }).queuedCount,
  ).toBe(0)

  // Replace only the synthetic journal file. The same workspace path and same session ID have a new birth.
  await rename(account.generation, path.join(f.scratch, 'retired-generation.jsonl'))
  const reborn = await seed(ws, sessionId, { input: false })
  expect(reborn.birth).not.toBe(account.birth)
  unavailable(safe(await ws.diagnostics(sessionId, { birth: account.birth, draft }), { sdk: true }))
  unavailable(safe(await first.diagnostics({ birth: account.birth, draft })))
  await first.request('open')
  const replacement = safe(await first.diagnostics({ birth: reborn.birth, draft }))
  expect(replacement.queuedCount).toBe(0)
  expect(replacement.queueDormant).toBeNull()
  expect(replacement.draftReceipt).toBe('unknown')
  expect(f.requests).toHaveLength(0)
  expect(f.invocations).toHaveLength(0)
}, 30000)

test('reports only unknown state for missing, unreadable, and torn native generations without repairing them', async (t) => {
  const f = await fixture(t)
  const ws = await f.sdk()
  const malformed = await seed(ws, 'malformed')
  const torn = await seed(ws, 'torn', { input: false })
  const tornTail = await seed(ws, 'torn-after-birth')
  const cases = []
  for (const [id, birth] of [
    ['missing', undefined],
    ['malformed', malformed.birth],
    ['torn', torn.birth],
    ['torn-after-birth', tornTail.birth],
  ]) {
    const desktop = await f.desktop(f.workspace, id)
    expect((await desktop.request('open')).birth).toBe(birth)
    cases.push({ id, birth, desktop })
  }
  await appendFile(malformed.generation, JSON.stringify({ payload: text.malformed }) + '\n')
  const genesis = await readFile(torn.generation)
  expect(genesis.at(-1)).toBe(10)
  await writeFile(torn.generation, genesis.subarray(0, -1))
  const incompleteTail = await readFile(tornTail.generation)
  expect(incompleteTail.at(-1)).toBe(10)
  await writeFile(tornTail.generation, incompleteTail.subarray(0, -1))
  const before = await artifacts(f.home)
  for (const { id, birth, desktop } of cases) {
    const query = { ...(birth && { birth }), draft: { inputId: 'seeded', text: text.draft } }
    unavailable(safe(await ws.diagnostics(id, query), { sdk: true }))
    unavailable(safe(await desktop.diagnostics(query)))
  }
  await expect(stat(path.join(ws.root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await artifacts(f.home)).toEqual(before)
  expect(f.requests).toHaveLength(0)
  expect(f.invocations).toHaveLength(0)
}, 30000)
