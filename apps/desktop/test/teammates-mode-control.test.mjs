import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

afterEach(() => vi.unstubAllEnvs())

it('reads Team mode safely without creating files, toggles by RPC with an event, and rejects unavailable sessions', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-mode-status-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  // Seed a normal log to obtain the exact workspace header, then create legacy and preset sessions directly.
  const seedWs = await localWorkspace(workspace, { home })
  try {
    const seed = seedWs.location('seed', { workspaceEdits: true })
    await withResource(await seed.writer(false), () => {})
    const header = await withResource(await seed.read(), (log) => log.header())
    for (const [sessionId, patch] of [
      ['legacy-schema3', { schema: 3 }],
      ['preset-session', { preset: { name: 'fixture', model: { profile: null, model: 'fixture' } } }],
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
  const host = await createDesktopHost({ workspace, home }, (notice) => notices.push(notice))
  onTestFinished(() => host.close())
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const read = () => host.request('teammates/mode/read', { sessionId })
  const snapshot = async () => (await readdir(root, { recursive: true })).sort()

  const beforeRead = await snapshot()
  expect(await read()).toEqual({ enabled: false, eligible: true, busy: false })
  expect(await snapshot()).toEqual(beforeRead)
  expect((await snapshot()).some((name) => name.includes('.teammates-mode'))).toBe(false)

  const enabled = await host.request('teammates/mode', { sessionId, enabled: true })
  expect(enabled).toEqual({ enabled: true, birth: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(await read()).toEqual({ enabled: true, eligible: true, busy: false })
  expect(notices).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ sessionId, type: 'teammates/mode/changed', enabled: true, birth: enabled.birth }),
    ]),
  )
  const disabled = await host.request('teammates/mode', { sessionId, enabled: false })
  expect(disabled).toEqual({ enabled: false, birth: enabled.birth })
  expect(await read()).toEqual({ enabled: false, eligible: true, busy: false })
  expect(notices).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ sessionId, type: 'teammates/mode/changed', enabled: false, birth: enabled.birth }),
    ]),
  )

  // Ordinary workspace chat required: read-only sessions are readable but ineligible; set rejects.
  for (const mode of ['read']) {
    const created = await host.request('create', { mode })
    await expect(host.request('teammates/mode/read', { sessionId: created.sessionId })).resolves.toEqual({
      enabled: false,
      eligible: false,
      busy: false,
      reasonCode: 'unsupported-session',
    })
    await expect(
      host.request('teammates/mode', { sessionId: created.sessionId, enabled: true }),
    ).rejects.toMatchObject({ code: 'TEAMMATES_MODE_UNAVAILABLE' })
  }

  for (const seeded of ['legacy-schema3', 'preset-session']) {
    await expect(host.request('teammates/mode/read', { sessionId: seeded })).resolves.toEqual({
      enabled: false,
      eligible: false,
      busy: false,
      reasonCode: 'unsupported-session',
    })
    await expect(host.request('teammates/mode', { sessionId: seeded, enabled: true })).rejects.toMatchObject({
      code: 'TEAMMATES_MODE_UNAVAILABLE',
    })
  }

  // Not found/invalid/missing IDs are safe reads, never errors and never create feature files.
  const beforeInvalid = await snapshot()
  await expect(host.request('teammates/mode/read', { sessionId: 'missing-session' })).resolves.toEqual({
    enabled: false,
    eligible: false,
    busy: false,
    reasonCode: 'not-found',
  })
  for (const bad of ['../outside', '', null, undefined, 42]) {
    await expect(host.request('teammates/mode/read', { sessionId: bad })).resolves.toEqual({
      enabled: false,
      eligible: false,
      busy: false,
      reasonCode: 'invalid-session',
    })
  }
  expect(await snapshot()).toEqual(beforeInvalid)
  await expect(host.request('teammates/mode', { sessionId: 'missing-session', enabled: true })).rejects.toMatchObject({
    code: 'TEAMMATE_SESSION_REQUIRED',
  })
}, 20000)

it('reports busy on read and rejects toggling while the root actor has an active turn', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-mode-busy-'))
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
  await host.request('submit', {
    sessionId,
    inputId: 'busy-turn-1',
    text: 'Hold this turn open.',
    mode: 'workspace',
  })
  await started.promise
  await expect(host.request('teammates/mode/read', { sessionId })).resolves.toEqual({
    enabled: false,
    eligible: true,
    busy: true,
    reasonCode: 'busy',
  })
  await expect(host.request('teammates/mode', { sessionId, enabled: true })).rejects.toMatchObject({
    code: 'TEAMMATES_BUSY',
  })
  expect(await host.request('teammates/mode/read', { sessionId })).toEqual({
    enabled: false,
    eligible: true,
    busy: true,
    reasonCode: 'busy',
  })
}, 20000)
