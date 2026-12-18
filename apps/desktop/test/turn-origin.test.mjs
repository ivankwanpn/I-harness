import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { findTextJournalInput } from '@ih-neo/commit-log-journal'

it('host-attests ordinary Desktop RPC submission and steering as human on a new schema-4 session', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-desktop-origin-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'project'),
    home = path.join(root, 'state')
  await mkdir(workspace)
  const peer = await startLocalModels()
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const gate = peer.holdNextEnd()
  const host = await createDesktopHost({ workspace, home }, () => {})
  try {
    await host.request('open', { sessionId: 'main' })
    const admitted = await host.request('submit', {
      sessionId: 'main',
      inputId: 'turn-1',
      text: 'Inspect the workspace.',
    })
    expect(admitted.inputId).toBe('turn-1')
    await vi.waitFor(
      async () => {
        const state = await host.request('open', { sessionId: 'main' })
        expect(state.live).not.toBeNull()
      },
      { timeout: 10000, interval: 25 },
    )
    const steered = await host.request('steer', {
      sessionId: 'main',
      steerId: 'guide-1',
      text: 'Then summarize.',
    })
    expect(steered).toMatchObject({ steerId: 'guide-1', inputId: 'turn-1', status: 'pending' })
    gate.release()
    await vi.waitFor(
      async () => {
        const state = await host.request('open', { sessionId: 'main' })
        expect(state.events.some((event) => event.fact.type === 'turn/end' && event.fact.inputId === 'turn-1')).toBe(
          true,
        )
      },
      { timeout: 10000, interval: 25 },
    )
    const state = await host.request('open', { sessionId: 'main' })
    expect(state.events.find((event) => event.fact.type === 'input/admitted').fact.origin).toEqual({
      kind: 'human',
    })
    expect(state.events.find((event) => event.fact.type === 'steer/admitted').fact.origin).toEqual({
      kind: 'human',
    })
    await host.close()
    const ws = await localWorkspace(workspace, { home })
    try {
      const reader = await ws.location('main').read(true)
      await withResource(reader, (log) => {
        expect(log.header().schema).toBe(4)
        expect(findTextJournalInput(log, 'turn-1')).toMatchObject({ status: 'completed', origin: { kind: 'human' } })
      })
    } finally {
      await ws.close()
    }
  } finally {
    gate.release()
    await host.close().catch(() => {})
    await peer.close()
    vi.unstubAllEnvs()
  }
})
