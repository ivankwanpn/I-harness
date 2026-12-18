import { expect, it, vi } from 'vitest'
import { sessionToolCatalog } from '../src/deferred-tools.mjs'
import { officialDocsTool } from '../src/official-docs.mjs'
import { renameTools } from '../src/rename-tools.mjs'
import { fetchProvider, searchProvider } from '../src/search-provider.mjs'
import { projectSkillTool } from '../src/session-skills.mjs'
import { todoTools } from '../src/session-todos.mjs'
import { readNotesTool } from '../src/workspace-notes.mjs'

const ctx = { signal: new AbortController().signal, inputId: 'turn', start: 1, request: 1, callId: 'call' }
const web = { searchProvider: 'deepseek', fetchProvider: 'deepseek', count: 10, maxUses: 5 }

async function result(tool, args) {
  const reply = await tool.execute(args, ctx)
  expect(reply.errorCode).toBeUndefined()
  return JSON.parse(reply.content)
}

it('keeps optional definitions out of the initial tools and finds them by task', async () => {
  const tools = [
    readNotesTool(),
    projectSkillTool(),
    ...todoTools(),
    ...renameTools({}, { jobs: {}, writable: true }),
    officialDocsTool(),
    searchProvider(web).tool,
    fetchProvider(web).tool,
  ]
  const catalog = sessionToolCatalog(tools)
  expect(catalog.initial).toEqual([])
  const live = catalog.open(true, 'ask-all')
  const limited = catalog.open(false, 'scoped')
  expect(live.tool.definition.name).toBe('tool_search')
  expect(live.tool.definition).toEqual(limited.tool.definition)
  expect(live.additionalTools.map((tool) => tool.definition.name)).toEqual(['get_tool_details'])
  for (const [query, name] of [
    ['workspace notes', 'read_project_notes'],
    ['skill instructions', 'project_skills'],
    ['task list', 'read_todos'],
    ['tasks', 'update_todos'],
    ['nodejs documentation', 'read_official_docs'],
    ['web snippets', 'web_search'],
    ['fetch page', 'web_fetch'],
    ['TypeScript rename', 'preview_symbol_rename'],
    ['rename edits', 'read_symbol_rename'],
    ['rename published', 'check_symbol_rename'],
    ['rename commit', 'apply_symbol_rename'],
  ]) {
    const { items } = await result(live.tool, { query })
    expect(items.map((item) => item.name), query).toContain(name)
  }
  expect(new Set(live.takeSelected())).toEqual(new Set(tools))
  expect((await result(limited.tool, { query: 'tasks' })).items.map((item) => item.name)).toEqual(['read_todos'])
  const names = tools.map((tool) => tool.definition.name)
  await result(limited.tool, { names })
  expect(limited.takeSelected().map((tool) => tool.definition.name).sort()).toEqual([
    'check_symbol_rename',
    'preview_symbol_rename',
    'project_skills',
    'read_project_notes',
    'read_symbol_rename',
    'read_todos',
  ])
})

it('separates note listing and search from reading a full note by id', async () => {
  const note = { id: 'style', title: 'Formatting' }
  const notes = readNotesTool({
    list: () => [note],
    search: (query) => (query === 'indent' ? [note] : []),
    read: (id) => (id === note.id ? { ...note, body: 'Indent with spaces.' } : undefined),
  })
  expect(await result(notes, {})).toEqual([note])
  expect(await result(notes, { query: 'indent' })).toEqual([note])
  expect(await result(notes, { query: 'absent' })).toEqual([])
  expect(await result(notes, { id: note.id })).toHaveProperty('body')
  expect((await notes.execute({ id: note.id, query: 'indent' }, ctx)).errorCode).toBe('INVALID_NOTE_QUERY')
})

it('opens a listed skill by id alone with model invocation', async () => {
  const open = vi.fn(() => ({ body: 'Instructions' }))
  const tool = projectSkillTool({ list: (directory) => ({ skills: [{ id: directory + '-skill' }] }), open })
  const { skills } = await result(tool, { directory: 'src' })
  const [skill] = skills
  await result(tool, { id: skill.id })
  expect(open).toHaveBeenCalledWith(skill.id, 'model', ctx.signal)
  expect((await tool.execute({ directory: 'src', id: skill.id }, ctx)).errorCode).toBe('INVALID_SKILL_QUERY')
  expect(tool.definition.description).toContain('manualOnly')
})

it('forwards ordered task changes at the observed revision and surfaces conflicts', async () => {
  const update = vi.fn(() => ({ status: 'conflict', snapshot: { revision: 4 } }))
  const [read, write] = todoTools(() => ({ read: () => ({ revision: 3, items: [] }), update }), 'session')
  const { revision } = await result(read, {})
  const changes = [
    { type: 'add', id: 'a', content: 'Test' },
    { type: 'edit', id: 'a', status: 'completed' },
  ]
  expect((await write.execute({ revision, changes }, ctx)).errorCode).toBe('TODO_REVISION_CONFLICT')
  expect(update).toHaveBeenCalledWith('session', expect.objectContaining({ expectedRevision: revision, changes }))
  expect(write.definition.inputSchema.required).toEqual(['revision', 'changes'])
  expect(write.definition.description).toContain(read.definition.name)
})

it('keeps confirmed search and public pages distinct from reading a known documentation URL', async () => {
  const send = vi.fn()
  const search = searchProvider(web, send).tool
  const page = fetchProvider(web, send).tool
  const docs = officialDocsTool(send)
  expect(searchProvider({ searchProvider: 'off' })).toBeUndefined()
  expect(fetchProvider({ fetchProvider: 'off' })).toBeUndefined()
  expect(sessionToolCatalog([docs, search, page]).open(true, 'scoped')).toBeUndefined()
  for (const tool of [docs, search, page]) {
    expect(tool).toMatchObject({ confirmEachCall: true, effect: 'read', requiresLiveAdmission: true })
    expect(tool.definition.description).toMatch(/untrusted/i)
  }
  const url = 'https://nodejs.org/api/fs.html'
  expect((await docs.execute({ url, offset: 1 }, ctx)).errorCode).toBe('DOCS_INVALID_REQUEST')
  expect(docs.definition.inputSchema.properties.sha256.description).toContain('source.sha256')
  expect(search.definition.inputSchema.required).toEqual(['query'])
  expect(page.definition.inputSchema.required).toEqual(['url'])
  expect((await search.execute({ query: 'guide', page: 1 }, ctx)).errorCode).toBe('WEB_INVALID_REQUEST')
  expect((await page.execute({ url, apiKey: 'fake' }, ctx)).errorCode).toBe('WEB_INVALID_REQUEST')
  expect(send).not.toHaveBeenCalled()
})

it('checks a completed rename without publishing and applies only with write access', async () => {
  const proof = { id: 'job', revision: 'base', digest: 'preview' }
  const api = {
    page: () => ({ status: 'completed', ...proof }),
    observe: vi.fn(() => ({ status: 'not-published' })),
    applyTool: vi.fn(() => ({ status: 'published' })),
  }
  const options = { sessionId: 'session', jobs: {} }
  const [preview, read, check, apply] = renameTools(api, { ...options, writable: true })
  expect(renameTools(api, options).map((t) => t.definition.name)).not.toContain(apply.definition.name)
  expect(preview.definition.description).toContain('UTF-16')
  expect(preview.definition.description).toContain('UTF-8')
  expect(preview.definition.inputSchema.required).toEqual(['revision', 'path', 'newName'])
  const { id, revision, digest } = await result(read, { id: proof.id })
  expect(await result(check, { id, revision, digest })).toMatchObject({ status: 'not-published' })
  expect(api.observe).toHaveBeenCalledWith('session', proof, options.jobs, ctx.signal)
  expect(api.applyTool).not.toHaveBeenCalled()
  expect(apply).toMatchObject({ effect: 'write', requiresLiveAdmission: true })
  await result(apply, { id, revision, digest })
  expect(api.applyTool).toHaveBeenCalledWith('session', proof, options.jobs, ctx.signal)
})
