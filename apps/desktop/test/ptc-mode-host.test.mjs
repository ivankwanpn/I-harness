import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'

afterEach(() => vi.unstubAllEnvs())

const finishedFact = (fact) => ['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact?.type)
const INHERITED = { inheritsTools: true }

it.each(['ptc', 'teammates'])('allows enabling %s before the first message without creating sessions on read', async (key) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-first-mode-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  const host = await createDesktopHost({ workspace, home }, () => {})
  onTestFinished(async () => {
    await host.close()
    await rm(root, { recursive: true, force: true })
  })
  const sessionId = 'main'
  const ask = (kind, fields = {}) => host.request(kind, { sessionId, ...fields })
  const opened = await ask('open')
  expect(opened.birth).toBeUndefined()
  const before = await readdir(root, { recursive: true })
  expect(await ask(key + '/mode/read')).toMatchObject({ eligible: true, enabled: false })
  expect(await readdir(root, { recursive: true })).toEqual(before)
  await expect(ask(key + '/mode', { sessionId: 'not-current', enabled: true })).rejects.toThrow()
  const mode = await ask(key + '/mode', { enabled: true })
  expect(mode.enabled).toBe(true)
  expect(await ask('open')).toMatchObject({ birth: mode.birth, inputCount: 0, workspaceEdits: true })
  expect(await ask(key + '/mode/read')).toMatchObject({ eligible: true, enabled: true })
  const other = key === 'ptc' ? 'teammates' : 'ptc'
  expect(await ask(other + '/mode/read')).toMatchObject({ eligible: true, enabled: false })
}, 20000)

it('keeps PTC mode default-off and passive, toggles only by human RPC, persists for the birth, and rejects unsupported sessions', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-ptc-mode-status-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  const seedWs = await localWorkspace(workspace, { home })
  try {
    const seed = seedWs.location('seed', { workspaceEdits: true })
    await withResource(await seed.writer(false), () => {})
    const header = await withResource(await seed.read(), (log) => log.header())
    for (const [sessionId, patch] of [
      ['legacy-schema3', { schema: 3 }],
      ['preset-session', { preset: { name: 'fixture', model: { profile: null, model: 'fixture' } } }],
      ['proposal-session', { proposal: { base: 'a'.repeat(64), branch: 'refs/heads/neo-fixture', worktree: path.join(root, 'worktree') } }],
    ]) {
      await withResource(
        await seedWs.storage.createCommitLog(
          { root: seedWs.root, sessionId, lease: { deadlineMs: 1500 } },
          { header: { ...header, ...patch } },
        ),
        () => {},
      )
    }
  } finally {
    await seedWs.close().catch(() => {})
  }

  const notices = []
  let host = await createDesktopHost({ workspace, home }, (notice) => notices.push(notice))
  onTestFinished(() => host.close().catch(() => {}))
  let { sessionId } = await host.request('create', { mode: 'workspace' })
  const read = () => host.request('ptc/mode/read', { sessionId })
  const snapshot = async () => (await readdir(root, { recursive: true })).sort()

  const beforeRead = await snapshot()
  expect(await read()).toEqual({ ...INHERITED, enabled: false, eligible: true, busy: false })
  // Renderer-supplied capability fields are ignored; only the host startup
  // option determines the reported capability.
  expect(await host.request('ptc/mode/read', { sessionId, readOnly: false, guardedWriteTools: true })).toEqual({
    ...INHERITED,
    enabled: false,
    eligible: true,
    busy: false,
  })
  expect(await snapshot()).toEqual(beforeRead)
  expect((await snapshot()).some((name) => name.includes('.ptc-mode'))).toBe(false)

  await expect(host.request('ptc/mode', { sessionId, enabled: 'yes' })).rejects.toMatchObject({ code: 'PTC_MODE_INVALID' })
  const enabled = await host.request('ptc/mode', { sessionId, enabled: true, readOnly: false, guardedWriteTools: true })
  expect(enabled).toEqual({ enabled: true, birth: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(await read()).toEqual({ ...INHERITED, enabled: true, eligible: true, busy: false })
  expect(notices).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ sessionId, type: 'ptc/mode/changed', enabled: true, birth: enabled.birth }),
    ]),
  )

  // Durable opt-in survives a normal host restart, and disabling also persists.
  await host.close()
  host = await createDesktopHost({ workspace, home }, (notice) => notices.push(notice))
  expect(await read()).toEqual({ ...INHERITED, enabled: true, eligible: true, busy: false })
  expect(await host.request('ptc/mode', { sessionId, enabled: false })).toEqual({ enabled: false, birth: enabled.birth })
  expect(await read()).toEqual({ ...INHERITED, enabled: false, eligible: true, busy: false })
  expect(notices).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ sessionId, type: 'ptc/mode/changed', enabled: false, birth: enabled.birth }),
    ]),
  )

  // Only ordinary schema-4 workspace chats are eligible (read-only sessions and
  // legacy/preset/proposal journals fail closed).
  for (const mode of ['read']) {
    const created = await host.request('create', { mode })
    await expect(host.request('ptc/mode/read', { sessionId: created.sessionId })).resolves.toEqual({
      ...INHERITED,
      enabled: false,
      eligible: false,
      busy: false,
      reasonCode: 'unsupported-session',
    })
    await expect(host.request('ptc/mode', { sessionId: created.sessionId, enabled: true })).rejects.toMatchObject({
      code: 'PTC_MODE_UNAVAILABLE',
    })
  }
  for (const seeded of ['legacy-schema3', 'preset-session', 'proposal-session']) {
    await expect(host.request('ptc/mode/read', { sessionId: seeded })).resolves.toEqual({
      ...INHERITED,
      enabled: false,
      eligible: false,
      busy: false,
      reasonCode: 'unsupported-session',
    })
    await expect(host.request('ptc/mode', { sessionId: seeded, enabled: true })).rejects.toMatchObject({
      code: 'PTC_MODE_UNAVAILABLE',
    })
  }
  const beforeInvalid = await snapshot()
  await expect(host.request('ptc/mode/read', { sessionId: 'missing-session' })).resolves.toEqual({
    ...INHERITED,
    enabled: false,
    eligible: false,
    busy: false,
    reasonCode: 'not-found',
  })
  for (const bad of ['../outside', '', null, undefined, 42]) {
    await expect(host.request('ptc/mode/read', { sessionId: bad })).resolves.toEqual({
      ...INHERITED,
      enabled: false,
      eligible: false,
      busy: false,
      reasonCode: 'invalid-session',
    })
  }
  expect(await snapshot()).toEqual(beforeInvalid)
  await expect(host.request('ptc/mode', { sessionId: 'missing-session', enabled: true })).rejects.toMatchObject({
    code: 'PTC_SESSION_REQUIRED',
  })
}, 30000)

it('reports guarded-write capability only from the trusted startup env, independently of the durable human opt-in', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-ptc-mode-capability-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const ENV = 'IH_NEO_DESKTOP_PTC_WRITE_TOOLS'
  vi.stubEnv(ENV, 'create_workspace_file,edit_workspace_file')
  let host = await createDesktopHost(
    {
      workspace,
      home,
      // An in-process config object cannot override the operator environment.
      ptc: { tools: ['read_file'], writeTools: [] },
    },
    () => {},
  )
  onTestFinished(() => host?.close().catch(() => {}))
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const read = (extra = {}) => host.request('ptc/mode/read', { sessionId, ...extra })
  const guarded = { readOnly: false, guardedWriteTools: true }

  expect(await read()).toEqual({ ...guarded, enabled: false, eligible: true, busy: false })
  expect(await read({ readOnly: true, guardedWriteTools: false })).toEqual({
    ...guarded,
    enabled: false,
    eligible: true,
    busy: false,
  })
  expect(
    await host.request('ptc/mode', {
      sessionId,
      enabled: true,
      readOnly: true,
      guardedWriteTools: false,
    }),
  ).toEqual({ enabled: true, birth: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(await read()).toEqual({
    ...guarded,
    enabled: true,
    eligible: true,
    busy: false,
  })

  // Capability is startup configuration, not part of the durable mode; the
  // human-enabled mode persists when the next host starts with one write tool.
  await host.close()
  vi.stubEnv(ENV, 'edit_workspace_file')
  host = await createDesktopHost({ workspace, home }, () => {})
  expect(await read()).toEqual({
    ...guarded,
    enabled: true,
    eligible: true,
    busy: false,
  })

  await host.close()
  vi.stubEnv(ENV, undefined)
  host = await createDesktopHost({ workspace, home }, () => {})
  expect(await read()).toEqual({
    ...INHERITED,
    enabled: true,
    eligible: true,
    busy: false,
  })
  expect(await host.request('ptc/mode', { sessionId, enabled: false })).toEqual({
    enabled: false,
    birth: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  expect(await read()).toEqual({ ...INHERITED, enabled: false, eligible: true, busy: false })
}, 30000)

it('reports busy while a turn is active and rejects toggling until it finishes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-ptc-mode-busy-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 4, completion_tokens: 2 }),
    handleTool() {
      started.resolve()
      return gate.promise
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  const host = await createDesktopHost({ workspace, home }, () => {})
  onTestFinished(async () => {
    gate.resolve({ text: 'Finished.' })
    await host.close().catch(() => {})
    await peer.close()
  })
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  await host.request('submit', { sessionId, inputId: 'ptc-busy-1', text: 'Hold this turn open.', mode: 'workspace' })
  await started.promise
  await expect(host.request('ptc/mode/read', { sessionId })).resolves.toEqual({
    ...INHERITED,
    enabled: false,
    eligible: true,
    busy: true,
    reasonCode: 'busy',
  })
  await expect(host.request('ptc/mode', { sessionId, enabled: true })).rejects.toMatchObject({ code: 'PTC_MODE_BUSY' })
  expect(await host.request('ptc/mode/read', { sessionId })).toMatchObject({ enabled: false, busy: true, reasonCode: 'busy' })
}, 20000)

it('real RPC with a host-restricted read catalog: default off omits run_code, human enable offers it, root runs real QuickJS get_tool_details, disable omits it, and durable mode survives reopen', async () => {
  vi.stubEnv('IH_NEO_DESKTOP_PTC_WRITE_TOOLS', '')
  const READ_ONLY = { readOnly: true, guardedWriteTools: false }
  const root = await mkdtemp(path.join(tmpdir(), 'neo-ptc-mode-e2e-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  await mkdir(path.join(workspace, 'notes'))
  await mkdir(path.join(workspace, 'assets'))
  await writeFile(path.join(workspace, 'notes', 'a.txt'), 'alpha needle one\nalpha line two\n')
  await writeFile(path.join(workspace, 'notes', 'b.txt'), 'needle in b\nalpha tail\n')
  await writeFile(path.join(workspace, 'notes', 'big.txt'), 'A'.repeat(5000))
  await writeFile(path.join(workspace, 'assets', 'pixel.bin'), Buffer.from([0, 1, 2, 255]))
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  const script = [
    'const surface = Object.keys(tools).sort()',
    'const results = await Promise.all([',
    "  tools.read_file({ path: 'notes/a.txt' }),",
    "  tools.search_text({ pattern: 'needle' }),",
    "  tools.find_files({ query: 'notes/' }),",
    "  tools.get_tool_details({ name: 'read_session_goal' }),",
    '])',
    'const [a, hits, files, details] = results',
    "const large = await tools.read_file({ path: 'notes/big.txt', maxBytes: 4096 })",
    'let imageError',
    'try {',
    "  await tools.read_file({ path: 'assets/pixel.bin' })",
    '} catch (error) {',
    '  imageError = error.message',
    '}',
    'const hitLines = hits.matches.map((hit) => hit.path + ":" + hit.line).sort()',
    'const paths = files.items.map((item) => item.path).sort()',
    'return {',
    '  surface,',
    '  a: a.content,',
    '  hits: hitLines,',
    '  files: paths,',
    '  details: details.name,',
    '  large: { bytes: large.content.length, total: large.totalBytes, more: typeof large.nextOffset === "number" },',
    '  imageError,',
    '  editExposed: typeof tools.edit_workspace_file !== "undefined" || typeof tools.create_workspace_file !== "undefined",',
    '}',
  ].join('\n')
  const modelCalls = []
  let capturedRunCodeResult
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 8, completion_tokens: 4 }),
    handleTool({ offered, result, body }) {
      const user = body.messages.findLast((message) => message.role === 'user')?.content
      const text = typeof user === 'string' ? user : JSON.stringify(user)
      modelCalls.push({
        text,
        offered: [...offered],
        resultId: result?.id,
        continuation: Boolean(result),
      })
      if (result?.id === 'call_ptc') {
        capturedRunCodeResult = result
        return { text: 'PTC_E2E_DONE' }
      }
      if (text.includes('PTC_E2E_PROGRAM') && offered.includes('run_code')) {
        return {
          tool: 'run_code',
          id: 'call_ptc',
          args: { code: script, description: 'Desktop read-only programmatic details', timeoutMs: 1000 },
        }
      }
      return { text: 'PLAIN_E2E_DONE' }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  vi.stubEnv('NO_PROXY', '*')

  const firstRequests = (marker) =>
    modelCalls.filter((entry) => !entry.continuation && entry.text.includes(marker))
  const waiters = new Map()
  const notices = []
  let host
  const openHost = async () => {
    host = await createDesktopHost({ workspace, home }, (notice) => {
      notices.push(notice)
      if (notice.type === 'committed' && notice.record?.fact && finishedFact(notice.record.fact)) {
        const waiter = waiters.get(notice.record.fact.inputId)
        if (waiter) {
          waiters.delete(notice.record.fact.inputId)
          waiter.resolve(notice.record.fact)
        }
      }
    })
    return host
  }
  host = await openHost()
  onTestFinished(async () => {
    await host?.close().catch(() => {})
    await peer.close()
  })
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const runTurn = async (text, inputId) => {
    const finished = new Promise((resolve, reject) => {
      waiters.set(inputId, { resolve, reject })
      setTimeout(() => reject(new Error('turn timed out: ' + inputId)), 15000)
    })
    await host.request('submit', { sessionId, inputId, text, mode: 'workspace' })
    return await finished
  }

  // 1. Default off: the real provider request frame has no run_code.
  expect(await host.request('ptc/mode/read', { sessionId })).toEqual({ ...READ_ONLY, enabled: false, eligible: true, busy: false })
  expect((await runTurn('PTC_E2E_PROGRAM turned off before opt-in', 'ptc-off-1')).type).toBe('turn/end')
  expect(firstRequests('turned off before opt-in')).toHaveLength(1)
  expect(firstRequests('turned off before opt-in')[0].offered).not.toContain('run_code')
  expect(firstRequests('turned off before opt-in')[0].offered).toEqual(
    expect.arrayContaining(['get_tool_details', 'read_file']),
  )
  expect(await host.request('ptc/mode/read', { sessionId })).toMatchObject({ enabled: false })

  // 2. Human-only RPC enables the durable mode; next request offers run_code.
  await host.request('ptc/mode', { sessionId, enabled: true })
  expect((await runTurn('PTC_E2E_PROGRAM loop and Promise.all after enable', 'ptc-on-1')).type).toBe('turn/end')
  expect(firstRequests('loop and Promise.all after enable')).toHaveLength(1)
  const enabledOffered = firstRequests('loop and Promise.all after enable')[0].offered
  expect(enabledOffered).toContain('run_code')
  expect(enabledOffered.filter((name) => /ptc|toggle.*mode|mode.*toggle/i.test(name))).toEqual([])
  expect(capturedRunCodeResult).toBeTruthy()
  expect(capturedRunCodeResult.id).toBe('call_ptc')
  const outer = JSON.parse(capturedRunCodeResult.content)
  expect(outer).toMatchObject({
    type: 'ptc/run',
    version: 1,
    status: 'completed',
    partial: false,
    scriptDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    value: {
      surface: ['find_files', 'get_tool_details', 'read_file', 'search_text'],
      a: 'alpha needle one\nalpha line two\n',
      hits: ['notes/a.txt:1', 'notes/b.txt:1'],
      files: ['notes/a.txt', 'notes/b.txt', 'notes/big.txt'],
      details: 'read_session_goal',
      large: { bytes: 4096, total: 5000, more: true },
      editExposed: false,
    },
  })
  expect(outer.value.imageError).toMatch(/^(NOT_A_TEXT_FILE|INVALID_TEXT_RANGE):/)
  expect(outer.calls).toHaveLength(6)
  expect(outer.calls.map((call) => call.tool)).toEqual([
    'read_file',
    'search_text',
    'find_files',
    'get_tool_details',
    'read_file',
    'read_file',
  ])
  for (const call of outer.calls.slice(0, 5)) {
    expect(call).toMatchObject({ effect: 'read', concurrencySafe: true, status: 'settled', dispatched: true })
    expect(call.outcome.kind).toBe('success')
  }
  expect(outer.calls[0].outcome.value).toMatchObject({
    path: 'notes/a.txt',
    content: 'alpha needle one\nalpha line two\n',
  })
  expect(outer.calls[1].outcome.value.matches.map((hit) => hit.path + ':' + hit.line).sort()).toEqual([
    'notes/a.txt:1',
    'notes/b.txt:1',
  ])
  expect(outer.calls[2].outcome.value.items.map((item) => item.path).sort()).toEqual([
    'notes/a.txt',
    'notes/b.txt',
    'notes/big.txt',
  ])
  expect(outer.calls[3].outcome.value.name).toBe('read_session_goal')
  expect(outer.calls[4].outcome.value).toMatchObject({ path: 'notes/big.txt', offset: 0, totalBytes: 5000, nextOffset: 4096 })
  expect(outer.calls[5]).toMatchObject({
    tool: 'read_file',
    args: { path: 'assets/pixel.bin' },
    status: 'settled',
    dispatched: true,
    outcome: { kind: 'error', error: { code: 'tool-error' } },
  })
  expect(outer.calls[5].outcome.error.message).toMatch(/^(NOT_A_TEXT_FILE|INVALID_TEXT_RANGE):/)
  // No write/edit tool appears anywhere in the guest SDK, calls or allowed list.
  expect(JSON.stringify(outer.calls.map((call) => call.tool))).not.toMatch(/edit|write|create_workspace|apply_patch/)
  // Model/guest could not change durable mode; only the human RPC did.
  const observed = notices.filter(n => n.type === 'committed' && n.record.fact.inputId === 'ptc-on-1')
    .find(n => n.record.fact.type === 'tool/result' && n.record.fact.callId === 'call_ptc').record
  expect(observed.program).toMatchObject({
    total: 6, issues: 1, state: 'partial', description: 'Desktop read-only programmatic details',
    groups: [
      { tool: 'read_file', count: 3 },
      { tool: 'search_text', count: 1 },
      { tool: 'find_files', count: 1 },
    ],
  })
  expect(observed.program.rows.map(r => r.tool)).toEqual(outer.calls.map(c => c.tool))
  expect(notices.filter(n => n.type === 'ptc/dispatch' && n.inputId === 'ptc-on-1')
    .map(n => n.tool).sort()).toEqual(outer.calls.map(c => c.tool).sort())
  expect(await host.request('ptc/mode/read', { sessionId })).toMatchObject({ enabled: true })
  const noticesAfterPtc = notices.filter((notice) => notice.type === 'ptc/mode/changed')
  expect(noticesAfterPtc).toHaveLength(1)

  // 3. Human disable is effective on the very next request.
  await host.request('ptc/mode', { sessionId, enabled: false })
  expect((await runTurn('PTC_E2E_PROGRAM after disable', 'ptc-off-2')).type).toBe('turn/end')
  expect(firstRequests('after disable')).toHaveLength(1)
  expect(firstRequests('after disable')[0].offered).not.toContain('run_code')

  // 4. Durable opt-in persists across a normal host reopen and gates requests again.
  await host.request('ptc/mode', { sessionId, enabled: true })
  await host.close()
  host = await openHost()
  expect(await host.request('ptc/mode/read', { sessionId })).toEqual({ ...READ_ONLY, enabled: true, eligible: true, busy: false })
  expect((await runTurn('PTC_E2E_PROGRAM after reopen while enabled', 'ptc-on-2')).type).toBe('turn/end')
  expect(firstRequests('after reopen while enabled')[0].offered).toContain('run_code')
  const reopenedOuter = JSON.parse(capturedRunCodeResult.content)
  expect(reopenedOuter.status).toBe('completed')
  expect(reopenedOuter.calls).toHaveLength(6)
  const { events } = await host.request('open', { sessionId })
  expect(events.find(row => row.revision === observed.revision).program).toEqual(observed.program)
  // Disable after reopen: omitted again.
  await host.request('ptc/mode', { sessionId, enabled: false })
  expect((await runTurn('PTC_E2E_PROGRAM after reopened disable', 'ptc-off-3')).type).toBe('turn/end')
  expect(firstRequests('after reopened disable')[0].offered).not.toContain('run_code')
  expect(await host.request('ptc/mode/read', { sessionId })).toMatchObject({ enabled: false })
}, 40000)
