import { it, expect, onTestFinished } from 'vitest'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { isWorkspaceSession } from '@ih-neo/local-session'
import { conversationFiles } from '../src/conversation-files.mjs'
import { createDesktopHost } from '../src/host.mjs'

it('only takes ordinary workspace capabilities from an explicit journal grant', () => {
  const header = {schema:4, workspaceEdits:true}
  expect(isWorkspaceSession(header)).toBe(true)
  for (const patch of [{schema:3}, {proposal:{}}, {preset:{}}, {workspaceEdits:false}])
    expect(isWorkspaceSession({...header,...patch})).toBe(false)
  expect(isWorkspaceSession(undefined)).toBe(false)
})

it('distinguishes file source from permission and never exchanges one grant for the other', () => {
  expect(conversationFiles(null).writeTarget).toBe('read')
  expect(conversationFiles({writable:true}).writeTarget).toBe('read')
  expect(conversationFiles({workspaceEdits:true}).writeTarget).toBe('workspace')
  expect(conversationFiles({fileSourceKind:'proposal',workspaceEdits:true}).writeTarget).toBe('read')
  expect(conversationFiles({fileSourceKind:'proposal',writable:true}).writeTarget).toBe('proposal')
  expect(conversationFiles({priorReadOnly:true,proposal:'bound',writable:true}).writeTarget).toBe('read')
})

it.each([false,true])('starts a new chat in a regular directory without Git regardless of launch flags (snapshot %s)', async (propose) => {
  const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-chat-location-'))
  onTestFinished(() => root.remove())
  const workspace = path.join(root.path, 'ordinary folder')
  await mkdir(workspace)
  const host = await createDesktopHost({ workspace, home: path.join(root.path, 'state'), propose }, () => {})
  onTestFinished(() => host.close())
  const {sessionId} = await host.request('create')
  const view = await host.request('open',{sessionId})
  expect(view).toMatchObject({workspaceEdits:true, writable:false, fileSourceKind:'workspace', proposal:null})
  expect(conversationFiles(view).writeTarget).toBe('workspace')
  for (const kind of ['teammates/mode/read', 'ptc/mode/read'])
    expect(await host.request(kind, { sessionId })).toMatchObject({eligible:true, enabled:false})
})
