import { EventEmitter, on } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { localWorkspace } from '@ih-neo/local-session'
import { createDesktopHost, desktopPtcOption } from '../src/host.mjs'
import { toolApprovals } from '../src/tool-approvals.mjs'

const ENV = 'IH_NEO_DESKTOP_PTC_WRITE_TOOLS'
const READ_TOOLS = ['get_tool_details', 'read_file', 'find_files', 'search_text']
const finishedFact = (fact) =>
  ['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact?.type)

afterEach(() => vi.unstubAllEnvs())

async function workspaceFixture(prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return { root, workspace, home }
}

it('inherits the current tool scope by default and preserves explicitly restricted catalogs', () => {
  const registry = desktopPtcOption({})
  expect(registry).toMatchObject({
    mode: 'registry', maxConcurrentCalls: 10, limits: { maxCalls: 2048 }, execution: { timeoutMs: 120000 },
  })
  expect(Object.isFrozen(registry)).toBe(true)
  expect(Object.isFrozen(registry.execution)).toBe(true)
  expect(Object.isFrozen(registry.limits)).toBe(true)
  expect(desktopPtcOption({ [ENV]: undefined })).toBe(registry)
  const base = desktopPtcOption({ [ENV]: '' })
  expect(base).toEqual({
    tools: READ_TOOLS,
    maxTimeoutMs: 1500,
    maxConcurrentCalls: 2,
    limits: {
      maxCalls: 8,
      maxFrameBytes: 32768,
      maxOutputBytes: 32768,
      maxStructuredDepth: 12,
      maxStructuredKeys: 512,
      maxStructuredStringLength: 20000,
    },
  })
  expect(base).not.toHaveProperty('writeTools')
  expect(Object.isFrozen(base)).toBe(true)
  expect(Object.isFrozen(base.tools)).toBe(true)
  expect(Object.isFrozen(base.limits)).toBe(true)
  expect(desktopPtcOption({ [ENV]: '' })).toBe(base)
  expect(base).not.toBe(registry)

  for (const [raw, expected] of [
    ['create_workspace_file', ['create_workspace_file']],
    ['edit_workspace_file', ['edit_workspace_file']],
    ['create_workspace_file,edit_workspace_file', ['create_workspace_file', 'edit_workspace_file']],
    ['edit_workspace_file,create_workspace_file', ['edit_workspace_file', 'create_workspace_file']],
  ]) {
    const option = desktopPtcOption({ [ENV]: raw })
    expect(option).toEqual({ ...base, writeTools: expected })
    expect(option.tools).toBe(base.tools)
    expect(option.limits).toBe(base.limits)
    expect(option.maxTimeoutMs).toBe(base.maxTimeoutMs)
    expect(option.maxConcurrentCalls).toBe(base.maxConcurrentCalls)
    expect(Object.isFrozen(option)).toBe(true)
    expect(Object.isFrozen(option.writeTools)).toBe(true)
  }

  for (const raw of [
    null,
    42,
    ['create_workspace_file'],
    ' ',
    'create_workspace_file ',
    ' create_workspace_file',
    'create_workspace_file, edit_workspace_file',
    'create_workspace_file\n',
    ',create_workspace_file',
    'create_workspace_file,',
    'create_workspace_file,,edit_workspace_file',
    'create_workspace_file,create_workspace_file',
    'edit_workspace_file,edit_workspace_file',
    'create_workspace_file,edit_workspace_file,create_workspace_file',
    'CREATE_WORKSPACE_FILE',
    'write_file',
    'apply_patch',
    'run_code',
    'execute_workspace_command',
    'create_workspace_file;edit_workspace_file',
    'create_workspace_file edit_workspace_file',
    '__proto__',
    'create_workspace_file,__proto__',
    'create_workspace_file,write_file',
  ]) {
    let thrown
    try {
      desktopPtcOption({ [ENV]: raw })
    } catch (error) {
      thrown = error
    }
    expect(thrown, JSON.stringify(raw)).toMatchObject({ code: 'INVALID_DESKTOP_PTC_WRITE_TOOLS' })
    expect(thrown.message, JSON.stringify(raw)).toContain(ENV)
  }
})

it('rejects invalid startup write allowlists before creating any workspace or host resources', async () => {
  vi.stubEnv(ENV, 'create_workspace_file,edit_workspace_file,create_workspace_file')
  const { root, workspace, home } = await workspaceFixture('neo-ptc-desktop-invalid-')
  await writeFile(path.join(workspace, 'target.txt'), 'original\n')
  const snapshot = async () => (await readdir(root, { recursive: true })).sort()
  const unchanged = await snapshot()
  await expect(createDesktopHost({ workspace, home }, () => {})).rejects.toMatchObject({
    code: 'INVALID_DESKTOP_PTC_WRITE_TOOLS',
    message: expect.stringContaining(ENV),
  })
  expect(await snapshot()).toEqual(unchanged)
})

it('unit: nested approvals resolve from the human choice and never infer nested status from a call id', async () => {
  const shows = []
  const broker = toolApprovals((_id, item) => {
    if (item) shows.push(item)
  })
  const signal = new AbortController().signal
  const source = {
    workspace: 'project-a',
    birth: 'birth-a',
    proposalRef: 'branch-a',
    policy: 'ask-all',
    modelWork: { model: 'economy', fingerprint: 'route-a', files: [{ path: 'a.txt', version: 'a' }] },
  }
  const context = (inputId, start, request) => ({
    sessionId: 'session-a',
    inputId,
    start,
    request,
    signal,
  })
  const call = (id) => ({ id, name: 'read_file', argumentsJson: '{"path":"a.txt"}' })

  // A model-chosen top-level id resembling a PTC nested id stays a normal,
  // repeatable top-level approval that waits for its durable fact.
  const topChoice = broker.ask(call('ptc:spoof:c1'), context('top-input', 1, 1), 'read', source, () => {})
  const topCard = shows.at(-1)
  expect(topCard).toMatchObject({ callId: 'ptc:spoof:c1', repeatable: true })
  const topAck = broker.decide('session-a', topCard.token, 'allow', 'session')
  let topSettled = false
  void topAck.then(() => {
    topSettled = true
  })
  expect(await topChoice).toBe('allow')
  await Promise.resolve()
  expect(topSettled).toBe(false)
  expect(broker.get('session-a')?.token).toBe(topCard.token)
  broker.committed('session-a', {
    revision: 2,
    fact: {
      type: 'tool/approval',
      inputId: 'top-input',
      start: 1,
      request: 1,
      callId: 'ptc:spoof:c1',
      decision: 'allow',
    },
  })
  expect(await topAck).toMatchObject({ token: topCard.token, decision: 'allow', revision: 2 })
  expect(broker.grants('session-a', 'birth-a')).toHaveLength(1)

  // Only the trusted nested option gets direct-choice semantics: no durable
  // fact, no remembered grant, no lingering pending item, and no conflict.
  const nested = () => broker.ask(call('ptc:run-x:c1'), context('nested-input', 2, 1), 'read', source, () => {}, { nested: true })
  const nestedChoice = nested()
  const nestedCard = shows.at(-1)
  expect(nestedCard).toMatchObject({ callId: 'ptc:run-x:c1', repeatable: false })
  expect(() => broker.decide('session-a', nestedCard.token, 'allow', 'session')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
  )
  const nestedAck = broker.decide('session-a', nestedCard.token, 'allow')
  expect(await nestedChoice).toBe('allow')
  const receipt = await nestedAck
  expect(receipt).toEqual({ token: nestedCard.token, decision: 'allow' })
  expect(broker.get('session-a')).toBeNull()
  expect(await broker.decide('session-a', nestedCard.token, 'allow')).toEqual(receipt)
  expect(broker.grants('session-a', 'birth-a')).toHaveLength(1)
  const nextChoice = nested()
  const nextCard = shows.at(-1)
  expect(nextCard.token).not.toBe(nestedCard.token)
  const denied = broker.decide('session-a', nextCard.token, 'deny')
  expect(await nextChoice).toBe('deny')
  expect(await denied).toEqual({ token: nextCard.token, decision: 'deny' })
  expect(broker.get('session-a')).toBeNull()
})

async function hostFixture(prefix, { writes, config = {} } = {}) {
  if (writes === undefined) vi.stubEnv(ENV, undefined)
  else vi.stubEnv(ENV, writes)
  const { workspace, home } = await workspaceFixture(prefix)
  await writeFile(path.join(workspace, 'target.txt'), 'original\n')
  const bus = new EventEmitter()
  const steps = on(bus, 'step', { signal: AbortSignal.timeout(20000) })
  const trace = []
  let releaseModel
  const peer = await startLocalModels({
    handleTool({ offered, result, body }) {
      const gate = Promise.withResolvers()
      releaseModel = gate.resolve
      bus.emit('step', { type: 'model', offered, result, body, reply: gate.resolve })
      return gate.promise
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  vi.stubEnv('NO_PROXY', '*')
  const notices = []
  const facts = []
  let host
  host = await createDesktopHost({ workspace, home, ...config }, (notice) => {
    notices.push(notice)
    if (notice.type === 'fault' || (notice.type === 'approval/pending' && notice.item)) {
      trace.push(notice.type)
      bus.emit('step', notice)
    }
    if (notice.type !== 'committed') return
    const { fact } = notice.record
    facts.push(fact)
    if (finishedFact(fact)) {
      trace.push(fact.type)
      bus.emit('step', fact)
    }
  })
  onTestFinished(async () => {
    releaseModel?.({ text: 'Stopped.' })
    await steps.return()
    await host?.close().catch(() => {})
    await peer.close().catch(() => {})
    vi.unstubAllEnvs()
  })
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const request = (kind, params = {}) => host.request(kind, { sessionId, ...params })
  const view = await request('open')
  expect(view.workspaceEdits).toBe(true)
  async function next(type) {
    trace.push('wait:' + type)
    try {
      const { value } = await steps.next()
      const [event] = value
      expect(event.type, JSON.stringify(event).slice(0, 1000)).toBe(type)
      return event
    } catch (cause) {
      throw new Error(`Waiting for ${type} after ${trace.join(' -> ')}`, { cause })
    }
  }
  async function nextAllowing(type, allowed = []) {
    trace.push('wait:' + type)
    try {
      for (;;) {
        const { value } = await steps.next()
        const [event] = value
        if (event.type === type) return event
        expect(allowed, JSON.stringify(event).slice(0, 1000)).toContain(event.type)
      }
    } catch (cause) {
      throw new Error(`Waiting for ${type} after ${trace.join(' -> ')}`, { cause })
    }
  }
  return {
    workspace,
    home,
    host,
    peer,
    sessionId,
    request,
    next,
    nextAllowing,
    notices,
    facts,
    file: (name) => path.join(workspace, name),
    submit: (inputId, text) => request('submit', { inputId, text, mode: 'workspace', approval: 'ask-changes' }),
  }
}

it('desktop explicitly restricted to read tools: a program cannot call write tools or change a file', async () => {
  const f = await hostFixture('neo-ptc-desktop-readonly-', {
    // Even an in-process config object naming writeTools cannot override the
    // host restriction.
    writes: '',
    config: {
      ptc: {
        tools: READ_TOOLS,
        writeTools: ['create_workspace_file', 'edit_workspace_file'],
      },
    },
  })
  // The host reads the operator environment once at startup; setting it later
  // cannot widen an already-created host.
  vi.stubEnv(ENV, 'create_workspace_file,edit_workspace_file')
  const code = [
    'const surface = Object.keys(tools).sort()',
    'let createError, editError',
    'try { await tools.create_workspace_file({ path: "default-created.txt", content: "no" }) } catch (error) { createError = { name: error.name, code: error.code ?? null } }',
    'try { await tools.edit_workspace_file({ path: "target.txt", version: "v", oldText: "original", newText: "no" }) } catch (error) { editError = { name: error.name, code: error.code ?? null } }',
    'return { surface, createType: typeof tools.create_workspace_file, editType: typeof tools.edit_workspace_file, createError, editError }',
  ].join('\n')
  await f.request('ptc/mode', { enabled: true })
  expect(await f.request('ptc/mode/read')).toEqual({
    enabled: true,
    eligible: true,
    busy: false,
    readOnly: true,
    guardedWriteTools: false,
  })
  await f.submit('readonly-input', 'Probe the default read-only guest.')
  const first = await f.next('model')
  expect(first.result).toBeUndefined()
  expect(first.offered).toContain('run_code')
  const offeredRunCode = first.body.tools.find((tool) => tool.function?.name === 'run_code')?.function
  expect(offeredRunCode?.description).not.toContain('Host-opted nested workspace writes')
  expect(offeredRunCode?.parameters.properties.timeoutMs.maximum).toBe(1500)
  first.reply({ tool: 'run_code', id: 'call_readonly', args: { code, description: 'Attempt default writes' } })

  // ask-changes auto-allows only the outer read-only run_code; no nested call
  // or approval card may appear before the model receives the result.
  const completed = await f.next('model')
  expect(completed.result.id).toBe('call_readonly')
  const record = JSON.parse(completed.result.content)
  expect(record).toMatchObject({
    type: 'ptc/run',
    version: 1,
    status: 'completed',
    partial: false,
    value: {
      surface: ['find_files', 'get_tool_details', 'read_file', 'search_text'],
      createType: 'undefined',
      editType: 'undefined',
      createError: { name: 'TypeError', code: null },
      editError: { name: 'TypeError', code: null },
    },
  })
  expect(record.calls).toEqual([])
  expect(await readFile(f.file('target.txt'), 'utf8')).toBe('original\n')
  await expect(readFile(f.file('default-created.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  completed.reply({ text: 'Done.' })
  await f.next('turn/end')
  expect(f.notices.filter((notice) => notice.type === 'approval/pending' && notice.item)).toEqual([])
  expect(f.facts.filter((fact) => fact.type === 'tool/request')).toMatchObject([
    { inputId: 'readonly-input', calls: [{ id: 'call_readonly', name: 'run_code' }] },
  ])
  expect(f.facts.filter((fact) => fact.type === 'tool/approval')).toEqual([])
}, 30000)

// An approval question requires the host handler, but a denial leaves the
// target untouched. Neither an unknown result nor a late settlement qualifies.
function expectApprovalReceipts(calls, deniedIds) {
  for (const call of calls) {
    expect(call).toMatchObject({ dispatched: true, handlerInvoked: true, ignoredSettlement: false })
    expect(call).not.toHaveProperty('outcomeUnknown')
    if (deniedIds.includes(call.callId))
      expect(call).toMatchObject({ started: false, notStarted: true, errorCode: 'TOOL_APPROVAL_DENIED' })
    else {
      expect(call.started).toBe(true)
      expect(call).not.toHaveProperty('notStarted')
    }
  }
}

it('desktop explicit env: human enable + normal ask-changes cards guard every nested create/edit and never cache approval', async () => {
  const f = await hostFixture('neo-ptc-desktop-writes-', { writes: 'create_workspace_file,edit_workspace_file' })
  // Configuring the env does not turn PTC on: the human mode RPC is still required.
  await f.submit('before-enable', 'Is PTC enabled?')
  const plain = await f.next('model')
  expect(plain.offered).not.toContain('run_code')
  plain.reply({ text: 'PTC is still off.' })
  await f.next('turn/end')
  expect(await f.request('ptc/mode/read')).toEqual({
    enabled: false,
    eligible: true,
    busy: false,
    readOnly: false,
    guardedWriteTools: true,
  })

  await f.request('ptc/mode', { enabled: true })
  expect(await f.request('ptc/mode/read')).toEqual({
    enabled: true,
    eligible: true,
    busy: false,
    readOnly: false,
    guardedWriteTools: true,
  })
  const code = [
    'const surface = Object.keys(tools).sort()',
    'const caught = []',
    'try { await tools.create_workspace_file({ path: "created.txt", content: "first attempt" }) } catch (error) { caught.push({ which: "create-denied", code: error.code, message: error.message }) }',
    'const created = await tools.create_workspace_file({ path: "created.txt", content: "approved content\\n" })',
    'const before = await tools.read_file({ path: "created.txt" })',
    'const edited = await tools.edit_workspace_file({ path: "created.txt", version: before.version, oldText: "approved", newText: "EDITED" })',
    'try { await tools.edit_workspace_file({ path: "created.txt", version: edited.version, oldText: "EDITED", newText: "SHOULD_NOT_HAPPEN" }) } catch (error) { caught.push({ which: "edit-denied", code: error.code, message: error.message }) }',
    'const after = await tools.read_file({ path: "created.txt" })',
    'return { surface, caught, created, before: before.content, edited, after: after.content }',
  ].join('\n')
  const args = { code, description: 'Operator-enabled guarded writes', timeoutMs: 1000 }
  await f.submit('write-input', 'Create then edit with normal approval cards.')
  const first = await f.next('model')
  expect(first.result).toBeUndefined()
  expect(first.offered).toContain('run_code')
  const offeredRunCode = first.body.tools.find((tool) => tool.function?.name === 'run_code')?.function
  expect(offeredRunCode.description).toContain(
    'Host-opted nested workspace writes: create_workspace_file, edit_workspace_file',
  )
  expect(offeredRunCode.parameters.properties.timeoutMs.maximum).toBe(1500)
  first.reply({ tool: 'run_code', id: 'call_ptc_write', args })

  // 1. The outer run_code asks first; approving it is not a blanket write grant.
  const outerCard = (await f.next('approval/pending')).item
  expect(outerCard).toMatchObject({
    sessionId: f.sessionId,
    inputId: 'write-input',
    callId: 'call_ptc_write',
    tool: 'run_code',
    effect: 'write',
    repeatable: false,
    source: { policy: 'ask-changes' },
  })
  expect(JSON.parse(outerCard.argumentsJson)).toEqual(args)
  await expect(f.request('approval/decide', { token: outerCard.token, decision: 'allow' })).resolves.toMatchObject({
    token: outerCard.token,
    decision: 'allow',
  })

  const nestedCard = async (suffix, tool, expectedArgs) => {
    const card = (await f.next('approval/pending')).item
    expect(card).toMatchObject({
      sessionId: f.sessionId,
      inputId: 'write-input',
      tool,
      effect: 'write',
      repeatable: false,
      source: { policy: 'ask-changes', confirmEachCall: true, workspaceEdits: true },
    })
    expect(card.callId).toMatch(new RegExp(`^ptc:run-[^:]+:${suffix}$`))
    const parsed = JSON.parse(card.argumentsJson)
    expect(parsed).toEqual(expectedArgs)
    expect(card.argumentsJson).toBe(
      JSON.stringify(Object.hasOwn(expectedArgs, 'version') ? { ...expectedArgs, version: parsed.version } : expectedArgs),
    )
    return card
  }
  const once = (card, decision) => f.request('approval/decide', { token: card.token, decision })

  // 2. First nested create is denied: nested attempt cannot borrow the outer
  // approval, cannot be remembered, and never invokes the target handler.
  const create1 = await nestedCard('c1', 'create_workspace_file', {
    path: 'created.txt',
    content: 'first attempt',
  })
  await expect(
    f.request('approval/decide', { token: create1.token, decision: 'allow', repeat: 'session' }),
  ).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  await expect(once(create1, 'deny')).resolves.toEqual({ token: create1.token, decision: 'deny' })
  await expect(readFile(f.file('created.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

  // 3. A separate second nested create gets a fresh card; only allowing that
  // concrete call creates the file.
  const create2 = await nestedCard('c2', 'create_workspace_file', {
    path: 'created.txt',
    content: 'approved content\n',
  })
  expect(create2.token).not.toBe(create1.token)
  await expect(readFile(f.file('created.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(once(create2, 'allow')).resolves.toEqual({ token: create2.token, decision: 'allow' })

  // 4. First edit asks separately and commits; file changed before the next
  // edit's fresh card arrives.
  const edit1 = await nestedCard('c4', 'edit_workspace_file', {
    path: 'created.txt',
    version: expect.any(String),
    oldText: 'approved',
    newText: 'EDITED',
  })
  expect(edit1.token).not.toBe(create2.token)
  await expect(readFile(f.file('created.txt'), 'utf8')).resolves.toBe('approved content\n')
  await expect(once(edit1, 'allow')).resolves.toEqual({ token: edit1.token, decision: 'allow' })

  // 5. The second nested edit is not cached from the first: it asks again with
  // the new version, and denying it leaves the approved edit intact.
  const edit2 = await nestedCard('c5', 'edit_workspace_file', {
    path: 'created.txt',
    version: expect.any(String),
    oldText: 'EDITED',
    newText: 'SHOULD_NOT_HAPPEN',
  })
  expect(edit2.token).not.toBe(edit1.token)
  expect(JSON.parse(edit2.argumentsJson).version).not.toBe(JSON.parse(edit1.argumentsJson).version)
  await expect(readFile(f.file('created.txt'), 'utf8')).resolves.toBe('EDITED content\n')
  await expect(once(edit2, 'deny')).resolves.toEqual({ token: edit2.token, decision: 'deny' })

  // 6. The real run finishes without deadlock/conflict and truthfully records
  // every nested success/denial plus the final readback.
  const completed = await f.next('model')
  expect(completed.result.id).toBe('call_ptc_write')
  const record = JSON.parse(completed.result.content)
  expect(record).toMatchObject({
    type: 'ptc/run',
    version: 1,
    description: 'Operator-enabled guarded writes',
    status: 'completed',
    partial: false,
    value: {
      surface: [
        'create_workspace_file',
        'edit_workspace_file',
        'find_files',
        'get_tool_details',
        'read_file',
        'search_text',
      ],
      caught: [
        { which: 'create-denied', code: 'denied', message: 'Tool call was denied by host policy.' },
        { which: 'edit-denied', code: 'denied', message: 'Tool call was denied by host policy.' },
      ],
      created: { path: 'created.txt', version: expect.any(String), totalBytes: 17 },
      before: 'approved content\n',
      edited: { path: 'created.txt', version: expect.any(String), totalBytes: 15, line: 1 },
      after: 'EDITED content\n',
    },
  })
  expect(record.value.created.version).not.toBe(record.value.edited.version)
  expect(
    record.calls.map((call) => [
      call.callId,
      call.tool,
      call.effect,
      call.status,
      call.dispatched,
      call.handlerInvoked,
      call.started,
      call.outcome.kind,
    ]),
  ).toEqual([
    ['c1', 'create_workspace_file', 'write', 'settled', true, true, false, 'denied'],
    ['c2', 'create_workspace_file', 'write', 'settled', true, true, true, 'success'],
    ['c3', 'read_file', 'read', 'settled', true, true, true, 'success'],
    ['c4', 'edit_workspace_file', 'write', 'settled', true, true, true, 'success'],
    ['c5', 'edit_workspace_file', 'write', 'settled', true, true, false, 'denied'],
    ['c6', 'read_file', 'read', 'settled', true, true, true, 'success'],
  ])
  expect(record.calls[0].outcome).toEqual({ kind: 'denied' })
  expect(record.calls[4].outcome).toEqual({ kind: 'denied' })
  expectApprovalReceipts(record.calls, ['c1', 'c5'])
  expect(record.calls[0].args).toEqual({ path: 'created.txt', content: 'first attempt' })
  expect(record.calls[4].args).toMatchObject({ oldText: 'EDITED', newText: 'SHOULD_NOT_HAPPEN' })
  expect(await readFile(f.file('created.txt'), 'utf8')).toBe('EDITED content\n')
  expect(await readFile(f.file('target.txt'), 'utf8')).toBe('original\n')

  completed.reply({ text: 'Done.' })
  await f.next('turn/end')
  const cards = f.notices.filter((notice) => notice.type === 'approval/pending' && notice.item).map((notice) => notice.item)
  expect(cards.map((card) => card.tool)).toEqual([
    'run_code',
    'create_workspace_file',
    'create_workspace_file',
    'edit_workspace_file',
    'edit_workspace_file',
  ])
  expect(new Set(cards.map((card) => card.token)).size).toBe(5)
  expect(cards.map((card) => card.callId).slice(1)).toEqual([
    expect.stringMatching(/^ptc:run-[^:]+:c1$/),
    expect.stringMatching(/^ptc:run-[^:]+:c2$/),
    expect.stringMatching(/^ptc:run-[^:]+:c4$/),
    expect.stringMatching(/^ptc:run-[^:]+:c5$/),
  ])
  // Only the outer exchange is durable core evidence; nested cards/decisions
  // leave no top-level tool/approval ghost facts and remember no grants.
  expect(f.facts.filter((fact) => fact.type === 'tool/request')).toMatchObject([
    {
      inputId: 'write-input',
      calls: [{ id: 'call_ptc_write', name: 'run_code' }],
    },
  ])
  expect(f.facts.filter((fact) => fact.type === 'tool/approval')).toMatchObject([
    { callId: 'call_ptc_write', decision: 'allow' },
  ])
  expect(f.facts.filter((fact) => fact.type === 'tool/result')).toHaveLength(1)
  expect((await f.request('open')).approval).toBeNull()
  expect(await f.request('approval/sessions')).toEqual([])
  expect(await f.request('approval/grants')).toEqual([])
}, 40000)

it('desktop ask-all: concurrent nested read approvals are presented one at a time with fresh cards and truthful settlements', async () => {
  const f = await hostFixture('neo-ptc-desktop-concurrent-', { writes: undefined })
  await writeFile(f.file('a.txt'), 'alpha\n')
  await writeFile(f.file('b.txt'), 'bravo\n')
  await f.request('ptc/mode', { enabled: true })
  const code = [
    'const settled = await Promise.allSettled([',
    '  tools.read_file({ path: "a.txt" }),',
    '  tools.read_file({ path: "b.txt" }),',
    '])',
    'return settled.map((result) => result.status === "fulfilled"',
    '  ? { ok: true, content: result.value.content }',
    '  : { ok: false, code: result.reason?.code ?? null, message: result.reason?.message ?? String(result.reason) })',
  ].join('\n')
  const args = { code, description: 'Concurrent nested reads', timeoutMs: 1400 }
  await f.request('submit', {
    inputId: 'parallel-read-input',
    text: 'Read both files in parallel with ask-all.',
    mode: 'workspace',
    approval: 'ask-all',
  })
  const first = await f.next('model')
  expect(first.result).toBeUndefined()
  first.reply({ tool: 'run_code', id: 'call_parallel_reads', args })

  // The outer run_code is the only durable top-level approval.
  const outer = (await f.next('approval/pending')).item
  expect(outer).toMatchObject({
    inputId: 'parallel-read-input',
    callId: 'call_parallel_reads',
    tool: 'run_code',
  })
  await expect(f.request('approval/decide', { token: outer.token, decision: 'allow' })).resolves.toMatchObject({
    token: outer.token,
    decision: 'allow',
  })

  // Only the first nested request is shown; the second waits in FIFO order.
  const cardA = (await f.next('approval/pending')).item
  expect(cardA).toMatchObject({ inputId: 'parallel-read-input', tool: 'read_file', repeatable: false })
  expect(cardA.callId).toMatch(/^ptc:run-[^:]+:c1$/)
  expect(JSON.parse(cardA.argumentsJson)).toEqual({ path: 'a.txt' })
  expect(cardA.argumentsJson).toBe('{"path":"a.txt"}')
  await new Promise((resolve) => setTimeout(resolve, 120))
  expect(
    f.notices.filter((notice) => notice.type === 'approval/pending' && notice.item?.tool === 'read_file'),
  ).toHaveLength(1)

  // A decision for a not-yet-presented (or invented) nested token is closed
  // and never resolves the presented card.
  const waitingToken = cardA.token.replace(/.$/, (c) => (c === '0' ? '1' : '0'))
  await expect(
    f.request('approval/decide', { token: waitingToken, decision: 'allow' }),
  ).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  expect((await f.request('open')).approval.token).toBe(cardA.token)

  // Deny the first concrete call; it must not create a remembered grant and
  // the second queued call receives its own fresh card.
  await expect(f.request('approval/decide', { token: cardA.token, decision: 'deny' })).resolves.toEqual({
    token: cardA.token,
    decision: 'deny',
  })
  const cardB = (await f.next('approval/pending')).item
  expect(cardB.token).not.toBe(cardA.token)
  expect(cardB.callId).toMatch(/^ptc:run-[^:]+:c2$/)
  expect(JSON.parse(cardB.argumentsJson)).toEqual({ path: 'b.txt' })
  expect(cardB.argumentsJson).toBe('{"path":"b.txt"}')
  // Replaying the stale first-card decision cannot decide the current card.
  await expect(
    f.request('approval/decide', { token: cardA.token, decision: 'allow' }),
  ).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  expect((await f.request('open')).approval.token).toBe(cardB.token)
  await expect(
    f.request('approval/decide', { token: cardB.token, decision: 'allow', repeat: 'session' }),
  ).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  await expect(f.request('approval/decide', { token: cardB.token, decision: 'allow' })).resolves.toEqual({
    token: cardB.token,
    decision: 'allow',
  })

  // Promise.allSettled reports exactly one denied and one fulfilled call.
  const completed = await f.next('model')
  expect(completed.result.id).toBe('call_parallel_reads')
  const record = JSON.parse(completed.result.content)
  expect(record).toMatchObject({
    type: 'ptc/run',
    version: 1,
    status: 'completed',
    partial: false,
    value: [
      { ok: false, code: 'denied', message: 'Tool call was denied by host policy.' },
      { ok: true, content: 'bravo\n' },
    ],
  })
  expect(record.calls).toEqual([
    { tool: 'read_file', status: 'denied', errorCode: 'TOOL_APPROVAL_DENIED', notStarted: true,
      guidance: { nextAction: 'stop', retrySameRequest: false, message: 'Respect the denial. Do not try another route.' } },
    { tool: 'read_file', status: 'success' },
  ])
  // Arguments and intermediate results are private receipts. Check them at
  // the durable source without putting them back into the model context.
  const ws = await localWorkspace(f.workspace, { home: f.home })
  onTestFinished(() => ws.close())
  const { birth } = await f.request('open')
  const entries = await ws.ptcRuns(f.sessionId, birth).list()
  expect(entries).toHaveLength(1)
  const nested = entries[0].result.calls.filter((call) => call.tool === 'read_file')
  expect(nested.map((call) => [call.callId, call.args.path, call.effect, call.status, call.dispatched, call.started])).toEqual([
    ['c1', 'a.txt', 'read', 'settled', true, false],
    ['c2', 'b.txt', 'read', 'settled', true, true],
  ])
  expectApprovalReceipts(nested, ['c1'])
  expect(nested[0].outcome).toEqual({ kind: 'denied' })
  expect(nested[1].outcome).toMatchObject({ kind: 'success', value: { path: 'b.txt', content: 'bravo\n' } })
  completed.reply({ text: 'Done.' })
  await f.next('turn/end')

  const cards = f.notices.filter((notice) => notice.type === 'approval/pending' && notice.item).map((notice) => notice.item)
  expect(cards.map((card) => [card.tool, card.callId, JSON.parse(card.argumentsJson).path])).toEqual([
    ['run_code', 'call_parallel_reads', undefined],
    ['read_file', cardA.callId, 'a.txt'],
    ['read_file', cardB.callId, 'b.txt'],
  ])
  expect(new Set(cards.map((card) => card.token)).size).toBe(3)
  // No ghost nested durable facts/grants; only the outer exchange is durable.
  expect(f.facts.filter((fact) => fact.type === 'tool/approval')).toMatchObject([
    { callId: 'call_parallel_reads', decision: 'allow' },
  ])
  expect(await f.request('approval/sessions')).toEqual([])
  expect(await f.request('approval/grants')).toEqual([])
  expect((await f.request('open')).approval).toBeNull()
}, 40000)

it('desktop guarded writes: a human approval wait longer than the guest timeout still creates on allow and denies without writing', async () => {
  const f = await hostFixture('neo-ptc-desktop-approval-wait-', { writes: 'create_workspace_file' })
  await f.request('ptc/mode', { enabled: true })
  const code = [
    'const approved = await tools.create_workspace_file({ path: "approved.txt", content: "approved by human\\n" })',
    'let deniedCode = null',
    'try { await tools.create_workspace_file({ path: "denied.txt", content: "never written\\n" }) }',
    'catch (error) { deniedCode = error.code }',
    'return { approved, deniedCode }',
  ].join('\n')
  await f.request('submit', {
    inputId: 'approval-wait-input',
    text: 'Ask me for two writes, and wait longer than the guest timeout.',
    mode: 'workspace',
    approval: 'ask-changes',
  })
  const first = await f.next('model')
  expect(first.result).toBeUndefined()
  expect(first.offered).toContain('run_code')
  first.reply({
    tool: 'run_code',
    id: 'call_guarded_wait',
    args: { code, description: 'Guarded writes outlasting the guest timeout', timeoutMs: 700 },
  })

  // Outer approval admits the guest; it is never a nested-write grant.
  const outer = (await f.next('approval/pending')).item
  expect(outer).toMatchObject({ tool: 'run_code', effect: 'write', repeatable: false })
  await expect(f.request('approval/decide', { token: outer.token, decision: 'allow' })).resolves.toMatchObject({
    token: outer.token,
    decision: 'allow',
  })

  // The first nested create card waits in the real approval bridge for longer
  // than the guest's 700 ms active budget. It must remain live and writable.
  const allowCard = (await f.next('approval/pending')).item
  expect(allowCard).toMatchObject({ inputId: 'approval-wait-input', tool: 'create_workspace_file', effect: 'write' })
  expect(allowCard.callId).toMatch(/^ptc:run-[^:]+:c1$/)
  expect(JSON.parse(allowCard.argumentsJson)).toEqual({ path: 'approved.txt', content: 'approved by human\n' })
  await new Promise((resolve) => setTimeout(resolve, 1000))
  expect((await f.request('open')).approval.token).toBe(allowCard.token)
  expect(await f.request('approval/sessions')).toHaveLength(1)
  await expect(readFile(f.file('approved.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(f.request('approval/decide', { token: allowCard.token, decision: 'allow' })).resolves.toEqual({
    token: allowCard.token,
    decision: 'allow',
  })

  // A fresh card asks for the second create. Denying it after another long
  // human wait propagates `denied` to the guest and never writes the file.
  const denyCard = (await f.next('approval/pending')).item
  await expect(readFile(f.file('approved.txt'), 'utf8')).resolves.toBe('approved by human\n')
  expect(denyCard.token).not.toBe(allowCard.token)
  expect(denyCard.callId).toMatch(/^ptc:run-[^:]+:c2$/)
  expect(JSON.parse(denyCard.argumentsJson)).toEqual({ path: 'denied.txt', content: 'never written\n' })
  await new Promise((resolve) => setTimeout(resolve, 1000))
  expect((await f.request('open')).approval.token).toBe(denyCard.token)
  await expect(f.request('approval/decide', { token: denyCard.token, decision: 'deny' })).resolves.toEqual({
    token: denyCard.token,
    decision: 'deny',
  })

  const completed = await f.next('model')
  expect(completed.result.id).toBe('call_guarded_wait')
  expect(completed.result.content).not.toContain('PTC_RUN_TIMEOUT')
  const record = JSON.parse(completed.result.content)
  expect(record).toMatchObject({
    type: 'ptc/run',
    status: 'completed',
    partial: false,
    value: {
      approved: { path: 'approved.txt', totalBytes: 18 },
      deniedCode: 'denied',
    },
  })
  expect(record.calls.map((call) => [call.callId, call.tool, call.status, call.dispatched, call.handlerInvoked, call.started, call.outcome.kind])).toEqual([
    ['c1', 'create_workspace_file', 'settled', true, true, true, 'success'],
    ['c2', 'create_workspace_file', 'settled', true, true, false, 'denied'],
  ])
  expectApprovalReceipts(record.calls, ['c2'])
  await expect(readFile(f.file('approved.txt'), 'utf8')).resolves.toBe('approved by human\n')
  await expect(readFile(f.file('denied.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(f.file('target.txt'), 'utf8')).resolves.toBe('original\n')
  completed.reply({ text: 'Done.' })
  await f.next('turn/end')
  expect(f.facts.filter((fact) => fact.type === 'tool/approval')).toMatchObject([
    { callId: 'call_guarded_wait', decision: 'allow' },
  ])
  expect((await f.request('open')).approval).toBeNull()
  expect(await f.request('approval/sessions')).toEqual([])
  expect(await f.request('approval/grants')).toEqual([])
}, 40000)

it('pins successful batch items and runs only a fixed, full-access lead check through PTC', async () => {
  const f = await hostFixture('neo-ptc-direct-check-', {
    config: { openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }) },
  })
  await writeFile(f.file('unit.test.mjs'), [
    "import { test } from 'node:test'",
    "import { appendFileSync } from 'node:fs'",
    "test('local', () => appendFileSync('marker.txt','1'))",
  ].join('\n'))
  const opened = await f.request('open')
  await f.request('approval/native-full', {
    birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access',
  })
  await f.request('ptc/mode', { enabled: true })
  await f.request('submit', { inputId:'direct', mode:'workspace', text:'Run the listed test.', approval:'full-access' })
  const first = await f.next('model')
  expect(first.offered).toEqual(['run_code'])
  first.reply({ tool:'run_code', id:'batch-check', args:{ code:[
    "const {files} = await tools.read_files({paths:['unit.test.mjs','missing.txt','unit.test.mjs']})",
    "const run = await tools.run_workspace_check({path:'unit.test.mjs'})",
    "inspect({status:run.status,missing:files[1].errorCode,pin:run.checkedFiles?.[0]?.version===files[0].version,",
    "duplicate:files[2].duplicateOf,action:files[1].guidance.nextAction,observed:run.observedFileVersions.length,",
    "entry:run.testEntryPoints,coverage:run.coverage})",
  ].join('\n') } })
  const reply = await f.next('model')
  expect(JSON.parse(reply.result.content)).toMatchObject({status:'completed',
    value:{status:'passed',missing:'FILE_NOT_FOUND',pin:true,duplicate:0,action:'find_files',observed:1,
      entry:['unit.test.mjs'],coverage:null},
    calls:[{tool:'read_files'}, {tool:'run_workspace_check',check:{approvalSource:'lead',status:'passed',exitCode:0}}],
  })
  reply.reply({tool:'run_code',id:'repeat',args:{code:[
    "for (let i=0;i<2;i++) try { await tools.read_file({path:'absent.txt'}) } catch {}",
    "try { await tools.run_workspace_check({path:'non-test.md'}) } catch {}",
  ].join('\n')}})
  const failure = await f.next('model')
  expect(JSON.parse(failure.result.content).calls).toMatchObject([
    {guidance:{nextAction:'find_files'}}, {guidance:{repeatedFailure:true}}, {status:'error'},
  ])
  expect(await readFile(f.file('marker.txt'),'utf8')).toBe('1')
  failure.reply({text:'Done.'})
  await f.next('turn/end')
}, 30000)

it('uses the live program entry for edits, commands and todos and recovers edits before a later failure', async () => {
  const f = await hostFixture('neo-ptc-program-')
  const { birth } = await f.request('ptc/mode', { enabled: true })
  await writeFile(f.file('target.txt'), 'original\nPRIVATE INTERMEDIATE LINE\n')
  await writeFile(f.file('check.cjs'),
    "require('node:assert/strict').match(require('node:fs').readFileSync('target.txt', 'utf8'), /^updated/)\n")
  await f.submit('scoped-program', 'Update target and check it.')
  const first = await f.next('model')
  expect(first.offered).toEqual(['run_code'])
  const description = first.body.tools[0].function.description
  expect(description).toContain('edit_workspace_file')
  expect(description).toContain('run_command')
  expect(description).not.toContain('team_task_update')
  const code = [
    "const work = (status: string) => tools.todo_write({todos:[{content:'Check target',status}]})",
    "await work('in_progress')",
    "const file = await tools.read({path:'target.txt'})",
    "await tools.edit({path:'target.txt', version:file.version, oldText:'original', newText:'updated'})",
    "const run = await tools.run_command({command:'node check.cjs'})",
    "await work('completed')",
    "inspect({exit: run.exitCode, lines: file.content.trim().split('\\n').length})",
  ].join('\n')
  first.reply({ tool: 'run_code', id: 'check-script', args: { code } })
  const allow = async (tool) => {
    const { item } = await f.next('approval/pending')
    expect(item).toMatchObject({
      tool, repeatable: false, outerCallId: tool === 'create_workspace_file' ? 'partial' : 'check-script',
    })
    await f.request('approval/decide', { token: item.token, decision: 'allow' })
  }
  await allow('edit_workspace_file')
  await allow('run_command')
  const edited = await f.next('model')
  expect(edited.offered).toEqual(['run_code'])
  expect(JSON.stringify(edited.body)).not.toContain('PRIVATE INTERMEDIATE LINE')
  const output = JSON.parse(edited.result.content)
  expect(output.value).toEqual({ exit: 0, lines: 2 })
  expect(output.calls.map(c => c.status)).toEqual(Array(5).fill('success'))
  expect(output.calls[1]).toEqual({ tool: 'read_file', status: 'success' })
  edited.reply({ tool: 'run_code', id: 'partial', args: { code: [
    "await tools.write({path:'note.md', content:'do not lose this change'})",
    "throw Error('later failure')",
  ].join('\n') } })
  await allow('create_workspace_file')
  const failed = await f.next('model')
  expect(failed.result.content).toContain('later failure')
  expect(failed.result.content).toContain('create_workspace_file')
  expect(await readFile(f.file('note.md'), 'utf8')).toBe('do not lose this change')
  failed.reply({ text: 'Reported partial progress.' })
  const end = await f.next('turn/end')
  const anchor = { birth, inputId: 'scoped-program', start: end.start }
  const changes = await f.request('turn/changes', anchor)
  expect(changes.files.map(x => [x.path, x.restore])).toEqual([
    ['target.txt', 'preview'], ['note.md', 'preview'],
  ])
  const undo = async (path) => {
    const q = { ...anchor, path, version: changes.version }
    const preview = await f.request('turn/restore-preview', q)
    expect(await f.request('turn/restore-file', { ...q, digest: preview.digest }))
      .toMatchObject({ path, restored: true })
  }
  await undo('target.txt')
  expect(await readFile(f.file('target.txt'), 'utf8')).toBe('original\nPRIVATE INTERMEDIATE LINE\n')
  expect(await readFile(f.file('note.md'), 'utf8')).toBe('do not lose this change')
  await undo('note.md')
  await expect(readFile(f.file('note.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  const saved = await f.request('open')
  expect(saved.events.some(r => r.fact.type === 'turn/end' && r.changeRevision)).toBe(true)
  expect(saved.events.filter(row => row.editTargets).map(row => [row.fact.callId, row.editTargets])).toEqual([
    ['check-script', [{ path: 'target.txt', index: 3, tool: 'edit_workspace_file' }]],
    ['partial', [{ path: 'note.md', index: 1, tool: 'create_workspace_file' }]],
  ])
  expect(f.notices.filter(e => e.type === 'approval/pending' && e.item).map(e => e.item.tool))
    .toEqual(['edit_workspace_file', 'run_command', 'create_workspace_file'])
  await f.request('ptc/mode', { enabled: false })
  await f.submit('ordinary-again', 'Now review the result.')
  const next = await f.next('model')
  expect(next.offered).not.toContain('run_code')
  expect(next.offered).toContain('edit_workspace_file')
  expect(JSON.stringify(next.body)).not.toContain('PRIVATE INTERMEDIATE LINE')
  next.reply({ text: 'Done.' })
  await f.next('turn/end')
}, 45000)

it('finds a committed failed program in the same turn and reads its exact ordinary output later without replaying effects', async () => {
  const f = await hostFixture('neo-ptc-recorded-')
  const { birth } = await f.request('ptc/mode', { enabled: true })
  const left = 'ledger-left-a732fc'
  const right = 'ledger-right-3bd5e1'
  await writeFile(f.file('left.txt'), left)
  await writeFile(f.file('right.txt'), right)
  async function start(inputId) {
    await f.submit(inputId, 'Check the recorded batch.')
    const first = await f.next('model')
    expect(first.offered).toEqual(['run_code'])
    first.reply({ tool: 'run_code', id: inputId + '-select', args: {
      code: "inspect(await tools.tool_search({names:['read_saved_output']}))",
    } })
    const bound = await f.next('model')
    expect(bound.body.tools[0].function.description).toContain('read_saved_output')
    expect(bound.body.tools[0].function.description).toMatch(/163840 UTF-16 units per string, 196608 bytes of JSON arguments, 262144 bytes per frame/)
    return bound
  }

  const bound = await start('batch-turn')
  bound.reply({ tool: 'run_code', id: 'ordinary-batch', args: { code: [
    "await tools.create_workspace_file({path:'once.txt',content:'one approved write'})",
    "const reads = await Promise.allSettled(['left.txt','missing.txt','right.txt'].map(path => tools.read_file({path})))",
    "const own = await tools.read_saved_output({kind:'find',tool:'run_code',query:reads[0].value.content})",
    "if (own.rows.length) throw Error('The uncommitted batch found itself')",
    'throw reads[1].reason',
  ].join('\n') } })
  const { item } = await f.next('approval/pending')
  expect(item).toMatchObject({ outerCallId: 'ordinary-batch', tool: 'create_workspace_file', repeatable: false })
  await f.request('approval/decide', { token: item.token, decision: 'allow' })
  const retry = await f.next('model')
  expect(retry.result.content).toContain('PTC_RUN_FAILED')
  const failed = JSON.parse(retry.result.content.slice(retry.result.content.indexOf('{')))
  expect(failed).toMatchObject({ status: 'failed', memoryCleared: true, recovery: {
    succeeded: 4, failed: 1, notStarted: 0, uncertain: 0, running: 0,
    find: { kind: 'find', tool: 'run_code', query: expect.any(String) },
  } })
  expect(failed.calls.map(c => c.status)).toEqual(['success', 'success', 'error', 'success', 'success'])
  expect(failed.calls[2].error.message).toContain('FILE_NOT_FOUND')
  expect(JSON.stringify(retry.body)).not.toContain(left)
  expect(JSON.stringify(retry.body)).not.toContain(right)

  // Use the committed desktop event as an independent source of the ordinary ref and original bytes.
  const record = f.notices.find(n => n.record?.fact.type === 'tool/result' && n.record.fact.callId === 'ordinary-batch').record
  const ref = record.outputRef
  expect(ref).toMatch(/^ro1\./)
  let original = '', offset = 0
  do {
    const page = await f.request('outputs/page', { birth, readerId: 'batch-reader', query: { kind: 'read', ref, offset } })
    expect(page).toMatchObject({ kind: 'read', fingerprintScope: 'original', offset,
      record: { tool: 'run_code', callId: 'ordinary-batch', inputId: 'batch-turn', exact: true, errorCode: 'PTC_RUN_FAILED' } })
    original += page.text
    offset = page.nextOffset
  } while (offset !== null)
  await f.request('outputs/close', { readerId: 'batch-reader' })
  const { calls } = JSON.parse(original)
  expect(calls.map(c => c.outcome.kind)).toEqual(['success', 'success', 'error', 'success', 'success'])
  expect(calls[1].outcome.value.content).toBe(left)
  expect(calls[3].outcome.value.content).toBe(right)
  expect(calls[4].outcome.value).toMatchObject({ kind: 'find', rows: [] })

  // A live file read would now give different bytes. Only the saved result can supply both originals.
  await writeFile(f.file('left.txt'), 'changed')
  await writeFile(f.file('right.txt'), 'changed')
  const readOriginal = [
    'let text = "", offset = 0',
    'do {',
    `  const page = await tools.read_saved_output({kind:"read",ref:${JSON.stringify(ref)},offset,limit:1024})`,
    '  text += page.text',
    '  offset = page.nextOffset',
    '} while (offset !== null)',
  ]
  retry.reply({ tool: 'run_code', id: 'recover-batch', args: { code: [
    `const found = await tools.read_saved_output({kind:"find",tool:"run_code",inputId:"batch-turn",query:${JSON.stringify(left)},limit:1})`,
    'try {',
    ...readOriginal,
    '  inspect({hit:found.rows[0],text})',
    '} catch (err) { inspect({hits:found.rows,error:err.message}) }',
  ].join('\n') } })
  const recovered = await f.next('model')
  const result = JSON.parse(recovered.result.content)
  expect(result.value).toMatchObject({ hit: { ref, callId: 'ordinary-batch', tool: 'run_code', status: 'error' } })
  expect(result.value.text).toBe(original)
  recovered.reply({ text: 'Recovered the recorded output.' })
  await f.next('turn/end')

  const later = await start('next-turn')
  later.reply({ tool: 'run_code', id: 'read-again', args: { code: [...readOriginal, 'inspect(text)'].join('\n') } })
  const reread = await f.next('model')
  expect(JSON.parse(reread.result.content).value).toBe(original)
  reread.reply({ text: 'Read the same result.' })
  await f.next('turn/end')
  expect(await readFile(f.file('once.txt'), 'utf8')).toBe('one approved write')
  expect(f.notices.filter(n => n.type === 'approval/pending' && n.item)).toHaveLength(1)
}, 45000)

it('regenerates program bindings for scoped permissions, Team and newly discovered tools', async () => {
  const f = await hostFixture('neo-ptc-available-')
  await f.request('ptc/mode', { enabled: true })
  await f.request('teammates/mode', { enabled: true })
  await f.request('submit', { inputId: 'no-edit', text: 'Compare tools.', mode: 'workspace', approval: 'scoped' })
  const limited = await f.next('model')
  expect(limited.offered).toEqual(['run_code'])
  expect(limited.body.tools[0].function.description).not.toContain('"edit_workspace_file"')
  limited.reply({ tool: 'run_code', id: 'list', args: { code: [
    "inspect(typeof tools.edit,typeof tools.write,typeof tools.run_command,typeof tools.read_file)",
  ].join('\n') } })
  const observed = await f.next('model')
  expect(JSON.parse(observed.result.content).value).toEqual(['undefined','undefined','undefined','function'])
  observed.reply({ text: 'Checked.' })
  await f.next('turn/end')
  await f.submit('team-program', 'Use a shared task and choose a batch reader.')
  const initial = await f.next('model')
  expect(initial.offered).toEqual(['run_code'])
  expect(initial.body.tools[0].function.description).toContain('"team_task_create"')
  expect(initial.body.tools[0].function.description).toContain('"subagent"')
  const names = ['code_mode','ask_user_questions','start_history_summary','start_readonly_review']
  initial.reply({ tool: 'run_code', id: 'select', args: { code: [
    "const first = await tools.team_task_create({title:'Read the target'})",
    "const current = await tools.team_task_list({})",
    "const details = await tools.get_tool_details({ name:'read_file' })",
    'await tools.tool_search({names:' + JSON.stringify(names) + '})',
    "inspect(typeof tools.code_mode,current.tasks.length,details.name)",
  ].join('\n') } })
  const selected = await f.next('model')
  expect(JSON.parse(selected.result.content).value).toEqual(['undefined',1,'read_file'])
  const signature = selected.body.tools[0].function.description
  for (const name of names) expect(signature).toContain('"' + name + '"(')
  expect(signature).not.toContain('Unavailable program bindings')
  selected.reply({ tool: 'run_code', id: 'batch', args: { code: [
    "const batch = await tools.code_mode({steps:[{id:'check',tool:'read_file',args:{path:'target.txt'}}]})",
    "inspect(JSON.stringify(batch).includes('original'))",
  ].join('\n') } })
  const done = await f.next('model')
  expect(JSON.parse(done.result.content).value).toBe(true)
  done.reply({ text: 'Done.' })
  await f.next('turn/end')
  await f.submit('fresh', 'Start a new question.')
  const next = await f.next('model')
  expect(next.offered).toEqual(['run_code'])
  const restored = next.body.tools[0].function.description
  expect(restored).toContain('"code_mode"(')
  for (const name of names.slice(1)) expect(restored).not.toContain('"' + name + '"(')
  next.reply({ tool: 'run_code', id: 'reuse', args: {
    code: "inspect(await tools.code_mode({steps:[{id:'check',tool:'read_file',args:{path:'target.txt'}}]}))",
  } })
  const reused = await f.next('model')
  expect(JSON.parse(reused.result.content).calls).toEqual([{ tool: 'code_mode', status: 'success' }])
  expect(reused.result.content).toContain('original')
  expect(f.notices.filter(n => n.type === 'approval/pending' && n.item)).toEqual([])
  reused.reply({ text: 'Ready.' })
  await f.next('turn/end')
}, 45000)

it('uses the same live full-access grant for local and managed commands inside one program', async () => {
  const calls = []
  const f = await hostFixture('neo-ptc-authority-', {
    config: {
      openLocalRunner: async () => ({
        shell: 'powershell',
        run(args, _signal, authorized) {
          calls.push([args.command, authorized()])
          return { content: JSON.stringify({ exitCode: 0, stdout: 'checked' }) }
        },
      }),
    },
  })
  const opened = await f.request('open')
  await f.request('approval/native-full', {
    birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access',
  })
  await f.request('ptc/mode', { enabled: true })
  await f.request('submit', { inputId:'authority', mode:'workspace', text:'Check command policy.', approval:'full-access' })
  const first = await f.next('model')
  expect(first.offered).toEqual(['run_code'])
  first.reply({ tool:'run_code', id:'nested-check', args:{ code:[
    "const result = await tools.run_local_command({command:'Write-Output 42'})",
    "const second = await tools.run_command({command:'node --version'})",
    "inspect(result.stdout, second.exitCode)",
  ].join('\n') } })
  const reply = await f.next('model')
  expect(calls).toEqual([['Write-Output 42', true]])
  expect(JSON.parse(reply.result.content)).toMatchObject({
    status:'completed', value:['checked',0],
    calls:[{tool:'run_local_command',status:'success'},{tool:'run_command',status:'success'}],
  })
  reply.reply({ text:'Done.' })
  await f.next('turn/end')
  expect(calls).toHaveLength(1)
  expect(f.notices.filter(e=>e.type==='approval/pending' && e.item)).toHaveLength(0)
}, 45000)

it('keeps instructions and distinct source pages for parallel program reads without sending the files', async () => {
  const f = await hostFixture('neo-ptc-guides-')
  for (const dir of ['src','tests']) {
    await mkdir(f.file(dir))
    await writeFile(f.file(dir + '/AGENTS.md'), dir + ' directory style applies here')
    await writeFile(f.file(dir + '/private.txt'), 'only-local-' + dir)
  }
  await f.request('ptc/mode', { enabled:true })
  await f.submit('project-guides', 'Read both files locally and give the count.')
  const first = await f.next('model')
  first.reply({ tool:'run_code', id:'parallel', args:{ code:[
    "const pages = await Promise.all(['src','tests'].map(dir => tools.read({path:dir+'/private.txt'})))",
    'inspect(pages.length)',
  ].join('\n') } })
  const second = await f.next('model')
  expect(JSON.stringify(second.body)).not.toContain('only-local-')
  const value = JSON.parse(second.result.content)
  expect(value.value).toBe(2)
  expect(value.modelContext.files.map(x=>x.path).sort()).toEqual(['src/AGENTS.md','tests/AGENTS.md'])
  second.reply({ tool:'run_code', id:'memo', args:{code:'inspect(pages.map(p=>p.content.length))'} })
  const finished = await f.next('model')
  expect(JSON.parse(finished.result.content)).toMatchObject({ value:[14,16],calls:[] })
  expect(JSON.stringify(finished.body)).not.toContain('only-local-')
  finished.reply({text:'Checked.'})
  await f.next('turn/end')
  const saved = await f.request('open')
  const link = saved.events.find(r=>r.fact.type==='tool/result' && r.fact.callId==='parallel').source
  const q = { anchor: link.anchor }
  const page = await f.request('source/list',q)
  expect(page.items.map(x=>x.path)).toEqual(['src/private.txt','tests/private.txt'])
  expect(page.items[0].receipt).not.toBe(page.items[1].receipt)
  for (const [i, item] of page.items.entries()) {
    const entry = await f.request('source/open',{...q,receipt:item.receipt,index:item.index})
    expect(entry.content).toBe('only-local-' + ['src','tests'][i])
  }
  await f.submit('other-turn','Verify a new memory boundary.')
  const later = await f.next('model')
  later.reply({tool:'run_code',id:'new-memory',args:{code:'inspect(typeof pages)'}})
  const clean = await f.next('model')
  expect(JSON.parse(clean.result.content).value).toBe('undefined')
  expect(JSON.stringify(clean.body)).not.toContain('only-local-')
  clean.reply({text:'Done.'})
  await f.next('turn/end')
}, 40000)

it('keeps a nonzero local exit inspectable and records a long failure without losing the rest of the program', async () => {
  const runs = []
  const stderr = 'private diagnostic '.repeat(3350)
  const f = await hostFixture('neo-ptc-exit-', {
    config: {
      openLocalRunner: async () => ({
        shell: 'powershell',
        run({ command }, _signal, authorized) {
          expect(authorized()).toBe(true)
          runs.push(command)
          if (command === 'probe') return {
            errorCode: 'COMMAND_FAILED',
            content: JSON.stringify({ exitCode: 3221225477, stdout: 'partial', stderr, truncated: true }),
          }
          if (command === 'broken') return { errorCode: 'COMMAND_START_FAILED', content: '錯誤🙂'.repeat(3000) }
          if (command === 'malformed') return { errorCode: 'COMMAND_FAILED', content: '{"exitCode":1}' }
          return { content: JSON.stringify({ exitCode: 0, stdout: 'continued', stderr: '', truncated: false }) }
        },
      }),
    },
  })
  const opened = await f.request('open')
  await f.request('approval/native-full', {
    birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access',
  })
  await f.request('ptc/mode', { enabled: true })
  await f.request('submit', { inputId: 'exits', mode: 'workspace', text: 'Check the exit.', approval: 'full-access' })
  const first = await f.next('model')
  first.reply({ tool: 'run_code', id: 'exit-probe', args: { code: [
    "const receipt = await tools.run_local_command({command:'probe'})",
    "const next = await tools.run_local_command({command:'next'})",
    "inspect({exit:receipt.exitCode, mode:receipt.environmentMode, kept:receipt.stdout, length:receipt.stderr.length, cut:receipt.truncated, after:next.stdout})",
  ].join('\n') } })
  const reply = await f.next('model')
  expect(JSON.parse(reply.result.content)).toMatchObject({
    status: 'completed',
    value: { exit: 3221225477, mode: 'local-user', kept: 'partial', length: stderr.length, cut: true, after: 'continued' },
    calls: [{ tool: 'run_local_command', status: 'error', exitCode: 3221225477 }, { status: 'success' }],
  })
  expect(JSON.stringify(reply.body)).not.toContain('private diagnostic')
  reply.reply({ tool: 'run_code', id: 'broken-probe', args: { code: [
    "try { await tools.run_local_command({command:'malformed'}) } catch (error) { inspect(error.code) }",
    "await tools.run_local_command({command:'broken'})",
  ].join('\n') } })
  const failed = await f.next('model')
  expect(failed.result.content).toContain('PTC_RUN_FAILED')
  const detail = JSON.parse(failed.result.content.slice(failed.result.content.indexOf('{')))
  expect(detail.status).toBe('failed')
  expect(detail.calls.map(c => c.status)).toEqual(['error', 'error'])
  expect(detail.calls[1].error.message).toContain('COMMAND_START_FAILED')
  expect(detail.calls[1].error.message).toContain('truncated')
  expect(detail.calls[1].error.message.length).toBeLessThanOrEqual(4096)
  expect(detail.calls[1].error.message.isWellFormed()).toBe(true)
  expect(detail.recording).toBeUndefined()
  failed.reply({ text: 'Done.' })
  await f.next('turn/end')
  const restored = await f.request('open')
  const receipts = restored.events.filter(e => e.fact.type === 'tool/result')
  expect(receipts.map(e => e.fact.errorCode)).toEqual([undefined, 'PTC_RUN_FAILED'])
  expect(receipts[0].program).toMatchObject({
    issues: 1, rows: [{ state: 'failed', exit: 3221225477 }, { state: 'success', exit: 0 }],
  })
  const ws = await localWorkspace(f.workspace, {home:f.home})
  onTestFinished(() => ws.close())
  const journal = await ws.ptcRuns(f.sessionId, restored.birth).list()
  expect(journal.map(row => row.result.status)).toEqual(['completed', 'failed'])
  expect(journal[0].result.calls[0].outcome.value.stderr).toBe(stderr)
  expect(journal[1].result.calls[1].outcome.error.message).toBe(detail.calls[1].error.message)
  expect(runs).toEqual(['probe', 'next', 'malformed', 'broken'])
}, 45000)

it('exposes background Shell state from a PTC launch until actual settlement, isolated by view and birth', async () => {
  const done = Promise.withResolvers()
  const output = { stdout:'synthetic tail', stderr:'', exitCode:null, truncated:false }
  const start = vi.fn(async () => ({
    done: done.promise, partial: () => output, finished: () => false, stop: () => done.resolve({content:'{}'}),
  }))
  const f = await hostFixture('neo-ptc-shell-status-', {
    config:{openLocalRunner:async () => ({shell:'powershell',run:vi.fn(),start})},
  })
  const opened = await f.request('open')
  await f.request('approval/native-full', {
    birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access',
  })
  await f.request('ptc/mode', { enabled:true })
  await f.request('submit', { inputId:'launch',mode:'workspace',text:'Start one job.',approval:'full-access' })
  const first = await f.next('model')
  first.reply({tool:'run_code',id:'job',args:{code:
    "const job = await tools.run_local_command({command:'demo',run_in_background:true}); inspect(job.jobId)"}})
  const second = await f.next('model')
  const id = JSON.parse(second.result.content).value
  expect(id).toMatch(/^[a-f0-9]{32}$/)
  second.reply({text:'Started.'})
  await f.next('turn/end')
  const current = await f.request('open')
  const p = { birth:current.birth,selectionVersion:current.selectionVersion,id }
  expect(current.localCommands).toMatchObject([{id,status:'running',command:'demo'}])
  expect(JSON.stringify(current.localCommands)).not.toContain('synthetic tail')
  const steps = current.events.find(e => e.program)?.program.rows
  expect(steps[0].shell).toMatchObject({id,status:'unconfirmed'})
  expect(await f.request('local-command/details',p)).toMatchObject({id,running:true,stdout:{tail:'synthetic tail'}})
  await expect(f.request('local-command/details',{...p,birth:'wrong'})).rejects.toHaveProperty('code','VIEW_REPLACED')
  done.resolve({content:JSON.stringify({...output,exitCode:0})})
  const notices=()=>f.notices.filter(e=>e.type==='local-commands/changed')
  await vi.waitFor(()=>expect(notices().at(-1)?.commands).toMatchObject([{id,status:'completed',exitCode:0}]))
  expect(JSON.stringify(notices())).not.toContain('synthetic tail')
  expect((await f.request('open')).localCommands[0]).toMatchObject({id,status:'completed'})
  await expect(f.request('local-command/details',p)).rejects.toHaveProperty('code','VIEW_REPLACED')
  expect(start).toHaveBeenCalledOnce()
}, 45000)
