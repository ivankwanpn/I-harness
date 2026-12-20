import { it, expect, vi, onTestFinished } from 'vitest'
import { windowApprovals } from '../src/window-approvals.mjs'
import { createApprovalReviewer } from '../src/approval-reviewer.mjs'

function setup() {
  const controller = new AbortController()
  const runner = {
    shell: 'powershell',
    run: vi.fn((args, signal, validate) => ({ content: String(validate()) })),
  }
  const owner = windowApprovals({ scope: 'workspace-fixture', runner, lifetime: controller.signal })
  const id = 'local',
    birth = 'a'.repeat(64)
  owner.select(id, { policy: 'full-access', birth })
  const grant = owner.current(id, birth)
  const ctx = {
    sessionId: id,
    inputId: 'input',
    start: 2,
    request: 3,
    callId: 'command',
    signal: controller.signal,
  }
  const args = { command: 'Write-Output "042"' }
  const source = { birth, proposalRef: null, policy: 'full-access' }
  const call = { name: 'run_local_command', id: ctx.callId, argumentsJson: JSON.stringify(args) }
  const audit = vi.fn(async () => {})
  const decide = (overrides) =>
    owner.decide({ call, ctx, original: ctx, effect: 'execute', source, grant, audit, ...overrides })
  const tool = owner.localTool(id, birth)
  return { controller, owner, runner, id, birth, grant, ctx, source, args, call, audit, tool, decide }
}

it('requires a one-use decision matching the actual argument object and current grant', async () => {
  const f = setup()
  expect(await f.decide()).toBe('allow')
  expect(f.tool.execute({ command: 'echo other' }, f.ctx).errorCode).toBe('LOCAL_COMMAND_NOT_AUTHORIZED')
  expect(f.tool.execute(f.args, f.ctx).errorCode).toBe('LOCAL_COMMAND_NOT_AUTHORIZED')
  expect(f.runner.run).not.toHaveBeenCalled()
  expect(JSON.stringify(f.audit.mock.calls)).not.toContain(f.args.command)
})

it('keeps full access bound to the admitted workspace action and exact project source', async () => {
  const f = setup()
  const source = { ...f.source, workspaceEdits: true, confirmEachCall: true }
  const request = {
    effect: 'write',
    call: {
      ...f.call,
      name: 'create_workspace_file',
      argumentsJson: JSON.stringify({ path: 'a.txt', content: 'a' }),
    },
  }
  expect(await f.decide(request)).toBe('deny')
  expect(await f.decide({ ...request, source })).toBe('allow')
  expect(await f.decide({ ...request, source: { ...source, proposalRef: 'legacy' } })).toBe('deny')
  const id = 'b'.repeat(64)
  const other = { ...source, projectSource: { id, workspaceEdits: true } }
  const secondary = {
    ...request.call,
    name: 'create_source_workspace_file',
    argumentsJson: JSON.stringify({ sourceId: id, path: 'a.txt', content: 'a' }),
  }
  expect(await f.decide({ ...request, call: secondary, source: other })).toBe('allow')
  expect(
    await f.decide({
      ...request,
      call: secondary,
      source: { ...source, projectSource: { id: 'wrong', workspaceEdits: true } },
    }),
  ).toBe('deny')
  f.owner.select(f.id, { policy: 'ask-changes', birth: f.birth })
  expect(await f.decide({ ...request, source })).toBe('deny')
})

it('full access recognizes only the actual program entry and grants no nested command or control', async () => {
  const f = setup()
  const invoke = (name, effect, original, source = f.source) => f.decide({
    original, source, effect, call: { id: 'command', name, argumentsJson: JSON.stringify({ code: 'inspect(1)', toolEntry: true }) },
  })
  expect(await invoke('run_code', 'read', {})).toBe('deny')
  expect(await invoke('run_code', 'read', { toolEntry: true })).toBe('allow')
  expect(await invoke('run_code', 'read', { toolEntry: true, nestedCall: true })).toBe('deny')
  expect(await invoke('run_code', 'write', { toolEntry: true })).toBe('deny')
  expect(await invoke('run_code', 'read', { toolEntry: true }, { ...f.source, proposalRef: 'x' })).toBe('deny')
  for (const name of ['run_command', 'cua_control'])
    expect(await invoke(name, 'execute', { nestedCall: true }, { ...f.source, confirmEachCall: true })).toBe('deny')
})

it('treats whole-list todo_write like update_todos for full-access write approval', async () => {
  const f = setup()
  for (const name of ['update_todos', 'todo_write']) {
    const call = {
      ...f.call,
      name,
      argumentsJson: JSON.stringify({
        ...(name === 'todo_write'
          ? { todos: [{ content: 'Check the ledger', status: 'in_progress' }] }
          : { revision: 0, changes: [{ type: 'add', id: 'ledger', content: 'Check the ledger' }] }),
      }),
    }
    expect(await f.decide({ call, effect: 'write', source: f.source })).toBe('allow')
    expect(
      await f.decide({ call, effect: 'write', source: { ...f.source, proposalRef: 'legacy' } }),
    ).toBe('allow')
    expect(
      await f.decide({ call, effect: 'write', source: { ...f.source, confirmEachCall: true } }),
    ).toBe('deny')
  }
})

it('checks the one-use local decision after the audit and core receipts finish', async () => {
  vi.useFakeTimers()
  onTestFinished(() => vi.useRealTimers())
  const f = setup()
  expect(await f.decide()).toBe('allow')
  vi.advanceTimersByTime(60000)
  expect(f.tool.execute(f.args, f.ctx).errorCode).toBe('LOCAL_COMMAND_RECEIPT_EXPIRED')
  expect(f.runner.run).not.toHaveBeenCalled()
})

it('rechecks the same window and exact authorization at the execution boundary', async () => {
  const f = setup()
  expect(await f.decide()).toBe('allow')
  f.owner.select(f.id, { policy: 'ask-all', birth: f.birth })
  f.owner.select(f.id, { policy: 'full-access', birth: f.birth })
  expect(f.tool.execute(f.args, f.ctx)).toEqual({ content: 'false' })
  expect(await f.decide()).toBe('deny')
  expect(f.owner.current(f.id, 'other')).toBeUndefined()
  f.controller.abort()
  expect(f.owner.current(f.id, f.birth)).toBeUndefined()
})

it.each([
  'start_mcp_call',
  'read_mcp_resource',
  'start_history_summary',
  'start_readonly_review',
  'write_project_input',
  'unclassified_extension',
])('does not treat %s as a native grant', async (name) => {
  const f = setup()
  expect(await f.decide({ call: { ...f.call, name }, source: { ...f.source, confirmEachCall: true } })).toBe(
    'deny',
  )
  expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'deny' }))
  expect(f.runner.run).not.toHaveBeenCalled()
})

it('resolves the current reviewer for later requests and forgets a removed reviewer', async () => {
  const f = setup()
  const selected = (name) => ({
    revision: 1,
    reviewer: name ? { fingerprint: 'e'.repeat(64), selection: { model: name } } : null,
  })
  const review = vi.fn(async () => ({ jobId: 'review-7', decision: 'allow', reason: 'safe' }))
  const settings = {
    read: vi
      .fn()
      .mockResolvedValueOnce(selected('first'))
      .mockResolvedValueOnce(selected('second'))
      .mockResolvedValueOnce(selected(null)),
  }
  const reviewer = createApprovalReviewer({ scope: 'fixture', review, settings })
  reviewer.admit(f.id, f.ctx.inputId, f.birth)
  const human = vi.fn(() => 'deny')
  const decide = (callId) =>
    reviewer.decide({
      source: { ...f.source, policy: 'delegate', liveGoalControl: true },
      call: { name: 'read_file', argumentsJson: '{"path":"README.md"}', id: callId },
      ctx: { ...f.ctx, callId },
      effect: 'read',
      human,
      audit: f.audit,
    })
  expect(await decide('a')).toBe('allow')
  expect(await decide('b')).toBe('allow')
  expect(await decide('c')).toBe('deny')
  expect(human).toHaveBeenCalledOnce()
  expect(review.mock.calls.map(([, request]) => request.selection.model)).toEqual(['first', 'second'])
})
