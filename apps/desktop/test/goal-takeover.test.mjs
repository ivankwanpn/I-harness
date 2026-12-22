import { mkdir, mkdtempDisposable, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'
import { startWorkspaceWorker } from './fixtures/workspace-worker.mjs'

// Only interpose on the scratch target. All permission decisions, mutations
// and the separate worker's pause are performed by the production code.
const probe = vi.hoisted(() => ({}))
vi.mock('@ih-neo/workspace-tools', async (get) => {
  const tools = await get()
  return {
    ...tools,
    workspaceEditTools(root, info, reviewed, authorize) {
      if (!authorize) return tools.workspaceEditTools(root, info, reviewed)
      return tools.workspaceEditTools(root, info, reviewed, async (ctx, phase, relative) => {
        const gate = probe.current
        if (ctx.callId !== 'write-marker' || path.join(root, relative) !== gate?.target)
          return authorize(ctx, phase, relative)
        gate.checks.push(phase)
        if (gate.phase === phase) {
          gate.saved = true
          await gate.release.promise
        }
        const allowed = await authorize(ctx, phase, relative)
        gate.decisions.push(allowed)
        return allowed
      })
    },
  }
})
vi.mock('node:fs/promises', async (get) => {
  const fs = await get()
  return {
    ...fs,
    async rename(from, to) {
      await fs.rename(from, to)
      if (from === probe.current?.target) probe.current.captures.push(to)
    },
    async link(from, to) {
      await fs.link(from, to)
      const gate = probe.current
      if (gate && to === gate.target) {
        if (gate.captures.includes(from)) gate.restores++
        else gate.publishes++
      }
    },
  }
})

afterEach(() => {
  delete probe.current
  vi.unstubAllEnvs()
})

// Delay only the acknowledgement of an actual append. A separate process
// can already read this fact, but the issuing session cannot advance yet.
function pauseAfterCommit(storage, sessionId, phase, gate) {
  return {
    ...storage,
    async openCommitLog(options, mode) {
      const log = await storage.openCommitLog(options, mode)
      if (mode !== 'write' || options.sessionId !== sessionId || log.header().kind !== 'ih-neo/text-session')
        return log
      return new Proxy(log, {
        get(target, property) {
          if (property !== 'append') return Reflect.get(target, property)
          return async input => {
            const record = await log.append(input)
            const fact = record.ops[0]?.patch?.neoTextFact
            if (fact?.type === phase && fact.callId === 'write-marker') {
              gate.saved = true
              await gate.release.promise
            }
            return record
          }
        },
      })
    },
  }
}

it.each([
  ['tool/approval', true, 'create'],
  ['tool/result', true, 'create'],
  ['tool/approval', false, 'create'],
  ['capture', true, 'edit'],
  ['publish', true, 'edit'],
  ['publish', false, 'edit'],
  ['publish', true, 'create'],
  ['publish', false, 'create'],
])('rechecks a Goal in another process at %s (remote pause %s, %s)', async (phase, pause, operation) => {
  const scratch = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-goal-owner-'))
  const workspace = path.join(scratch.path, 'workspace')
  const home = path.join(scratch.path, 'state')
  const config = path.join(scratch.path, 'config')
  await mkdir(workspace)
  await mkdir(config)
  const sessionId = 'main'
  const edit = operation === 'edit'
  const writeBoundary = phase === 'capture' || phase === 'publish'
  const original = 'Preserve this line.\r\noriginal-marker\r\n'
  const marker = edit ? original.replace('original-marker', 'edited-marker') : 'written-by-approved-call'
  const target = path.join(workspace, 'marker.txt')
  if (edit) await writeFile(target, original)
  const initial = edit && await stat(target, { bigint: true })
  const gate = {
    saved: false, release: Promise.withResolvers(), target, phase,
    captures: [], checks: [], decisions: [], publishes: 0, restores: 0,
  }
  probe.current = gate
  let version
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 }),
    handleTool: ({ result }) => {
      if (edit && !result) return { tool: 'read_file', id: 'version', args: { path: 'marker.txt' } }
      if (result?.id === 'version') {
        version = JSON.parse(result.content).version
        return { tool: 'edit_workspace_file', id: 'write-marker', args: {
          path: 'marker.txt', version, oldText: 'original-marker', newText: 'edited-marker',
        } }
      }
      return result ? { text: 'The write returned.' } : {
        tool: 'create_workspace_file', id: 'write-marker', args: { path: 'marker.txt', content: marker },
      }
    },
  })
  const env = {
    IH_NEO_BASE_URL: peer.baseUrl, IH_NEO_MODEL: 'fixture', IH_NEO_PROTOCOL: 'chat',
    IH_NEO_API_KEY: 'loopback-only', NO_PROXY: '*',
  }
  for (const [key, value] of Object.entries({ ...env, IH_NEO_HOME: home, IH_CONFIG_DIR: config })) vi.stubEnv(key, value)
  const ws = await localWorkspace(workspace, { home })
  const location = ws.location(sessionId, { workspaceEdits: true })
  const birth = await withResource(await location.writer(false), log => log.records()[0].digest)
  const notices = []
  const host = await createDesktopHost({
    workspace, home, storage: pauseAfterCommit(ws.storage, sessionId, phase, gate),
  }, event => notices.push(event))
  const first = (kind, params = {}) => host.request(kind, { sessionId, ...params })
  const worker = startWorkspaceWorker(scratch.path, env)
  const client = worker.client('other')
  const second = (kind, params = {}) => client(kind, { sessionId, ...params })
  onTestFinished(async () => {
    gate.release.resolve()
    if (worker.child.connected) worker.child.send({ kind: 'shutdown-all' })
    await Promise.all([host.close(), worker.exited])
    await peer.close()
    await ws.close()
    await scratch.remove()
  })

  async function evidence() {
    const history = await withResource(await location.read(), openTextEventHistory)
    const facts = history.page().events.map(row => row.fact)
    const terminal = facts.findLast(f => ['turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted'].includes(f.type))
    const content = await readFile(target, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (content !== null) expect(edit ? [original, marker] : [marker]).toContain(content)
    return {
      admissions: history.inputs.filter(input => input.origin?.kind === 'goal').length,
      approvals: facts.filter(f => f.type === 'tool/approval' && f.callId === 'write-marker' && f.decision === 'allow').length,
      results: facts.filter(f => f.type === 'tool/result' && f.callId === 'write-marker' && !f.errorCode).length,
      markerPresent: content === marker, originalPresent: content === original, models: peer.calls.length,
      captures: gate.captures.length, publishes: gate.publishes, restores: gate.restores,
      refusal: facts.find(f => f.type === 'tool/result' && f.callId === 'write-marker')?.errorCode ?? null,
      terminal: terminal?.type ?? null, failure: terminal?.code ?? null,
    }
  }

  expect(worker.child.pid).not.toBe(process.pid)
  await client('init', { workspace, session: sessionId })
  expect((await first('open')).birth).toBe(birth)
  const created = await first('goal-v3/control', {
    command: { type: 'create', commandId: 'issue', expected: null, objective: 'Write the marker once.', maxGoalRounds: 1 },
    start: { selection: { profile: null, model: 'fixture' }, mode: 'workspace', approval: 'ask-changes' },
  })
  const item = await vi.waitFor(() => {
    const approval = notices.find(event => event.type === 'approval/pending' && event.item)?.item
    expect(approval).toMatchObject({ tool: operation + '_workspace_file', callId: 'write-marker', repeatable: false })
    return approval
  }, { timeout: 10000 })
  const allowed = first('approval/decide', { token: item.token, decision: 'allow' })
  try {
    await vi.waitFor(() => expect(gate.saved).toBe(true), { timeout: 10000 })
    const written = Number(phase === 'tool/result')
    const models = edit ? 2 : 1
    const displaced = edit && phase === 'publish'
    const before = await evidence()
    expect(before).toMatchObject({
      admissions: 1, approvals: 1, results: written, markerPresent: Boolean(written), models, terminal: null,
      originalPresent: edit && !displaced, captures: Number(displaced), publishes: written, restores: 0,
    })
    if (edit) expect(version).toMatch(/^[a-f0-9]{64}$/)
    if (writeBoundary) {
      const staged = (await readdir(workspace)).filter(file => file.endsWith('.tmp'))
      expect(staged).toHaveLength(1)
      expect(await readFile(path.join(workspace, staged[0]), 'utf8')).toBe(marker)
      if (displaced) expect(await readFile(gate.captures[0], 'utf8')).toBe(original)
    }
    const otherView = await second('open')
    expect(otherView.birth).toBe(birth)
    const visible = writeBoundary ? 'tool/approval' : phase
    expect(otherView.events.find(row => row.fact.type === visible && row.fact.callId === item.callId)).toBeDefined()
    const seen = await second('goal-v3/read')
    expect(seen.ref).toEqual(created.ref)
    if (pause) {
      const paused = await second('goal-v3/control', {
        command: { type: 'pause', commandId: 'remote-pause', expected: seen.ref },
      })
      expect(paused.goal).toMatchObject({ status: 'paused', revision: seen.ref.revision + 1 })
    }
    expect(await evidence()).toEqual(before)
    gate.release.resolve()
    await allowed
    const after = await vi.waitFor(async () => {
      const result = await evidence()
      expect(result.terminal).not.toBeNull()
      return result
    }, { timeout: 12000 })
    const final = await vi.waitFor(async () => {
      const state = await second('goal-v3/read')
      expect(state.goal).toMatchObject({ roundsStarted: 1, roundsClosed: 1, openRound: null })
      return state
    }, { timeout: 10000 })
    const unconfirmed = (await first('open')).unconfirmed
    console.log('R1/R10 cross-process', JSON.stringify({
      phase, pause, operation, version, checks: gate.checks, decisions: gate.decisions,
      before, after, status: final.goal.status, unknown: !!unconfirmed,
    }))
    const published = !pause || Boolean(written)
    expect(after).toMatchObject({
      models: pause ? models : models + 1, approvals: 1, admissions: 1,
      results: Number(published), markerPresent: published, originalPresent: edit && pause,
      captures: Number(displaced), restores: Number(displaced && pause), publishes: Number(published),
    })
    if (writeBoundary) {
      expect(gate.checks).toEqual(displaced ? ['capture', 'publish'] : [phase])
      expect(gate.decisions).toEqual(displaced ? [true, !pause] : [!pause])
      if (pause) expect(after.refusal).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
    }
    if (edit && pause) expect(await stat(target, { bigint: true })).toMatchObject({ ino: initial.ino, nlink: 1n })
    expect(await readdir(workspace)).toEqual(edit || published ? ['marker.txt'] : [])
    expect(unconfirmed).toBeNull()
    if (pause) {
      expect(final.goal.status).toBe('paused')
      // A revoked model permission may terminate at preparation, before issue.
      if ((writeBoundary || phase === 'tool/result') && after.terminal === 'turn/failed')
        expect(after.failure).toBe('EFFECT_AUTHORITY_CHANGED')
      else expect(after.terminal).toBe('turn/stopped')
    } else expect(after.terminal).toBe('turn/end')
  } finally {
    gate.release.resolve()
    await allowed
  }
}, 40000)
