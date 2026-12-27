import { JSDOM } from 'jsdom'
import React, { act, useRef, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadedPrompts } from '../src/composer-history.mjs'
import { FileComposer } from '../src/FileComposer.jsx'
import { setLanguage } from '../src/ui-language.mjs'

const prompt = (revision, text, extra = {}) => {
  const inputId = 'prompt-' + revision
  return [
    { revision, fact: { type: 'input/admitted', inputId, origin: { kind: 'human' }, text, ...extra } },
    { revision: revision + 1, fact: { type: 'turn/start', inputId } },
  ]
}
const history = { scope: 'workspace', sessionId: 'main', birth: 'birth',
  records: [...prompt(4, 'First'), ...prompt(7, 'Second\n@file')] }
const bridge = { request: vi.fn(async () => ({ items: [] })) }
const send = vi.fn(), alternateSend = vi.fn(), command = vi.fn()
let dom, root
beforeEach(async () => {
  vi.clearAllMocks()
  dom = new JSDOM('<main></main>', { url: 'https://desktop.invalid/' })
  vi.stubGlobal('window', dom.window)
  for (const name of ['document', 'localStorage', 'innerHeight', 'innerWidth']) vi.stubGlobal(name, window[name])
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
})
afterEach(async () => {
  await act(async () => root.unmount())
  setLanguage('zh-Hant')
  dom.window.close()
  vi.unstubAllGlobals()
})

function Composer({ initial = '', ...props }) {
  const [text, onChange] = useState(initial)
  return <FileComposer editor={useRef(null)} bridge={bridge} sessionId="main" history={history}
    text={text} onChange={onChange} command={command} send={send} alternateSend={alternateSend} {...props} />
}
const field = () => document.querySelector('textarea')
async function render(props) {
  await act(async () => root.render(<Composer {...props} />))
  await act(async () => field().focus())
}
const type = value => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field(), value)
  field().dispatchEvent(new window.Event('input', { bubbles: true }))
})
async function press(key, options = {}) {
  const event = new window.KeyboardEvent('keydown', { key, cancelable: true, bubbles: true, ...options })
  await act(async () => field().dispatchEvent(event))
  return event.defaultPrevented
}

it('uses only started human inputs, without attachment data, system turns or queued controls', () => {
  const [cancelled] = prompt(25, 'Cancelled')
  const [queued] = prompt(27, 'Queued')
  const rows = [
    ...prompt(1, 'Read this', { references: [{ text: 'File body' }], images: [{ name: 'secret.png' }] }),
    ...prompt(4, 'Internal', { origin: { kind: 'host', purpose: 'teammate' } }),
    ...prompt(7, 'Goal round', { origin: { kind: 'goal' } }),
    ...prompt(10, 'Legacy', { origin: undefined }),
    ...prompt(13, '  /compact summary'),
    ...prompt(16, '  '),
    ...prompt(19, 'Read this'),
    ...prompt(22, 'Line 1\r\nLine 2'),
    cancelled, { revision: 26, fact: { type: 'input/cancelled', inputId: cancelled.fact.inputId } }, queued,
    { revision: 28, fact: { type: 'steer/admitted', origin: { kind: 'human' }, text: 'Updated goal' } },
  ]
  expect(loadedPrompts(rows)).toEqual([
    { text: 'Line 1\nLine 2', admissions: [22] },
    { text: 'Read this', admissions: [19, 1] },
  ])
})

it('recalls in actual start order across a queue boundary and keeps the same cursor after prepending', async () => {
  const [early, start] = prompt(3, 'Earlier admission')
  const [delayed, next] = prompt(4, 'Other prompt')
  const page = [
    { ...next, revision: 8, promptAdmission: delayed },
    { ...start, revision: 10, promptAdmission: early },
  ]
  await render({ history: { ...history, records: page } })
  await press('ArrowUp')
  expect(field().value).toBe('Earlier admission')
  await render({ history: { ...history, records: [early, delayed, ...page] } })
  await press('ArrowUp')
  expect(field().value).toBe('Other prompt')
  await press('ArrowUp')
  expect(field().value).toBe('Other prompt')
  await press('ArrowDown')
  expect(field().value).toBe('Earlier admission')
})

it('keeps the admission and caret across paging and repeated messages, then returns to the untouched draft', async () => {
  await render()
  await type('  ')
  expect(field().selectionStart).toBe(2)
  await press('ArrowUp')
  expect(field().value).toBe('Second\n@file')
  expect(field().selectionStart).toBe(field().value.length)
  expect(field().selectionEnd).toBe(field().value.length)
  expect(field().getAttribute('aria-description')).toContain('Esc')
  expect(document.querySelector('[role="listbox"]')).toBeNull()
  expect(bridge.request).not.toHaveBeenCalled()
  await render({ history: { ...history, records: [
    ...prompt(1, 'Earlier'), ...history.records, ...prompt(10, 'Second\n@file'), ...prompt(13, 'Later'),
  ] } })
  await press('ArrowUp')
  expect(field().value).toBe('First')
  await press('ArrowUp')
  expect(field().value).toBe('Earlier')
  await press('ArrowDown')
  await press('ArrowDown')
  await press('ArrowDown')
  expect(field().value).toBe('Later')
  await press('ArrowDown')
  expect(field().value).toBe('  ')
  await press('ArrowUp')
  expect(await press('Escape')).toBe(true)
  expect(field().value).toBe('  ')
  expect(send).not.toHaveBeenCalled()
  expect(alternateSend).not.toHaveBeenCalled()
})

it('leaves selected and edited multiline text alone, including after an applied draft change', async () => {
  await render()
  expect(await press('ArrowUp', { ctrlKey: true })).toBe(false)
  expect(await press('ArrowUp', { isComposing: true })).toBe(false)
  expect(await press('ArrowUp', { keyCode: 229 })).toBe(false)
  await press('ArrowUp')
  field().setSelectionRange(2, 2)
  expect(await press('ArrowUp')).toBe(false)
  field().setSelectionRange(2, field().value.length)
  expect(await press('ArrowDown')).toBe(false)
  await type('Second\nEdited')
  for (const key of ['ArrowUp', 'ArrowDown', 'Escape']) expect(await press(key)).toBe(false)
  expect(field().value).toBe('Second\nEdited')
})

it('invalidates a history walk on scope, session, birth, page loss or an attachment guard', async () => {
  for (const next of [null, { ...history, scope: 'other' }, { ...history, birth: 'changed' },
    { ...history, sessionId: 'side' }, { ...history, records: prompt(10, 'other') }]) {
    await render()
    await press('ArrowUp')
    await render({ history: next })
    expect(await press('Escape')).toBe(false)
    expect(await press('ArrowDown')).toBe(false)
    await type('')
  }
  await render({ history: null })
  expect(await press('ArrowUp')).toBe(false)
  expect(field().placeholder).not.toContain('↑')
  await render({ history, sessionId: 'side' })
  expect(await press('ArrowUp')).toBe(false)
})

it.each(['/', '@'])('keeps %s menu navigation and does not submit through its keyboard handler', async trigger => {
  await render()
  await type(trigger)
  expect(document.querySelector('[role="listbox"]')).not.toBeNull()
  expect(await press('ArrowUp')).toBe(true)
  expect(field().value).toBe(trigger)
  await press('Enter', { ctrlKey: true })
  await press('Enter', { metaKey: true })
  expect(await press('Enter', { shiftKey: true })).toBe(false)
  await press('Escape')
  expect(document.querySelector('[role="listbox"]')).toBeNull()
  expect(send).not.toHaveBeenCalled()
  expect(alternateSend).not.toHaveBeenCalled()
  expect(command).not.toHaveBeenCalled()
})

it('uses only a plain Ctrl or Cmd modifier for the optional alternative and leaves Shift+Enter native', async () => {
  await render({ initial: 'Follow up' })
  for (const options of [{ ctrlKey: true, repeat: true }, { metaKey: true, isComposing: true },
    { ctrlKey: true, keyCode: 229 }, { ctrlKey: true, altKey: true }, { ctrlKey: true, metaKey: true }])
    await press('Enter', options)
  expect(await press('Enter', { ctrlKey: true, shiftKey: true })).toBe(false)
  expect(await press('Enter', { shiftKey: true })).toBe(false)
  expect(send).not.toHaveBeenCalled()
  expect(alternateSend).not.toHaveBeenCalled()
  await press('Enter', { ctrlKey: true })
  await press('Enter', { metaKey: true })
  expect(alternateSend).toHaveBeenCalledTimes(2)
  expect(send).not.toHaveBeenCalled()
  await press('Enter')
  await render({ alternateSend: undefined })
  await press('Enter', { ctrlKey: true })
  expect(send).toHaveBeenCalledTimes(2)
  expect(alternateSend).toHaveBeenCalledTimes(2)
})

it.each([['zh-Hant', '歷史', '返回草稿'], ['zh-Hans', '历史', '返回草稿'], ['en', 'history', 'Return to draft']])(
  'advertises history only when available in %s', async (language, hint, exit) => {
    setLanguage(language)
    await render({ history: { ...history, records: [] } })
    expect(field().placeholder).not.toContain('↑')
    await render()
    expect(field().placeholder).toContain(hint)
    await press('ArrowUp')
    expect(document.querySelector('small').textContent).toContain(exit)
    await press('Escape')
    expect(document.querySelector('small')).toBeNull()
  },
)
