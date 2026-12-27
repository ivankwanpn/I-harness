import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectSidebar } from '../src/ProjectSidebar.jsx'
import { ArchiveConversations } from '../src/ProjectSessions.jsx'
import { recordActivity } from '../src/project-activity.mjs'
import { useProjectActivity } from '../src/useProjectActivity.jsx'
import { preferenceKey } from '../src/workspace-preferences.mjs'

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

let dom, root, nav, listeners, read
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
  read = vi.fn(lists)
  nav = {
    state: catalog,
    tree: { expanded: new Set(), collapsed: new Set(), activity: new Map() },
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

it('searches unopened projects from home after a pause and only visits an explicit selection', async () => {
  const pending = Promise.withResolvers()
  read.mockImplementation((id) => (id === b.id ? pending.promise : lists(id)))
  recordActivity(nav.tree, a.id, { type: 'navigation/activity', folderId: b.id, birth: second.birth,
    sessionId: second.id, event: 'turn/end', revision: 3 })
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

it('shows hidden and active work without opening folders and goes to the right pending chat', async () => {
  const active = { ...first, id: 'work' }
  const rows = [first, ...Array.from({ length: 8 }, (_, i) => ({ ...first, id: 'chat-' + i })), active]
  const props = { info: { sessionScope: a.id }, current: 'main', sessions: rows, label: id => id }
  nav.recordedSessions = rows
  const notice = (event, fields = {}) => recordActivity(nav.tree, a.id, {
    type: 'navigation/activity', folderId: b.id, sessionId: second.id, birth: second.birth, event, ...fields,
  })
  recordActivity(nav.tree, a.id, { type: 'committed', sessionId: active.id, birth: active.birth,
    record: { revision: 2, fact: { type: 'turn/start' } } })
  notice('turn/start', { revision: 1 })
  notice('question/pending', { waiting: true })
  await render(props)
  expect(read).not.toHaveBeenCalled()
  expect(find('.neo-folder-status').textContent).toBe('待處理 1')
  expect(find('[data-session-id="work"] .neo-session-running')).not.toBeNull()
  await click(find('[aria-label="對話選項 work"]'))
  expect(all('[role=menuitem]').map(el => el.textContent)).not.toContain('封存對話')
  await click(find('[aria-label="對話選項 work"]'))
  await click(find('[title="下一個待處理對話"]'))
  expect(nav.pickConversation).toHaveBeenCalledExactlyOnceWith(b, 'main')
  notice('question/pending', { waiting: false })
  notice('turn/failed', { revision: 4 })
  await render(props)
  expect(find('[title="下一個待處理對話"]')).toBeNull()
  expect(find('.neo-folder-status').textContent).toBe('未讀 1')
  await click(find('[title="下一個未讀對話"]'))
  expect(nav.pickConversation).toHaveBeenCalledTimes(2)
  expect(read).not.toHaveBeenCalled()
})

it('acknowledges only a visible terminal row of the focused, successfully loaded chat', async () => {
  let focused = false, frame, top = 20
  const reader = { jump: vi.fn(() => true), latest: vi.fn() }
  const readingNavigation = { current: reader }
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
  document.hasFocus = () => focused
  window.requestAnimationFrame = cb => { frame = cb; return 1 }
  window.cancelAnimationFrame = () => { frame = null }
  const paint = () => act(async () => { const run = frame; frame = null; run?.() })
  const end = revision => ({ revision, fact: { type: 'turn/end', answer: 'Done' } })
  function receive(revision) {
    recordActivity(nav.tree, a.id, { type: 'committed', sessionId: first.id, birth: first.birth, record: end(revision) })
    nav.activityVersion = revision
  }
  function Chat({ visible, view, embedded }) {
    const thread = React.useRef()
    const activity = useProjectActivity({ navigation: nav, scope: a.id, current: first.id,
      visible, view, thread, embedded, readingNavigation })
    return <div ref={thread} data-count={activity.unreadCount}>
      <button onClick={activity.nextUnread}>Unread</button>
      <div className="neo-timeline-area">
        <div className="timeline"><div data-row-id={'message:' + view?.headRevision} /></div>
      </div>
      <div className="compaction-notice" />
    </div>
  }
  const show = (revision, visible = true, embedded = false) => act(async () => {
    const view = revision && { sessionId: first.id, birth: first.birth, headRevision: revision, records: [end(revision)] }
    root.render(<Chat visible={visible} view={view} embedded={embedded} />)
  })
  const count = () => find('[data-count]').dataset.count
  receive(3)
  await show(null)
  await paint()
  expect(count()).toBe('1')
  await show(2)
  await paint()
  expect(count()).toBe('1')
  await show(3, false)
  await paint()
  expect(count()).toBe('1')
  await show(3)
  find('[data-count]').getBoundingClientRect = () => ({ top: 0, bottom: 440, height: 440 })
  find('.timeline').getBoundingClientRect = () => ({ top: 0, bottom: 410, height: 410 })
  find('[data-row-id]').getBoundingClientRect = () => ({ top, bottom: top + 30, height: 30 })
  await paint()
  expect(count()).toBe('1')
  top = 418
  focused = true
  window.dispatchEvent(new window.Event('focus'))
  await paint()
  // The row is mounted at 418, within the thread but below the scroller.
  expect(count()).toBe('1')
  await click(find('[data-count] button'))
  expect(reader.jump).toHaveBeenCalledExactlyOnceWith('message:3')
  expect(reader.latest).not.toHaveBeenCalled()
  await paint()
  expect(count()).toBe('1')
  reader.jump.mockReturnValue(false)
  await click(find('[data-count] button'))
  expect(reader.latest).toHaveBeenCalledTimes(1)
  expect(count()).toBe('1')
  top = 20
  find('.timeline').dispatchEvent(new window.Event('scroll'))
  receive(6)
  await paint()
  expect(nav.tree.activity.get(a.id).get(first.id).unreadRevision).toBe(6)
  await show(6, true, true)
  await paint()
  expect(count()).toBe('1')
  await show(6)
  await paint()
  expect(count()).toBe('0')
  expect(read).not.toHaveBeenCalled()
})

it('filters previously expanded rows, reuses their reads and restores the original expansion on clear', async () => {
  nav.tree.expanded = new Set(['alpha', 'beta'])
  nav.tree.collapsed.add('beta')
  recordActivity(nav.tree, a.id, { type: 'navigation/activity', folderId: b.id, birth: second.birth,
    sessionId: second.id, event: 'approval/pending', waiting: true })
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
  expect(find('.neo-folder-status').textContent).toBe('待處理 1')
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

it('right click and row options share a target, leave the current page alone and archive reversibly', async () => {
  nav.edit = vi.fn(async () => {})
  nav.tree.expanded.add('beta')
  const choose = vi.fn()
  const onReference = vi.fn()
  await render({
    info: { sessionScope: a.id },
    current: 'main',
    sessions: [first],
    label: () => first.title,
    choose,
    onReference,
  })
  const foreign = () => find('[data-folder-id=b]')
  const menuItem = (name) => all('[role=menuitem]').find((el) => el.textContent === name)
  function secondary(element) {
    return act(async () => {
      const event = new window.MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 200,
        clientY: 650,
      })
      element.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
    })
  }
  await secondary(foreign())
  expect(document.activeElement).toBe(menuItem('引用到目前對話'))
  await click(menuItem('引用到目前對話'))
  expect(onReference).toHaveBeenCalledWith(expect.objectContaining({ folder: b, s: second }))
  await click(find('[aria-label="對話選項 Second plan"]'))
  await click(menuItem('釘選對話'))
  const marker = {
    project: 'beta',
    folderIds: ['b'],
    sessions: [{ folderId: 'b', id: 'main', birth: second.birth }],
  }
  expect(nav.edit).toHaveBeenLastCalledWith({ ...marker, action: 'pin-session', pinned: true })
  await secondary(foreign())
  await click(menuItem('封存對話'))
  expect(nav.edit).toHaveBeenLastCalledWith({ ...marker, action: 'archive', archived: true })
  await click(find('.neo-sidebar-notice button'))
  expect(nav.edit).toHaveBeenLastCalledWith({ ...marker, action: 'archive', archived: false })
  await secondary(find('[aria-current=page]'))
  expect(menuItem('引用到目前對話')).toBeUndefined()
  await act(async () =>
    document.activeElement.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    ),
  )
  expect(find('[role=menu]')).toBeNull()
  expect(document.activeElement).toBe(find('[aria-current=page]'))
  await secondary(find('[aria-label="專案 Beta"]'))
  await click(menuItem('釘選專案'))
  expect(nav.edit).toHaveBeenLastCalledWith({ action: 'pin', project: 'beta', pinned: true })
  expect(choose).not.toHaveBeenCalled()
  expect(nav.pickConversation).not.toHaveBeenCalled()
})

it('keeps pins, current and pending visible in a long group and never truncates search', async () => {
  const sessions = Array.from({ length: 18 }, (_, index) => ({
    id: String(index + 1),
    title: 'Topic ' + (index + 1),
    updatedAt: 18 - index,
    birth: 'a'.repeat(64),
  }))
  nav.state = {
    ...catalog,
    folders: [{ ...a, pinnedSessions: [{ id: '15', birth: sessions[14].birth }] }, b],
  }
  recordActivity(nav.tree, a.id, { type: 'question/pending', sessionId: '14', birth: sessions[13].birth, item: {} })
  await render({
    info: { sessionScope: 'a' },
    current: '18',
    sessions,
    label: (id) => 'Topic ' + id,
    needsApproval: ['12'],
  })
  expect(chats()[0]).toBe('Topic 15')
  expect(chats()).toEqual(expect.arrayContaining(['Topic 12', 'Topic 14', 'Topic 18']))
  expect(chats()).not.toContain('Topic 10')
  await click(find('.neo-nav-more-rows'))
  expect(chats()).toHaveLength(18)
  await click(find('.neo-nav-more-rows'))
  await type('topic')
  await tick()
  expect(chats()).toHaveLength(18)
  expect(find('.neo-nav-more-rows')).toBeNull()
  await clear()
  expect(chats()).not.toContain('Topic 10')
  await click(find('[aria-label="專案清單選項"]'))
  await click(all('[role=menuitem]').find((el) => el.textContent === '全部收合'))
  expect(chats()).toHaveLength(0)
})

it('shows an unarchive action for the exact open chat and reveals a collapsed group on a new selection', async () => {
  const other = { ...first, id: 'newer', title: 'New chat' }
  const props = { info: { sessionScope: 'a' }, current: 'main', sessions: [first, other], label: (id) => id }
  nav.edit = vi.fn(async () => {})
  nav.state = { ...catalog, folders: [{ ...a, archived: [{ id: first.id, birth: first.birth }] }, b] }
  await render(props)
  expect(chats()).toEqual(['newer'])
  expect(find('[role=status]').textContent).toContain('目前對話已封存')
  await click(find('.neo-sidebar-notice button'))
  expect(nav.edit).toHaveBeenCalledWith({
    action: 'archive',
    archived: false,
    project: 'alpha',
    folderIds: ['a'],
    sessions: [{ folderId: 'a', id: first.id, birth: first.birth }],
  })
  await click(find('[aria-label="專案 Alpha"]'))
  expect(chats()).toHaveLength(0)
  await render({ ...props, current: 'newer' })
  expect(chats()).toEqual(['newer'])
  expect(find('.neo-sidebar-notice')).toBeNull()
})
