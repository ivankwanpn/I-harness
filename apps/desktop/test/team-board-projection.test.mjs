import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { ensureStateRoot, localWorkspace, stateRootManifestPath, teammatesMode } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'

afterEach(() => vi.unstubAllEnvs())

it('reads persisted Team mode without creating files, adopting legacy journals or trusting a foreign state root', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-board-mode-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const host = await createDesktopHost(
    { workspace, home, openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }) },
    vi.fn(),
  )
  onTestFinished(() => host.close())
  const ws = await localWorkspace(workspace, { home })
  onTestFinished(() => ws.close())
  const modeRoot = path.join(ws.root, '.teammates-mode')
  const snapshot = async () => (await readdir(root, { recursive: true })).sort()
  const seed = async (enabled, options) => {
    const { sessionId } = await host.request('create', { mode: 'workspace' })
    const { birth } = await ws.passiveSessionHeader(sessionId)
    const mode = teammatesMode(ws.storage, modeRoot, sessionId, birth, ws.assertWorkspace, options)
    await mode.set(enabled)
    const file = ws.storage.generationPath(modeRoot, birth, ws.storage.COMMIT_LOG_GENERATION)
    return { sessionId, mode, file }
  }
  const check = async ({ sessionId, file }, reasonCode) => {
    const before = await snapshot()
    const bytes = await readFile(file)
    expect(await host.request('team-board/read', { sessionId })).toEqual({
      supported: reasonCode !== 'mode-invalid', enabled: reasonCode === 'board-missing',
      revision: 0, maxTasks: 256, tasks: [], reasonCode,
    })
    expect(await snapshot()).toEqual(before)
    expect(await readFile(file)).toEqual(bytes)
  }

  const legacy = await seed(true)
  await check(legacy, 'board-missing')
  // A first set(false) persists only the header, not a mode row.
  await check(await seed(false, { stateRoot: home }), 'team-mode-disabled')
  const bound = await seed(true, { stateRoot: home })
  await check(bound, 'board-missing')

  const bytes = await readFile(bound.file)
  await writeFile(bound.file, bytes.subarray(0, -1))
  await check(bound, 'mode-invalid')
  await writeFile(bound.file, await readFile(legacy.file))
  await check(bound, 'mode-invalid')
  await writeFile(bound.file, bytes)
  await rm(stateRootManifestPath(home))
  await check(bound, 'mode-invalid')
  await ensureStateRoot(home)
  await check(bound, 'mode-invalid')
  await check(legacy, 'board-missing')
  await legacy.mode.set(false)
  await check(legacy, 'team-mode-disabled')
})

it.each(['ask-changes', 'full-access'])('reads the board and records valid local updates without approval churn in %s', async (approval) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-board-projection-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const packets = []
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 20, completion_tokens: 5 }),
    async handleTool(packet) {
      const { offered, result } = packet
      packets.push({ offered, result })
      if (result?.id === 'create-task') {
        return { tool: 'get_tool_details', args: { name: 'team_task_update' }, id: 'inspect-task' }
      }
      if (result?.id === 'inspect-task') {
        return {
          tool: 'team_task_update',
          args: { taskId: 'task-1', expectedRevision: 1, action: 'claim', details: null },
          id: 'claim-task',
        }
      }
      if (result?.id === 'claim-task') return { text: 'Shared task claimed.' }
      if (!result && offered.includes('team_task_create')) {
        return {
          tool: 'team_task_create',
          args: { title: 'Inspect API', details: 'Read handlers', writeScopes: ['src'] },
          id: 'create-task',
        }
      }
      return { text: 'Finished.' }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  const notices = []
  const open = () =>
    createDesktopHost(
      {
        workspace,
        home,
        openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
      },
      (notice) => notices.push(notice),
    )
  let host = await open()
  onTestFinished(async () => {
    await host.close().catch(() => {})
    await peer.close()
  })
  const snapshot = async () => (await readdir(root, { recursive: true })).sort()
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const read = () => host.request('team-board/read', { sessionId })

  // Default Team mode off: passive empty answer and no filesystem mutation.
  const beforeOff = await snapshot()
  expect(await read()).toEqual({
    supported: true, enabled: false, revision: 0, maxTasks: 256, tasks: [], reasonCode: 'team-mode-disabled',
  })
  expect(await snapshot()).toEqual(beforeOff)

  const opened = await host.request('open', { sessionId })
  if (approval === 'full-access') await host.request('approval/native-full', {
    sessionId, birth: opened.birth, selectionVersion: opened.selectionVersion, policy: 'full-access',
  })
  expect(await host.request('teammates/mode', { sessionId, enabled: true })).toEqual({
    enabled: true, birth: opened.birth,
  })
  // Team mode enabled but no board journal yet: read alone must not create one.
  const beforeMissing = await snapshot()
  expect(await read()).toEqual({
    supported: true, enabled: true, revision: 0, maxTasks: 256, tasks: [], reasonCode: 'board-missing',
  })
  expect(await snapshot()).toEqual(beforeMissing)
  expect((await snapshot()).some((name) => name.includes('.teammates-service') && name.includes('board'))).toBe(false)

  // Real Desktop root model tools create and claim task-1 through durable service callbacks.
  await host.request('submit', {
    sessionId, inputId: 'human-board-1', text: 'Create and claim a shared task.',
    mode: 'workspace', approval,
  })
  await vi.waitFor(
    () => expect(notices.filter((notice) => notice.type === 'team-board/changed' && notice.sessionId === sessionId)).toHaveLength(2),
    { timeout: 15000 },
  )
  const events = notices.filter((notice) => notice.type === 'team-board/changed' && notice.sessionId === sessionId)
  expect(events.map((event) => event.revision)).toEqual([1, 2])
  expect(notices.filter((event) => event.type === 'approval/pending')).toEqual([])
  for (const event of events) expect(event).toMatchObject({ sessionId, birth: opened.birth })
  expect(packets.some((packet) => packet.offered.includes('team_task_create'))).toBe(true)
  expect(packets.some((packet) => packet.offered.includes('team_task_update'))).toBe(true)
  const inspected = packets.find((packet) => packet.result?.id === 'inspect-task')
  expect(JSON.parse(inspected.result.content)).toMatchObject({
    name: 'team_task_update',
    availability: 'available',
    effect: 'write',
    inputSchema: { properties: { expectedRevision: { type: 'integer' }, action: expect.any(Object) } },
  })
  const expected = {
    supported: true,
    enabled: true,
    revision: 2,
    maxTasks: 256,
    tasks: [{
      id: 'task-1', revision: 2, title: 'Inspect API', details: 'Read handlers',
      status: 'in_progress', blockedBy: [], writeScopes: ['src'],
      ownerId: sessionId, ownerName: 'lead', ready: false, writeScopeWarnings: [],
    }],
  }
  expect(await read()).toEqual(expected)

  // Restart reopens the same persisted board projection.
  await host.close()
  host = await open()
  const beforeReopened = await snapshot()
  expect(await read()).toEqual(expected)
  expect(await snapshot()).toEqual(beforeReopened)

  // Corrupt journal is rejected as a safe empty projection, not thrown or partially shown.
  const pathFiles = (await readdir(root, { recursive: true })).map(String)
  const boardFile = pathFiles.find(
    (file) =>
      file.split(path.sep).includes('board') &&
      file.split(path.sep).includes('.teammates-service') &&
      file.endsWith('session.v15.jsonl'),
  )
  expect(boardFile).toBeTruthy()
  await writeFile(path.join(root, boardFile), '{broken\n')
  expect(await read()).toEqual({
    supported: true, enabled: true, revision: 0, maxTasks: 256, tasks: [], reasonCode: 'board-invalid',
  })

  // Missing, invalid and read-only sessions never throw or create files.
  const beforeInvalid = await snapshot()
  const empty = (reasonCode) => ({
    supported: false, enabled: false, revision: 0, maxTasks: 256, tasks: [], reasonCode,
  })
  expect(await host.request('team-board/read', { sessionId: 'missing-session' })).toEqual(empty('not-found'))
  for (const bad of ['../outside', '', null, undefined, 42]) {
    expect(await host.request('team-board/read', { sessionId: bad })).toEqual(empty('invalid-session'))
  }
  expect(await snapshot()).toEqual(beforeInvalid)
  const readOnly = await host.request('create', { mode: 'read' })
  const beforeReadOnlyRead = await snapshot()
  expect(await host.request('team-board/read', { sessionId: readOnly.sessionId })).toEqual(empty('unsupported-session'))
  expect(await snapshot()).toEqual(beforeReadOnlyRead)
}, 30000)
