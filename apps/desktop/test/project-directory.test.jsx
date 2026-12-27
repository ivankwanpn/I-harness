import { JSDOM } from 'jsdom'
import React, { act, useState } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { ProjectLibrary } from '../src/ProjectLibrary.jsx'
import { ProjectSessions } from '../src/ProjectSessions.jsx'
import { useProjects } from '../src/ProjectSidebar.jsx'
import { projectRows } from '../src/project-rows.mjs'

// The sidebar's search widget is bundled separately. Exercise the real navigation hook.
vi.mock('../build/retained.mjs', () => ({ SearchInput: () => null }))

const desk = { id: 'desk', path: '/fixture/desktop', project: 'tools' }
const mobile = { id: 'mobile', path: 'C:\\fixture\\North\\client', name: 'Pocket', project: 'lab' }
const api = { id: 'api', path: '/fixture/server', project: 'lab' }
const loose = { id: 'notes', path: '/fixture/inbox', project: null, updatedAt: 200 }
const lab = {
  id: 'lab',
  name: 'Studio 10',
  updatedAt: 300,
  folderIds: ['api', 'mobile'],
  primaryFolderId: 'mobile',
}
const tools = { id: 'tools', name: 'Studio 2', updatedAt: 100 }
const draft = {
  id: 'draft',
  name: 'Zebra',
  folderIds: [],
  primaryFolderId: null,
  pinned: true,
  updatedAt: 50,
}
const catalog = { revision: 'r1', projects: [lab, tools, draft], folders: [desk, mobile, loose, api] }
const empty = { revision: null, projects: [], folders: [] }
const source = (id, path = '/fixture/' + id) => ({ id, path, directoryId: 'directory-' + id, project: null })
const draftId = expect.stringMatching(/^[\da-f-]{36}$/i)

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'https://projects.test/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
})

afterEach(async () => {
  try {
    await act(async () => root.unmount())
  } finally {
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

// Return only synthetic catalogs. Any implicit workspace open, registration, session
// read or settings write must fail the case even if the component catches the error.
async function mount({ state = catalog, initial, pick, save, edit, sessions, compose, select } = {}) {
  const listeners = new Set()
  const unexpected = []
  const discard = vi.fn()
  const requests = {
    'projects/pick-sources': pick,
    'projects/save': save,
    'projects/discard': discard,
    'settings/projects-edit': edit,
    'navigation/sessions': sessions,
  }
  const bridge = {
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async request(method, params) {
      if (method === 'navigation/list' && params === undefined) return state
      if (requests[method]) return requests[method](params)
      unexpected.push([method, params])
      throw Error('Unexpected project request ' + method)
    },
  }
  const tree = { activity: new Map() }
  function Library() {
    const [target, setTarget] = useState(initial)
    const nav = useProjects(bridge, 'home', tree)
    nav.compose = compose ?? ((...args) => unexpected.push(['compose', ...args]))
    nav.pickConversation = select ?? ((...args) => unexpected.push(['pickConversation', ...args]))
    return <ProjectLibrary nav={nav} initial={target} opened={() => setTarget(null)} />
  }
  onTestFinished(() => {
    expect(unexpected).toEqual([])
    expect(listeners.size).toBe(0)
  })
  await act(async () => root.render(<Library />))
  const emit = (event) =>
    act(async () => {
      for (const listener of [...listeners]) listener(event)
    })
  return {
    tree,
    discard,
    emit,
    update(next) {
      state = next
      return emit({ type: 'navigation/changed' })
    },
  }
}

const find = (selector) => document.querySelector(selector)
const all = (selector) => [...document.querySelectorAll(selector)]
const text = (el) => el.textContent.trim()
const rows = () => all('[data-project-id]').map((el) => el.dataset.projectId)
const title = (id) => find('[data-project-id="' + id + '"] button[aria-expanded]')
const menu = () => find('[aria-label="專案操作"]')
const name = () => find('dialog[open] form input')
const sources = () => all('dialog button[aria-label^="移除資料夾 "]').map((el) => el.title)
const alertText = () => text(find('[role="alert"]'))
const button = (label) => all('button').find((el) => (el.ariaLabel ?? text(el)) === label)

async function click(target) {
  const el = typeof target === 'string' ? button(target) : target
  expect(el?.disabled, typeof target === 'string' ? target : 'Expected an enabled control').toBe(false)
  await act(async () => el.click())
}

async function more(label, action) {
  await click('更多選項 ' + label)
  expect(menu()).not.toBeNull()
  if (action) await click(action)
}

function change(el, value) {
  expect(el.disabled).toBe(false)
  return act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(el, value)
    el.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

const search = (value) => change(find('input[aria-label="搜尋專案"]'), value)
const escape = (el, isComposing = false) =>
  act(async () => {
    el.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'Escape', isComposing }))
  })

it('finds projects by name, source label or full path, including standalone bookmarks', async () => {
  await mount()
  expect(text(find('h1'))).toBe('專案')
  expect(text(title('lab'))).toContain('Studio 10')
  expect(text(title('lab'))).toContain('2 個來源')
  expect(title('lab').title).toBe(api.path + '\n' + mobile.path)
  expect(title('tools').title).toBe(desk.path)
  expect(text(title('single:notes'))).toBe('inbox')
  expect(find('[aria-current]')).toBeNull()
  for (const query of ['  STUDIO 10 ', 'pOCKet', 'north\\CLIENT', '/SERVER']) {
    await search(query)
    expect(rows(), query).toEqual(['lab'])
  }
  await search('inbox')
  expect(rows()).toEqual(['single:notes'])
  await search('nothing here')
  expect(rows()).toEqual([])
  expect(document.body.textContent).toContain('找不到符合的專案或工作區')
  await search('')
  expect(rows()).toEqual(['draft', 'lab', 'single:notes', 'tools'])
})

it('sorts by recency and numeric name in both directions, always keeping pins first', async () => {
  await mount()
  expect(rows()).toEqual(['draft', 'lab', 'single:notes', 'tools'])
  await click('已更新')
  expect(rows()).toEqual(['draft', 'tools', 'single:notes', 'lab'])
  await click('名稱')
  expect(rows()).toEqual(['draft', 'single:notes', 'tools', 'lab'])
  await click('名稱')
  expect(rows()).toEqual(['draft', 'lab', 'tools', 'single:notes'])
  await click('已更新')
  expect(rows()).toEqual(['draft', 'lab', 'single:notes', 'tools'])
})

it('offers exactly five actions and dismisses the menu on Escape or an outside pointer', async () => {
  await mount()
  await more(lab.name)
  expect([...menu().querySelectorAll('button')].map(text)).toEqual([
    '新對話',
    '釘選專案',
    '編輯專案',
    '封存對話',
    '移除專案',
  ])
  expect(menu().querySelector('button:disabled')).toBeNull()
  expect(button('更多選項 ' + lab.name).ariaExpanded).toBe('true')
  await escape(button('編輯專案'))
  expect(menu()).toBeNull()
  expect(button('更多選項 ' + lab.name).ariaExpanded).toBe('false')
  await more(draft.name)
  expect(button('取消釘選專案')).toBeDefined()
  await act(async () => document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true })))
  expect(menu()).toBeNull()
  expect(find('dialog')).toBeNull()
})

it('pins inline, unpins from the menu and uses a folder command for a standalone bookmark', async () => {
  const edit = vi.fn()
  const { update } = await mount({ edit })
  expect(button('釘選 Studio 2').ariaPressed).toBe('false')
  await click('釘選 Studio 2')
  await update({ ...catalog, revision: 'r2', projects: [lab, { ...tools, pinned: true }, draft] })
  expect(rows()).toEqual(['tools', 'draft', 'lab', 'single:notes'])
  expect(button('取消釘選 Studio 2').ariaPressed).toBe('true')
  await more(tools.name, '取消釘選專案')
  expect(menu()).toBeNull()
  await update({ ...catalog, revision: 'r3' })
  await click('釘選 inbox')
  expect(edit.mock.calls).toStrictEqual([
    [{ action: 'pin', project: 'tools', pinned: true, revision: 'r1' }],
    [{ action: 'pin', project: 'tools', pinned: false, revision: 'r2' }],
    [{ action: 'pin-folder', folderId: 'notes', pinned: true, revision: 'r3' }],
  ])
})

it('starts new conversations only in the chosen primary, including a legacy project and bookmark', async () => {
  const compose = vi.fn()
  await mount({ compose })
  expect(compose).not.toHaveBeenCalled()
  await click('新增對話 Studio 10')
  await more(lab.name, '新對話')
  expect(menu()).toBeNull()
  await click('新增對話 Studio 2')
  await click('新增對話 inbox')
  expect(compose.mock.calls).toStrictEqual([[mobile], [mobile], [desk], [loose]])
})

it('opens the editor instead of choosing a fallback when a primary is absent or no longer belongs', async () => {
  const moved = { ...mobile, project: 'tools' }
  await mount({ state: { ...catalog, folders: [desk, moved, loose, api] } })
  await click('新增對話 Zebra')
  expect(name().value).toBe('Zebra')
  expect(sources()).toEqual([])
  await click('取消')
  await more(lab.name, '新對話')
  expect(name().value).toBe(lab.name)
  expect(sources()).toEqual([api.path])
  expect(button('儲存變更').disabled).toBe(true)
  await click('設為主要 server')
  expect(button('儲存變更').disabled).toBe(false)
  await click('取消')
})

it('creates a project without any workspace and never supplies an implicit folder', async () => {
  const save = vi.fn()
  const { update } = await mount({ state: empty, save })
  expect(rows()).toEqual([])
  expect(document.body.textContent).toContain('建立專案來整理對話和來源資料夾')
  await click('建立')
  expect(text(find('dialog[open] h2'))).toBe('建立專案')
  expect(document.activeElement).toBe(name())
  expect(name().value).toBe('')
  expect(name().maxLength).toBe(128)
  expect(sources()).toEqual([])
  await change(name(), '   ')
  expect(button('建立專案').disabled).toBe(true)
  await change(name(), '  Zebra  ')
  await click('建立專案')
  expect(save.mock.calls).toStrictEqual([
    [
      {
        draft: draftId,
        command: {
          action: 'save',
          project: null,
          name: 'Zebra',
          folderIds: [],
          primaryFolderId: null,
          revision: null,
        },
      },
    ],
  ])
  expect(find('dialog')).toBeNull()
  await update({ ...empty, revision: 'r1', projects: [draft] })
  expect(rows()).toEqual(['draft'])
  await click(title('draft'))
  expect(name().value).toBe('Zebra')
  await click('取消')
  expect(save).toHaveBeenCalledOnce()
})

it('discards staged sources on cancel without reusing them in the next editor', async () => {
  const pick = vi
    .fn()
    .mockResolvedValueOnce({ opened: false })
    .mockResolvedValueOnce({ opened: true, sources: [source('web')] })
  const { discard } = await mount({ state: empty, initial: 'create', pick })
  expect(text(find('dialog[open] h2'))).toBe('建立專案')
  await click('新增資料夾')
  expect(find('[role="alert"]')).toBeNull()
  expect(name().value).toBe('')
  expect(sources()).toEqual([])
  await click('新增資料夾')
  const staged = pick.mock.calls[0][0].draft
  expect(staged).toEqual(draftId)
  expect(pick.mock.calls).toStrictEqual([[{ draft: staged }], [{ draft: staged }]])
  expect(name().value).toBe('web')
  expect(sources()).toEqual(['/fixture/web'])
  await escape(name(), true)
  expect(name().value).toBe('web')
  expect(discard).not.toHaveBeenCalled()
  await escape(name())
  expect(find('dialog')).toBeNull()
  expect(discard.mock.calls).toStrictEqual([[{ draft: staged }]])
  expect(rows()).toEqual([])
  await click('建立')
  expect(name().value).toBe('')
  expect(sources()).toEqual([])
  await click('取消')
  expect(discard).toHaveBeenCalledTimes(2)
  expect(discard.mock.calls[1][0].draft).not.toBe(staged)
})

it('saves ordered sources and the selected primary with the same draft as the picker', async () => {
  const pick = vi.fn().mockResolvedValue({ opened: true, sources: [source('web'), source('docs')] })
  const save = vi.fn()
  await mount({ pick, save })
  await search('nothing')
  await click('建立')
  await change(name(), '  新專案  ')
  await click('新增資料夾')
  expect(pick.mock.calls).toStrictEqual([[{ draft: draftId }]])
  expect(sources()).toEqual(['/fixture/web', '/fixture/docs'])
  expect(name().value).toBe('  新專案  ')
  expect(text(find('dialog'))).toContain('新對話從主要資料夾開始')
  expect(button('設為主要 web')).toBeUndefined()
  await click('設為主要 docs')
  expect(button('設為主要 docs')).toBeUndefined()
  expect(button('設為主要 web').disabled).toBe(false)
  expect(save).not.toHaveBeenCalled()
  await click('建立專案')
  expect(save.mock.calls).toStrictEqual([
    [
      {
        draft: pick.mock.calls[0][0].draft,
        command: {
          action: 'save',
          project: null,
          name: '新專案',
          folderIds: ['web', 'docs'],
          primaryFolderId: 'docs',
          revision: 'r1',
        },
      },
    ],
  ])
  expect(find('dialog')).toBeNull()
  expect(find('[aria-label="搜尋專案"]').value).toBe('')
})

it('rejects duplicate and owned sources and promotes the remaining source on removal', async () => {
  const pick = vi
    .fn()
    .mockResolvedValueOnce({ opened: true, sources: [source(api.id, api.path)] })
    .mockResolvedValueOnce({ opened: true, sources: [source('unused'), source(desk.id, desk.path)] })
    .mockResolvedValueOnce({ opened: true, sources: [source('docs')] })
  const save = vi.fn()
  await mount({ initial: lab.id, pick, save })
  expect(text(find('dialog[open] h2'))).toBe('編輯專案')
  expect(name().value).toBe(lab.name)
  expect(sources()).toEqual([api.path, mobile.path])
  expect(button('設為主要 Pocket')).toBeUndefined()
  expect(button('設為主要 server').disabled).toBe(false)
  await click('新增資料夾')
  expect(alertText()).toContain('已在來源清單')
  await click('新增資料夾')
  expect(alertText()).toContain('已屬於其他專案')
  expect(sources()).toEqual([api.path, mobile.path])
  await click('新增資料夾')
  expect(find('[role="alert"]')).toBeNull()
  await click('移除資料夾 Pocket')
  expect(sources()).toEqual([api.path, '/fixture/docs'])
  expect(button('設為主要 server')).toBeUndefined()
  expect(button('設為主要 docs').disabled).toBe(false)
  expect(save).not.toHaveBeenCalled()
  await click('儲存變更')
  const { draft } = pick.mock.calls[0][0]
  expect(pick.mock.calls).toStrictEqual([[{ draft }], [{ draft }], [{ draft }]])
  expect(save.mock.calls).toStrictEqual([
    [
      {
        draft,
        command: {
          action: 'save',
          project: lab.id,
          name: lab.name,
          folderIds: ['api', 'docs'],
          primaryFolderId: 'api',
          revision: 'r1',
        },
      },
    ],
  ])
})

it('keeps the draft during a failed save, and never submits twice while waiting', async () => {
  const pending = Promise.withResolvers()
  const save = vi.fn().mockReturnValueOnce(pending.promise)
  await mount({ save })
  await more(lab.name, '編輯專案')
  await change(name(), '新的名稱')
  await click('儲存變更')
  expect(name().disabled).toBe(true)
  for (const label of ['儲存變更', '取消', '新增資料夾', '設為主要 server', '移除資料夾 Pocket'])
    expect(button(label).disabled, label).toBe(true)
  await act(async () => name().form.requestSubmit())
  await escape(name())
  expect(save).toHaveBeenCalledOnce()
  await act(async () => pending.reject(Error('寫入失敗')))
  expect(alertText()).toBe('寫入失敗')
  expect(name().value).toBe('新的名稱')
  expect(sources()).toEqual([api.path, mobile.path])
  await click('儲存變更')
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[1]).toStrictEqual(save.mock.calls[0])
  expect(find('dialog')).toBeNull()
})

it('keeps a rejected edit on its original revision while the save refreshes the catalog', async () => {
  const pending = Promise.withResolvers()
  const save = vi.fn().mockReturnValueOnce(pending.promise)
  const { update } = await mount({ save })
  await more(lab.name, '編輯專案')
  await change(name(), '保留草稿')
  await click('儲存變更')
  expect(save.mock.calls[0][0].command.revision).toBe('r1')
  const changed = { ...lab, name: '另一視窗', primaryFolderId: api.id }
  await update({ ...catalog, revision: 'r2', projects: [changed, tools, draft] })
  await act(async () => pending.reject(Error('專案清單已更新，請重新選擇。')))
  expect(name().value).toBe('保留草稿')
  expect(alertText()).toContain('請重新開啟編輯')
  expect(button('儲存變更').disabled).toBe(true)
  await act(async () => name().form.requestSubmit())
  expect(save).toHaveBeenCalledOnce()
  await click('取消')
  await more(changed.name, '編輯專案')
  expect(name().value).toBe(changed.name)
  expect(button('設為主要 Pocket').disabled).toBe(false)
  expect(button('設為主要 server')).toBeUndefined()
})

it('blocks a stale bookmark draft even if the old row disappears, then edits a fresh bookmark', async () => {
  const save = vi.fn()
  const { update } = await mount({ save })
  await more('inbox', '編輯專案')
  expect(name().value).toBe('inbox')
  expect(sources()).toEqual([loose.path])
  await change(name(), '本機草稿')
  const other = source('other')
  await update({ ...catalog, revision: 'r2', folders: [desk, mobile, other, api] })
  expect(button('儲存變更').disabled).toBe(true)
  await act(async () => name().form.requestSubmit())
  expect(save).not.toHaveBeenCalled()
  expect(name().value).toBe('本機草稿')
  expect(alertText()).toContain('專案清單已更新')
  await click('取消')
  expect(title('single:notes')).toBeNull()
  await more('other', '編輯專案')
  await change(name(), '  收件匣  ')
  await click('儲存變更')
  expect(save.mock.calls).toStrictEqual([
    [
      {
        draft: draftId,
        command: {
          action: 'save',
          project: 'single:other',
          name: '收件匣',
          folderIds: ['other'],
          primaryFolderId: 'other',
          revision: 'r2',
        },
      },
    ],
  ])
})

it.each([
  {
    label: lab.name,
    command: { action: 'remove-project', project: lab.id },
    next: { projects: [tools, draft], folders: [desk, loose] },
    remaining: ['draft', 'single:notes', 'tools'],
  },
  {
    label: 'inbox',
    command: { action: 'forget', folderId: loose.id },
    next: { projects: [lab, tools, draft], folders: [desk, mobile, api] },
    remaining: ['draft', 'lab', 'tools'],
  },
])('requires confirmation before removing $label', async ({ label, command, next, remaining }) => {
  const edit = vi.fn()
  const { update } = await mount({ edit })
  await more(label, '移除專案')
  expect(document.body.textContent).toMatch(/從清單移除.*檔案和對話都會保留/)
  await click('取消')
  expect(button('移除專案')).toBeUndefined()
  await more(label, '移除專案')
  expect(edit).not.toHaveBeenCalled()
  await click('移除專案')
  expect(edit.mock.calls).toStrictEqual([[{ ...command, revision: 'r1' }]])
  await update({ ...next, revision: 'r2' })
  expect(rows()).toEqual(remaining)
  expect(button('更多選項 ' + label)).toBeUndefined()
})

it('does not carry removal consent over to a changed set of sources', async () => {
  const edit = vi.fn()
  const { update } = await mount({ edit })
  await more(lab.name, '移除專案')
  expect(button('移除專案').disabled).toBe(false)
  const changed = { ...lab, folderIds: [...lab.folderIds, loose.id] }
  await update({
    revision: 'r2',
    projects: [changed, tools, draft],
    folders: [desk, mobile, { ...loose, project: lab.id }, api],
  })
  expect(title('lab').title).toContain(loose.path)
  await act(async () => button('移除專案')?.click())
  expect(edit).not.toHaveBeenCalled()
  await escape(title('lab'))
  await more(lab.name, '移除專案')
  await click('移除專案')
  expect(edit.mock.calls).toStrictEqual([[{ action: 'remove-project', project: lab.id, revision: 'r2' }]])
})

const serverChat = { id: 'main', title: '後端', birth: 'a'.repeat(64), updatedAt: 10 }
const mobileChat = { id: 'main', title: '行動版', birth: 'b'.repeat(64), updatedAt: 20 }
const entry = ({ id, birth }) => ({ id, birth })
const lists = ({ folderId }) => ({ sessions: [folderId === api.id ? serverChat : mobileChat] })
const chats = () => all('nav[aria-label="會話"] button').map(text)
const boxes = () => all('dialog label[title] input[type="checkbox"]')
const archiveRows = () =>
  boxes().map((el) => {
    const label = el.labels[0]
    return [label.title, text(label.querySelector('span')), text(label.querySelector('small')), el.checked]
  })

it('lets the main workbench observe activity even if an embedded chat subscribes first', async () => {
  const listeners = new Set()
  const tree = { activity: new Map(), questions: { sync: vi.fn() } }
  const bridge = {
    request: async () => catalog,
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  function Workbench({ embedded }) {
    const nav = useProjects(bridge, api.id, tree, [], embedded)
    return <output data-surface={embedded ? 'side' : 'main'}>{nav.activityVersion}</output>
  }
  await act(async () => root.render(<><Workbench embedded /><Workbench embedded={false} /></>))
  await act(async () => {
    for (const listener of listeners)
      listener({ type: 'question/pending', sequence: 4, sessionId: serverChat.id, birth: serverChat.birth, item: {} })
  })
  expect(tree.questions.sync).toHaveBeenCalledTimes(1)
  expect(text(find('[data-surface=main]'))).toBe('1')
  expect(text(find('[data-surface=side]'))).toBe('0')
})

it('keeps the active folder local and routes a same-id peer to its own folder', async () => {
  const request = vi.fn(async () => ({ sessions: [mobileChat] }))
  const choose = vi.fn()
  const pickConversation = vi.fn()
  const close = vi.fn()
  const nav = {
    bridge: { request, onEvent: () => () => {} },
    tree: { activity: new Map() },
    pickConversation,
  }
  const old = { ...api, archived: [{ id: 'main', birth: '0'.repeat(64) }] }
  const state = { ...catalog, folders: [desk, mobile, loose, old] }
  const project = projectRows(state).find((row) => row.id === lab.id)
  await act(async () =>
    root.render(
      <ProjectSessions
        nav={nav}
        project={project}
        scope={api.id}
        current={serverChat.id}
        local={[serverChat]}
        label={() => '本機對話'}
        choose={choose}
        close={close}
      />,
    ),
  )
  expect(request.mock.calls).toStrictEqual([['navigation/sessions', { folderId: mobile.id }]])
  expect(chats()).toEqual(['行動版', '本機對話'])
  expect(button('本機對話').ariaCurrent).toBe('page')
  expect(button('行動版').hasAttribute('aria-current')).toBe(false)
  expect(close).not.toHaveBeenCalled()
  await click('行動版')
  expect(pickConversation.mock.calls).toStrictEqual([[mobile, 'main']])
  expect(choose).not.toHaveBeenCalled()
  await click('本機對話')
  expect(choose.mock.calls).toStrictEqual([['main']])
  expect(pickConversation).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledTimes(2)
})

it('expands only the requested sources, merges by activity and opens only the clicked conversation', async () => {
  const sessions = vi.fn(lists)
  const select = vi.fn()
  await mount({ sessions, select })
  expect(sessions).not.toHaveBeenCalled()
  await click(title('lab'))
  expect(title('lab').ariaExpanded).toBe('true')
  expect(sessions.mock.calls).toStrictEqual([[{ folderId: api.id }], [{ folderId: mobile.id }]])
  expect(chats()).toEqual(['行動版', '後端'])
  expect(button('後端').title).toContain(api.path)
  expect(button('行動版').title).toContain(mobile.path)
  expect(select).not.toHaveBeenCalled()
  await click('後端')
  expect(select.mock.calls).toStrictEqual([[api, 'main']])
  await click(title('lab'))
  expect(title('lab').ariaExpanded).toBe('false')
  expect(chats()).toEqual([])
})

it('drops an update when a fresh foreign catalog identifies a replacement log', async () => {
  const { emit, tree } = await mount({ sessions: vi.fn(lists) })
  await emit({ type: 'navigation/activity', folderId: api.id, sessionId: 'main', birth: 'e'.repeat(64),
    event: 'turn/end', revision: 3 })
  expect(tree.activity.get(api.id).get('main').unread).toBe('turn/end')
  await click(title('lab'))
  expect(tree.activity.get(api.id).has('main')).toBe(false)
  expect(find('.neo-session-attention')).toBeNull()
})

it('retries a partial read and ignores superseded session lists and unrelated activity', async () => {
  const pending = Promise.withResolvers()
  const sessions = vi.fn(lists).mockRejectedValueOnce(Error('暫時無法讀取'))
  const { emit } = await mount({ sessions })
  await click(title('lab'))
  expect(chats()).toContain('行動版')
  expect(alertText()).toContain('暫時無法讀取')
  expect(button('開始對話')).toBeUndefined()
  await click('重新讀取')
  expect(find('[role="alert"]')).toBeNull()
  expect(chats()).toEqual(['行動版', '後端'])
  const changed = { type: 'navigation/activity', event: 'title/changed', sessionId: 'main' }
  await emit({ ...changed, folderId: loose.id })
  expect(sessions).toHaveBeenCalledTimes(4)
  sessions.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({
    sessions: [{ ...serverChat, title: '新版', updatedAt: 30 }],
  })
  await emit({ ...changed, folderId: api.id })
  await emit({ ...changed, folderId: api.id })
  await act(async () => pending.resolve(lists({ folderId: api.id })))
  expect(chats()).toEqual(['新版', '行動版'])
  expect(sessions.mock.calls.slice(4)).toStrictEqual([[{ folderId: api.id }], [{ folderId: api.id }]])
})

it('archives and restores only the selected log across folders with the same session id', async () => {
  const sessions = vi.fn(lists)
  const edit = vi.fn()
  const { update } = await mount({ sessions, edit })
  await click(title('lab'))
  await more(lab.name, '封存對話')
  expect(text(find('dialog[open] h2'))).toBe('封存對話')
  expect(button('對話').ariaPressed).toBe('true')
  expect(button('封存對話').disabled).toBe(true)
  const before = [
    [api.path, '後端', 'server', false],
    [mobile.path, '行動版', 'Pocket', false],
  ]
  expect(archiveRows()).toEqual(before)
  const checkAll = find('dialog input[type="checkbox"]')
  expect(text(checkAll.labels[0])).toBe('全選')
  await click(checkAll)
  expect(boxes().map((el) => el.checked)).toEqual([true, true])
  await click('已封存')
  expect(button('還原對話').disabled).toBe(true)
  expect(text(find('dialog'))).toContain('尚無封存的對話')
  await click('對話')
  expect(archiveRows()).toEqual(before)
  await click(boxes()[1])
  expect(edit).not.toHaveBeenCalled()
  await click('封存對話')
  const command = {
    action: 'archive',
    project: lab.id,
    folderIds: [api.id, mobile.id],
    sessions: [{ folderId: mobile.id, ...entry(mobileChat) }],
  }
  expect(edit.mock.calls).toStrictEqual([[{ ...command, archived: true, revision: 'r1' }]])
  const marked = { ...mobile, archived: [entry(mobileChat)] }
  await update({ ...catalog, revision: 'r2', folders: [desk, marked, loose, api] })
  expect(chats()).toEqual(['後端'])
  expect(archiveRows()).toEqual([before[0]])
  await click('已封存')
  expect(button('已封存').ariaPressed).toBe('true')
  expect(archiveRows()).toEqual([before[1]])
  expect(button('還原對話').disabled).toBe(true)
  await click(boxes()[0])
  await click('還原對話')
  expect(edit).toHaveBeenCalledTimes(2)
  expect(edit.mock.calls[1]).toStrictEqual([{ ...command, archived: false, revision: 'r2' }])
  await update({ ...catalog, revision: 'r3' })
  expect(archiveRows()).toEqual([])
  expect(chats()).toEqual(['行動版', '後端'])
  await click('關閉')
  expect(find('dialog')).toBeNull()
})

it('keeps both folder identities when archiving matching logs and retains selection after failure', async () => {
  const sessions = vi.fn(() => ({ sessions: [serverChat] }))
  const edit = vi.fn().mockRejectedValueOnce(Error('封存失敗'))
  await mount({ sessions, edit })
  await more(lab.name, '封存對話')
  await click(find('dialog input[type="checkbox"]'))
  await click('封存對話')
  expect(alertText()).toBe('封存失敗')
  expect(boxes().map((el) => el.checked)).toEqual([true, true])
  const command = {
    action: 'archive',
    archived: true,
    project: lab.id,
    revision: 'r1',
    folderIds: [api.id, mobile.id],
    sessions: [
      { folderId: api.id, ...entry(serverChat) },
      { folderId: mobile.id, ...entry(serverChat) },
    ],
  }
  expect(edit.mock.calls).toStrictEqual([[command]])
  await click('封存對話')
  expect(edit.mock.calls).toStrictEqual([[command], [command]])
  expect(find('[role="alert"]')).toBeNull()
  expect(button('封存對話').disabled).toBe(true)
})

it('never archives a replacement log using a previous selection, even on a standalone bookmark', async () => {
  const edit = vi.fn()
  const sessions = vi.fn().mockResolvedValue({ sessions: [serverChat] })
  const { emit } = await mount({ edit, sessions })
  await more('inbox', '封存對話')
  expect(sessions.mock.calls).toStrictEqual([[{ folderId: loose.id }]])
  await click(boxes()[0])
  expect(button('封存對話').disabled).toBe(false)
  const replacement = { ...serverChat, birth: 'c'.repeat(64), title: '替代對話' }
  sessions.mockResolvedValue({ sessions: [replacement, { id: 'unknown', title: '沒有識別碼' }] })
  await emit({ type: 'navigation/activity', event: 'turn/end', sessionId: 'main', folderId: loose.id })
  expect(archiveRows()).toEqual([[loose.path, '替代對話', 'inbox', false]])
  expect(button('封存對話').disabled).toBe(true)
  expect(edit).not.toHaveBeenCalled()
  await click(boxes()[0])
  await click('封存對話')
  expect(edit.mock.calls).toStrictEqual([
    [
      {
        action: 'archive',
        project: null,
        folderIds: [loose.id],
        revision: 'r1',
        archived: true,
        sessions: [{ folderId: loose.id, ...entry(replacement) }],
      },
    ],
  ])
})

it('keeps a background chat out of bulk archive while it runs or awaits a decision', async () => {
  const edit = vi.fn()
  const sessions = vi.fn(() => ({ sessions: [serverChat] }))
  const { emit } = await mount({ edit, sessions })
  await more('inbox', '封存對話')
  await click(boxes()[0])
  const update = (event, rest) => emit({
    type: 'navigation/activity', folderId: loose.id, sessionId: serverChat.id, birth: serverChat.birth,
    event, ...rest,
  })
  await update('turn/start', { revision: 1 })
  expect(boxes()[0].disabled).toBe(true)
  expect(button('封存對話').disabled).toBe(true)
  await update('approval/pending', { waiting: true })
  await update('turn/end', { revision: 3 })
  expect(boxes()[0].disabled).toBe(true)
  await update('approval/pending', { waiting: false })
  expect(boxes()[0].disabled).toBe(false)
  expect(edit).not.toHaveBeenCalled()
})
