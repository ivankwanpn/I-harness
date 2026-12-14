import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectSidebar } from '../src/ProjectSidebar.jsx'
import { ArchiveConversations } from '../src/ProjectSessions.jsx'
import { composerDrafts } from '../src/composer-drafts.mjs'
import { readImageDraft, watchImageDrafts } from '../src/image-drafts.mjs'
import { preferenceKey } from '../src/workspace-preferences.mjs'

vi.mock('../src/image-drafts.mjs', () => ({ readImageDraft: vi.fn(), watchImageDrafts: vi.fn() }))
vi.mock('../build/retained.mjs', () => ({
  SearchInput: ({ clearLabel, onClear, ...input }) => (
    <>
      <input type="search" {...input} />
      <button aria-label={clearLabel} onClick={onClear} />
    </>
  ),
}))

const a = { id: 'a', path: '/fixture/first', project: 'alpha' }
const b = { id: 'b', path: '/fixture/backend', project: 'beta' }
const catalog = {
  projects: [
    { id: 'alpha', name: 'Alpha' },
    { id: 'beta', name: 'Beta' },
  ],
  folders: [a, b],
}
const first = { id: 'main', title: 'First plan', birth: 'a'.repeat(64) }
const second = { id: 'main', title: 'Second plan', birth: 'b'.repeat(64) }
const lists = (id) => ({ sessions: [id === a.id ? first : second] })
const noMatches = '找不到符合的工作區或會話。'
const find = (selector) => document.querySelector(selector)
const all = (selector) => [...document.querySelectorAll(selector)]
const projects = () => all('[data-project-id]').map((el) => el.dataset.projectId)
const chats = () => all('[data-session-id]').map((el) => el.textContent)
const click = (el) => act(async () => el.click())
const clear = () => click(find('[aria-label="清除搜尋"]'))
const tick = (ms = 200) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
function type(value) {
  return act(async () => {
    const input = find('input[type="search"]')
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

let dom, root, nav, listeners, read, imageListeners
beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'https://sidebar.test/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { createRoot } = await import('react-dom/client')
  root = createRoot(find('main'))
  listeners = new Set()
  imageListeners = new Set()
  readImageDraft.mockReset().mockResolvedValue([])
  watchImageDrafts.mockImplementation((fn) => {
    imageListeners.add(fn)
    return () => imageListeners.delete(fn)
  })
  read = vi.fn(lists)
  nav = {
    state: catalog,
    tree: { expanded: new Set(), collapsed: new Set(), activity: new Map(), waiting: new Map() },
    open: vi.fn(),
    compose: vi.fn(),
    pickConversation: vi.fn(),
    bridge: {
      request: vi.fn(async (kind, { folderId }) => read(folderId)),
      onEvent(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
  }
})

afterEach(async () => {
  try {
    await act(async () => root.unmount())
    expect(listeners.size).toBe(0)
    expect(imageListeners.size).toBe(0)
    expect(nav.open).not.toHaveBeenCalled()
    expect(nav.compose).not.toHaveBeenCalled()
    expect(nav.bridge.request.mock.calls).toStrictEqual(
      read.mock.calls.map(([folderId]) => ['navigation/sessions', { folderId }]),
    )
  } finally {
    vi.useRealTimers()
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

const render = (props = {}) =>
  act(async () => {
    root.render(
      <ProjectSidebar info={{ mode: 'home' }} navigation={nav} sessions={[]} close={() => {}} {...props} />,
    )
  })

const inBeta = {
  info: { sessionScope: b.id },
  current: second.id,
  sessions: [second],
  label: () => second.title,
}
const mainDraft = preferenceKey(a.id, 'draft', 'main')
const alphaChat = () => find('[data-folder-id="a"][data-session-id]')
const newChat = {
  info: { sessionScope: a.id },
  current: 'new',
  sessions: [{ id: 'new', title: 'New', updatedAt: 1 }],
  label: () => 'New',
}
const imageFolder = { ...a, directoryId: 'physical-a' }
const imageKey = JSON.stringify(['neo-images', a.path, imageFolder.directoryId, 'main'])
const imageChanged = (key) =>
  act(async () => {
    for (const notify of imageListeners) notify(key)
  })

it('returns to an unsent main draft from another folder only on selection, without exposing its text', async () => {
  const drafts = composerDrafts(localStorage)
  const readDraft = vi.spyOn(drafts, 'read')
  nav.tree.drafts = drafts
  const draft = { text: '  only in the Alpha composer  ' }
  const storedName = 'Private saved name'
  localStorage.setItem(preferenceKey(a.id, 'titles'), JSON.stringify({ main: storedName }))
  read.mockReturnValue({ sessions: [] })
  const inAlpha = {
    info: { sessionScope: a.id },
    current: 'main',
    sessions: [{ id: 'main' }],
    label: () => '主對話',
  }
  await render(inAlpha)
  expect(drafts.write(mainDraft, draft)).toBe(true)
  await click(find('[aria-label="專案 Alpha"]'))
  await render(inBeta)
  expect(chats()).toEqual([second.title])
  await click(find('[aria-label="專案 Alpha"]'))
  expect(chats()).toEqual(['主對話 · 草稿', second.title])
  expect(alphaChat().dataset.sessionId).toBe('main')
  expect(find('[aria-current="page"]').dataset.folderId).toBe(b.id)
  expect(document.body.innerHTML).not.toContain(draft.text.trim())
  expect(document.body.innerHTML).not.toContain(storedName)
  expect(document.body.textContent).not.toContain('開始對話')
  await type(draft.text)
  await tick()
  expect(projects()).toEqual([])
  await clear()
  expect(nav.pickConversation).not.toHaveBeenCalled()
  await click(alphaChat())
  expect(nav.pickConversation.mock.calls).toStrictEqual([[a, 'main', { draft: true }]])
  expect(readDraft).not.toHaveBeenCalled()
  expect(JSON.parse(localStorage.getItem(mainDraft))).toEqual(draft)
  await render(inAlpha)
  expect(chats()).toEqual(['主對話'])
  expect(drafts.write(mainDraft, { text: '' })).toBe(true)
  await render(inBeta)
  expect(alphaChat()).toBeNull()
  expect(document.body.textContent).toContain('開始對話')
})

it('keeps initial drafts reachable after a new chat replaces the same folder selection', async () => {
  nav.tree.drafts = composerDrafts(localStorage)
  nav.tree.initialSessions = new Map([[a.id, 'first']])
  nav.tree.drafts.write(mainDraft, { text: 'old main' })
  nav.tree.drafts.write(preferenceKey(a.id, 'draft', 'first'), { text: 'old first' })
  localStorage.setItem(preferenceKey(a.id, 'selected'), JSON.stringify('new'))
  await render(newChat)
  expect(chats()).toEqual(['主對話 · 草稿', '新對話 · 草稿', 'New'])
  await click(alphaChat())
  expect(nav.pickConversation).toHaveBeenCalledWith(a, 'main', { draft: true })
  await render({ ...newChat, unavailableSessions: 1 })
  expect(chats()).toEqual(['New'])
})

it.each(['restored', 'direct'])('retains --session review after restart and %s New chat', async (visit) => {
  const key = preferenceKey(a.id, 'draft', 'review')
  const selection = preferenceKey(a.id, 'selected')
  const text = '  unfinished review\n'
  localStorage.setItem(key, JSON.stringify({ text }))
  localStorage.setItem(selection, JSON.stringify('review'))
  // Reopening without --session restores the former selection, not the former initialSession.
  nav.tree.drafts = composerDrafts(localStorage)
  nav.tree.initialSessions = new Map([[a.id, 'main']])
  if (visit === 'restored') {
    nav.recordedSessions = []
    await render({ ...newChat, current: 'review', sessions: [{ id: 'review' }], label: () => 'Review' })
    expect(chats()).toEqual(['Review'])
    localStorage.setItem(selection, JSON.stringify('new'))
  }
  nav.recordedSessions = newChat.sessions
  await render(newChat)
  if (visit === 'direct') localStorage.setItem(selection, JSON.stringify('new'))
  expect(chats()).toEqual(['新對話 · 草稿', 'New'])
  expect(JSON.parse(localStorage.getItem(preferenceKey(a.id, 'draft-ids')))).toEqual(['review'])
  expect(document.body.innerHTML).not.toContain(text.trim())
  await click(alphaChat())
  expect(nav.pickConversation).toHaveBeenCalledWith(a, 'review', { draft: true })
  expect(nav.tree.drafts.read(key)).toEqual({ text })

  await act(async () => root.render(null))
  nav.tree.drafts = composerDrafts(localStorage)
  nav.tree.initialSessions = new Map()
  nav.recordedSessions = inBeta.sessions
  read.mockReturnValue({ sessions: newChat.sessions })
  await render(inBeta)
  expect(chats()).toEqual(['新對話 · 草稿', 'New', second.title])
  await click(alphaChat())
  expect(nav.pickConversation.mock.calls).toEqual(Array(2).fill([a, 'review', { draft: true }]))
  expect(nav.tree.drafts.read(key)).toEqual({ text })
  expect(localStorage.getItem(preferenceKey(b.id, 'draft-ids'))).toBeNull()
})

it('finds image-only main after New chat and across projects by the original IndexedDB key', async () => {
  nav.state = { ...catalog, folders: [imageFolder, b] }
  nav.tree.drafts = composerDrafts(localStorage)
  nav.recordedSessions = []
  const items = [{ id: 'only-image', ref: { name: 'private-photo.png' } }]
  readImageDraft.mockImplementation(async (key) => (key === imageKey ? items : []))
  await render({ ...newChat, current: 'main', sessions: [{ id: 'main' }], label: () => '主對話' })
  expect(readImageDraft).not.toHaveBeenCalled()
  localStorage.setItem(preferenceKey(a.id, 'selected'), JSON.stringify('new'))
  nav.recordedSessions = newChat.sessions
  await render(newChat)
  expect(readImageDraft.mock.calls).toEqual([[imageKey]])
  expect(chats()).toEqual(['主對話 · 草稿', 'New'])
  expect(document.body.innerHTML).not.toContain(items[0].ref.name)
  await click(alphaChat())
  expect(nav.pickConversation).toHaveBeenCalledWith(imageFolder, 'main', { draft: true })
  await act(async () => root.render(null))
  nav.recordedSessions = inBeta.sessions
  read.mockReturnValue({ sessions: newChat.sessions })
  await render(inBeta)
  expect(chats()).toEqual(['主對話 · 草稿', 'New', second.title])
  await click(alphaChat())
  expect(nav.pickConversation.mock.calls).toEqual(Array(2).fill([imageFolder, 'main', { draft: true }]))
  expect(localStorage.getItem(mainDraft)).toBeNull()
  await imageChanged(JSON.stringify(['neo-images', a.path, 'different-directory', 'main']))
  expect(readImageDraft.mock.calls).toEqual([[imageKey], [imageKey]])
  readImageDraft.mockResolvedValueOnce([])
  await imageChanged(imageKey)
  expect(chats()).toEqual(['New', second.title])
  await imageChanged(imageKey)
  expect(chats()).toEqual(['主對話 · 草稿', 'New', second.title])
  readImageDraft.mockRejectedValueOnce(Error('unreadable'))
  await imageChanged(imageKey)
  expect(chats()).toEqual(['New', second.title])
})

it('ignores stale image reads, attempts, unavailable lists and archived IDs', async () => {
  nav.tree.drafts = composerDrafts(localStorage)
  nav.state = { ...catalog, folders: [imageFolder, b] }
  const late = Promise.withResolvers()
  readImageDraft.mockReturnValueOnce(late.promise)
  await render(newChat)
  await imageChanged(imageKey)
  await act(async () => late.resolve([{ id: 'removed' }]))
  expect(chats()).toEqual(['New'])
  readImageDraft.mockResolvedValue([{ id: 'attachment' }])
  await act(async () => {
    nav.tree.drafts.write(mainDraft, { text: '', inputId: 'pending' })
  })
  await imageChanged(imageKey)
  expect(chats()).toEqual(['New'])
  await render({ ...newChat, unavailableSessions: 1 })
  nav.tree.drafts.write(mainDraft, { text: '' })
  await imageChanged(imageKey)
  expect(chats()).toEqual(['New'])
  nav.state = { ...catalog, folders: [{ ...imageFolder, archived: [first] }, b] }
  await render(newChat)
  expect(chats()).toEqual(['New'])
  expect(readImageDraft).toHaveBeenCalledTimes(2)
})

it('does not reread other drafts or folders while typing in the current composer', async () => {
  const getItem = vi.fn((key) => localStorage.getItem(key))
  const storage = { getItem, setItem: (key, value) => localStorage.setItem(key, value) }
  const drafts = composerDrafts(storage)
  nav.tree.drafts = drafts
  nav.state = { ...catalog, folders: [imageFolder, b] }
  nav.tree.expanded.add('alpha')
  read.mockReturnValue({ sessions: [] })
  await render(inBeta)
  getItem.mockClear()
  const key = preferenceKey(b.id, 'draft', inBeta.current)
  for (const text of ['o', 'on', 'one']) {
    expect(drafts.write(key, { text })).toBe(true)
    await render(inBeta)
  }
  expect(getItem.mock.calls.every(([k]) => k === key)).toBe(true)
  expect(readImageDraft.mock.calls).toEqual([[imageKey]])
  expect(read.mock.calls).toEqual([[a.id]])
})

it('checks indexed IDs against the owning folder, the journal and live storage changes', async () => {
  const index = preferenceKey(a.id, 'draft-ids')
  const key = preferenceKey(a.id, 'draft', 'review')
  const ids = [null, '../outside', 'NUL', 'review', 'review', 'new']
  localStorage.setItem(index, JSON.stringify(ids))
  for (const id of ids) localStorage.setItem(preferenceKey(a.id, 'draft', id), '{"text":"private"}')
  localStorage.setItem(preferenceKey(b.id, 'draft-ids'), '["other"]')
  localStorage.setItem(preferenceKey(a.id, 'draft', 'other'), '{"text":"wrong scope"}')
  nav.tree.drafts = composerDrafts(localStorage)
  await render(newChat)
  expect(chats()).toEqual(['新對話 · 草稿', 'New'])
  expect(alphaChat().dataset.sessionId).toBe('review')
  localStorage.setItem(key, JSON.stringify({ text: '', asideId: 'attempt' }))
  await act(async () => window.dispatchEvent(new window.StorageEvent('storage', { key })))
  expect(chats()).toEqual(['New'])
  expect(JSON.parse(localStorage.getItem(index))).toEqual(['review'])
})

it('checks the selected local draft without changing the editor conflict baseline', async () => {
  const id = 'selected'
  const key = preferenceKey(a.id, 'draft', id)
  localStorage.setItem(preferenceKey(a.id, 'selected'), JSON.stringify(id))
  const drafts = composerDrafts(localStorage)
  nav.tree.drafts = drafts
  nav.tree.expanded.add('alpha')
  read.mockReturnValue({ sessions: [] })
  drafts.write(key, { text: 'first edit' })
  const other = composerDrafts(localStorage)
  other.write(key, { text: '' })
  await render(inBeta)
  expect(alphaChat()).toBeNull()
  await act(async () => {
    expect(drafts.write(key, { text: 'in memory only' })).toBe(false)
  })
  expect(alphaChat().textContent).toBe('新對話 · 草稿')
  expect(document.body.innerHTML).not.toContain('in memory only')
  await click(alphaChat())
  expect(nav.pickConversation.mock.calls).toStrictEqual([[a, id, { draft: true }]])
  expect(JSON.parse(localStorage.getItem(key))).toEqual({ text: '' })
  other.write(key, { text: 'newer edit' })
  await act(async () => {
    expect(drafts.write(key, { text: '' })).toBe(false)
  })
  expect(alphaChat()).toBeNull()
})

it('replaces the draft with its journal and never revives an archived row', async () => {
  nav.tree.drafts = composerDrafts(localStorage)
  nav.tree.drafts.write(mainDraft, { text: 'draft' })
  nav.tree.expanded.add('alpha')
  read.mockReturnValueOnce({ sessions: [] })
  await render(inBeta)
  expect(chats()).toEqual(['主對話 · 草稿', second.title])
  await act(async () => {
    for (const notify of listeners)
      notify({ type: 'navigation/activity', folderId: a.id, event: 'input/admitted' })
  })
  expect(chats()).toEqual([first.title, second.title])
  await click(alphaChat())
  expect(nav.pickConversation.mock.calls).toStrictEqual([[a, first.id]])
  nav.state = { ...catalog, folders: [{ ...a, archived: [first] }, b] }
  await render(inBeta)
  expect(chats()).toEqual([second.title])
})

it('skips blank, malformed and already attempted drafts and incomplete catalogs', async () => {
  nav.tree.drafts = composerDrafts(localStorage)
  nav.tree.expanded.add('alpha')
  read.mockReturnValue({ sessions: [] })
  for (const value of ['{', { text: ' \n ' }, { text: 7 }, { text: 'pending', inputId: 'sent' }]) {
    localStorage.setItem(mainDraft, typeof value === 'string' ? value : JSON.stringify(value))
    await render(inBeta)
    await act(async () => window.dispatchEvent(new window.StorageEvent('storage', { key: mainDraft })))
    expect(alphaChat()).toBeNull()
  }
  await click(find('[aria-label="專案 Alpha"]'))
  localStorage.setItem(mainDraft, JSON.stringify({ text: 'no verified list' }))
  const pending = Promise.withResolvers()
  read.mockReturnValueOnce(pending.promise)
  await click(find('[aria-label="專案 Alpha"]'))
  expect(find('[role="status"]')).not.toBeNull()
  expect(alphaChat()).toBeNull()
  await act(async () => pending.resolve({ sessions: [], unavailable: 1 }))
  expect(find('[role="alert"]')).not.toBeNull()
  expect(alphaChat()).toBeNull()
})

it('searches unopened projects from home after a pause and only visits an explicit selection', async () => {
  const pending = Promise.withResolvers()
  read.mockImplementation((id) => (id === b.id ? pending.promise : lists(id)))
  nav.tree.activity.set(b.id, new Map([[second.id, 'turn/end']]))
  await render()
  await type('  ')
  await tick()
  await type('se')
  await tick(90)
  await type('sec')
  await tick(90)
  expect(read).not.toHaveBeenCalled()
  expect(document.body.textContent).not.toContain(noMatches)
  await tick()
  expect(read.mock.calls).toEqual([['a'], ['b']])
  expect(projects()).toEqual([])
  expect(find('[role="status"]').textContent).toContain('搜尋中')
  expect(find('.neo-no-matches')).toBeNull()
  await type('  SeCoNd pL  ')
  await tick()
  await act(async () => pending.resolve(lists(b.id)))
  expect(projects()).toEqual(['beta'])
  expect(chats()).toEqual(['Second plan'])
  expect(find('[aria-label="新回覆"]')).not.toBeNull()
  expect(find('[role="status"]')).toBeNull()
  expect(nav.tree.expanded.size).toBe(0)
  expect(nav.pickConversation).not.toHaveBeenCalled()
  expect(read).toHaveBeenCalledTimes(2)
  await click(find('[data-session-id]'))
  expect(nav.pickConversation.mock.calls).toStrictEqual([[b, second.id]])
})

it('keeps a matching project open when clicked before its titles arrive', async () => {
  await render()
  await type('beta')
  const project = find('[aria-label="專案 Beta"]')
  expect(project.ariaExpanded).toBe('false')
  await click(project)
  await tick()
  expect(chats()).toEqual(['Second plan'])
  expect(project.ariaExpanded).toBe('true')
  await clear()
  expect(project.ariaExpanded).toBe('false')
  expect(nav.tree.expanded.size).toBe(0)
  expect(nav.pickConversation).not.toHaveBeenCalled()
})

it('filters previously expanded rows, reuses their reads and restores the original expansion on clear', async () => {
  nav.tree.expanded = new Set(['alpha', 'beta'])
  nav.tree.collapsed.add('beta')
  nav.tree.waiting.set(b.id, new Map([[second.id, 'approval/pending']]))
  await render()
  expect(chats()).toEqual(['First plan'])
  expect(read.mock.calls).toEqual([['a']])
  await type('missing')
  await tick()
  expect(projects()).toEqual([])
  expect(document.body.textContent).toContain(noMatches)
  await type('beta')
  expect(projects()).toEqual(['beta'])
  expect(chats()).toEqual(['Second plan'])
  expect(find('[aria-label="待核準"]')).not.toBeNull()
  await click(find('[aria-label="專案 Beta"]'))
  expect(chats()).toEqual([])
  await type('second plan')
  expect(chats()).toEqual(['Second plan'])
  await clear()
  expect(projects()).toEqual(['alpha', 'beta'])
  expect(chats()).toEqual(['First plan'])
  expect(find('[aria-label="專案 Beta"]').ariaExpanded).toBe('false')
  expect(find('[aria-label="會話有更新"]')).not.toBeNull()
  expect([...nav.tree.expanded]).toEqual(['alpha', 'beta'])
  expect([...nav.tree.collapsed]).toEqual(['beta'])
  expect(read.mock.calls).toEqual([['a'], ['b']])
  expect(nav.pickConversation).not.toHaveBeenCalled()
})

it('matches source paths, labels and live local titles while excluding archived births', async () => {
  const choose = vi.fn()
  const peer = { ...b, project: 'alpha', name: 'Service', archived: [{ id: second.id, birth: first.birth }] }
  const hidden = { id: 'old', title: 'Invisible', birth: 'c'.repeat(64) }
  nav.state = {
    projects: [catalog.projects[0]],
    folders: [{ ...a, archived: [{ id: hidden.id, birth: hidden.birth }] }, peer],
  }
  await render({
    info: { sessionScope: a.id },
    current: first.id,
    sessions: [first, hidden],
    label: (id) => (id === first.id ? 'Live title' : hidden.title),
    choose,
  })
  await type('invisible')
  await tick()
  expect(projects()).toEqual([])
  expect(document.body.textContent).toContain(noMatches)
  for (const query of ['/fixture/BACK', 'service', 'second plan']) {
    await type(query)
    expect(chats()).toEqual(['Second plan'])
    expect(find('[aria-current]')).toBeNull()
  }
  await type('live')
  expect(chats()).toEqual(['Live title'])
  expect(find('[aria-current="page"]').dataset.folderId).toBe(a.id)
  await click(find('[data-session-id]'))
  expect(choose.mock.calls).toEqual([[first.id]])
  expect(nav.pickConversation).not.toHaveBeenCalled()
  expect(read.mock.calls).toEqual([['b']])
})

it('cancels queued reads and ignores stale replies even after restarting the same search', async () => {
  nav.state = {
    projects: [],
    folders: Array.from({ length: 12 }, (_, i) => ({ id: String(i), path: '/fixture/' + i })),
  }
  const pending = []
  read.mockImplementation(() => {
    const task = Promise.withResolvers()
    pending.push(task)
    return task.promise
  })
  await render()
  await type('plan')
  await clear()
  await tick()
  expect(read).not.toHaveBeenCalled()
  await type('plan')
  await tick()
  expect(pending).toHaveLength(4)
  await act(async () => pending[0].resolve(lists(a.id)))
  expect(pending).toHaveLength(5)
  expect(chats()).toEqual(['First plan'])
  await clear()
  await act(async () => pending[1].resolve(lists(a.id)))
  expect(pending).toHaveLength(5)
  expect(chats()).toEqual([])
  await type('plan')
  await tick()
  expect(pending).toHaveLength(6)
  await act(async () => pending[5].resolve(lists(b.id)))
  await act(async () => pending[2].resolve(lists(a.id)))
  expect(chats()).toEqual(['Second plan'])
  const started = pending.length
  await act(async () => root.render(null))
  await act(async () => {
    for (const task of pending) task.resolve(lists(a.id))
  })
  expect(read).toHaveBeenCalledTimes(started)
  expect(listeners.size).toBe(0)
})

it('shows incomplete reads instead of no matches and keeps the latest title notification', async () => {
  const pending = Promise.withResolvers()
  nav.state = { projects: [catalog.projects[0]], folders: [a, { ...b, project: a.project }] }
  read.mockRejectedValueOnce(Error('讀取失敗'))
  await render()
  await type('updated')
  await tick()
  expect(projects()).toEqual([])
  expect(find('[role="alert"]').textContent).toContain('讀取失敗')
  expect(document.body.textContent).not.toContain(noMatches)
  read.mockResolvedValueOnce({ sessions: [], unavailable: 1 })
  await click(find('[role="alert"] button'))
  expect(find('[role="alert"]').textContent).toContain('有 1 份會話紀錄暫時無法讀取')
  expect(find('.neo-no-matches')).toBeNull()
  await click(find('[role="alert"] button'))
  expect(read.mock.calls).toEqual([['a'], ['b'], ['a'], ['a']])
  expect(find('[role="alert"]')).toBeNull()
  expect(document.body.textContent).toContain(noMatches)
  const changed = () =>
    act(async () => {
      for (const notify of listeners)
        notify({ type: 'navigation/activity', folderId: b.id, event: 'title/changed' })
    })
  read
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ sessions: [{ ...second, title: 'Updated' }] })
  await changed()
  await changed()
  await act(async () => pending.resolve(lists(b.id)))
  expect(chats()).toEqual(['Updated'])
  expect(document.body.textContent).not.toContain(noMatches)
})

it('invalidates removed folders and filters late results with the current query', async () => {
  const stale = Promise.withResolvers()
  const fresh = Promise.withResolvers()
  read.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)
  await render()
  await type('plan')
  await tick()
  nav.state = { projects: [catalog.projects[1]], folders: [b] }
  await render()
  await type('first plan')
  await act(async () => fresh.resolve(lists(b.id)))
  expect(projects()).toEqual([])
  expect(find('.neo-no-matches').textContent).toBe(noMatches)
  nav.state = catalog
  read.mockResolvedValueOnce({ sessions: [{ ...first, title: 'New plan' }] })
  await render()
  await act(async () => stale.resolve(lists(a.id)))
  expect(projects()).toEqual([])
  await type('plan')
  expect(chats()).toEqual(['New plan', 'Second plan'])
  expect(read.mock.calls).toEqual([['a'], ['b'], ['a']])
})

it('uses the same fallback names in search, other folders and both archive tabs', async () => {
  const uuid = 'ABCD1234-1234-4321-8888-0123456789AB'
  const blank = { id: uuid, birth: 'c'.repeat(64) }
  const archived = { id: uuid.toLowerCase(), birth: 'd'.repeat(64) }
  const folder = { ...b, archived: [archived] }
  const project = { ...catalog.projects[1], folders: [folder] }
  nav.state = { projects: [project], folders: [folder] }
  localStorage.setItem(
    preferenceKey(b.id, 'titles'),
    JSON.stringify({ [uuid]: '', saved: 'Remembered', named: 'Old' }),
  )
  read.mockReturnValue({
    sessions: [
      blank,
      archived,
      { ...second, title: '' },
      { id: 'saved', birth: 'e'.repeat(64) },
      { id: 'named', title: 'Current', birth: 'f'.repeat(64) },
      { id: 'other', birth: '0'.repeat(64) },
    ],
  })
  await render()
  await type('新對話')
  await tick()
  expect(chats()).toEqual(['新對話'])
  expect(find('[data-session-id]').title).toBe('新對話')
  await type(uuid)
  expect(projects()).toEqual([])
  await clear()
  await click(find('[aria-label="專案 Beta"]'))
  const expected = ['新對話', '主對話', 'Remembered', 'Current', 'other']
  expect(chats()).toEqual(expected)
  await act(async () => root.render(<ArchiveConversations nav={nav} project={project} close={() => {}} />))
  const titles = () => all('dialog label[title] span').map((el) => el.textContent)
  expect(titles()).toEqual(expected)
  await click(all('dialog [aria-pressed]')[1])
  expect(titles()).toEqual(['新對話'])
})
