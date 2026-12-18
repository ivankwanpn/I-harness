import { expect, it, vi, onTestFinished, afterEach } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'

afterEach(() => vi.unstubAllEnvs())

const usage = { prompt_tokens: 24, completion_tokens: 6 }
const offeredBy = (offered) => new Set(offered)
function lastUserText(body) {
  const messages = body?.messages ?? body?.input ?? []
  const user = [...messages].reverse().find((m) => m.role === 'user' || m.type === 'user')
  const content = user?.content
  return typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block) => (typeof block === 'string' ? block : block?.text ?? '')).join('\n')
      : ''
}

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-desktop-'))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  const home = path.join(root, 'state')
  const packets = []
  let rootSpawnsBeta = false
  let rootSawReview = false
  let rootSawAlphaCompletion = false
  const peer = await startLocalModels({
    usage: () => usage,
    async handleTool(packet) {
      const { offered, result, body } = packet
      const names = offeredBy(offered)
      const user = lastUserText(body)
      packets.push({ offered, result, user, model: body?.model })
      const isRoot = names.has('subagent') || names.has('get_goal')
      if (isRoot) {
        if (!names.has('subagent')) return { text: 'Plain root response.' }
        if (result?.id === 'call-spawn-alpha') {
          return { tool: 'wait_agent', args: { targets: ['alpha'], timeoutMs: 8000 }, id: 'call-wait-alpha' }
        }
        if (result?.id === 'call-wait-alpha') return { text: 'Waiting for teammate completion.' }
        if (result?.id === 'call-spawn-beta') {
          return { tool: 'wait_agent', args: { targets: ['beta'], timeoutMs: 8000 }, id: 'call-wait-beta' }
        }
        if (result?.id === 'call-wait-beta') return { text: 'Waiting for reviewer findings.' }
        if (result) return { text: 'Root observed tool result.' }
        if (user.includes('Coordinate the fixture edit and review.')) {
          return {
            tool: 'subagent',
            args: {
              role: 'implementer',
              name: 'alpha',
              description: 'Edit the fixture file',
              prompt: 'Edit task.txt by replacing hello with world.',
            },
            id: 'call-spawn-alpha',
          }
        }
        if (user.includes('edited task.txt')) {
          rootSawAlphaCompletion = true
          rootSpawnsBeta = true
          return {
            tool: 'subagent',
            args: {
              role: 'reviewer',
              name: 'beta',
              description: 'Review the fixture change',
              prompt: 'Review the changed task.txt and report findings.',
            },
            id: 'call-spawn-beta',
          }
        }
        if (user.includes('findings: task.txt approved')) {
          rootSawReview = true
          return { text: 'Review findings received. Team workflow complete.' }
        }
        return { text: 'Team root acknowledged.' }
      }
      if (names.has('edit_workspace_file')) {
        if (!result) return { tool: 'read_file', args: { path: 'task.txt' }, id: 'alpha-read' }
        if (result.id === 'alpha-read') {
          const read = JSON.parse(result.content)
          return {
            tool: 'edit_workspace_file',
            args: { path: 'task.txt', version: read.version, oldText: 'hello', newText: 'world' },
            id: 'alpha-edit',
          }
        }
        if (result.id === 'alpha-edit') return { text: 'edited task.txt' }
        return { text: 'edited task.txt' }
      }
      // Reviewer child: no write tools are offered; attempt an invented edit and then report findings.
      if (!result) {
        return {
          tool: 'edit_workspace_file',
          args: { path: 'task.txt', version: 'forged', oldText: 'world', newText: 'hacked' },
          id: 'beta-forbidden-edit',
        }
      }
      if (result.id === 'beta-forbidden-edit') return { text: 'findings: task.txt approved' }
      return { text: 'findings: task.txt approved' }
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
    await rm(root, { recursive: true, force: true })
  })
  return {
    root,
    workspace,
    home,
    peer,
    packets,
    notices,
    get host() {
      return host
    },
    async reopen() {
      await host.close()
      host = await open()
      return host
    },
    rootFlags: () => ({ rootSpawnsBeta, rootSawReview, rootSawAlphaCompletion }),
  }
}

async function rootSession(f, sessionId) {
  const ws = await localWorkspace(f.workspace, { home: f.home })
  try {
    const reader = await ws.location(sessionId).read()
    return await withResource(reader, (log) => openTextEventHistory(log))
  } finally {
    await ws.close().catch(() => {})
  }
}

it('enables durable Team mode by human RPC and runs the real root -> implementer edit -> completion -> reviewer -> findings workflow without duplicates on reopen', async () => {
  const f = await fixture()
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  const full = await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  expect(full).toMatchObject({ policy: 'full-access' })
  const enabled = await rpc('teammates/mode', { enabled: true })
  expect(enabled).toEqual({ enabled: true, birth: opened.birth })
  const submitted = await rpc('submit', {
    inputId: 'human-team-1',
    text: 'Coordinate the fixture edit and review.',
    mode: 'workspace',
    approval: 'full-access',
  })
  expect(submitted.inputId).toBe('human-team-1')

  await vi.waitFor(() => {
    expect(f.rootFlags()).toEqual({ rootSpawnsBeta: true, rootSawReview: true, rootSawAlphaCompletion: true })
  }, { timeout: 12000 })
  expect(await readFile(path.join(f.workspace, 'task.txt'), 'utf8')).toBe('world\n')

  const rootPackets = f.packets.filter((packet) => packet.offered.includes('subagent'))
  expect(rootPackets.length).toBeGreaterThanOrEqual(4)
  for (const packet of rootPackets) {
    expect(packet.offered).toEqual(
      expect.arrayContaining(['subagent', 'list_agents', 'send_message', 'wait_agent', 'interrupt_agent']),
    )
  }
  const implementerPackets = f.packets.filter(
    (packet) => packet.offered.includes('edit_workspace_file') && !packet.offered.includes('subagent'),
  )
  expect(implementerPackets.length).toBeGreaterThanOrEqual(2)
  const reviewerPackets = f.packets.filter(
    (packet) =>
      packet.offered.includes('read_file') &&
      !packet.offered.includes('edit_workspace_file') &&
      !packet.offered.includes('subagent'),
  )
  expect(reviewerPackets.length).toBeGreaterThanOrEqual(2)

  const snapshot = await rootSession(f, sessionId)
  const teammateInputs = snapshot.inputs.filter((input) => input.origin?.kind === 'host' && input.origin.purpose === 'teammate')
  expect(teammateInputs.length).toBe(2)
  expect(teammateInputs.every((input) => input.origin.kind === 'host')).toBe(true)
  expect(teammateInputs.map((input) => input.text).join('\n')).toContain('edited task.txt')
  expect(teammateInputs.map((input) => input.text).join('\n')).toContain('findings: task.txt approved')
  expect(snapshot.inputs.find((input) => input.inputId === 'human-team-1')?.origin).toEqual({ kind: 'human' })

  // Quiescent restart: same durable ledger/bindings/mode, no duplicate completion input and no extra model turn.
  const beforeTexts = snapshot.inputs.map((input) => input.inputId)
  const beforePackets = f.packets.length
  const reopened = await f.reopen()
  const view = await reopened.request('open', { sessionId })
  expect(view).toMatchObject({ sessionId })
  await new Promise((resolve) => setTimeout(resolve, 300))
  const after = await rootSession(f, sessionId)
  expect(after.inputs.map((input) => input.inputId)).toEqual(beforeTexts)
  expect(f.packets.length).toBe(beforePackets)
  expect((await readFile(path.join(f.workspace, 'task.txt'), 'utf8'))).toBe('world\n')
}, 30000)

it('defaults Team mode off, mounts the five tools only while human-enabled, and restores plain behavior when disabled', async () => {
  const f = await fixture()
  const { sessionId } = await f.host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => f.host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  await rpc('submit', {
    inputId: 'human-off-1',
    text: 'Plain turn before enabling team mode.',
    mode: 'workspace',
    approval: 'full-access',
  })
  await vi.waitFor(() => expect(f.packets.length).toBe(1), { timeout: 10000 })
  expect(f.packets[0].offered).not.toContain('subagent')
  expect(f.packets[0].offered).not.toContain('list_agents')
  await vi.waitFor(async () => {
    const snapshot = await rootSession(f, sessionId)
    expect(snapshot.inputs.find((input) => input.inputId === 'human-off-1')?.status).toBe('completed')
  }, { timeout: 10000 })

  expect(await rpc('teammates/mode', { enabled: true })).toEqual({ enabled: true, birth: opened.birth })
  await rpc('submit', {
    inputId: 'human-on-1',
    text: 'Plain root turn after enabling team mode.',
    mode: 'workspace',
    approval: 'full-access',
  })
  await vi.waitFor(() => expect(f.packets.length).toBe(2), { timeout: 10000 })
  expect(f.packets[1].offered).toEqual(
    expect.arrayContaining(['subagent', 'list_agents', 'send_message', 'wait_agent', 'interrupt_agent']),
  )
  await vi.waitFor(async () => {
    const snapshot = await rootSession(f, sessionId)
    expect(snapshot.inputs.find((input) => input.inputId === 'human-on-1')?.status).toBe('completed')
  }, { timeout: 10000 })

  expect(await rpc('teammates/mode', { enabled: false })).toEqual({ enabled: false, birth: opened.birth })
  await rpc('submit', {
    inputId: 'human-off-2',
    text: 'Plain turn after disabling team mode.',
    mode: 'workspace',
    approval: 'full-access',
  })
  await vi.waitFor(() => expect(f.packets.length).toBe(3), { timeout: 10000 })
  expect(f.packets[2].offered).not.toContain('subagent')
  expect(f.packets[2].offered).not.toContain('wait_agent')
}, 30000)
