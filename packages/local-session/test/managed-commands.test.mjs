import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { localWorkspace } from '@ih-neo/local-session'

let base, work, home
beforeAll(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'neo-managed-command-facade-'))
  work = path.join(base, 'workspace')
  home = path.join(base, 'state')
  const settings = path.join(base, 'settings')
  await mkdir(work)
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
})
afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(base, { recursive: true, force: true })
})

it('does not create an output store inside a broad project and keeps ordinary workspace tools', async () => {
  const ws = await localWorkspace(base, { home, managedCommands: true })
  try {
    expect(ws.managedCommandIssue).toBe('COMMAND_OUTPUT_LOCATION_INVALID')
    expect(ws.workspaceCommandTools()).toEqual([])
    expect(ws.workspaceChatTools().some(t => t.definition.name === 'edit_workspace_file')).toBe(true)
  } finally {
    await ws.close()
  }
})

it('keeps managed commands disabled and out of workspaceChatTools by default', async () => {
  const ws = await localWorkspace(work, { home })
  try {
    expect(Object.isFrozen(ws)).toBe(true)
    const snapshot = ws.workspaceCommandTools()
    expect(snapshot).toEqual([])
    expect(Object.isFrozen(snapshot)).toBe(true)
    const chat = ws.workspaceChatTools()
    expect(chat.map((tool) => tool.definition.name)).not.toContain('run_command')
    expect(chat.some((tool) => tool.effect === 'execute')).toBe(false)
  } finally {
    await ws.close()
  }
})

it.each([null, 'true', 1, {}, []])('rejects a non-boolean managedCommands opt-in (%j)', async (managedCommands) => {
  await expect(localWorkspace(work, { home, managedCommands })).rejects.toMatchObject({
    code: 'INVALID_MANAGED_COMMANDS',
  })
})

it('exposes one stable run_command tool only through the frozen workspaceCommandTools snapshot', async () => {
  const ws = await localWorkspace(work, { home, managedCommands: true })
  try {
    const first = ws.workspaceCommandTools()
    expect(first).toHaveLength(1)
    const [tool] = first
    expect(tool.definition.name).toBe('run_command')
    expect(tool.effect).toBe('execute')
    expect(tool.confirmEachCall).toBe(true)
    expect(tool.requiresLiveAdmission).toBe(true)
    expect(tool.definition.inputSchema).toMatchObject({
      type: 'object',
      properties: { command: { type: 'string' }, timeoutMs: {} },
    })
    expect(tool.definition.inputSchema.properties).toHaveProperty('timeoutMs')
    expect(tool.definition.inputSchema.required).toContain('command')

    expect(Object.isFrozen(first)).toBe(true)
    expect(() => first.push({})).toThrow(TypeError)
    const second = ws.workspaceCommandTools()
    expect(second).not.toBe(first)
    expect(second[0]).toBe(tool)
    expect(second).toHaveLength(1)

    const chat = ws.workspaceChatTools()
    expect(chat.some((entry) => entry.definition.name === 'run_command')).toBe(false)
    expect(chat.some((entry) => entry.effect === 'execute')).toBe(false)
  } finally {
    await ws.close()
  }
})
