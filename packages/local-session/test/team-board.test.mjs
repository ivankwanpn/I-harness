import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { replayTeamBoard } from '@ih-neo/agent-team'
import {
  TEAM_BOARD_JOURNAL_KIND as PUBLIC_KIND,
  TEAM_BOARD_TOOL_NAMES as PUBLIC_BOARD_TOOLS,
  createTeamBoardService as publicCreateTeamBoardService,
  createTeamBoardTools,
  readTeamBoardPassive,
  createTeammatesService,
  createTeammatesTools,
  localWorkspace,
} from '@ih-neo/local-session'
import { featureJournal } from '../src/feature-journal.mjs'
import {
  TEAM_BOARD_JOURNAL_KIND,
  createTeamBoardService,
  teamBoardJournalId,
} from '../src/team-board.mjs'
import { TEAM_BOARD_TOOL_NAMES } from '../src/team-board-tools.mjs'
import { TEAMMATES_LEDGER_KIND, teammatesLedgerIds } from '../src/teammates-ledger.mjs'
import { BIRTH, SESSION, teammatesConfig } from './teammates-fixture.mjs'

const ROOT_ID = SESSION
const config = Object.freeze({ rootId: ROOT_ID, rootName: 'lead', maxTasks: 2 })
const ctx = (sessionId = SESSION, callId = 'call') => ({
  sessionId,
  inputId: 'input-1',
  start: 1,
  request: 1,
  callId,
  signal: new AbortController().signal,
})
const parse = (result) => JSON.parse(result.content)

async function waitFor(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`Timed out waiting for ${label}.`)
}

async function setup() {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-team-board-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const root = path.join(directory, 'board')
  const service = createTeamBoardService(neoCommitLog, root, {
    sessionId: SESSION,
    birth: BIRTH,
    config,
  })
  return { directory, root, service }
}

function toolsFor(service, actor, sessionId = SESSION, extra = {}) {
  const tools = createTeamBoardTools(service, { actor, sessionId, ...extra })
  return {
    tools,
    byName: Object.fromEntries(tools.map((tool) => [tool.definition.name, tool])),
  }
}

async function run(tool, args, context = ctx()) {
  const result = await tool.execute(args, context)
  return { result, value: result.errorCode ? undefined : parse(result) }
}

function expectGetRequired({ result }) {
  expect(result.errorCode).toBe('TEAM_BOARD_TASK_REVISION_REQUIRED')
  expect(result.content).toContain('team_task_get')
}

describe('durable local-session shared task board', () => {
  it('uses only per-task revisions returned to the actor, including filtered lists and applied updates', async () => {
    const { service } = await setup()
    const lead = toolsFor(service, service.rootActor).byName
    const alpha = service.actorForMember({ id: 'member-alpha', name: 'alpha' })
    // Deliberately use the same session and input coordinates for different actors.
    const member = toolsFor(service, alpha).byName
    expect(member.team_task_update.definition.inputSchema.required).toEqual(['taskId', 'action'])
    await run(lead.team_task_create, { title: 'First' })
    const created = await run(lead.team_task_create, { title: 'Second' })
    expect(created.value).toMatchObject({ revision: 2, task: { id: 'task-2', revision: 1 } })
    const claim = { taskId: 'task-2', action: 'claim' }
    expectGetRequired(await run(member.team_task_update, claim))
    const claimed = await run(lead.team_task_update, claim)
    expect(claimed.value).toMatchObject({ revision: 3, task: { ownerId: ROOT_ID, revision: 2 } })

    const listed = await run(member.team_task_list, { status: 'pending' })
    expect(listed.value).toMatchObject({ revision: 3, tasks: [{ id: 'task-1', revision: 1 }] })
    const complete = { taskId: 'task-2', action: 'complete' }
    expectGetRequired(await run(member.team_task_update, complete))
    const first = await run(member.team_task_update, { taskId: 'task-1', action: 'claim', details: null })
    expect(first.value.task).toMatchObject({ ownerId: alpha.id, revision: 2 })

    await run(member.team_task_get, { taskId: 'task-2' })
    const denied = await run(member.team_task_update, complete)
    expect(parse(denied.result).code).toBe('unauthorized')
    const reassign = await run(member.team_task_update, { taskId: 'task-2', action: 'reassign', assignee: 'alpha' })
    expect(parse(reassign.result).code).toBe('lead-required')
    const finished = await run(lead.team_task_update, complete)
    expect(finished.value).toMatchObject({ revision: 5, task: { status: 'completed', revision: 3 } })
  })

  it('isolates observations by service, inputId and start, and still accepts explicit CAS without a turn', async () => {
    const { service, root } = await setup()
    const tools = toolsFor(service, service.rootActor).byName
    await run(tools.team_task_create, { title: 'Scoped' })
    const taskId = 'task-1'
    const claim = { taskId, action: 'claim' }
    const restarted = createTeamBoardService(neoCommitLog, root, { sessionId: SESSION, birth: BIRTH, config })
    expectGetRequired(await run(toolsFor(restarted, service.rootActor).byName.team_task_update, claim))
    for (const changed of [{ inputId: 'input-2' }, { start: 2 }]) {
      await run(tools.team_task_get, { taskId })
      expectGetRequired(await run(tools.team_task_update, claim, { ...ctx(), ...changed }))
    }
    const unbound = { sessionId: SESSION }
    for (const context of [unbound, { ...ctx(), inputId: '' }, { ...ctx(), start: undefined }, { ...ctx(), start: 0 }]) {
      await run(tools.team_task_get, { taskId }, context)
      expectGetRequired(await run(tools.team_task_update, claim, context))
    }
    await run(tools.team_task_get, { taskId })
    for (const expectedRevision of [null, '1', 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = await run(tools.team_task_update, { ...claim, expectedRevision })
      expect(invalid.result.errorCode).toBe('INVALID_TEAM_TASK_ARGUMENT')
    }
    const explicit = await run(tools.team_task_update, { ...claim, expectedRevision: 1 }, unbound)
    expect(explicit.value.task).toMatchObject({ status: 'in_progress', revision: 2 })
    expectGetRequired(await run(tools.team_task_update, { taskId, action: 'complete' }, unbound))
  })

  it('never refreshes or retries stale inferred or explicit task revisions without a new read', async () => {
    const { service } = await setup()
    const lead = toolsFor(service, service.rootActor).byName
    const alpha = service.actorForMember({ id: 'member-alpha', name: 'alpha' })
    const member = toolsFor(service, alpha).byName
    await run(lead.team_task_create, { title: 'Other' })
    await run(lead.team_task_create, { title: 'Original' })
    const taskId = 'task-2'
    const claim = { taskId, action: 'claim' }
    await run(member.team_task_get, { taskId })
    await run(lead.team_task_update, { taskId, action: 'edit', title: 'Changed' })
    for (const args of [claim, { ...claim, expectedRevision: 1 }]) {
      const stale = await run(member.team_task_update, args)
      expect(stale.result.errorCode).toBe('TEAM_BOARD_REJECTED')
      expect(parse(stale.result)).toMatchObject({ code: 'stale-task-revision', reason: expect.stringContaining('team_task_get') })
      expectGetRequired(await run(member.team_task_update, claim))
      const fresh = await run(member.team_task_get, { taskId })
      expect(fresh.value).toMatchObject({ revision: 3, task: { title: 'Changed', revision: 2, status: 'pending' } })
    }
    const claimed = await run(member.team_task_update, claim)
    expect(claimed.value.task).toMatchObject({ ownerId: alpha.id, revision: 3 })
  })

  it('does not retry a stale board CAS even when another task caused the conflict', async () => {
    const { service } = await setup()
    const lead = toolsFor(service, service.rootActor).byName
    await run(lead.team_task_create, { title: 'Original' })
    let attempts = 0
    const racing = toolsFor({
      ...service,
      async transition(actor, command) {
        attempts++
        if (attempts === 1) await run(lead.team_task_create, { title: 'Concurrent' })
        return service.transition(actor, command)
      },
    }, service.rootActor).byName
    const claim = { taskId: 'task-1', action: 'claim' }
    await run(racing.team_task_get, { taskId: claim.taskId })
    const stale = await run(racing.team_task_update, claim)
    expect(parse(stale.result).code).toBe('stale-revision')
    expectGetRequired(await run(racing.team_task_update, claim))
    expect(attempts).toBe(1)
  })

  it('persists canonical pure events, enforces actor mapping and CAS, and replays after restart', async () => {
    expect(publicCreateTeamBoardService).toBe(createTeamBoardService)
    expect(PUBLIC_KIND).toBe(TEAM_BOARD_JOURNAL_KIND)
    expect(TEAM_BOARD_JOURNAL_KIND).not.toBe(TEAMMATES_LEDGER_KIND)
    expect(teamBoardJournalId(SESSION, BIRTH)).not.toBe(teammatesLedgerIds(SESSION, BIRTH).events)
    expect(PUBLIC_BOARD_TOOLS).toBe(TEAM_BOARD_TOOL_NAMES)
    const f = await setup()
    const root = toolsFor(f.service, f.service.rootActor)
    const alpha = f.service.actorForMember({ id: 'member-alpha', name: 'alpha' })
    const beta = f.service.actorForMember({ id: 'member-beta', name: 'beta' })
    const alphaTools = toolsFor(f.service, alpha, 'child-alpha')
    const assignee = (name) =>
      name === 'beta' ? { id: beta.id, name: beta.name } : name === 'lead' ? { id: ROOT_ID, name: 'lead' } : undefined
    const rootReassign = toolsFor(f.service, f.service.rootActor, SESSION, { resolveAssignee: assignee })

    expect((await run(root.byName.team_task_create, {
      title: 'Inspect API', details: 'Read handlers', writeScopes: ['./src\\api\\'],
    })).value.task).toMatchObject({
      id: 'task-1', revision: 1, status: 'pending', title: 'Inspect API', details: 'Read handlers', writeScopes: ['src/api'],
    })
    expect((await run(root.byName.team_task_create, { title: 'Document', dependsOn: ['task-1'] })).value.task).toMatchObject({
      id: 'task-2', revision: 1, blockedBy: ['task-1'], ready: false,
    })

    for (const extra of [{ details: 'overwrite' }, { owner: null }, { title: 'rename' }]) {
      const invalid = await run(alphaTools.byName.team_task_update, {
        taskId: 'task-1', expectedRevision: 1, action: 'claim', ...extra,
      }, ctx('child-alpha', 'invalid'))
      expect(invalid.result.errorCode).toBe('INVALID_TEAM_TASK_ARGUMENT')
    }
    const claimed = await run(alphaTools.byName.team_task_update, {
      taskId: 'task-1', expectedRevision: 1, action: 'claim', details: null,
    }, ctx('child-alpha', 'claim'))
    expect(claimed.value.task).toMatchObject({
      status: 'in_progress', ownerId: alpha.id, ownerName: 'alpha', revision: 2,
    })
    const blocked = await run(alphaTools.byName.team_task_update, {
      taskId: 'task-2', expectedRevision: 1, action: 'claim',
    }, ctx('child-alpha', 'claim-blocked'))
    expect(blocked.result.errorCode).toBe('TEAM_BOARD_REJECTED')
    expect(parse(blocked.result).code).toBe('not-ready')
    expect((await run(alphaTools.byName.team_task_list, {}, ctx('child-alpha', 'list'))).value.tasks.map((task) => task.id))
      .toEqual(['task-1', 'task-2'])

    // A wrong sibling cannot complete another member's task.
    const before = await f.service.read()
    const denied = await f.service.transition(beta, {
      type: 'complete', taskId: 'task-1', expectedRevision: before.revision, expectedTaskRevision: 2,
    })
    expect(denied).toMatchObject({ kind: 'rejected', code: 'unauthorized' })
    expect((await f.service.read()).revision).toBe(before.revision)
    const nonLead = await f.service.transition(alpha, {
      type: 'reassign', taskId: 'task-1', expectedRevision: before.revision, expectedTaskRevision: 2,
      assignee: { id: beta.id, name: beta.name },
    })
    expect(nonLead).toMatchObject({ kind: 'rejected', code: 'lead-required' })
    const childReassign = await run(alphaTools.byName.team_task_update, {
      taskId: 'task-1', expectedRevision: 2, action: 'reassign', assignee: 'beta',
    }, ctx('child-alpha', 'reassign'))
    expect(childReassign.result.errorCode).toBe('TEAM_BOARD_REJECTED')
    expect(parse(childReassign.result).code).toBe('lead-required')

    // Root reassigns to a live host-resolved member, completes and reopens with authorization.
    const reassigned = await run(rootReassign.byName.team_task_update, {
      taskId: 'task-1', expectedRevision: 2, action: 'reassign', assignee: 'beta',
    }, ctx(SESSION, 'reassign'))
    expect(reassigned.value.task).toMatchObject({
      status: 'in_progress', ownerId: beta.id, ownerName: 'beta', revision: 3,
    })
    const completed = await run(root.byName.team_task_update, {
      taskId: 'task-1', expectedRevision: 3, action: 'complete', details: null,
    }, ctx(SESSION, 'complete'))
    expect(completed.value.task).toMatchObject({ status: 'completed', ownerId: beta.id, revision: 4, details: 'Read handlers' })
    expect((await run(root.byName.team_task_get, { taskId: 'task-2' })).value.task.ready).toBe(true)
    const reopened = await run(root.byName.team_task_update, {
      taskId: 'task-1', expectedRevision: 4, action: 'reopen',
    }, ctx(SESSION, 'reopen'))
    expect(reopened.value.task).toMatchObject({ status: 'pending', revision: 5 })
    expect('ownerId' in reopened.value.task).toBe(false)
    expect((await run(root.byName.team_task_get, { taskId: 'task-2' })).value.task.ready).toBe(false)
    const stale = await run(root.byName.team_task_update, {
      taskId: 'task-1', expectedRevision: 4, action: 'complete',
    }, ctx(SESSION, 'stale'))
    expect(stale.result.errorCode).toBe('TEAM_BOARD_REJECTED')
    expect(parse(stale.result).code).toBe('stale-task-revision')
    const staleBoard = await f.service.transition(f.service.rootActor, {
      type: 'create', expectedRevision: 0, title: 'stale board',
    })
    expect(staleBoard).toMatchObject({ kind: 'rejected', code: 'stale-revision' })

    // Root can claim and complete, then delete a task into a readable tombstone.
    const rootClaimed = await run(root.byName.team_task_update, {
      taskId: 'task-1', expectedRevision: 5, action: 'claim',
    }, ctx(SESSION, 'root-claim'))
    expect(rootClaimed.value.task).toMatchObject({ status: 'in_progress', ownerId: ROOT_ID, ownerName: 'lead' })
    await run(root.byName.team_task_update, { taskId: 'task-1', expectedRevision: 6, action: 'complete' }, ctx(SESSION, 'root-complete'))
    const removed = await run(root.byName.team_task_update, { taskId: 'task-2', expectedRevision: 1, action: 'delete' }, ctx(SESSION, 'delete'))
    expect(removed.value.task.status).toBe('deleted')
    expect((await run(root.byName.team_task_get, { taskId: 'task-2' })).value.task).toMatchObject({ status: 'deleted', revision: 2 })
    expect((await run(root.byName.team_task_list, { status: 'completed' })).value.tasks.map((task) => task.id)).toEqual(['task-1'])
    expect((await run(root.byName.team_task_create, { title: 'Third task' })).value.task.id).toBe('task-3')

    const first = await f.service.read()
    expect(first.events).toHaveLength(first.revision)
    for (const event of first.events) expect(Object.keys(event).sort()).toEqual(['command', 'revision', 'version'])
    expect(JSON.parse(JSON.stringify(first.events))).toEqual(first.events)
    expect(replayTeamBoard(JSON.parse(JSON.stringify(first.events)), { maxTasks: 2 })).toEqual(first.state)
    // Restart: a new service over the same real disk journal recovers exactly once.
    const restarted = createTeamBoardService(neoCommitLog, f.root, { sessionId: SESSION, birth: BIRTH, config })
    const second = await restarted.read()
    expect(second).toEqual(first)
    const again = await run(toolsFor(restarted, restarted.rootActor).byName.team_task_get, { taskId: 'task-3' })
    expect(again.value.task).toMatchObject({ id: 'task-3', status: 'pending', revision: 1 })
    expect((await restarted.read()).events).toHaveLength(first.events.length)
    // Opening the same journal with a different bound config fails closed.
    const changed = createTeamBoardService(neoCommitLog, f.root, {
      sessionId: SESSION, birth: BIRTH, config: { ...config, maxTasks: 3 },
    })
    await expect(changed.read()).rejects.toMatchObject({ code: 'FEATURE_JOURNAL_INVALID' })
  })

  it('rejects noncanonical persisted rows, spoofed actors and model-supplied actor/owner fields', async () => {
    const f = await setup()
    const root = toolsFor(f.service, f.service.rootActor)
    for (const extra of [
      { actor: { id: ROOT_ID, lead: true } }, { ownerId: 'forged' }, { owner: 'forged' },
      { lead: true }, { grants: ['edit'] }, { expectedRevision: 0 },
    ]) {
      const spoof = await run(root.byName.team_task_create, { title: 'forged', ...extra })
      expect(spoof.result.errorCode).toBe('INVALID_TEAM_TASK_ARGUMENT')
    }
    expect((await f.service.read()).events).toEqual([])
    const wrongSession = await run(root.byName.team_task_create, { title: 'wrong context' }, ctx('other-session', 'wrong'))
    expect(wrongSession.result.errorCode).toBe('TEAM_BOARD_SESSION_MISMATCH')
    await expect(f.service.transition({ id: 'member-alpha', name: 'alpha', lead: true }, {
      type: 'create', expectedRevision: 0, title: 'escalate',
    })).rejects.toMatchObject({ code: 'TEAM_BOARD_ACTOR_INVALID' })
    await expect(f.service.transition(f.service.rootActor, {
      actor: f.service.rootActor, type: 'create', expectedRevision: 0, title: 'supply actor',
    })).rejects.toMatchObject({ code: 'TEAM_BOARD_REQUEST_INVALID' })

    // A raw feature-journal row containing a valid-looking but noncanonical event is rejected.
    const badRoot = path.join(f.directory, 'corrupt')
    const header = {
      kind: TEAM_BOARD_JOURNAL_KIND, schema: 1, sessionId: SESSION, birth: BIRTH,
      rootId: ROOT_ID, rootName: 'lead', config: { maxTasks: 2 },
    }
    const raw = featureJournal(neoCommitLog, badRoot, teamBoardJournalId(SESSION, BIRTH), header)
    const noncanonical = {
      version: 1, revision: 1,
      command: { type: 'create', actor: { id: ROOT_ID, name: 'lead', lead: true }, expectedRevision: 0, title: 'noncanonical' },
    }
    expect(await raw.append(0, noncanonical)).toBe(true)
    const corrupt = createTeamBoardService(neoCommitLog, badRoot, { sessionId: SESSION, birth: BIRTH, config })
    await expect(corrupt.read()).rejects.toMatchObject({ code: 'TEAM_BOARD_JOURNAL_INVALID' })
  })

  it('reads passively without creating files and invokes optional onChanged callbacks only after applied transitions', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'neo-team-board-passive-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const root = path.join(directory, 'board')
    const service = createTeamBoardService(neoCommitLog, root, { sessionId: SESSION, birth: BIRTH, config })
    expect(await readTeamBoardPassive(root, { sessionId: SESSION, birth: BIRTH, config })).toBeNull()
    expect(await readdir(directory)).toEqual([])

    const toolChanges = []
    const tools = toolsFor(service, service.rootActor, SESSION, { onChanged: (change) => toolChanges.push(change) })
    await run(tools.byName.team_task_create, { title: 'Observed task' }, ctx(SESSION, 'observed-create'))
    expect(toolChanges).toHaveLength(1)
    expect(toolChanges[0]).toMatchObject({ sessionId: SESSION, revision: 1, event: { version: 1, revision: 1 } })
    const beforePassive = await readdir(directory, { recursive: true }).then((names) => names.sort())
    const passive = await readTeamBoardPassive(root, { sessionId: SESSION, birth: BIRTH, config })
    expect(passive).toMatchObject({
      revision: 1, maxTasks: 2, tasks: [{ id: 'task-1', title: 'Observed task', revision: 1, ready: true }],
    })
    expect(await readdir(directory, { recursive: true }).then((names) => names.sort())).toEqual(beforePassive)
    const stale = await run(tools.byName.team_task_update, {
      taskId: 'task-1', expectedRevision: 99, action: 'complete',
    }, ctx(SESSION, 'observed-stale'))
    expect(stale.result.errorCode).toBe('TEAM_BOARD_REJECTED')
    expect(toolChanges).toHaveLength(1)

    const serviceChanges = []
    const service2 = createTeamBoardService(neoCommitLog, path.join(directory, 'board2'), {
      sessionId: SESSION, birth: BIRTH, config, onChanged: (change) => serviceChanges.push(change),
    })
    expect(await service2.transition(service2.rootActor, {
      type: 'create', expectedRevision: 0, title: 'Service observed',
    })).toMatchObject({ kind: 'applied', state: { revision: 1 } })
    expect(serviceChanges).toHaveLength(1)
    expect(serviceChanges[0]).toMatchObject({ sessionId: SESSION, birth: BIRTH, revision: 1 })
    expect(await service2.transition(service2.rootActor, {
      type: 'create', expectedRevision: 0, title: 'Stale',
    })).toMatchObject({ kind: 'rejected', code: 'stale-revision' })
    expect(serviceChanges).toHaveLength(1)
  })

  it('mounts root board tools alongside the five teammate tools and lets a real child claim/complete via model tools', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'neo-team-board-integrated-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const workspaceDir = path.join(directory, 'workspace')
    await mkdir(workspaceDir)
    await writeFile(path.join(workspaceDir, 'task.txt'), 'hello\n')
    const ws = await localWorkspace(workspaceDir, { home: path.join(directory, 'home') })
    onTestFinished(() => ws.close())
    const board = createTeamBoardService(ws.storage, path.join(directory, 'board'), {
      sessionId: SESSION, birth: BIRTH, config, authorize: ws.assertWorkspace,
    })
    const rootBoard = toolsFor(board, board.rootActor)
    await run(rootBoard.byName.team_task_create, { title: 'Implement change', details: 'Update fixture', writeScopes: ['task.txt'] })

    const frames = []
    const toolResults = []
    const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }
    const steps = new Map()
    const modelFactory = ({ name, role }) => ({
      binding,
      async generate(request, emit) {
        const tools = (request.tools ?? []).map((tool) => tool.name)
        const step = (steps.get(request.inputId) ?? 0) + 1
        steps.set(request.inputId, step)
        frames.push({ name, role, step, tools })
        const last = request.messages.at(-1)
        if (step === 1) {
          expect(tools).toEqual(expect.arrayContaining([...TEAM_BOARD_TOOL_NAMES]))
          return {
            type: 'tools',
            calls: [{
              id: 'get-task',
              name: 'team_task_get',
              argumentsJson: JSON.stringify({ taskId: 'task-1' }),
            }],
          }
        }
        toolResults.push(JSON.parse(last.content))
        if (step === 2 || step === 3) {
          const action = step === 2 ? 'claim' : 'complete'
          return {
            type: 'tools',
            calls: [{
              id: `${action}-task`,
              name: 'team_task_update',
              argumentsJson: JSON.stringify({ taskId: 'task-1', action }),
            }],
          }
        }
        emit('claimed and completed task-1')
        return { type: 'end' }
      },
    })
    const rootInputs = []
    const rootSink = {
      async deliverMessage(effect) {
        rootInputs.push(effect)
        return { inputId: `root-input-${rootInputs.length}` }
      },
      async startTurn(effect) {
        return { turnId: `root-turn-${effect.memberId}` }
      },
    }
    const service = await createTeammatesService({
      workspace: ws,
      root: { sessionId: SESSION, birth: BIRTH, memberId: SESSION },
      config: teammatesConfig(),
      ledgerRoot: path.join(directory, 'ledger'),
      actorRoot: path.join(directory, 'actors'),
      modelFactory,
      rootSink,
      taskBoard: board,
    })
    onTestFinished(() => service.close())
    expect(service.taskBoard).toBe(board)
    const five = createTeammatesTools(service)
    expect(five).toHaveLength(5)
    expect(service.boardTools.map((tool) => tool.definition.name)).toEqual([...TEAM_BOARD_TOOL_NAMES])
    expect([...five, ...service.boardTools].map((tool) => tool.definition.name)).toEqual([
      'subagent', 'list_agents', 'send_message', 'wait_agent', 'interrupt_agent',
      'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
    ])
    const spawned = await service.spawn({
      role: 'implementer', description: 'Claim and complete task-1',
      prompt: 'Use team_task_update to claim and complete task-1.', name: 'alpha', operationId: 'spawn-alpha-board',
    })
    expect(spawned.status).toBe('applied')
    const waited = await service.waitAgent({ targets: ['alpha'], timeoutMs: 3000 })
    expect(waited.timedOut).toBe(false)
    const current = await board.read()
    expect(current.state.tasks[0]).toMatchObject({
      id: 'task-1', status: 'completed', ownerId: spawned.member.id, ownerName: 'alpha', revision: 3,
    })
    expect(toolResults).toMatchObject([
      { task: { status: 'pending', revision: 1 } },
      { kind: 'applied', task: { status: 'in_progress', ownerName: 'alpha', revision: 2 } },
      { kind: 'applied', task: { status: 'completed', ownerName: 'alpha', revision: 3 } },
    ])
    expect(frames.find((frame) => frame.name === 'alpha')?.tools).toEqual(
      expect.arrayContaining([...TEAM_BOARD_TOOL_NAMES, 'read_file', 'edit_workspace_file']),
    )
    await waitFor(() => rootInputs.length >= 1, 'child completion root delivery')
    expect(rootInputs.length).toBeGreaterThanOrEqual(1)
    expect(service.boardTools.every((tool) => tool.definition.inputSchema.additionalProperties === false)).toBe(true)
    // Without a mounted board service, neither root nor live child receives team_task tools.
    const plainFrames = []
    const plainModelFactory = ({ name, role }) => ({
      binding,
      async generate(request, emit) {
        plainFrames.push({ name, role, tools: (request.tools ?? []).map((tool) => tool.name) })
        emit('plain child done')
        return { type: 'end' }
      },
    })
    const bare = await createTeammatesService({
      workspace: ws,
      root: { sessionId: SESSION, birth: BIRTH, memberId: SESSION },
      config: teammatesConfig(),
      ledgerRoot: path.join(directory, 'ledger-bare'),
      actorRoot: path.join(directory, 'actors-bare'),
      modelFactory: plainModelFactory,
      rootSink,
    })
    onTestFinished(() => bare.close())
    expect(bare.boardTools).toEqual([])
    expect(createTeammatesTools(bare).map((tool) => tool.definition.name)).not.toContain('team_task_create')
    const plainSpawn = await bare.spawn({
      role: 'implementer', description: 'Plain child', prompt: 'Respond without task tools.',
      name: 'plain', operationId: 'spawn-plain-child',
    })
    expect(plainSpawn.status).toBe('applied')
    expect((await bare.waitAgent({ targets: ['plain'], timeoutMs: 3000 })).timedOut).toBe(false)
    expect(plainFrames.length).toBeGreaterThanOrEqual(1)
    for (const frame of plainFrames) {
      expect(frame.name).toBe('plain')
      expect(frame.tools).not.toEqual(expect.arrayContaining(['team_task_create']))
      expect(frame.tools.some((name) => name.startsWith('team_task_'))).toBe(false)
    }
  })
})
