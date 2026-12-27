import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import { ModelPicker } from '../src/ModelPicker.jsx'
import { pickerStorageKey } from '../src/model-picker-preferences.mjs'
import { setLanguage } from '../src/ui-language.mjs'
import { WorkspaceStart } from '../src/WorkspaceStart.jsx'

vi.mock('../build/retained.mjs', () => import('../../../baseline/packages/desktop/src/renderer/design/foreground-escape.ts'))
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
  vi.restoreAllMocks()
  setLanguage('zh-Hant')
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
    search.focus()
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
const stars = () => [...document.querySelectorAll('.neo-model-star')]
const headings = () => [...document.querySelectorAll('.model-picker-group-title')].map(node => node.textContent)
const dismiss = () => act(async () => root.render(null))
const click = target => act(async () => target.click())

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
it('keeps Team controls out of the model picker', async () => {
  await picker([model], { manage: vi.fn() })
  const menu = document.querySelector('#neo-model-menu')
  expect(menu).toBeTruthy()
  expect(menu.querySelector('[role=switch], .neo-team-mode')).toBeNull()
})

it('stars one exact route and restores focus without selecting it or persisting private directory fields', async () => {
  const other = { ...model, profile: 'two', protocol: 'openai-responses',
    apiKey: 'private', baseURL: 'private', label: 'Private label', reasoningEffort: 'high' }
  const current = { ...model, reasoningEffort: 'max' }
  const choose = await picker([model, other], { current })
  await click(stars()[1])
  expect(choose).not.toHaveBeenCalled()
  expect(headings()).toEqual(['常用模型', 'ChatGPT 訂閱 (one)'])
  expect(document.activeElement).toBe(stars()[0])
  expect(stars()[0].getAttribute('aria-pressed')).toBe('true')
  expect(options().map(o => o.getAttribute('aria-pressed'))).toEqual(['false', 'true'])
  expect(options()[0].querySelector('small').textContent).toContain('ChatGPT 訂閱 (two)')
  expect(options()[0].querySelector('small').textContent).toContain(other.model)
  const coordinate = ['two', 'openai-responses', other.model]
  expect(JSON.parse(localStorage.getItem(pickerStorageKey))).toEqual({ favorites: [coordinate], recent: [] })
  await click(options()[0])
  expect(choose).toHaveBeenCalledExactlyOnceWith(other)
  await dismiss()
  const reopened = await picker([model, other], { current })
  expect(reopened).not.toHaveBeenCalled()
  expect(options()).toHaveLength(2)
  expect(headings()).toEqual(['常用模型', 'ChatGPT 訂閱 (one)'])
  await click(stars()[0])
  expect(headings()).toEqual(['最近選用', 'ChatGPT 訂閱 (one)'])
  expect(document.activeElement).toBe(stars()[0])
  expect(JSON.parse(localStorage.getItem(pickerStorageKey))).toEqual({ favorites: [], recent: [coordinate] })
})

it('shows the last five distinct explicit choices and never revives a missing or changed route', async () => {
  const catalog = Array.from({ length: 7 }, (_, i) => ({ profile: 'lab', protocol: 'gemini', model: 'm' + i }))
  await picker(catalog)
  for (const i of [0, 1, 2, 3, 4, 5, 3]) await click(options()[i])
  await dismiss()
  const choose = await picker(catalog)
  expect(headings()).toEqual(['最近選用', 'lab'])
  expect(options().map(o => o.firstChild.firstChild.textContent)).toEqual(['m3', 'm5', 'm4', 'm2', 'm1', 'm0', 'm6'])
  expect(choose).not.toHaveBeenCalled()
  await click(stars()[0])
  await dismiss()
  await picker([{ ...catalog[3], protocol: 'openai-compatible' }, catalog[6]])
  expect(headings()).toEqual(['lab'])
  expect(stars().every(s => s.getAttribute('aria-pressed') === 'false')).toBe(true)
  expect(options().every(o => o.getAttribute('aria-pressed') === 'false')).toBe(true)
})

it('searches each connection once, keeps ambiguous matches explicit and returns focus after clearing', async () => {
  const other = { ...model, profile: 'two' }
  const choose = await picker([model, other])
  await click(stars()[1])
  await type('gpt6.3')
  expect(headings()).toEqual(['ChatGPT 訂閱 (one)', 'ChatGPT 訂閱 (two)'])
  expect(options().map(o => o.querySelector('small').textContent)).toEqual(headings())
  await press('Enter')
  expect(choose).not.toHaveBeenCalled()
  await type('missing')
  expect(options()).toHaveLength(0)
  expect(document.querySelector('[role=status]').textContent).toBe('沒有符合的模型。')
  await press('Enter')
  expect(choose).not.toHaveBeenCalled()
  await click(document.querySelector('[aria-label="清除搜尋"]'))
  const input = document.querySelector('input')
  expect(input.value).toBe('')
  expect(document.activeElement).toBe(input)
  expect(headings()[0]).toBe('常用模型')
  await press('ArrowDown')
  expect(document.activeElement).toBe(options()[0])
  await press('End')
  expect(document.activeElement).toBe(options()[1])
  await press('Home')
  expect(document.activeElement).toBe(options()[0])
  await press('Enter')
  expect(choose).toHaveBeenCalledExactlyOnceWith(other)
})

it('does not act on IME keydown and always reopens with a fresh query', async () => {
  const close = vi.fn()
  const choose = await picker([model], { close })
  await type('astra')
  const input = document.querySelector('input')
  await act(async () => input.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true })))
  await press('Enter')
  await press('ArrowDown')
  await press('Escape')
  expect(document.activeElement).toBe(input)
  expect(choose).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
  await act(async () => {
    input.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true }))
    input.dispatchEvent(new window.KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
  })
  await press('Escape')
  expect(close).toHaveBeenCalledOnce()
  expect(document.activeElement).toBe(trigger.current)
  await dismiss()
  await picker([model])
  expect(document.querySelector('input').value).toBe('')
  expect(localStorage.getItem(pickerStorageKey)).toBeNull()
})

it('keeps effort selection independent of favorites and recent model choices', async () => {
  const chooseEffort = vi.fn()
  const choose = await picker([model], { kind: 'effort', current: { ...model, reasoningEffort: 'high' },
    levels: ['low', 'high', 'max'], chooseEffort })
  expect(stars()).toEqual([])
  expect(document.activeElement).toBe(options()[2])
  await press('ArrowDown')
  expect(chooseEffort).not.toHaveBeenCalled()
  await press('Enter')
  expect(chooseEffort).toHaveBeenCalledExactlyOnceWith('max')
  expect(choose).not.toHaveBeenCalled()
  expect(localStorage.getItem(pickerStorageKey)).toBeNull()
})

it('keeps selection usable when local preferences are malformed or unavailable', async () => {
  localStorage.setItem(pickerStorageKey, 'not-json')
  const choose = await picker([model])
  expect(options()).toHaveLength(1)
  vi.spyOn(window.Storage.prototype, 'setItem').mockImplementation(() => { throw Error('blocked') })
  await click(stars()[0])
  expect(document.querySelector('[role="alert"]').textContent).toBe('無法儲存常用模型。')
  expect(stars()[0].getAttribute('aria-pressed')).toBe('false')
  await click(options()[0])
  expect(choose).toHaveBeenCalledExactlyOnceWith(model)
})

it('identifies subscription routes without exposing the account identifier as a provider label', async () => {
  const profile = 'codex-sub-' + 'b'.repeat(16)
  const choose = await picker([{ ...model, profile, providerLabel: profile }])
  expect(headings()).toEqual(['ChatGPT 訂閱'])
  expect(options()[0].title).not.toContain(profile)
  expect(options()[0].getAttribute('aria-label')).not.toContain(profile)
  await type(profile)
  expect(options()).toHaveLength(0)
  expect(choose).not.toHaveBeenCalled()
})

it.each([['zh-Hant', '常用模型', '從常用模型移除'], ['zh-Hans', '常用模型', '从常用模型移除'],
  ['en', 'Favorites', 'Remove from favorites']])('localizes the quick group and action in %s', async (locale, title, action) => {
  setLanguage(locale)
  await picker([model])
  await click(stars()[0])
  expect(headings()).toEqual([title])
  expect(stars()[0].getAttribute('aria-label')).toBe(action)
  expect(stars()[0].getAttribute('aria-describedby')).toBe(options()[0].id)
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
