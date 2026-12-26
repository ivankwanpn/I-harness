import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { toolContextJournalHeader, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import path from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
import { projectNavigation } from '../src/project-navigation.mjs'
import { conversationPage, readConversationPage } from '../src/conversation-reference.mjs'

async function workspaces(emit = () => {}, mobileAnswer) {
  const scratch = await mkdtempDisposable(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'sidebar-rows-'),
  )
  onTestFinished(() => scratch.remove())
  const home = path.join(scratch.path, 'home')
  const desktopHome = path.join(scratch.path, 'desktop')
  const sessionId = 'same'
  const workspaces = []
  for (const who of ['shop', 'mobile']) {
    const workspace = path.join(scratch.path, who, 'app')
    workspaces.push(workspace)
    await mkdir(workspace, { recursive: true })
    await withResource(await localWorkspace(workspace, { home }), async (ws) => {
      await projectNavigation(ws.storage, desktopHome, ws).list()
      const loc = ws.location(sessionId, { workspaceEdits: true })
      const model = {
        async generate(_req, emit) {
          emit(who === 'mobile' && mobileAnswer ? mobileAnswer : 'Answer for ' + who)
          return { type: 'end' }
        },
      }
      await withResource(await loc.writer(false), async (writer) =>
        withResource(await loc.execute(writer, model), async (run) => {
          await run.session.submit('start', 'Review ' + who, {
            references: [
              { kind: 'file', id: 'doc1', name: 'spec.txt', content: 'nested text must not be reattached' },
            ],
          })
          expect((await run.session.settled('start')).status).toBe('completed')
        }),
      )
    })
  }
  const host = await createDesktopHost({ workspace: workspaces[0], home, desktopHome }, emit)
  onTestFinished(() => host.close())
  const request = (kind, params) => host.request(kind, params)
  const {
    folders: [local, remote],
    revision,
  } = await request('navigation/list')
  const list = async (folderId) => (await request('navigation/sessions', { folderId })).sessions[0]
  const { birth } = await list(remote.id)
  const target = { sessionId, folderId: remote.id, birth }
  return { request, local, remote, list, revision, target }
}

it('pins and renames a sibling without switching, lending its path or renaming a namesake', async () => {
  const { request, local, remote, list, revision, target } = await workspaces()
  const { birth, sessionId } = target
  const input = {
    action: 'pin-session',
    pinned: true,
    project: null,
    folderIds: [remote.id],
    sessions: [{ id: sessionId, birth, folderId: remote.id }],
    revision,
  }
  const open = await request('open', { sessionId })
  expect(open.birth).not.toBe(birth)
  const quote = (p) => request('navigation/reference', { destination: sessionId, ...p })
  await expect(quote(target)).resolves.toMatchObject({
    messages: [
      { role: 'user', text: 'Review mobile' },
      { role: 'assistant', text: 'Answer for mobile' },
    ],
  })
  await expect(quote({ ...target, destination: 'another' })).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  await expect(quote({ ...target, folderId: local.id, birth: open.birth })).rejects.toMatchObject({
    code: 'SAME_CONVERSATION',
  })
  await expect(quote({ ...target, birth: open.birth })).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
  const expected = await request('navigation/title', target)
  expect(expected.title).toContain('mobile')
  expect(expected).not.toHaveProperty('excerpt')
  await expect(request('navigation/rename', { ...target, expected, title: '手機版' })).resolves.toMatchObject(
    { title: '手機版' },
  )
  await expect(request('navigation/rename', { ...target, expected, title: '舊視窗' })).rejects.toThrow()
  await expect(request('navigation/title', { ...target, birth: open.birth })).rejects.toThrow()
  await expect(request('navigation/title', { ...target, folderId: 'unregistered' })).rejects.toThrow()
  expect((await list(local.id)).title).toContain('shop')
  expect((await list(remote.id)).title).toBe('手機版')
  expect((await request('title/read', { sessionId, birth: open.birth })).current.title).toContain('shop')
  await expect(
    request('settings/projects-edit', { ...input, sessions: [{ ...input.sessions[0], birth: open.birth }] }),
  ).rejects.toThrow()
  await expect(request('settings/projects-edit', { ...input, pinned: 'yes' })).rejects.toThrow()
  const pinned = await request('settings/projects-edit', input)
  expect(pinned.folders[0].pinnedSessions).toBeUndefined()
  expect(pinned.folders[1].pinnedSessions).toEqual([{ id: sessionId, birth }])
  await expect(request('settings/projects-edit', input)).rejects.toMatchObject({ code: 'NAVIGATION_CHANGED' })
  const unpinned = await request('settings/projects-edit', {
    ...input,
    pinned: false,
    revision: pinned.revision,
  })
  expect(unpinned.folders[1].pinnedSessions).toEqual([])
})

it('references only visible text, in source order, inside the page limit', () => {
  const records = [
    { type: 'input/admitted', text: 'old' },
    { type: 'turn/end', answer: '新'.repeat(4000) },
    { type: 'input/admitted', text: 'last' },
    { type: 'aside/admitted', text: 'private' },
    { type: 'tool/request', text: 'planning' },
    { type: 'tool/result', content: 'secret output' },
    { type: 'turn/end', answer: 'reply' },
    { type: 'input/admitted', inputId: 'notice', text: 'delivery' },
    { type: 'turn/end', inputId: 'notice', answer: 'automated' },
  ]
  const history = {
    inputs: [{ inputId: 'notice', origin: { kind: 'host' } }],
    headRevision: records.length,
    entryAt(revision) {
      return { record: { fact: records[revision - 1] } }
    },
  }
  const result = conversationPage(history, {}, 256)
  expect(result.nextCursor).toMatch(/^2\./)
  expect(result.messages.map((m) => m.text)).toEqual(['新'.repeat(247), 'last', 'reply'])
  const before = conversationPage(history, { cursor: result.nextCursor })
  expect(before.messages.map((m) => m.text)).toEqual(['old', '新'.repeat(3753)])
  expect(() => conversationPage(history, { cursor: '24' })).toThrow()
})

it.each([false, true])('references only applied user steering across page boundaries (legacy %s)', legacy => {
  const sessionId = 'source'
  const origin = kind => legacy ? {} : { origin: kind === 'human' ? { kind } : { kind, purpose: 'teammate' } }
  const turn = { inputId: 'main', start: 2 }
  const steer = (steerId, kind) => ({ type: 'steer/admitted', ...turn, steerId, text: steerId, ...origin(kind) })
  const report = legacy ? 'team-report:result' : 'notice'
  const facts = [
    { type: 'input/admitted', inputId: 'main', text: 'first', ...origin('human') },
    { type: 'turn/start', inputId: 'main' },
    steer('visible', 'human'),
    steer(report, 'host'),
    steer('cancelled', 'human'),
    { type: 'steer/cancelled', ...turn, steerId: 'cancelled' },
    { type: 'steer/applied', ...turn, after: turn.start, steerIds: ['visible', report] },
    steer('pending', 'human'),
    { type: 'input/admitted', inputId: 'next', text: 'queued', ...origin('human') },
    { type: 'input/admitted', inputId: 'discard', text: 'not sent', ...origin('human') },
    { type: 'input/cancelled', inputId: 'discard' },
  ]
  const log = {
    sessionId, open: true,
    header: () => (legacy ? toolContextJournalHeader : turnOriginJournalHeader)(sessionId),
    records: () => [
      { seq: 1, digest: 'a'.repeat(64), entries: [], ops: [{ kind: 'header' }] },
      ...facts.map((neoTextFact, i) => ({
        seq: i + 2, digest: String(i + 1).padStart(64, '0'), entries: [],
        ops: [{ kind: 'meta', patch: { neoTextFact } }],
      })),
    ],
  }
  const page = readConversationPage(log, { limit: 1 })
  expect(page.messages).toEqual([{ role: 'user', text: 'visible', revision: 3 }])
  expect(readConversationPage(log, { cursor: page.nextCursor }).messages.map(m => m.text)).toEqual(['first'])
  facts.push({ type: 'turn/stopped', ...turn })
  expect(readConversationPage(log).messages.map(m => m.text)).toEqual(['first', 'visible'])
})

it('delivers complete Chinese reference pages with their own cursors to the model', async () => {
  const chat = '早前：' + '甲'.repeat(12000)
  const attachment = '乙'.repeat(12000) + '末尾。'
  const pages = []
  const model = await startLocalModels({
    handleTool({ result }) {
      if (!result) return { tool: 'read_session', id: 'recent', args: { sessionId: 'chat', limit: 1 } }
      const page = JSON.parse(result.content)
      pages.push(page)
      if (result.id === 'recent')
        return { tool: 'read_session', id: 'older', args: { sessionId: 'chat', limit: 1, cursor: page.nextCursor } }
      if (result.id === 'older')
        return { tool: 'read_attachment', id: 'head', args: { attachmentId: 'file', limit: 12000 } }
      if (result.id === 'head')
        return { tool: 'read_attachment', id: 'tail', args: { attachmentId: 'file', offset: page.nextOffset } }
      return { text: 'Done' }
    },
  })
  onTestFinished(() => model.close())
  onTestFinished(() => vi.unstubAllEnvs())
  vi.stubEnv('IH_NEO_BASE_URL', model.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  vi.stubEnv('NO_PROXY', '*')
  const finished = Promise.withResolvers()
  const { request, target } = await workspaces(({ record }) => {
    if (['turn/end', 'turn/failed'].includes(record?.fact.type)) finished.resolve(record.fact)
  }, chat)
  const { sessionId } = target
  await request('open', { sessionId })
  await request('submit', {
    sessionId, inputId: 'pages', text: 'Read both references.', mode: 'workspace', approval: 'ask-changes',
    references: [
      { kind: 'conversation', name: 'Mobile', id: 'chat', target },
      { kind: 'file', name: 'selected.md', id: 'file', content: attachment },
    ],
  })
  expect((await finished.promise).type).toBe('turn/end')
  expect(pages).toHaveLength(4)
  expect(pages[0].nextCursor).toEqual(expect.any(String))
  expect(pages[1].messages[0].text + pages[0].messages[0].text).toBe(chat)
  expect(pages[2].nextOffset).toBe(12000)
  expect(pages[3].offset).toBe(12000)
  expect(pages[2].text + pages[3].text).toBe(attachment)
}, 75000)

it('sends handles, serves only explicitly requested pages and retires both readers on the next turn', async () => {
  const steps = []
  const model = await startLocalModels({
    handleTool({ offered, result, body }) {
      steps.push({ offered, result, prompt: JSON.stringify(body) })
      if (steps.length === 1) return { tool: 'read_session', id: 'wrong', args: { sessionId: 'same' } }
      if (steps.length === 2)
        return { tool: 'read_session', id: 'chat', args: { sessionId: 'selected-chat', limit: 1 } }
      if (steps.length === 3)
        return { tool: 'read_attachment', id: 'file', args: { attachmentId: 'attached', limit: 50 } }
      return { text: 'Done' }
    },
  })
  onTestFinished(() => model.close())
  vi.stubEnv('IH_NEO_BASE_URL', model.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  vi.stubEnv('NO_PROXY', '*')
  onTestFinished(() => vi.unstubAllEnvs())
  const pending = new Map()
  const { request, target } = await workspaces((event) => {
    const f = event.record?.fact
    if (f?.type === 'turn/end' || f?.type === 'turn/failed') pending.get(f.inputId)?.resolve(f)
    if (event.type === 'approval/pending' && event.item)
      for (const p of pending.values()) p.reject(Error('Unexpected approval for ' + event.item.tool))
  })
  const sessionId = target.sessionId
  await request('open', { sessionId })
  const ref = { kind: 'conversation', name: 'Mobile', id: 'selected-chat', target }
  const file = { kind: 'file', name: 'selected.md', id: 'attached', content: 'only when asked: PRICE-8934' }
  const submit = async (inputId, references) => {
    const work = Promise.withResolvers()
    pending.set(inputId, work)
    const args = {
      sessionId,
      inputId,
      text: 'Review these references',
      mode: 'workspace',
      approval: 'ask-changes',
      ...(references && { references }),
    }
    const receipt = await request('submit', args)
    expect(receipt.references).toEqual(references)
    expect((await work.promise).type).toBe('turn/end')
    return args
  }
  const first = await submit('read-one', [ref, file, { kind: 'file', name: 'src/checkout.ts' }])
  expect(steps).toHaveLength(4)
  expect(steps[0].offered).toEqual(expect.arrayContaining(['read_session', 'read_attachment', 'read_file']))
  expect(steps[0].prompt).toContain('selected-chat')
  expect(steps[0].prompt).toContain('src/checkout.ts')
  expect(steps[0].prompt).not.toContain('PRICE-8934')
  expect(steps[0].prompt).not.toContain('Answer for mobile')
  expect(steps[0].prompt).not.toContain(target.folderId)
  expect(steps[0].prompt).not.toContain(target.birth)
  expect(steps[1].result.content).toContain('unavailable')
  expect(steps[1].prompt).not.toContain('Answer for mobile')
  expect(steps[2].result.content).toContain('Answer for mobile')
  expect(steps[2].result.content).not.toContain('Review mobile')
  expect(steps[2].prompt).not.toContain('PRICE-8934')
  expect(steps[3].result.content).toContain('PRICE-8934')
  expect(steps[3].prompt).not.toContain('nested text must not be reattached')
  await request('submit', first)
  await expect(request('submit', { ...first, references: [ref] })).rejects.toMatchObject({
    code: 'INPUT_ID_CONFLICT',
  })
  await submit('no-reference')
  expect(steps).toHaveLength(5)
  expect(steps[4].offered).not.toContain('read_session')
  expect(steps[4].offered).not.toContain('read_attachment')
}, 75000)

it('exposes selected external references only inside this input program and shows only inspected fields', async () => {
  const wire = []
  const model = await startLocalModels({
    handleTool({ offered, result, body }) {
      wire.push({ offered, result, body })
      if (wire.length === 1) return {
        tool: 'run_code', id: 'program-reader',
        args: { code: [
          "const {messages}=await tools.read_session({ sessionId:'ref-chat', limit: 1 })",
          "const file=await tools.read_attachment({ attachmentId:'ref-file' })",
          "inspect(messages[0].text.length, file.text.length)",
        ].join('\n') },
      }
      return { text: 'Done' }
    },
  })
  onTestFinished(() => model.close())
  vi.stubEnv('IH_NEO_BASE_URL', model.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', 'fixture')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  vi.stubEnv('NO_PROXY', '*')
  onTestFinished(() => vi.unstubAllEnvs())
  let pending
  const { request, target } = await workspaces((event) => {
    const fact = event.record?.fact
    if (fact?.type === 'turn/end' || fact?.type === 'turn/failed') pending?.resolve(fact)
    if (event.type === 'approval/pending' && event.item) pending?.reject(Error('Unexpected approval'))
  })
  const sessionId = target.sessionId
  await request('open', { sessionId })
  await request('ptc/mode', { sessionId, enabled: true })
  const content = 'Only the length of this text should reach the model.'
  for (const inputId of ['with-refs', 'without-refs']) {
    pending = Promise.withResolvers()
    await request('submit', {
      sessionId, inputId, text: 'Check only the lengths.', mode: 'workspace', approval: 'ask-changes',
      ...(inputId === 'with-refs' && { references: [
        { kind: 'conversation', name: 'Mobile', id: 'ref-chat', target },
        { kind: 'file', name: 'selected.md', id: 'ref-file', content },
      ] }),
    })
    expect((await pending.promise).type).toBe('turn/end')
  }
  expect(wire).toHaveLength(3)
  for (const step of wire) {
    expect(step.offered).toEqual(['run_code'])
    const body = JSON.stringify(step.body)
    for (const privateText of [content, 'Answer for mobile', target.folderId, target.birth])
      expect(body).not.toContain(privateText)
  }
  expect(wire[1].result.content).toContain('\"status\":\"completed\"')
  expect(JSON.parse(wire[1].result.content).value).toEqual(['Answer for mobile'.length, content.length])
  for (const name of ['read_session', 'read_attachment']) {
    expect(wire[0].body.tools[0].function.description).toContain('"' + name + '"(')
    expect(wire[2].body.tools[0].function.description).not.toContain('"' + name + '"(')
  }
}, 45000)
