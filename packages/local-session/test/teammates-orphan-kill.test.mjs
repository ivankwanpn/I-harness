import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import {
  createTeammatesLedger,
  createTeammatesService,
  localWorkspace,
} from '@ih-neo/local-session'
import {
  ORPHAN_CONFIG,
  ORPHAN_ROOT,
} from './fixtures/teammates-orphan-helper.mjs'

const helperPath = fileURLToPath(
  new URL('./fixtures/teammates-orphan-helper.mjs', import.meta.url),
)
const ROOT_OPTIONS = Object.freeze({
  sessionId: ORPHAN_ROOT.sessionId,
  birth: ORPHAN_ROOT.birth,
  memberId: ORPHAN_ROOT.sessionId,
})
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createRootSink() {
  const rootInputs = []
  const rootTurns = []
  return {
    rootInputs,
    rootTurns,
    async deliverMessage(effect) {
      const input = {
        inputId: `root-input-${rootInputs.length + 1}`,
        messageId: effect.messageId,
        deliveryKey: effect.deliveryKey,
        body: effect.body,
        from: effect.fromMemberId,
        committed: true,
      }
      rootInputs.push(input)
      return { inputId: input.inputId }
    },
    async startTurn(effect) {
      const turn = { turnId: `root-turn-${rootTurns.length + 1}`, memberId: effect.memberId }
      rootTurns.push(turn)
      return { turnId: turn.turnId }
    },
  }
}

function createGuardModelFactory() {
  const calls = { factory: 0, generate: 0 }
  return {
    calls,
    modelFactory(info) {
      calls.factory++
      return {
        binding: { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) },
        generate() {
          calls.generate++
          throw new Error(`Unexpected paid model request during orphan recovery (${info?.name ?? 'unknown'})`)
        },
      }
    },
  }
}

function spawnHelper(mode, directory, readyPath) {
  const child = spawn(
    process.execPath,
    ['--experimental-transform-types', '--no-warnings', helperPath, mode, directory, readyPath],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const exited = new Promise((resolve, reject) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
    child.once('error', reject)
  })
  exited.catch(() => {})
  return {
    child,
    exited,
    diagnostics: () => `pid=${child.pid} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`,
  }
}

async function waitForReady(readyPath, handle, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (handle.child.exitCode !== null || handle.child.signalCode !== null) {
      const exit = await handle.exited
      throw new Error(
        `Orphan helper exited before ready (code=${exit.code}, signal=${exit.signal}). ${handle.diagnostics()}`,
      )
    }
    try {
      const parsed = JSON.parse(await readFile(readyPath, 'utf8'))
      if (parsed && Number.isSafeInteger(parsed.pid) && parsed.pid === handle.child.pid) return parsed
    } catch {
      // Ready marker is not durable yet; keep polling only for this bounded readiness handshake.
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for orphan helper ready marker. ${handle.diagnostics()}`)
    }
    await delay(10)
  }
}

async function forceKill(handle, timeoutMs = 5000) {
  const { child } = handle
  if (child.exitCode === null && child.signalCode === null) {
    const killed = child.kill('SIGKILL')
    if (!killed && child.exitCode === null && child.signalCode === null) {
      throw new Error(`Failed to forcefully terminate helper pid=${child.pid}. ${handle.diagnostics()}`)
    }
  }
  let timer
  try {
    return await Promise.race([
      handle.exited,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timeout: true }), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function prepareDirectory() {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-orphan-kill-'))
  const workspaceDir = path.join(directory, 'workspace')
  await mkdir(workspaceDir, { recursive: true })
  await writeFile(path.join(workspaceDir, 'task.txt'), 'hello\n')
  return { directory, workspaceDir, home: path.join(directory, 'home') }
}

async function openParentWorkspace(env) {
  return localWorkspace(env.workspaceDir, { home: env.home })
}

describe('G3 Phase3a real cross-process orphan kill proof', () => {
  it('kills a real child OS process with a started pending model turn, then recovers via quarantine once and settles on a late host terminal fact', async () => {
    const env = await prepareDirectory()
    const readyPath = path.join(env.directory, 'orphan-ready.json')
    const ledgerRoot = path.join(env.directory, 'teammates-ledger')
    let handle
    let ws
    let service
    try {
      handle = spawnHelper('started', env.directory, readyPath)
      const ready = await waitForReady(readyPath, handle)
      expect(ready).toMatchObject({
        mode: 'started',
        pid: handle.child.pid,
        name: 'alpha',
        pureStatus: 'running',
        childStatus: 'started',
        receipts: 0,
        generateCalls: 1,
        rootInputs: 0,
        rootTurns: 0,
      })
      expect(typeof ready.memberId).toBe('string')
      expect(typeof ready.activeTurnId).toBe('string')
      expect(ready.turnId).toBe(ready.activeTurnId)

      // Forceful OS-level termination (TerminateProcess on Windows, SIGKILL on POSIX).
      const exit = await forceKill(handle)
      expect(exit).toBeDefined()
      expect(exit.timeout).toBeUndefined()
      expect(handle.child.exitCode !== null || handle.child.signalCode !== null).toBe(true)

      // Fresh parent side only after the helper process is dead.
      ws = await openParentWorkspace(env)
      const reader = createTeammatesLedger(ws.storage, ledgerRoot, {
        sessionId: ORPHAN_ROOT.sessionId,
        birth: ORPHAN_ROOT.birth,
        config: ORPHAN_CONFIG,
      })
      const before = await reader.read()
      const pureBefore = before.state.members.find((member) => member.id === ready.memberId)
      expect(pureBefore).toMatchObject({
        status: 'running',
        activeTurnId: ready.activeTurnId,
        recovery: null,
      })
      expect(before.state.receipts).toEqual([])
      expect(before.state.messages.some((message) => message.kind === 'completion')).toBe(false)
      const childLog = await ws.location(ready.sessionId, { workspaceEdits: true }).read(true)
      expect(childLog).toBeTruthy()
      try {
        const input = openTextEventHistory(childLog).inputs.find(
          (item) => item.inputId === ready.activeTurnId,
        )
        expect(input).toMatchObject({ inputId: ready.activeTurnId, status: 'started' })
        expect(input.answer).toBeUndefined()
      } finally {
        await childLog.close()
      }

      const rootSink = createRootSink()
      const guard = createGuardModelFactory()
      service = await createTeammatesService({
        workspace: ws,
        root: ROOT_OPTIONS,
        config: ORPHAN_CONFIG,
        ledgerRoot,
        modelFactory: guard.modelFactory,
        rootSink,
      })
      expect(guard.calls).toEqual({ factory: 0, generate: 0 })
      expect(service.restored).toEqual([])
      expect(service.recovery).toEqual([
        expect.objectContaining({
          memberId: ready.memberId,
          action: 'quarantined',
          code: 'orphan-running',
          reason: expect.stringMatching(/still marked started/i),
        }),
      ])
      const inspected = await service.inspect()
      expect(inspected.state.members.find((member) => member.id === ready.memberId)).toMatchObject({
        status: 'running',
        activeTurnId: ready.activeTurnId,
        recovery: { code: 'orphan-running', turnId: ready.activeTurnId },
      })
      expect(inspected.state.receipts).toEqual([])
      expect(inspected.state.messages.some((message) => message.kind === 'completion')).toBe(false)
      expect(inspected.effects).toEqual([])
      expect(inspected.unresolved).toEqual([])
      expect(rootSink.rootInputs).toEqual([])
      expect(rootSink.rootTurns).toEqual([])
      expect(guard.calls).toEqual({ factory: 0, generate: 0 })

      const listed = await service.listAgents()
      expect(listed.agents.find((agent) => agent.id === ready.memberId)).toMatchObject({
        status: 'blocked',
        blocked: true,
        recovery: { code: 'orphan-running', turnId: ready.activeTurnId },
        activeTurnId: ready.activeTurnId,
      })
      let sleeps = 0
      const timing = {
        sleep: async () => {
          sleeps++
        },
      }
      const waited = await service.waitAgent({ targets: ['alpha'], timeoutMs: 60_000 }, timing)
      expect(sleeps).toBe(0)
      expect(waited).toMatchObject({
        timedOut: false,
        messages: [],
        blocked: true,
        blockedAgents: [expect.objectContaining({ id: ready.memberId, status: 'blocked', blocked: true })],
      })
      await expect(
        service.send({ target: 'alpha', message: 'must stay blocked', messageId: 'msg-after-kill-blocked' }),
      ).rejects.toMatchObject({
        code: 'TEAMMATE_COMMAND_REJECTED',
        result: { status: 'rejected', code: 'target-quarantined' },
      })
      expect(guard.calls).toEqual({ factory: 0, generate: 0 })

      // Restart again over the same files before any late host fact: still blocked, zero model work.
      await service.close()
      service = undefined
      await ws.close()
      ws = undefined
      ws = await openParentWorkspace(env)
      const restartedGuard = createGuardModelFactory()
      service = await createTeammatesService({
        workspace: ws,
        root: ROOT_OPTIONS,
        config: ORPHAN_CONFIG,
        ledgerRoot,
        modelFactory: restartedGuard.modelFactory,
        rootSink,
      })
      expect(restartedGuard.calls).toEqual({ factory: 0, generate: 0 })
      expect(service.restored).toEqual([])
      expect(service.recovery).toEqual([
        expect.objectContaining({
          memberId: ready.memberId,
          action: 'already-quarantined',
          code: 'orphan-running',
          turnId: ready.activeTurnId,
        }),
      ])
      const stillBlocked = await service.inspect()
      expect(stillBlocked.revision).toBe(inspected.revision)
      expect(stillBlocked.state.members.find((member) => member.id === ready.memberId)).toMatchObject({
        status: 'running',
        recovery: { code: 'orphan-running', turnId: ready.activeTurnId },
      })
      expect(stillBlocked.effects).toEqual([])
      expect(rootSink.rootInputs).toEqual([])
      expect(rootSink.rootTurns).toEqual([])
      expect((await service.listAgents()).agents.find((agent) => agent.id === ready.memberId).blocked).toBe(true)
      expect((await service.waitAgent({ targets: ['alpha'], timeoutMs: 60_000 }, timing)).blocked).toBe(true)
      expect(sleeps).toBe(0)

      // Explicit late host-attested terminal for the exact active turn clears once and delivers once.
      const lateSummary = JSON.stringify({
        status: 'completed',
        answer: 'late host-verified answer after real process kill',
        usage: { knownInputTokens: null, outputTokens: null, totalTokens: null },
      })
      const lateFact = {
        type: 'turn-completed',
        memberId: ready.memberId,
        turnId: ready.activeTurnId,
        summary: lateSummary,
      }
      expect((await service.reportFact(lateFact)).status).toBe('applied')
      const settled = await service.inspect()
      expect(settled.state.members.find((member) => member.id === ready.memberId)).toMatchObject({
        status: 'idle',
        activeTurnId: null,
        recovery: null,
      })
      expect(settled.state.receipts).toEqual([
        {
          memberId: ready.memberId,
          turnId: ready.activeTurnId,
          status: 'completed',
          summary: lateSummary,
        },
      ])
      expect(settled.state.messages.filter((message) => message.kind === 'completion')).toHaveLength(1)
      expect(settled.effects).toEqual([])
      expect(settled.unresolved).toEqual([])
      expect(rootSink.rootInputs).toHaveLength(1)
      expect(rootSink.rootInputs[0]).toMatchObject({ from: ready.memberId, body: lateSummary, committed: true })
      expect(rootSink.rootTurns).toHaveLength(1)
      expect(restartedGuard.calls).toEqual({ factory: 0, generate: 0 })

      expect((await service.reportFact(lateFact)).status).toBe('duplicate')
      expect(rootSink.rootInputs).toHaveLength(1)
      expect(rootSink.rootTurns).toHaveLength(1)
      expect((await service.inspect()).state.receipts).toHaveLength(1)
      expect((await service.inspect()).state.messages.filter((message) => message.kind === 'completion')).toHaveLength(1)
      expect(restartedGuard.calls).toEqual({ factory: 0, generate: 0 })
    } finally {
      if (service) await service.close().catch(() => {})
      if (handle && (handle.child.exitCode === null || handle.child.signalCode === null)) {
        await forceKill(handle).catch(() => {})
      }
      if (ws) await ws.close().catch(() => {})
      await rm(env.directory, { recursive: true, force: true })
    }
  }, 60_000)

  it('recovers a terminal child turn already committed before a real process kill, once and without any provider call', async () => {
    const env = await prepareDirectory()
    const readyPath = path.join(env.directory, 'orphan-ready.json')
    const ledgerRoot = path.join(env.directory, 'teammates-ledger')
    let handle
    let ws
    let service
    try {
      handle = spawnHelper('terminal', env.directory, readyPath)
      const ready = await waitForReady(readyPath, handle)
      expect(ready).toMatchObject({
        mode: 'terminal',
        pid: handle.child.pid,
        name: 'alpha',
        pureStatus: 'running',
        childStatus: 'completed',
        factType: 'turn-completed',
        receipts: 0,
        rootInputs: 0,
        rootTurns: 0,
      })
      const summary = JSON.parse(ready.summary)
      expect(summary).toEqual({
        status: 'completed',
        answer: 'terminal answer committed before the kill',
        usage: {
          knownInputTokens: 11, outputTokens: 4, totalTokens: 15,
          scope: 'turn', attempts: 1, totalReports: 1, cacheReadTokens: null, cacheMissTokens: null, cacheReadReports: 0,
        },
      })
      const exit = await forceKill(handle)
      expect(exit).toBeDefined()
      expect(exit.timeout).toBeUndefined()
      expect(handle.child.exitCode !== null || handle.child.signalCode !== null).toBe(true)

      ws = await openParentWorkspace(env)
      const reader = createTeammatesLedger(ws.storage, ledgerRoot, {
        sessionId: ORPHAN_ROOT.sessionId,
        birth: ORPHAN_ROOT.birth,
        config: ORPHAN_CONFIG,
      })
      const before = await reader.read()
      expect(before.state.members.find((member) => member.id === ready.memberId)).toMatchObject({
        status: 'running',
        activeTurnId: ready.activeTurnId,
        recovery: null,
      })
      expect(before.state.receipts).toEqual([])
      const childLog = await ws.location(ready.sessionId, { workspaceEdits: true }).read(true)
      try {
        const input = openTextEventHistory(childLog).inputs.find((item) => item.inputId === ready.activeTurnId)
        expect(input).toMatchObject({
          inputId: ready.activeTurnId,
          status: 'completed',
          answer: 'terminal answer committed before the kill',
        })
      } finally {
        await childLog.close()
      }

      const rootSink = createRootSink()
      const guard = createGuardModelFactory()
      service = await createTeammatesService({
        workspace: ws,
        root: ROOT_OPTIONS,
        config: ORPHAN_CONFIG,
        ledgerRoot,
        modelFactory: guard.modelFactory,
        rootSink,
      })
      expect(guard.calls).toEqual({ factory: 0, generate: 0 })
      expect(service.restored).toEqual([])
      expect(service.recovery).toEqual([
        expect.objectContaining({
          memberId: ready.memberId,
          action: 'terminal-recovered',
          childStatus: 'completed',
          fact: {
            type: 'turn-completed',
            memberId: ready.memberId,
            turnId: ready.activeTurnId,
            summary: ready.summary,
          },
        }),
      ])
      const inspected = await service.inspect()
      expect(inspected.state.members.find((member) => member.id === ready.memberId)).toMatchObject({
        status: 'idle',
        activeTurnId: null,
        recovery: null,
        wakeId: null,
      })
      expect(inspected.state.receipts).toEqual([
        { memberId: ready.memberId, turnId: ready.activeTurnId, status: 'completed', summary: ready.summary },
      ])
      const completions = inspected.state.messages.filter((message) => message.kind === 'completion')
      expect(completions).toHaveLength(1)
      expect(completions[0]).toMatchObject({ from: ready.memberId, body: ready.summary })
      expect(inspected.effects).toEqual([])
      expect(inspected.unresolved).toEqual([])
      expect(rootSink.rootInputs).toHaveLength(1)
      expect(rootSink.rootInputs[0]).toMatchObject({ from: ready.memberId, body: ready.summary, committed: true })
      expect(rootSink.rootTurns).toHaveLength(1)
      expect(guard.calls).toEqual({ factory: 0, generate: 0 })

      expect((await service.listAgents()).agents.find((agent) => agent.id === ready.memberId)).toMatchObject({
        status: 'idle',
        blocked: false,
        recovery: null,
      })
      expect((await service.reportFact({
        type: 'turn-completed',
        memberId: ready.memberId,
        turnId: ready.activeTurnId,
        summary: ready.summary,
      })).status).toBe('duplicate')
      expect(rootSink.rootInputs).toHaveLength(1)
      expect(rootSink.rootTurns).toHaveLength(1)
      expect((await service.inspect()).state.receipts).toHaveLength(1)
      expect((await service.inspect()).state.messages.filter((message) => message.kind === 'completion')).toHaveLength(1)
      expect(guard.calls).toEqual({ factory: 0, generate: 0 })
    } finally {
      if (service) await service.close().catch(() => {})
      if (handle && (handle.child.exitCode === null || handle.child.signalCode === null)) {
        await forceKill(handle).catch(() => {})
      }
      if (ws) await ws.close().catch(() => {})
      await rm(env.directory, { recursive: true, force: true })
    }
  }, 60_000)
})
