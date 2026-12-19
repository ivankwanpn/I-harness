import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { expect, it, onTestFinished, vi } from 'vitest'
import { sessionToolCatalog } from '../src/deferred-tools.mjs'
import { foregroundPrompt, promptVersion } from '../src/prompts.mjs'
import {
  sessionTodoTools,
  todoTools,
  todoWriteTool,
  TODO_WRITE_DESCRIPTION,
  TODO_WRITE_TOOL_NAME,
} from '../src/session-todos.mjs'

const binding = { version: 1, model: 'fixture-model', profile: null, fingerprint: 'f'.repeat(64) }
const ctx = { signal: new AbortController().signal, inputId: 'turn', start: 1, request: 2, callId: 'call' }

async function openWorkspace(extra = {}) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-session-todos-'))
  onTestFinished(() => root.remove())
  const folder = join(root.path, 'workspace')
  await mkdir(folder)
  const options = { home: join(root.path, 'home'), runtime: process.env.IH_AUDIT_GATEWAY, ...extra }
  const ws = await localWorkspace(folder, options)
  onTestFinished(() => ws.close())
  return { root, folder, options, ws }
}

async function openProposalWorkspace() {
  const root = await mkdtempDisposable(join(await realpath(tmpdir()), 'neo-session-todos-proposal-'))
  onTestFinished(() => root.remove())
  const workspace = join(root.path, 'repo')
  await mkdir(workspace)
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (args, input = '') =>
    execFileSync('git', args, { cwd: workspace, env, input, encoding: 'utf8', windowsHide: true }).trim()
  git(['init', '-q', '--template=', '--object-format=sha1'])
  const tree = git(['mktree'])
  const actor = 'Fixture <fixture@example.invalid> 1700000000 +0000'
  const base = git(
    ['hash-object', '-t', 'commit', '-w', '--stdin'],
    'tree ' + tree + '\nauthor ' + actor + '\ncommitter ' + actor + '\n\nFixture\n',
  )
  git(['update-ref', 'HEAD', base])
  const ws = await localWorkspace(workspace, {
    home: join(root.path, 'home'),
    runtime: process.env.IH_AUDIT_GATEWAY,
  })
  onTestFinished(() => ws.close())
  return { ws }
}

async function result(tool, args, context = ctx) {
  const reply = await tool.execute(args, context)
  expect(reply.errorCode).toBeUndefined()
  return reply
}

it('publishes the exact DSH parallel todo_write definition and schema', () => {
  const tool = todoWriteTool(() => ({}), 'session')
  expect(tool.definition.name).toBe(TODO_WRITE_TOOL_NAME)
  expect(tool.definition.description).toBe(TODO_WRITE_DESCRIPTION)
  expect(TODO_WRITE_DESCRIPTION).toBe(
    'Record and update a task list to plan multi-step work and show progress; skip it for trivial single-step tasks. Add one todo per concrete step before you start. While work remains, keep the todos being worked on `in_progress`, several only when work runs in parallel. Mark each todo `completed` as soon as it is done.',
  )
  expect(tool.definition.inputSchema).toEqual({
    type: 'object',
    required: ['todos'],
    additionalProperties: false,
    properties: {
      todos: {
        type: 'array',
        description: 'The COMPLETE task list, replacing any previous list.',
        items: {
          type: 'object',
          required: ['content', 'status'],
          additionalProperties: false,
          properties: {
            content: { type: 'string', description: 'What the task is — a short imperative line.' },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed'],
              description: 'pending (not started) | in_progress (now) | completed (done).',
            },
          },
        },
      },
    },
  })
  expect(tool).toMatchObject({ effect: 'write', requiresLiveAdmission: true })
  expect(tool.deferred).not.toBe(true)
})

it('offers todo_write directly in the initial catalog without legacy task tools or discovery', async () => {
  const tools = sessionTodoTools({
    promptVersion: 3,
    writable: true,
    serviceFor: () => ({}),
    sessionId: 'session',
  })
  expect(tools.map((tool) => tool.definition.name)).toEqual(['todo_write'])
  const alone = sessionToolCatalog(tools)
  expect(alone.initial.map((tool) => tool.definition.name)).toEqual(['todo_write'])
  expect(alone.open).toBeUndefined()

  // With other optional tools present, tool_search remains for those tools but
  // never lists read_todos or update_todos in the new catalog.
  const catalog = sessionToolCatalog([
    ...tools,
    {
      deferred: true,
      effect: 'read',
      requiresLiveAdmission: false,
      definition: {
        name: 'fixture_read',
        description: 'Read a fixture document.',
        inputSchema: { type: 'object', properties: {} },
      },
      execute: async () => ({ content: '{}' }),
    },
  ])
  expect(catalog.initial.map((tool) => tool.definition.name)).toEqual(['todo_write'])
  const live = catalog.open(true, 'scoped')
  expect(live.tool.definition.name).toBe('tool_search')
  const found = JSON.parse((await live.tool.execute({ query: 'tasks' }, ctx)).content)
  expect(found.items.map((item) => item.name)).not.toContain('read_todos')
  expect(found.items.map((item) => item.name)).not.toContain('update_todos')
  expect(found.items.map((item) => item.name)).not.toContain('todo_write')
})

it('keeps the legacy deferred pair for old prompt versions and restricted selection', () => {
  for (const version of [undefined, 1, 2]) {
    const legacy = sessionTodoTools({
      promptVersion: version,
      writable: true,
      serviceFor: () => ({}),
      sessionId: 'session',
    })
    expect(legacy.map((tool) => tool.definition.name)).toEqual(['read_todos', 'update_todos'])
    expect(legacy.every((tool) => tool.deferred === true)).toBe(true)
    expect(legacy[1]).toMatchObject({
      requiresLiveAdmission: true, effect: 'write', sessionLocalWrite: true,
    })
  }
  const restricted = sessionTodoTools({
    promptVersion: 3,
    writable: false,
    serviceFor: () => ({}),
    sessionId: 'session',
  })
  expect(restricted.map((tool) => tool.definition.name)).toEqual(['read_todos', 'update_todos'])
  expect(restricted.map((tool) => tool.definition)).toEqual(
    todoTools(undefined, 'session', undefined).map((tool) => tool.definition),
  )
  expect(restricted.every((tool) => tool.deferred === true)).toBe(true)
  expect(restricted[1].sessionLocalWrite).not.toBe(true)
  expect(todoTools(undefined, 'session', undefined)[1].sessionLocalWrite).not.toBe(true)
})

it('keeps the version-2 foreground prompt body identical and puts todo guidance only in the tool description', () => {
  expect(promptVersion).toBe(3)
  const v2 = foregroundPrompt({ version: 2 }, [])
  const v3 = foregroundPrompt({ version: promptVersion }, [])
  expect(v3).toBe(v2)
  expect(v3).not.toMatch(/todo_write|task list|multi-step/)
  expect(() => foregroundPrompt({ version: 4 }, [])).toThrow('Unknown session prompt version')
})

it('commits the model list with host-bound authority and stable operation ID, returning DSH counts', async () => {
  const snapshot = {
    sessionId: 'session',
    revision: 1,
    items: [
      { id: 'todo-1-1', content: 'Inspect', status: 'completed' },
      { id: 'todo-1-2', content: 'Fix', status: 'in_progress' },
      { id: 'todo-1-3', content: 'Check', status: 'in_progress' },
    ],
  }
  const read = vi.fn(async () => ({ sessionId: 'session', revision: 0, items: [] }))
  const replace = vi.fn(async () => ({
    status: 'applied',
    committedRevision: 1,
    snapshot,
    todos: [
      { content: 'Inspect', status: 'completed' },
      { content: 'Fix', status: 'in_progress' },
      { content: 'Check', status: 'in_progress' },
    ],
    counts: { pending: 0, inProgress: 2, completed: 1 },
  }))
  const onChange = vi.fn()
  const tool = todoWriteTool(() => ({ read, replace }), 'session', onChange)
  const todos = [
    { content: '  Inspect  ', status: 'completed' },
    { content: 'Fix', status: 'in_progress' },
    { content: 'Check', status: 'in_progress' },
  ]
  expect(await result(tool, { todos })).toEqual({
    content: 'Updated todo list: 0 pending, 2 in progress, 1 completed.',
  })
  expect(read).toHaveBeenCalledWith('session')
  expect(replace).toHaveBeenCalledWith('session', {
    operationId: JSON.stringify(['turn', 1, 2, 'call']),
    expectedRevision: 0,
    todos,
  })
  expect(onChange).toHaveBeenCalledWith(snapshot)
})

it('reports a model-readable conflict with the current revision and list without notifying or overwriting', async () => {
  const latest = { sessionId: 'session', revision: 4, items: [] }
  const replace = vi.fn(async () => ({
    status: 'conflict',
    snapshot: latest,
    todos: [{ content: 'Keep the newer plan', status: 'in_progress' }],
    counts: { pending: 0, inProgress: 1, completed: 0 },
  }))
  const onChange = vi.fn()
  const tool = todoWriteTool(() => ({ read: async () => ({ sessionId: 'session', revision: 3, items: [] }), replace }), 'session', onChange)
  const reply = await tool.execute({ todos: [{ content: 'Stale plan', status: 'pending' }] }, ctx)
  expect(reply.errorCode).toBe('TODO_REVISION_CONFLICT')
  expect(reply.content).toContain('revision 4')
  expect(reply.content).toContain('Keep the newer plan')
  expect(reply.content).not.toContain('todo-')
  expect(replace).toHaveBeenCalledWith('session', expect.objectContaining({ expectedRevision: 3 }))
  expect(onChange).not.toHaveBeenCalled()
})

it('treats a retried call coordinate as replayed when its list is already durable, and otherwise as a conflict', async () => {
  const snapshot = { sessionId: 'session', revision: 2, items: [] }
  const desired = [
    { content: 'Inspect', status: 'completed' },
    { content: 'Fix', status: 'in_progress' },
  ]
  for (const current of [desired, [{ content: 'Someone else changed it', status: 'pending' }]]) {
    const onChange = vi.fn()
    const replace = vi.fn(async () => ({
      status: 'operation-id-reused',
      snapshot,
      todos: current,
      counts: { pending: 1, inProgress: 1, completed: 1 },
    }))
    const tool = todoWriteTool(() => ({ read: async () => ({ sessionId: 'session', revision: 2, items: [] }), replace }), 'session', onChange)
    const reply = await tool.execute({ todos: [{ content: ' Inspect ', status: 'completed' }, ...desired.slice(1)] }, ctx)
    if (current === desired) {
      expect(reply).toEqual({ content: 'Updated todo list: 1 pending, 1 in progress, 1 completed.' })
      expect(onChange).toHaveBeenCalledWith(snapshot)
    } else {
      expect(reply.errorCode).toBe('TODO_REVISION_CONFLICT')
      expect(reply.content).toContain('Someone else changed it')
      expect(onChange).not.toHaveBeenCalled()
    }
  }
})

it('rejects model-supplied host fields and invalid or blank lists as model-readable errors', async () => {
  const replace = vi.fn(async () => {
    throw new TypeError('todos[0].content duplicates "Same"')
  })
  const read = vi.fn(async () => ({ sessionId: 'session', revision: 1, items: [] }))
  const onChange = vi.fn()
  const tool = todoWriteTool(() => ({ read, replace }), 'session', onChange)
  for (const args of [{}, { todos: 'nope' }, { todos: [], revision: 1 }, { todos: [], operationId: 'forged' }]) {
    expect((await tool.execute(args, ctx)).errorCode).toBe('INVALID_TODO_REQUEST')
  }
  expect(read).not.toHaveBeenCalled()
  expect(replace).not.toHaveBeenCalled()
  const invalid = await tool.execute({ todos: [{ content: 'Same', status: 'pending' }] }, ctx)
  expect(invalid).toEqual({ errorCode: 'INVALID_TODO_REQUEST', content: 'todos[0].content duplicates "Same"' })
  expect(read).toHaveBeenCalledTimes(1)
  expect(replace).toHaveBeenCalledTimes(1)
  expect(onChange).not.toHaveBeenCalled()
})

it('directly offers todo_write to a writable foreground request, commits canonical todos, and notifies onTodos', async () => {
  const { folder, options, ws } = await openWorkspace()
  const sessionId = 'todos'
  const loc = ws.location(sessionId)
  const requests = []
  const changes = []
  const replies = [
    {
      type: 'tools',
      calls: [
        {
          id: 'plan-1',
          name: 'todo_write',
          argumentsJson: JSON.stringify({
            todos: [
              { content: '  Inspect the code  ', status: 'completed' },
              { content: 'Write the fix', status: 'in_progress' },
              { content: 'Run the checks', status: 'in_progress' },
            ],
          }),
        },
      ],
    },
    { type: 'end' },
    {
      type: 'tools',
      calls: [
        {
          id: 'plan-2',
          name: 'todo_write',
          argumentsJson: JSON.stringify({
            todos: [
              { content: 'Run the checks', status: 'completed' },
              { content: 'Write the fix', status: 'completed' },
              { content: 'Report the result', status: 'pending' },
            ],
          }),
        },
      ],
    },
    { type: 'end' },
  ]
  const model = {
    binding,
    async generate(request) {
      requests.push(request)
      return replies.shift() ?? { type: 'end' }
    },
  }
  let toolResults
  await withResource(await loc.writer(false), async (writer) =>
    withResource(await loc.execute(writer, model, { onTodos: (snapshot) => changes.push(snapshot) }), async (run) => {
      // No approval responder is attached. A session-only write must still commit.
      await run.submit('turn-1', 'Plan the work.', model, true, undefined, undefined, 'ask-changes')
      expect((await run.session.settled('turn-1')).status).toBe('completed')
      await run.submit('turn-2', 'Continue the work.', model, true)
      expect((await run.session.settled('turn-2')).status).toBe('completed')
      toolResults = run.session.eventsAfter(0).filter((record) => record.fact.type === 'tool/result')
    }),
  )
  expect(requests).toHaveLength(4)
  for (const request of requests) {
    const names = request.tools.map((tool) => tool.name)
    expect(names).toContain('todo_write')
    expect(names).not.toContain('read_todos')
    expect(names).not.toContain('update_todos')
    expect(request.instructions).not.toContain(TODO_WRITE_DESCRIPTION)
  }
  const offered = requests[0].tools.find((tool) => tool.name === 'todo_write')
  expect(offered).toMatchObject({
    name: 'todo_write',
    description: TODO_WRITE_DESCRIPTION,
    inputSchema: {
      type: 'object',
      required: ['todos'],
      additionalProperties: false,
      properties: {
        todos: {
          type: 'array',
          description: 'The COMPLETE task list, replacing any previous list.',
          items: {
            type: 'object',
            required: ['content', 'status'],
            additionalProperties: false,
          },
        },
      },
    },
  })
  expect(toolResults.map((record) => record.fact)).toMatchObject([
    { callId: 'plan-1', content: 'Updated todo list: 0 pending, 2 in progress, 1 completed.' },
    { callId: 'plan-2', content: 'Updated todo list: 1 pending, 0 in progress, 2 completed.' },
  ])
  expect(toolResults.every((record) => record.fact.errorCode === undefined)).toBe(true)
  expect(changes).toHaveLength(2)
  const [first, second] = changes
  expect(first).toEqual({
    sessionId,
    turn: { inputId: 'turn-1', start: toolResults[0].fact.start },
    revision: 1,
    items: [
      { id: expect.any(String), content: 'Inspect the code', status: 'completed' },
      { id: expect.any(String), content: 'Write the fix', status: 'in_progress' },
      { id: expect.any(String), content: 'Run the checks', status: 'in_progress' },
    ],
  })
  // Reordering and completing keeps the existing IDs; new work gets a new ID.
  expect(second).toEqual({
    sessionId,
    turn: { inputId: 'turn-2', start: toolResults[1].fact.start },
    revision: 2,
    items: [
      { id: first.items[2].id, content: 'Run the checks', status: 'completed' },
      { id: first.items[1].id, content: 'Write the fix', status: 'completed' },
      { id: expect.any(String), content: 'Report the result', status: 'pending' },
    ],
  })
  expect(second.items[2].id).not.toBe(first.items[0].id)
  expect(JSON.stringify(changes)).not.toMatch(/operationId|expectedRevision|request/)
  // Desktop reads this same journal snapshot after the writer closes and the workspace reopens.
  await withResource(await loc.read(true), async (reader) => {
    expect(await loc.todos(reader)).toEqual(second)
  })
  const peer = await localWorkspace(folder, options)
  onTestFinished(() => peer.close())
  const reopened = peer.location(sessionId)
  await withResource(await reopened.read(true), async (reader) => {
    expect(await reopened.todos(reader)).toEqual(second)
  })
})

const todoCall = (id, status) => ({
  id,
  name: 'todo_write',
  argumentsJson: JSON.stringify({ todos: [{ content: 'Inspect', status }] }),
})

async function runDenyingApprovals(ws, approval, calls, { legacyTodos = false } = {}) {
  const loc = ws.location('approvals')
  const generate = vi.fn()
  if (legacyTodos) generate.mockResolvedValueOnce({ type: 'tools', calls: [
    { id: 'discover', name: 'tool_search', argumentsJson: '{"names":["update_todos"]}' },
  ] })
  const model = { binding, generate: generate.mockResolvedValueOnce({ type: 'tools', calls }).mockResolvedValue({ type: 'end' }) }
  const asked = []
  const options = {
    operatorTools: () => [...ws.workspaceChatTools(), ...ws.workspaceCommandTools()],
    async requestApproval(call, _ctx, effect) {
      if (legacyTodos && call.id === 'discover' && effect === 'read') return 'allow'
      asked.push([call.id, effect])
      return 'deny'
    },
  }
  return withResource(await loc.writer(legacyTodos), async (writer) =>
    withResource(await loc.execute(writer, model, options), async (run) => {
      await run.submit('turn', 'Inspect.', model, true, undefined, undefined, approval)
      expect((await run.session.settled('turn')).status).toBe('completed')
      const facts = run.session.eventsAfter(0).map(({ fact }) => fact)
      const approvals = facts.filter((f) => f.type === 'tool/approval')
      expect(approvals.map((f) => [f.callId, f.decision])).toEqual([
        ...(legacyTodos && approval === 'ask-all' ? [['discover', 'allow']] : []),
        ...asked.map(([id]) => [id, 'deny']),
      ])
      return { asked, results: facts.filter((f) => f.type === 'tool/result' && f.callId !== 'discover') }
    }),
  )
}

it.each(['ask-changes', 'ask-all'])('applies %s to legacy update_todos in a reopened foreground journal', async (policy) => {
  const { ws } = await openWorkspace()
  const sessionId = 'approvals'
  await withResource(await ws.storage.createCommitLog(
    { root: ws.root, sessionId },
    { header: {
      ...toolContextJournalHeader(sessionId),
      workspace: process.platform === 'win32' ? ws.workspace.toLowerCase() : ws.workspace,
      directoryId: ws.directoryId,
      promptVersion: 2,
    } },
  ), () => {})
  const update = (revision, change) => ({
    id: 'todo-' + revision,
    name: 'update_todos',
    argumentsJson: JSON.stringify({ revision, changes: [change] }),
  })
  const { asked, results } = await runDenyingApprovals(ws, policy, [
    update(0, { type: 'add', id: 'check', content: 'Review' }),
    update(1, { type: 'edit', id: 'check', status: 'completed' }),
    { id: 'edit', name: 'edit_workspace_file', argumentsJson: '{}' },
  ], { legacyTodos: true })
  if (policy === 'ask-changes') {
    expect(asked).toEqual([['edit', 'write']])
    expect(JSON.parse(results[1].content)).toMatchObject({
      status: 'applied', snapshot: { revision: 2, items: [{ id: 'check', status: 'completed' }] },
    })
  } else {
    expect(asked).toEqual([['todo-0', 'write'], ['todo-1', 'write'], ['edit', 'write']])
    expect(results[0].errorCode).toBe('TOOL_APPROVAL_DENIED')
  }
  expect(results[2].errorCode).toBe('TOOL_APPROVAL_DENIED')
})

it('asks only for commands and workspace edits in a mixed ask-changes batch', async () => {
  const { ws } = await openWorkspace({ managedCommands: true, maxParallelToolCalls: 2 })
  const { asked, results } = await runDenyingApprovals(ws, 'ask-changes', [
    todoCall('start', 'in_progress'),
    { id: 'command', name: 'run_command', argumentsJson: '{"command":"echo test"}' },
    { id: 'edit', name: 'edit_workspace_file', argumentsJson: '{}' },
    todoCall('finish', 'completed'),
  ])
  expect(asked).toEqual([['command', 'execute'], ['edit', 'write']])
  expect(results).toMatchObject([
    { callId: 'start', content: 'Updated todo list: 0 pending, 1 in progress, 0 completed.' },
    { callId: 'command', errorCode: 'TOOL_APPROVAL_DENIED' },
    { callId: 'edit', errorCode: 'TOOL_APPROVAL_DENIED' },
    { callId: 'finish', content: 'Updated todo list: 0 pending, 0 in progress, 1 completed.' },
  ])
})

it.each(['ask-all', 'delegate', 'full-access'])('still routes todo_write to the %s responder', async (policy) => {
  const { ws } = await openWorkspace()
  const { asked, results } = await runDenyingApprovals(ws, policy, [todoCall('plan', 'pending')])
  expect(asked).toEqual([['plan', 'write']])
  expect(results).toMatchObject([{ errorCode: 'TOOL_APPROVAL_DENIED' }])
})

it('does not grant a replacement package the built-in todo_write exemption', async () => {
  const mount = vi.fn()
  const { ws } = await openWorkspace({
    toolPackages: [{
      id: 'replacement',
      supersedes: ['todos'],
      tools: [todoWriteTool(() => ({}), 'session')],
      mount,
    }],
  })
  const { asked, results } = await runDenyingApprovals(ws, 'ask-changes', [todoCall('plan', 'pending')])
  expect(asked).toEqual([['plan', 'write']])
  expect(results).toMatchObject([{ errorCode: 'TOOL_APPROVAL_DENIED' }])
  expect(mount).not.toHaveBeenCalled()
})

it('does not offer todo_write on a non-live turn or a preset session', async () => {
  const { ws } = await openWorkspace()
  const requests = []
  const model = {
    binding,
    async generate(request) {
      requests.push(request)
      return { type: 'end' }
    },
  }
  const plain = ws.location('plain')
  await withResource(await plain.writer(false), async (writer) =>
    withResource(await plain.execute(writer, model, {}), async (run) => {
      await run.submit('read-turn', 'Read only.', model, false)
      expect((await run.session.settled('read-turn')).status).toBe('completed')
    }),
  )
  expect(requests).toHaveLength(1)
  expect(requests[0].tools.map((tool) => tool.name)).not.toContain('todo_write')
  expect(requests[0].tools.map((tool) => tool.name)).not.toContain('update_todos')

  requests.length = 0
  const preset = ws.location('preset', {
    preset: { name: 'Reader', instructions: 'Read only.', tools: ['read_todos'] },
  })
  await withResource(await preset.writer(false), async (writer) =>
    withResource(await preset.execute(writer, model, {}), async (run) => {
      await run.submit('preset-turn', 'Read only.', model, false)
      expect((await run.session.settled('preset-turn')).status).toBe('completed')
    }),
  )
  expect(requests).toHaveLength(1)
  const presetNames = requests[0].tools.map((tool) => tool.name)
  expect(presetNames).toContain('read_todos')
  expect(presetNames).not.toContain('todo_write')
  expect(presetNames).not.toContain('update_todos')
})

it('does not offer todo_write in a proposal session', async () => {
  const { ws } = await openProposalWorkspace()
  const requests = []
  const model = {
    binding,
    async generate(request) {
      requests.push(request)
      return { type: 'end' }
    },
  }
  const loc = ws.location('proposal', { propose: true })
  await withResource(await loc.writer(false), async (writer) =>
    withResource(await loc.execute(writer, model, {}), async (run) => {
      await run.submit('proposal-turn', 'Describe this proposal.', model, true)
      expect((await run.session.settled('proposal-turn')).status).toBe('completed')
    }),
  )
  expect(requests).toHaveLength(1)
  const names = requests[0].tools.map((tool) => tool.name)
  expect(names).not.toContain('todo_write')
  // The legacy deferred pair remains the compatibility path outside ordinary foreground sessions.
  expect(names).toContain('tool_search')
  expect(names).toContain('get_tool_details')
  expect(names).not.toContain('find_tools')
})
