import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

afterEach(() => vi.unstubAllEnvs())

it('passively reads the durable board, follows real model-tool mutations and rejects corrupt/unsupported sessions safely', async () => {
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
        return {
          tool: 'team_task_update',
          args: { taskId: 'task-1', expectedRevision: 1, action: 'claim' },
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
  await host.request('approval/native-full', {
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
    mode: 'workspace', approval: 'full-access',
  })
  await vi.waitFor(
    () => expect(notices.filter((notice) => notice.type === 'team-board/changed' && notice.sessionId === sessionId)).toHaveLength(2),
    { timeout: 15000 },
  )
  const events = notices.filter((notice) => notice.type === 'team-board/changed' && notice.sessionId === sessionId)
  expect(events.map((event) => event.revision)).toEqual([1, 2])
  for (const event of events) expect(event).toMatchObject({ sessionId, birth: opened.birth })
  expect(packets.some((packet) => packet.offered.includes('team_task_create'))).toBe(true)
  expect(packets.some((packet) => packet.offered.includes('team_task_update'))).toBe(true)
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
  expect(await read()).toEqual(expected)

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
