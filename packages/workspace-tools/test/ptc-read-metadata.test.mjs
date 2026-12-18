import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import {
  findFilesDefinition,
  findFilesTool,
  searchTextDefinition,
  searchTextTool,
  workspaceEditTools,
  workspaceReadFileDefinition,
  workspaceReadTool,
} from '@ih-neo/workspace-tools'

it('attests only the audited workspace read tools as explicitly concurrencySafe read-only', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-workspace-ptc-metadata-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const bound = await stat(root, { bigint: true })
  const tools = [
    await workspaceReadTool(root, bound),
    findFilesTool(async () => {
      throw new Error('metadata only')
    }),
    searchTextTool(async () => {
      throw new Error('metadata only')
    }),
  ]
  expect(tools.map((tool) => tool.definition.name)).toEqual(['read_file', 'find_files', 'search_text'])
  for (const tool of tools) {
    expect(tool).toMatchObject({
      effect: 'read',
      concurrencySafe: true,
      requiresLiveAdmission: false,
    })
    expect(tool.confirmEachCall).toBeUndefined()
    expect(tool.requiredApprovalPolicy).toBeUndefined()
    expect(tool.deferred).toBeUndefined()
    expect(tool.definition.inputSchema.type).toBe('object')
    expect(tool.definition.inputSchema.additionalProperties).toBe(false)
  }
  expect(tools[0].definition).toBe(workspaceReadFileDefinition)
  expect(tools[1].definition).toBe(findFilesDefinition)
  expect(tools[2].definition).toBe(searchTextDefinition)
  // Write tools stay unmarked and per-call confirmed; they are never eligible for PTC.
  const edits = workspaceEditTools(root, bound)
  expect(edits.map((tool) => tool.definition.name)).toEqual(['create_workspace_file', 'edit_workspace_file'])
  for (const tool of edits) {
    expect(tool.effect).toBe('write')
    expect(tool.concurrencySafe).toBeUndefined()
    expect(tool.confirmEachCall).toBe(true)
    expect(tool.requiresLiveAdmission).toBe(true)
  }
})
