import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import {
  TEAMMATE_ACTOR_CAPABILITIES,
  createTeammatesLedger,
  localWorkspace,
  withResource,
} from '@ih-neo/local-session'

afterEach(() => vi.unstubAllEnvs())

const usage = { prompt_tokens: 24, completion_tokens: 6 }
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

it('Desktop close gracefully cancels a live child provider request within the bounded shutdown window and records a truthful terminal fact without starting root work', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-team-desktop-shutdown-'))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'task.txt'), 'hello\n')
  let releaseChild
  const childGate = new Promise((resolve) => {
    releaseChild = resolve
  })
  let childStartedResolve
  const childStarted = new Promise((resolve) => {
    childStartedResolve = resolve
  })
  let childRequests = 0
  const peer = await startLocalModels({
    usage: () => usage,
    async handleTool(packet) {
      const { offered, result, body } = packet
      const names = new Set(offered)
      const user = lastUserText(body)
      const isRoot = names.has('subagent') || names.has('get_goal')
      if (isRoot) {
        if (result?.id === 'call-spawn-slow-child') return { text: 'Spawned the slow teammate.' }
        if (result) return { text: 'Root observed the tool result.' }
        if (user.includes('Start the slow teammate for Desktop shutdown.')) {
          return {
            tool: 'subagent',
            args: {
              role: 'implementer',
              name: 'alpha',
              description: 'Hold a slow provider request',
              prompt: 'Hold the provider request until Desktop closes.',
            },
            id: 'call-spawn-slow-child',
          }
        }
        return { text: 'Root acknowledged.' }
      }
      childRequests++
      childStartedResolve()
      await childGate
      return { text: 'Late child provider response after graceful shutdown.' }
    },
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'test-only')
  let host
  let probe
  let readerWs
  onTestFinished(async () => {
    releaseChild()
    if (host) await host.close().catch(() => {})
    await peer.close().catch(() => {})
    if (probe) await probe.close().catch(() => {})
    if (readerWs) await readerWs.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  })
  host = await createDesktopHost(
    {
      workspace,
      home,
      openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
    },
    () => {},
  )
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const rpc = (kind, params = {}) => host.request(kind, { sessionId, ...params })
  const opened = await rpc('open')
  await rpc('approval/native-full', {
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  expect(await rpc('teammates/mode', { enabled: true })).toEqual({ enabled: true, birth: opened.birth })
  const submitted = await rpc('submit', {
    inputId: 'human-team-shutdown-1',
    text: 'Start the slow teammate for Desktop shutdown.',
    mode: 'workspace',
    approval: 'full-access',
  })
  expect(submitted.inputId).toBe('human-team-shutdown-1')

  let timer
  try {
    await Promise.race([
      childStarted,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for child provider request.')), 15_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  expect(childRequests).toBe(1)

  // Verify durable preconditions independently before closing: pure member running, no receipt yet.
  probe = await localWorkspace(workspace, { home })
  const ledgerRoot = path.join(probe.root, '.teammates-service', opened.birth.slice(0, 16), 'ledger')
  readerWs = await localWorkspace(workspace, { home })
  const reader = createTeammatesLedger(readerWs.storage, ledgerRoot, {
    sessionId,
    birth: opened.birth,
    config: {
      teamId: 'desktop-team:' + sessionId,
      rootId: sessionId,
      rootSessionId: sessionId,
      rootAuthorizedCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
      availableCapabilities: [...TEAMMATE_ACTOR_CAPABILITIES],
    },
  })
  let before
  for (let attempt = 0; attempt < 400; attempt++) {
    const snapshot = await reader.read()
    const alpha = snapshot.state.members.find((member) => member.name === 'alpha')
    if (alpha?.status === 'running' && alpha.activeTurnId) {
      before = { state: snapshot.state, alpha }
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(before).toBeTruthy()
  expect(before.state.receipts).toEqual([])
  expect(before.alpha.recovery).toBeNull()

  const startedAt = Date.now()
  await host.close()
  const elapsedMs = Date.now() - startedAt
  // Default Desktop teammate shutdown deadline is 3s; allow generous CI/cleanup headroom, never a hung model wait.
  expect(elapsedMs).toBeLessThan(12_000)
  releaseChild()

  const after = await reader.read()
  const alpha = after.state.members.find((member) => member.name === 'alpha')
  expect(alpha).toMatchObject({ id: before.alpha.id, status: 'idle', activeTurnId: null, recovery: null })
  expect(after.state.receipts).toHaveLength(1)
  const receipt = after.state.receipts[0]
  expect(receipt).toMatchObject({ memberId: before.alpha.id, turnId: before.alpha.activeTurnId })
  expect(['stopped', 'interrupted']).toContain(receipt.status)
  expect(JSON.parse(receipt.summary).status).toMatch(/^(stopped|cancelled|interrupted)$/)
  const completions = after.state.messages.filter((message) => message.kind === 'completion')
  expect(completions).toHaveLength(1)
  expect(completions[0]).toMatchObject({
    from: before.alpha.id,
    to: sessionId,
    kind: 'completion',
    status: 'pending',
    delivery: null,
    body: receipt.summary,
    completion: { outcome: receipt.status, summary: receipt.summary },
  })

  // Desktop rootSink must not receive a new teammate delivery or start a root paid turn during shutdown.
  const rootReader = await readerWs.location(sessionId).read(true)
  expect(rootReader).toBeTruthy()
  try {
    const history = openTextEventHistory(rootReader)
    expect(history.inputs.some((input) => input.inputId.startsWith('teammate:'))).toBe(false)
    expect(history.inputs.some((input) => input.inputId.startsWith('teammate-wake:'))).toBe(false)
  } finally {
    await rootReader.close().catch(() => {})
  }
  await host.close()
  expect(childRequests).toBe(1)
}, 45_000)
