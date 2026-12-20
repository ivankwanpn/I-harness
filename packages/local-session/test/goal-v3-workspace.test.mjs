import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { localWorkspace, readStateRoot, STATE_ROOT_BINDING_KIND, STATE_ROOT_MANIFEST, withResource } from '@ih-neo/local-session'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const pathKey = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)

async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), 'neo-goal-v3-workspace-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const workspace = path.join(base, 'workspace')
  await mkdir(workspace)
  const home = path.join(base, 'home')
  const open = () => localWorkspace(workspace, { home })
  return { base, workspace, home, open }
}

const createCmd = (extra = {}) => ({
  type: 'create',
  actor: 'user',
  commandId: 'goal-1',
  expected: null,
  objective: 'Wire the v3 goal store',
  maxGoalRounds: 4,
  budgetTokens: 1000,
  ...extra,
})

async function missing(target) {
  await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' })
}

async function filesUnder(root, relative = '') {
  const files = []
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    if (entry.name === '.i-harness-locks') continue
    const name = path.join(relative, entry.name)
    if (entry.isDirectory()) files.push(...(await filesUnder(root, name)))
    else files.push(name)
  }
  return files
}

const generationFile = (storage) => 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl'

describe('workspace-bound durable goal v3 store', () => {
  it('attests a real schema-4 session, reads empty without creating files, and persists across workspace instances', async () => {
    const f = await fixture()
    let birth
    await withResource(await f.open(), async (ws) => {
      await withResource(await ws.location('goal-v3').writer(false), async (log) => {
        expect(log.header().schema).toBe(4)
        birth = log.records()[0].digest
      })
      const workspaceKey = hash(pathKey(await realpath(f.workspace)))
      const root = path.join(f.home, 'goals-v3', workspaceKey, ws.directoryId, birth)
      const reader = await ws.location('goal-v3').read()
      await withResource(reader, async (log) => {
        const port = ws.location('goal-v3').goalV3Port(log)
        expect(await port.read()).toBeNull()
        expect(await port.state()).toEqual({
          sessionId: 'goal-v3',
          goal: null,
          seq: 0,
          budget: null,
          rounds: null,
        })
        expect(await port.lookup('goal-1')).toBeNull()
        await missing(path.join(f.home, 'goals-v3'))
        await missing(path.join(f.home, 'goals'))
        expect(port.command).toBeTypeOf('function')
        expect(port.apply).toBeTypeOf('function')
        expect(port.finalizeRoundLimit).toBeTypeOf('function')
      })

      const attested = await ws.goalV3('goal-v3', birth)
      expect(await attested.read()).toBeNull()
      expect(await attested.state()).toMatchObject({ sessionId: 'goal-v3', goal: null, seq: 0 })
      await missing(path.join(f.home, 'goals-v3'))
      await missing(root)
      expect(await readStateRoot(f.home)).toBeNull()

      const created = await attested.apply(createCmd())
      expect(created.status).toBe('applied')
      expect(created.goal.ref).toEqual({ sessionId: 'goal-v3', id: 'goal-1', revision: 1 })
      expect(await attested.read()).toEqual(created.goal)
      expect(await attested.lookup('goal-1')).toEqual(created.event.command)
      const owner = await readStateRoot(f.home)
      expect(owner.stateId).toMatch(/^[0-9a-f]{64}$/)
      await withResource(await ws.storage.openCommitLog({ root: path.dirname(root), sessionId: birth }, 'read'), (log) => {
        expect(log.header().stateBinding).toEqual({
          kind: STATE_ROOT_BINDING_KIND, schema: 1, stateId: owner.stateId, journalId: birth,
        })
      })
      expect((await filesUnder(f.home)).toSorted()).toEqual(
        [
          STATE_ROOT_MANIFEST,
          path.join('goals-v3', workspaceKey, ws.directoryId, birth, generationFile(ws.storage)),
          path.join('sessions', workspaceKey, 'goal-v3', generationFile(ws.storage)),
        ].toSorted(),
      )
      expect(await stat(path.join(root, generationFile(ws.storage))).then((s) => s.isFile())).toBe(true)

      const edited = await attested.apply({
        type: 'edit',
        actor: 'user',
        commandId: 'edit-1',
        expected: created.goal.ref,
        objective: 'Wire and verify the v3 goal store',
      })
      expect(edited.status).toBe('applied')
      expect(await attested.state()).toMatchObject({
        seq: 2,
        goal: { objective: 'Wire and verify the v3 goal store', ref: { id: 'goal-1', revision: 2 } },
      })
    })

    // A fresh workspace instance derives the same root from the real session and reads it back.
    await withResource(await f.open(), async (ws) => {
      const port = await ws.goalV3('goal-v3', birth)
      const state = await port.state()
      expect(state).toMatchObject({
        sessionId: 'goal-v3',
        seq: 2,
        goal: { objective: 'Wire and verify the v3 goal store', ref: { id: 'goal-1', revision: 2 } },
      })
      expect(await port.lookup('edit-1')).toMatchObject({ commandId: 'edit-1', type: 'edit' })
      await withResource(await ws.location('goal-v3').read(), async (log) => {
        const fromLocation = ws.location('goal-v3').goalV3Port(log)
        expect(await fromLocation.state()).toEqual(state)
      })
    })
  }, 20000)

  it('binds the port to the actual session, birth digest and workspace', async () => {
    const f = await fixture()
    let birth
    await withResource(await f.open(), async (ws) => {
      await withResource(await ws.location('bound').writer(false), async (log) => {
        birth = log.records()[0].digest
      })
      await withResource(await ws.location('other').writer(false), async () => {})

      await expect(ws.goalV3('missing', birth)).rejects.toMatchObject({ code: 'COMMIT_LOG_NOT_FOUND' })
      await expect(ws.goalV3('bound', 'not-a-birth')).rejects.toMatchObject({
        code: 'INVALID_GOAL_V3_BIRTH',
      })
      await expect(ws.goalV3('bound', 'f'.repeat(64))).rejects.toMatchObject({
        code: 'GOAL_V3_BIRTH_MISMATCH',
      })

      await withResource(await ws.location('other').read(), async (otherLog) => {
        expect(() => ws.location('bound').goalV3Port(otherLog)).toThrow()
      })
      await withResource(await ws.location('bound').read(), async (log) => {
        const port = ws.location('bound').goalV3Port(log)
        await missing(path.join(f.home, 'goals-v3'))
        await expect(port.apply(createCmd())).resolves.toMatchObject({ status: 'applied' })
      })
    })

    // Another workspace physical directory never reaches this session's journal.
    const otherFolder = path.join(f.base, 'other-workspace')
    await mkdir(otherFolder)
    await withResource(await localWorkspace(otherFolder, { home: f.home }), async (other) => {
      await expect(other.goalV3('bound', birth)).rejects.toMatchObject({ code: 'COMMIT_LOG_NOT_FOUND' })
      await withResource(await f.open(), async (ws) => {
        await withResource(await ws.location('bound').read(), (log) => {
          let error
          try {
            other.location('bound').goalV3Port(log)
          } catch (cause) {
            error = cause
          }
          expect(error).toMatchObject({ code: 'WORKSPACE_MISMATCH' })
        })
      })
    })

    // Replacing the real workspace directory breaks the captured assertion.
    const replaced = await fixture()
    let port
    let staleWs
    try {
      staleWs = await replaced.open()
      let replacedBirth
      await withResource(await staleWs.location('moving').writer(false), async (log) => {
        replacedBirth = log.records()[0].digest
      })
      await withResource(await staleWs.location('moving').read(), async (log) => {
        port = staleWs.location('moving').goalV3Port(log)
      })
      await rename(replaced.workspace, replaced.workspace + '-old')
      await mkdir(replaced.workspace)
      await expect(port.read()).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
      await expect(port.state()).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
      await expect(port.apply(createCmd())).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
      await expect(staleWs.goalV3('moving', replacedBirth)).rejects.toMatchObject({
        code: 'WORKSPACE_CHANGED',
      })
      await missing(path.join(replaced.home, 'goals-v3'))
    } finally {
      await staleWs?.close()
    }
  }, 20000)

  it('keeps legacy schema-3 sessions on their legacy goal port with an empty read-only v3 port', async () => {
    const f = await fixture()
    await withResource(await f.open(), async (ws) => {
      const legacyId = 'legacy-goal-session'
      const workspaceKey = hash(pathKey(await realpath(f.workspace)))
      const workKey = pathKey(ws.workspace)
      await withResource(
        await ws.storage.createCommitLog(
          { root: ws.root, sessionId: legacyId },
          {
            header: {
              ...toolContextJournalHeader(legacyId),
              workspace: workKey,
              directoryId: ws.directoryId,
              promptVersion: 2,
            },
          },
        ),
        () => {},
      )
      const legacy = await ws.goal(legacyId, {
        type: 'create',
        actor: 'user',
        commandId: 'legacy-goal',
        expected: null,
        objective: 'Legacy goal stays untouched',
      })
      expect(legacy.ref).toMatchObject({ id: 'legacy-goal', revision: 1 })
      let birth
      await withResource(await ws.location(legacyId).read(), async (log) => {
        birth = log.records()[0].digest
        expect(log.header().schema).toBe(3)
        const legacyPort = ws.location(legacyId).goalPort(log)
        const v3 = ws.location(legacyId).goalV3Port(log)
        expect(await legacyPort.read()).toEqual(legacy)
        expect(await v3.read()).toBeNull()
        expect(await v3.state()).toEqual({
          sessionId: legacyId,
          goal: null,
          seq: 0,
          budget: null,
          rounds: null,
        })
        expect(await v3.lookup('goal-1')).toBeNull()
        await expect(v3.apply(createCmd())).rejects.toMatchObject({
          code: 'GOAL_V3_SESSION_UNSUPPORTED',
        })
        let built = false
        await expect(
          v3.command('goal-1', () => {
            built = true
            return createCmd()
          }),
        ).rejects.toMatchObject({ code: 'GOAL_V3_SESSION_UNSUPPORTED' })
        expect(built).toBe(false)
        await expect(v3.finalizeRoundLimit('limit-1')).rejects.toMatchObject({
          code: 'GOAL_V3_SESSION_UNSUPPORTED',
        })
        expect(await legacyPort.read()).toEqual(legacy)
      })
      const attested = await ws.goalV3(legacyId, birth)
      expect(await attested.read()).toBeNull()
      await expect(attested.apply(createCmd())).rejects.toMatchObject({
        code: 'GOAL_V3_SESSION_UNSUPPORTED',
      })
      await expect(ws.goal(legacyId)).resolves.toEqual(legacy)
      await missing(path.join(f.home, 'goals-v3'))
      expect((await filesUnder(f.home)).toSorted()).toEqual(
        [
          path.join('goals', workspaceKey, ws.directoryId, birth, generationFile(ws.storage)),
          path.join('sessions', workspaceKey, legacyId, generationFile(ws.storage)),
        ].toSorted(),
      )
    })
  }, 20000)
})
