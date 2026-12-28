import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RowMenu, useSidebarMenu } from '../src/SidebarMenu.jsx'

vi.mock('../build/retained.mjs', () => ({ SettingsDialog: () => null }))

let root, anchor, writeText
const find = selector => document.querySelector(selector)
const item = text => [...document.querySelectorAll('[role=menuitem]')].find(node => node.textContent === text)
const key = (name, options = {}) => act(async () => {
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...options }))
})

beforeEach(async () => {
  const dom = new JSDOM('<button id="anchor"></button><main></main>', { url: 'https://fixture.invalid' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  writeText = vi.fn()
  vi.stubGlobal('navigator', Object.assign(window.navigator, { clipboard: { writeText } }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../src/sidebar-navigation.css', import.meta.url), 'utf8')
  document.head.append(style)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(find('main'))
  anchor = find('#anchor')
})

afterEach(async () => {
  await act(async () => root?.unmount())
  window.close()
  vi.unstubAllGlobals()
})

async function show(run = vi.fn(), point, valid) {
  const menu = { anchor, label: '選單', point, valid, items: [
    ['Unavailable', null, null], ['Top', null, vi.fn()], ['Other', null, null, true], ['Bottom', null, run],
  ] }
  function Popup() {
    const [open, set] = React.useState(true)
    return open && <RowMenu menu={menu} dismiss={() => set(false)} />
  }
  await act(async () => root.render(<Popup />))
}

it('fits a short viewport, keeps the active option in view and ignores internal scrolling', async () => {
  Object.assign(window, { innerWidth: 200, innerHeight: 140 })
  Object.defineProperties(window.HTMLElement.prototype, { offsetWidth: { value: 185 }, offsetHeight: { value: 114 } })
  const run = vi.fn()
  await show(run, { x: 197, y: 128 })
  const menu = find('[role=menu]')
  expect(menu.style.left).toBe('9px')
  expect(menu.style.top).toBe('11px')
  expect(window.getComputedStyle(menu).overflow).toBe('hidden auto')
  expect(document.activeElement).toBe(item('Top'))
  menu.getBoundingClientRect = () => ({ top: 11, bottom: 125 })
  item('Bottom').getBoundingClientRect = () => ({ top: 145, bottom: 180 })
  await key('ArrowUp')
  expect(document.activeElement).toBe(item('Bottom'))
  expect(menu.scrollTop).toBe(55)
  await act(async () => menu.dispatchEvent(new window.Event('scroll')))
  await key('ArrowDown')
  expect(document.activeElement).toBe(item('Top'))
  await key('End')
  await key('Enter', { isComposing: true })
  await key('Enter', { repeat: true })
  expect(run).not.toHaveBeenCalled()
  await key(' ')
  expect(run).toHaveBeenCalledTimes(1)
  expect(document.activeElement).toBe(anchor)
  expect(find('[role=menu]')).toBeNull()
})

it('returns focus to its anchor on Escape and dismisses on outside scroll or focus', async () => {
  await show()
  await key('End')
  await key('Home')
  expect(document.activeElement).toBe(item('Top'))
  await key('Escape')
  expect(document.activeElement).toBe(anchor)
  expect(find('[role=menu]')).toBeNull()
  await show()
  await act(async () => document.dispatchEvent(new window.Event('scroll')))
  expect(find('[role=menu]')).toBeNull()
  await show()
  const outside = document.body.appendChild(document.createElement('button'))
  await act(async () => outside.focus())
  expect(find('[role=menu]')).toBeNull()
  expect(document.activeElement).toBe(outside)
})

it('cannot run through a disabled or detached row, even before the mutation observer runs', async () => {
  const run = vi.fn()
  await show(run)
  await act(async () => {
    anchor.disabled = true
    item('Bottom').click()
  })
  expect(run).not.toHaveBeenCalled()
  expect(find('[role=menu]')).toBeNull()
  anchor.disabled = false
  await show(run)
  await act(async () => anchor.remove())
  expect(find('[role=menu]')).toBeNull()
  await show(run)
  expect(find('[role=menu]')).toBeNull()
})

it('checks the original selection before any focus change can clear a newer one', async () => {
  const run = vi.fn()
  let matches = true
  await show(run, null, () => matches)
  matches = false
  const focus = vi.spyOn(anchor, 'focus')
  await act(async () => item('Bottom').click())
  expect(find('[role=menu]')).toBeNull()
  expect(focus).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})

it('copies the conversation title and public ID separately and keeps running-session restrictions', async () => {
  const nav = { edit: vi.fn() }
  const folder = { id: 'fixture' }
  const row = {
    name: 'Same title', hint: 'docs', running: true, folder,
    s: { id: 'public-session', birth: 'internal-only' },
  }
  function Sidebar() {
    const menu = useSidebarMenu({ nav })
    return <>
      <button id="more" onClick={e => menu.sessionMenu(e, { folders: [folder] }, row, 'row')}>More</button>
      {menu.popup}{menu.notice}
    </>
  }
  await act(async () => root.render(<Sidebar />))
  for (const label of ['複製對話名稱', '複製對話 ID']) {
    await act(async () => find('#more').click())
    expect(item('封存對話')).toBeUndefined()
    await act(async () => item(label).click())
    expect(find('[role=status]').textContent).toBe('已複製')
  }
  expect(writeText.mock.calls).toEqual([['Same title'], ['public-session']])
  writeText.mockRejectedValueOnce(new Error('clipboard details'))
  await act(async () => find('#more').click())
  await act(async () => item('複製對話 ID').click())
  expect(find('[role=alert]').textContent).toContain('剪貼簿不可用')
  expect(nav.edit).not.toHaveBeenCalled()
})
