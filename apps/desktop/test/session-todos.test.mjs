import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY

async function fixture(handleTool) {
  const root = await mkdtempDisposable(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-desktop-todos-'),
  )
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await root.remove()
  })
  const workspace = path.join(root.path, 'workspace')
  const home = path.join(root.path, 'state')
  const settings = path.join(root.path, 'settings')
  await mkdir(workspace)
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  const peer = await startLocalModels({ handleTool })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const events = []
  const listeners = new Set()
  const emit = (event) => {
    events.push(event)
    for (const listener of [...listeners]) listener(event)
  }
  const host = await createDesktopHost(
    {
      workspace,
      home,
      runtime,
      openLocalRunner: async () => ({ shell: 'powershell', run: vi.fn() }),
    },
    emit,
  )
  onTestFinished(() => host.close())
  const observe = (match, timeout = 8000) => {
    const found = events.find(match)
    if (found) return Promise.resolve(found)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(listener)
        reject(Error('Timed out waiting for desktop event'))
      }, timeout)
      const listener = (event) => {
        if (!match(event)) return
        clearTimeout(timer)
        listeners.delete(listener)
        resolve(event)
      }
      listeners.add(listener)
    })
  }
  return { host, events, observe }
}

it.skipIf(!runtime)('commits todo_write under full-access without a denial or approval card', async () => {
  const calls = []
  const { host, events, observe } = await fixture(({ result, offered }) => {
    if (!result) {
      calls.push({ offered })
      expect(offered).toContain('todo_write')
      expect(offered).not.toContain('read_todos')
      expect(offered).not.toContain('update_todos')
      return {
        tool: 'todo_write',
        id: 'plan',
        args: {
          todos: [
            { content: 'Inspect the ledger', status: 'completed' },
            { content: 'Fix the total', status: 'in_progress' },
            { content: 'Run the checks', status: 'in_progress' },
          ],
        },
      }
    }
    expect(result.id).toBe('plan')
    expect(result.content).toBe('Updated todo list: 0 pending, 2 in progress, 1 completed.')
    return { text: 'Plan recorded.' }
  })
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const opened = await host.request('open', { sessionId })
  expect(opened).toMatchObject({ fullAccessEligible: true, fullAccessActive: false })
  await host.request('approval/native-full', {
    sessionId,
    birth: opened.birth,
    selectionVersion: opened.selectionVersion,
    policy: 'full-access',
  })
  await host.request('submit', {
    sessionId,
    inputId: 'plan-turn',
    text: 'Plan the ledger fix.',
    mode: 'workspace',
    approval: 'full-access',
  })
  const changed = await observe((event) => event.type === 'todos/changed')
  await observe(
    (event) => event.record?.fact.type === 'turn/end' && event.record.fact.inputId === 'plan-turn',
  )
  expect(calls).toHaveLength(1)
  expect(events.some((event) => event.type === 'approval/pending' && event.item)).toBe(false)
  expect(changed).toMatchObject({
    sessionId,
    birth: opened.birth,
    snapshot: {
      sessionId,
      revision: 1,
      items: [
        { id: expect.any(String), content: 'Inspect the ledger', status: 'completed' },
        { id: expect.any(String), content: 'Fix the total', status: 'in_progress' },
        { id: expect.any(String), content: 'Run the checks', status: 'in_progress' },
      ],
    },
  })
  expect(await host.request('todos', { sessionId })).toEqual(changed.snapshot)
  const oldBirth = opened.birth.replace(/^./, c => c === 'a' ? 'b' : 'a')
  await expect(host.request('todos', { sessionId, birth: oldBirth })).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  expect(await host.request('todos', { sessionId, birth: opened.birth })).toEqual(changed.snapshot)
}, 20000)

it.skipIf(!runtime)('asks for human approval of todo_write under ask-all, like update_todos', async () => {
  let first = true
  const replies = []
  const { host, events, observe } = await fixture(({ result }) => {
    if (first) {
      first = false
      return {
        tool: 'todo_write',
        id: 'plan',
        args: { todos: [{ content: 'Inspect the ledger', status: 'in_progress' }] },
      }
    }
    replies.push(result)
    return { text: 'Plan recorded.' }
  })
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  await host.request('open', { sessionId })
  await host.request('submit', {
    sessionId,
    inputId: 'ask-turn',
    text: 'Plan the ledger fix.',
    mode: 'workspace',
    approval: 'ask-all',
  })
  const pending = await observe((event) => event.type === 'approval/pending' && event.item)
  expect(pending.item).toMatchObject({ sessionId, callId: 'plan', tool: 'todo_write', effect: 'write' })
  await host.request('approval/decide', { sessionId, token: pending.item.token, decision: 'allow' })
  const changed = await observe((event) => event.type === 'todos/changed')
  await observe(
    (event) => event.record?.fact.type === 'turn/end' && event.record.fact.inputId === 'ask-turn',
  )
  expect(replies).toHaveLength(1)
  expect(replies[0].errorCode).toBeUndefined()
  expect(replies[0].content).toBe('Updated todo list: 0 pending, 1 in progress, 0 completed.')
  expect(changed.snapshot).toMatchObject({
    sessionId,
    revision: 1,
    items: [{ content: 'Inspect the ledger', status: 'in_progress' }],
  })
  expect(events.some((event) => event.type === 'approval/pending' && event.item?.effect === 'write')).toBe(
    true,
  )
}, 20000)
