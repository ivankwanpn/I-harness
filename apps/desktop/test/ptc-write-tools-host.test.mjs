import { EventEmitter, on } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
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

it('desktopPtcOption keeps the exact frozen read-only default and accepts only strict operator-selected built-ins', () => {
  const base = desktopPtcOption({})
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
  // Absent and empty reuse the very same frozen production option.
  expect(desktopPtcOption({})).toBe(base)
  expect(desktopPtcOption({ [ENV]: undefined })).toBe(base)
  expect(desktopPtcOption({ [ENV]: '' })).toBe(base)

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

it('desktop default/no env: real RPC PTC run cannot see or call write tools and changes no file', async () => {
  const f = await hostFixture('neo-ptc-desktop-readonly-', {
    // Even an in-process config object naming writeTools cannot override the
    // operator-only startup option when the env is absent.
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
    ['c1', 'create_workspace_file', 'write', 'settled', true, true, true, 'denied'],
    ['c2', 'create_workspace_file', 'write', 'settled', true, true, true, 'success'],
    ['c3', 'read_file', 'read', 'settled', true, true, true, 'success'],
    ['c4', 'edit_workspace_file', 'write', 'settled', true, true, true, 'success'],
    ['c5', 'edit_workspace_file', 'write', 'settled', true, true, true, 'denied'],
    ['c6', 'read_file', 'read', 'settled', true, true, true, 'success'],
  ])
  expect(record.calls[0].outcome).toEqual({ kind: 'denied' })
  expect(record.calls[4].outcome).toEqual({ kind: 'denied' })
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
  const nested = record.calls.filter((call) => call.tool === 'read_file')
  expect(nested.map((call) => [call.callId, call.args.path, call.effect, call.status, call.dispatched, call.started])).toEqual([
    ['c1', 'a.txt', 'read', 'settled', true, true],
    ['c2', 'b.txt', 'read', 'settled', true, true],
  ])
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

it('desktop ask-all: runtime timeout cleans presented and queued nested approvals and the session recovers with fresh cards', async () => {
  const f = await hostFixture('neo-ptc-desktop-timeout-', { writes: undefined })
  await writeFile(f.file('a.txt'), 'alpha\n')
  await writeFile(f.file('b.txt'), 'bravo\n')
  await f.request('ptc/mode', { enabled: true })
  const parallelCode = [
    'const settled = await Promise.allSettled([',
    '  tools.read_file({ path: "a.txt" }),',
    '  tools.read_file({ path: "b.txt" }),',
    '])',
    'return settled.map((result) => result.status)',
  ].join('\n')
  await f.request('submit', {
    inputId: 'timeout-input',
    text: 'Wait for approval longer than the run timeout.',
    mode: 'workspace',
    approval: 'ask-all',
  })
  const first = await f.next('model')
  first.reply({
    tool: 'run_code',
    id: 'call_parallel_timeout',
    args: { code: parallelCode, description: 'Concurrent reads cut short', timeoutMs: 900 },
  })
  const outer = (await f.next('approval/pending')).item
  await f.request('approval/decide', { token: outer.token, decision: 'allow' })
  const card = (await f.next('approval/pending')).item
  expect(card).toMatchObject({ tool: 'read_file', repeatable: false })
  expect(card.callId).toMatch(/^ptc:run-[^:]+:c1$/)
  expect(JSON.parse(card.argumentsJson)).toEqual({ path: 'a.txt' })
  // The second read is queued behind this card and neither is decided by a
  // human. The runtime timeout must abort both and clean the bridge queue.
  // Depending on cancellation timing, aborting c1 can briefly promote the
  // already-doomed c2 before the broker aborts c2 in the same revoke pass.
  const timedOut = await f.nextAllowing('model', ['approval/pending'])
  expect(timedOut.result.id).toBe('call_parallel_timeout')
  // A timed-out run is reported as a tool error whose text embeds the PTC record.
  expect(timedOut.result.content).toContain('PTC_RUN_TIMEOUT: ')
  const record = JSON.parse(timedOut.result.content.slice(timedOut.result.content.indexOf('{')))
  expect(record).toMatchObject({ type: 'ptc/run', status: 'cancelled', reason: 'timeout' })
  const presented = f.notices
    .filter((notice) => notice.type === 'approval/pending' && notice.item?.inputId === 'timeout-input')
    .map((notice) => notice.item)
    .filter((item) => item.tool === 'read_file')
  expect(presented.length === 1 || presented.length === 2).toBe(true)
  for (const item of presented) {
    expect(item).toMatchObject({ tool: 'read_file', repeatable: false })
    expect(item.callId).toMatch(/^ptc:run-[^:]+:c[12]$/)
    expect(['a.txt', 'b.txt']).toContain(JSON.parse(item.argumentsJson).path)
  }
  expect(new Set(presented.map((item) => item.token)).size).toBe(presented.length)
  // No card or queue entry survives the timeout; its token is closed.
  expect((await f.request('open')).approval).toBeNull()
  expect(await f.request('approval/sessions')).toEqual([])
  for (const token of new Set([card.token, ...presented.map((item) => item.token)]))
    await expect(f.request('approval/decide', { token, decision: 'allow' })).rejects.toMatchObject({
      code: 'APPROVAL_CLOSED',
    })
  expect(await f.request('approval/grants')).toEqual([])
  expect((await f.request('open')).approval).toBeNull()
  expect(await f.request('approval/sessions')).toEqual([])
  timedOut.reply({ text: 'Timed out.' })
  await f.next('turn/end')

  // A later turn gets its own fresh cards and completes normally.
  await f.request('submit', {
    inputId: 'timeout-recovery-input',
    text: 'Read one file after the timed-out run.',
    mode: 'workspace',
    approval: 'ask-all',
  })
  const second = await f.next('model')
  second.reply({
    tool: 'run_code',
    id: 'call_recovery',
    args: {
      code: 'return (await tools.read_file({ path: "a.txt" })).content',
      description: 'Recovery read',
      timeoutMs: 1400,
    },
  })
  const outer2 = (await f.next('approval/pending')).item
  expect(outer2.token).not.toBe(outer.token)
  await f.request('approval/decide', { token: outer2.token, decision: 'allow' })
  const nested2 = (await f.next('approval/pending')).item
  expect(nested2.token).not.toBe(card.token)
  expect(nested2.callId).toMatch(/^ptc:run-[^:]+:c1$/)
  expect(nested2.callId).not.toBe(card.callId)
  expect(nested2.argumentsJson).toBe('{"path":"a.txt"}')
  await f.request('approval/decide', { token: nested2.token, decision: 'allow' })
  const recovered = await f.next('model')
  expect(recovered.result.id).toBe('call_recovery')
  expect(JSON.parse(recovered.result.content)).toMatchObject({
    type: 'ptc/run',
    status: 'completed',
    value: 'alpha\n',
  })
  recovered.reply({ text: 'Recovered.' })
  await f.next('turn/end')
  expect((await f.request('open')).approval).toBeNull()
  expect(await f.request('approval/sessions')).toEqual([])
  expect(await f.request('approval/grants')).toEqual([])
}, 40000)
