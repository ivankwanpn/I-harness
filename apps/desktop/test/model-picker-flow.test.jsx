import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import { ModelPicker } from '../src/ModelPicker.jsx'
import { WorkspaceStart } from '../src/WorkspaceStart.jsx'
import { TeamModeControl } from '../src/TeamModeControl.jsx'

vi.mock('../build/retained.mjs', () => ({ listenForegroundEscape: () => () => {} }))
let dom, root, trigger
beforeEach(async () => {
  dom = new JSDOM('<button id="model">Model</button><main></main>', { url: 'https://test.invalid' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
  trigger = { current: document.querySelector('#model') }
})
afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})
const model = {
  providerLabel: 'ChatGPT 訂閱',
  model: 'gpt-6.3-astra',
  label: 'GPT-6.3-Astra',
  profile: 'one',
}
async function picker(choices, props = {}) {
  const choose = vi.fn()
  await act(async () =>
    root.render(
      <ModelPicker
        kind="models"
        directory={{ choices }}
        trigger={trigger}
        close={vi.fn()}
        choose={choose}
        refresh={vi.fn()}
        {...props}
      />,
    ),
  )
  return choose
}
async function type(query) {
  const search = document.querySelector('input[type=search]')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(search, query)
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
async function press(key, composing = false) {
  await act(async () =>
    document.activeElement.dispatchEvent(
      new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing: composing }),
    ),
  )
}
const options = () => [...document.querySelectorAll('button[data-option]')]

it('matches full-width punctuation and whitespace across provider and version, without selecting during composition', async () => {
  const choose = await picker([model, { model: 'gpt-6.2-sol', profile: 'two' }])
  await type(' ６．３　ASTRA  ')
  expect(options().map((el) => el.textContent)).toEqual(['GPT-6.3-Astra'])
  await type('訂閱 6.3 astra')
  await press('Enter', true)
  expect(choose).not.toHaveBeenCalled()
  await press('Enter')
  expect(choose).toHaveBeenCalledWith(model)
  await type('63 astra')
  expect(options()).toHaveLength(0)
})
it('requires an explicit choice when names match on two routes', async () => {
  const other = { ...model, profile: 'two' }
  const choose = await picker([model, other])
  await type('6.3 astra')
  await press('Enter')
  expect(choose).not.toHaveBeenCalled()
  await press('ArrowUp')
  expect(document.activeElement).toBe(options()[1])
  await act(async () => document.activeElement.click())
  expect(choose).toHaveBeenCalledWith(other)
})
it('routes an unconfigured user to subscription or API setup and never dispatches an option on Enter', async () => {
  const manage = vi.fn()
  const choose = await picker([], { manage })
  await type('6.3 astra')
  await press('Enter')
  expect(choose).not.toHaveBeenCalled()
  const links = document.querySelectorAll('.neo-model-manage button')
  expect(links).toHaveLength(2)
  await act(async () => {
    for (const button of links) button.click()
  })
  expect(manage.mock.calls).toEqual([['coding-plans'], ['providers']])
})
it('exposes a single human Team switch and never a separate teammate or board mutation control', async () => {
  const request = vi.fn(async (kind, p) => ({ eligible: true, busy: false, enabled: p.enabled === true }))
  await picker([model], {
    manage: vi.fn(),
    team: <TeamModeControl bridge={{ request }} sessionId="one" view={{ birth: 'a' }} />,
  })
  expect(document.querySelectorAll('[role=switch]')).toHaveLength(1)
  expect(document.querySelector('[role=dialog]').textContent).toContain('Team 團隊協作')
  expect(request.mock.calls).toEqual([['teammates/mode/read', { sessionId: 'one' }]])
  await act(async () => document.querySelector('[role=switch]').click())
  expect(request).toHaveBeenCalledWith('teammates/mode', { sessionId: 'one', enabled: true })
  expect(request.mock.calls.some(([kind]) => kind.startsWith('team-board/'))).toBe(false)
})
it('opens the selected recent workspace by identity rather than the display name', async () => {
  const folders = [
    { id: 'a', path: 'C:/one/dev' },
    { id: 'b', path: 'C:/two/dev' },
  ]
  const open = vi.fn(),
    connect = vi.fn(),
    create = vi.fn()
  await act(async () =>
    root.render(
      <WorkspaceStart
        navigation={{ state: { folders, projects: [] }, open }}
        create={create}
        connect={connect}
      />,
    ),
  )
  await act(async () => document.querySelector('[title="C:/two/dev"]').click())
  expect(open).toHaveBeenCalledWith(folders[1])
  await act(async () => document.querySelector('.neo-start-actions button').click())
  expect(open).toHaveBeenLastCalledWith()
})
