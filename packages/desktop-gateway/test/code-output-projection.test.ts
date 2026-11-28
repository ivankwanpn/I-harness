import { expect, it } from 'vitest'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ResultOutcome } from '@i-harness/core-session'
import { isRpcSuccess, type RpcMessage } from '@i-harness/sdk'
import { createSessionCoordinator } from '@i-harness/session-persistence'
import { createJsonlBackend } from '@i-harness/session-persistence-jsonl'
import { asSessionCoordinator } from '@i-harness/session-persistence/internal/commit-facade'
import { createSessionService } from '@i-harness/session-executor'
import { createJsonlCommitCoordinator } from '../../session-persistence-jsonl/src/commit-coordinator.ts'
import { createDesktopHost } from '../src/host.ts'
import { createDesktopExecution } from '../src/execution.ts'
import { recordFixture } from './managed-fixture.ts'

it('projects a saved Code Mode envelope and its original reference without creating an execution assembly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ih-a3-cold-projection-'))
  const coordinator = createSessionCoordinator(createJsonlBackend(join(root, 'sessions')), { lock: { enabled: true } })
  await coordinator.create({ sessionId: 'saved' })
  const document = await coordinator.openManagedDocument('saved')
  const ref = { version: 1 as const, id: 'ctxv1_' + 'a'.repeat(64), revision: 'b'.repeat(64), codec: 'json-utf8-v1' as const, encodedBytes: 1048578, contentDigest: 'c'.repeat(64), completeness: 'complete' as const }
  await recordFixture(document, { type: 'code/cell', cellId: 'original', sessionId: 'saved', state: 'completed' })
  await recordFixture(document, { type: 'code/output', cellId: 'original', envelope: { version: 1, execution: { outcome: 'unknown', dispatch: 'not-dispatched' }, preview: 'original preview', media: [], retention: { kind: 'artifact', ref } } })
  await coordinator.flush('saved')
  const service = createSessionService({ workspace: root, modelPolicy: 'required' })
  try {
    const result = await createDesktopExecution(coordinator, service).read('saved')
    expect(result.cells[0]).toMatchObject({ live: false, canTerminate: false, status: 'completed' })
    const output = JSON.parse(result.cells[0]!.output[0]!.text)
    expect(output).toEqual({ preview: 'original preview', retention: { kind: 'artifact', ref } })
    expect(service.hasAssembly('saved')).toBe(false)
  } finally { await service.close(); await coordinator.close() }
})

it.each(['jsonl', 'commit-log'] as const)('preserves saved nested-call outcomes through the public execution surface (%s)', async sessionStore => {
  const root = await mkdtemp(join(tmpdir(), 'ih-code-outcomes-'))
  const workspace = join(root, 'workspace'), sessionDir = join(root, 'sessions'), sessionId = 'saved'
  await mkdir(workspace)
  await mkdir(sessionDir)
  try {
    const coordinator = sessionStore === 'jsonl'
      ? createSessionCoordinator(createJsonlBackend(sessionDir))
      : asSessionCoordinator(createJsonlCommitCoordinator(sessionDir, { lock: { enabled: true, lockRoot: sessionDir } }))
    try {
      await coordinator.create({ sessionId })
      const document = await coordinator.openManagedDocument(sessionId)
      await recordFixture(document, { type: 'code/cell', cellId: 'cell', sessionId, state: 'started' })
      for (const outcome of ['failed', 'canceled', 'unknown', 'succeeded', 'legacy-success', 'legacy-failure'] as const) {
        await recordFixture(document, { type: 'code/call', cellId: 'cell', callId: outcome, name: 'read', args: {} })
        const fact = { type: 'code/result' as const, cellId: 'cell', callId: outcome, name: 'read' }
        if (outcome === 'legacy-success' || outcome === 'legacy-failure') {
          await recordFixture(document, { ...fact, output: outcome, ...(outcome === 'legacy-failure' ? { isError: true } : {}) })
          continue
        }
        const value = { outcome }
        await recordFixture(document, { ...fact, envelope: { version: 1, execution: { outcome, dispatch: 'not-dispatched' },
          preview: '', media: [], retention: { kind: 'inline', value, encodedBytes: Buffer.byteLength(JSON.stringify(value)) } } })
      }
      await recordFixture(document, { type: 'code/cell', cellId: 'cell', sessionId, state: 'terminated' })
    } finally { await coordinator.close() }

    const frames: RpcMessage[] = []
    const host = await createDesktopHost({ workspace, sessionDir, sessionStore, settingsPath: join(root, 'settings.json'), onWrite: frame => frames.push(frame) })
    let serial = 0
    async function call(method: string, params: Record<string, unknown> = {}) {
      const id = ++serial
      await host.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      const response = frames.findLast(frame => 'id' in frame && frame.id === id)
      if (!isRpcSuccess(response)) throw Error(method + ': ' + JSON.stringify(response))
      return response.result
    }
    try {
      await call('initialize')
      const history = await call('session/history', { sessionId }) as { events: { type: string; envelope?: { execution: { outcome: ResultOutcome } } }[] }
      expect(history.events.filter(event => event.type === 'code/result').map(event => event.envelope?.execution.outcome)).toEqual([
        'failed', 'canceled', 'unknown', 'succeeded', undefined, undefined,
      ])
      expect(await call('desktop/session/execution/read', { sessionId })).toMatchObject({ live: false, cells: [{ id: 'cell', status: 'terminated', calls: [
        { id: 'failed', outcome: 'failed', isError: true },
        { id: 'canceled', outcome: 'canceled', isError: true },
        { id: 'unknown', outcome: 'unknown', isError: true },
        { id: 'succeeded', outcome: 'succeeded', isError: false },
        { id: 'legacy-success', output: 'legacy-success', isError: false },
        { id: 'legacy-failure', output: 'legacy-failure', isError: true },
      ] }] })
    } finally { await host.close() }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }) }
})
