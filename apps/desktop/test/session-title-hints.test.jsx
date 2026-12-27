import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sessionRows, SessionList } from '../src/ProjectSessions.jsx'
import { ComposerDrag } from '../src/reference-gesture.mjs'
import { sideSessionId } from '../src/side-session.mjs'

const topic = 'README.md'
const session = (id, updatedAt = 0, title = topic) => ({ id, title, updatedAt, birth: 'a'.repeat(64) })
const a = session('0111aaaa-abcd-4123-9876-aaaaaaaa1000', 1)
const b = session('0111bbbb-abcd-4123-9876-aaaaaaaa2000', 2)
const local = { id: 'local', path: 'C:\\Users\\Private\\North\\books' }
const remote = { id: 'other', path: '/home/Private/South/books' }
const options = { scope: local.id, local: [a, b], label: () => topic, order: 'activity' }
const project = { id: 'project', name: 'Ledger', folders: [local, remote] }
const data = new Map([[remote.id, { sessions: [a] }]])
const hints = rows => Object.fromEntries(rows.map(row => [row.folder.id + '/' + row.s.id, row.hint]))
let dom, root

beforeEach(async () => {
  dom = new JSDOM('<main class="neo-sidebar" style="width:170px"></main>', { url: 'https://fixture.invalid/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../src/sidebar-navigation.css', import.meta.url), 'utf8')
  document.head.append(style)
  root = createRoot(document.querySelector('main'))
})

afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})

it('uses short public IDs for identical filenames without changing names or following activity order', () => {
  const only = { ...project, folders: [local] }
  const first = sessionRows(only, data, options).rows
  expect(first.map(row => row.s.id)).toEqual([b.id, a.id])
  expect(first.map(row => row.hint)).toEqual(['#2000', '#1000'])
  const updated = sessionRows(only, data, { ...options, local: [{ ...a, updatedAt: 8 }, b] }).rows
  expect(updated.map(row => row.s.id)).toEqual([a.id, b.id])
  expect(hints(updated)).toEqual(hints(first))
  expect(first.map(row => row.name)).toEqual([topic, topic])
  expect(updated.every(row => !row.hint.includes(row.s.birth))).toBe(true)
  expect(window.localStorage.length).toBe(0)
})

it('distinguishes duplicate UUIDs by folder, names and pinned siblings with a minimum of public context', () => {
  const list = sessionRows(project, data, options)
  expect(hints(list.rows)).toEqual({
    ['local/' + a.id]: 'North · #1000', ['local/' + b.id]: 'North · #2000', ['other/' + a.id]: 'South',
  })
  const group = { ...project, folders: [{ ...local, name: 'Server', pinnedSessions: [{ id: a.id, birth: a.birth }] },
    { ...remote, name: 'Client' }] }
  const pinned = sessionRows(group, data, options).rows
  expect(pinned[0]).toMatchObject({ pinned: true, s: a, hint: 'Server · #1000' })
  expect(pinned.find(row => row.folder.id === remote.id).hint).toBe('Client')
  expect(sessionRows(group, data, { ...options, query: 'client' }).rows[0]).not.toHaveProperty('hint')
})

it('does not count archived or side conversations or near matches, or leak home paths for identical names', () => {
  const hidden = session('hidden')
  const side = session(sideSessionId('b'.repeat(64)))
  const folder = { ...remote, archived: [{ id: hidden.id, birth: hidden.birth }] }
  const visible = sessionRows({ ...project, folders: [local, folder] },
    new Map([[folder.id, { sessions: [side, hidden, session('other', 4, 'Readme.md')] }]]),
    { ...options, local: [a] }).rows
  expect(visible.map(row => row.name)).toEqual(['Readme.md', topic])
  expect(visible.some(row => Object.hasOwn(row, 'hint'))).toBe(false)
  const privateFolders = [{ ...local, path: 'C:\\Users\\PersonA\\books' }, { ...remote, path: '/home/PersonB/books' }]
  const peers = sessionRows({ ...project, folders: privateFolders }, data, { ...options, local: [a] }).rows
  expect(new Set(peers.map(row => row.hint)).size).toBe(2)
  for (const row of peers) expect(row.hint).not.toMatch(/Person|Users|home|[\\/]/)
  const different = sessionRows({ ...project, folders: privateFolders }, data, { ...options, local: [b] }).rows
  expect(different.map(row => row.hint)).toEqual(['books · #2000', 'books · #1000'])
})

it('keeps the original menu, drag identity, selected state, unread and busy signals on narrow rows', async () => {
  const menu = { references: true, sessionMenu: vi.fn() }
  const drag = vi.fn(), choose = vi.fn()
  const nav = {
    tree: {}, pickConversation: vi.fn(),
    activity: { status: (_, id) => id === b.id ? { running: true, unread: 'turn/end' } : { waiting: 'approval/pending' } },
  }
  const list = sessionRows(project, data, options)
  await act(async () => root.render(<ComposerDrag.Provider value={drag}>
    <SessionList nav={nav} project={project} list={list} current={a.id} choose={choose} close={() => {}} menu={menu} />
  </ComposerDrag.Provider>))
  const target = (folder, item) => document.querySelector('[data-folder-id="' + folder.id + '"][data-session-id="' + item.id + '"]')
  const current = target(local, a), working = target(local, b), sibling = target(remote, a)
  expect(current.getAttribute('aria-current')).toBe('page')
  expect(current.querySelector('[aria-label="待核準"]')).toBeTruthy()
  expect(working.querySelector('[aria-label="執行中"]')).toBeTruthy()
  expect(working.querySelector('[aria-label="新回覆"]')).toBeTruthy()
  expect(working.title).toContain(topic + ' · North · #2000')
  expect(working.querySelector('span').textContent).toBe(topic)
  expect(working.querySelector('small').textContent).toBe('North · #2000')
  expect(window.getComputedStyle(working.querySelector('small')).textOverflow).toBe('ellipsis')
  expect(window.getComputedStyle(working).display).toBe('grid')
  expect(sibling.hasAttribute('aria-current')).toBe(false)
  await act(async () => {
    working.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }))
    working.nextElementSibling.click()
    working.click()
    sibling.click()
  })
  expect(working.nextElementSibling.getAttribute('aria-label')).toContain(topic + ' · North · #2000')
  expect(drag.mock.calls[0][1].target).toEqual({ folderId: local.id, sessionId: b.id, birth: b.birth })
  expect(drag.mock.calls[0][2]).toBe(topic)
  expect(menu.sessionMenu.mock.calls[0][2]).toMatchObject({ name: topic, s: b, folder: local })
  expect(choose).toHaveBeenCalledExactlyOnceWith(b.id)
  expect(nav.pickConversation).toHaveBeenCalledExactlyOnceWith(remote, a.id)
})

it('leaves a unique visible title unchanged when its peer is folded, and shows both hints on expansion', async () => {
  const only = { ...project, folders: [local] }
  const sessions = [b, ...Array.from({ length: 5 }, (_, i) => session('s' + i, 1, 'Other ' + i)), a]
  const list = sessionRows(only, data, { ...options, local: sessions,
    label: id => sessions.find(row => row.id === id).title })
  await act(async () => root.render(<SessionList nav={{ tree: {} }} project={only} list={list}
    choose={vi.fn()} close={vi.fn()} menu={{ sessionMenu: vi.fn() }} />))
  const first = document.querySelector('[data-session-id]')
  expect(first.textContent).toBe(topic)
  expect(first.title).toBe(topic)
  expect(first.nextElementSibling.getAttribute('aria-label')).toBe('對話選項 ' + topic)
  expect(document.querySelector('.neo-session-hint')).toBeNull()
  await act(async () => document.querySelector('.neo-nav-more-rows').click())
  expect([...document.querySelectorAll('.neo-session-hint')].map(el => el.textContent)).toEqual(['#2000', '#1000'])
})
