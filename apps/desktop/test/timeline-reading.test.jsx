import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AttachmentTimeline } from '../src/AttachmentTimeline.jsx'
import { timelineRows } from '../src/view.mjs'
import { setLanguage } from '../src/ui-language.mjs'
import { keyAction } from '../src/workbench-commands.mjs'

// Run the retained component and its real virtualizer without generating
// desktop assets. Message formatting is immaterial to the row geometry.
vi.mock('../build/retained.mjs', async () => {
  const { readFile } = await import('node:fs/promises')
  const { createRequire } = await import('node:module')
  const { Script } = await import('node:vm')
  const { transform } = await import('esbuild')
  const stages = await import('../../../baseline/packages/desktop/src/renderer/session/work-stages.ts')
  const groups = await import('../../../baseline/packages/desktop/src/renderer/session/activity-groups.ts')
  const { ui } = await import('../src/ui-language.mjs')
  const file = new URL('../../../baseline/packages/desktop/src/renderer/session/Timeline.tsx', import.meta.url)
  const { code } = await transform(await readFile(file, 'utf8'), { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
  const module = {}, load = createRequire(import.meta.url)
  const dependencies = {
    './activity-groups.ts': groups, './work-stages.ts': stages,
    '../design/i18n.ts': { useText: () => ui, useLocale: () => 'zh-Hant' },
    './tool-text.ts': { useToolText: () => ui },
    './MessageActions.tsx': { MessageActions: () => null },
    'react-markdown': ({ children }) => children,
  }
  new Script(code).runInNewContext({
    module, get window() { return globalThis.window },
    requestAnimationFrame: fn => window.requestAnimationFrame(fn),
    cancelAnimationFrame: id => window.cancelAnimationFrame(id),
    require: id => dependencies[id] ?? (id.startsWith('.') || id === 'remark-gfm' ? {} : load(id)),
  })
  return { ...module.exports, ...groups }
})

const query = selector => document.querySelector(selector)
const area = () => query('.timeline')
const row = id => query('[data-row-id="' + id + '"]')
const offset = id => row(id)?.getBoundingClientRect().top - area().getBoundingClientRect().top
const bottom = () => area().scrollHeight - area().clientHeight
const tick = () => act(async () => vi.advanceTimersByTimeAsync(25))
const scope = (id, surface = 'main', birth = 'birth') => JSON.stringify(['workspace', id, birth, surface])
const turns = (n, start = 1) => Array.from({ length: n }, (_, index) => {
  const revision = start + index * 3
  const inputId = 'turn-' + revision
  return [
    { type: 'input/admitted', inputId, origin: { kind: 'human' }, text: 'private question ' + revision },
    { type: 'turn/start', inputId },
    { type: 'turn/end', inputId, start: revision + 1, answer: 'private answer ' + revision },
  ].map((fact, i) => ({ revision: revision + i, historyAnchor: revision + i + '.digest', fact }))
}).flat()
const data = turns(40)
const bridge = { onEvent: () => () => {}, request: async () => [] }
let dom, root, memory, navigation, open
const render = (key, records = data, extra) => act(async () => root.render(
  <AttachmentTimeline key={key} sessionId="main" bridge={bridge} rows={timelineRows(records)}
    readingScope={key} readingMemory={memory} records={records} readingNavigation={navigation}
    onReadingHistory={open} {...extra} />,
))
const command = async (name, ...args) => {
  await act(async () => { navigation.current[name](...args) })
  await tick()
}
async function read(top) {
  await act(async () => {
    area().dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, deltaY: top - area().scrollTop }))
    area().scrollTop = top
    area().dispatchEvent(new window.Event('scroll'))
  })
  await tick()
}

beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'https://fixture.invalid/' })
  const { window } = dom
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('localStorage', window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  window.requestAnimationFrame = fn => setTimeout(fn, 1)
  window.cancelAnimationFrame = clearTimeout
  vi.stubGlobal('requestAnimationFrame', window.requestAnimationFrame)
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  const proto = window.HTMLElement.prototype
  Object.defineProperties(proto, {
    offsetWidth: { get() { return 296 } },
    offsetHeight: { configurable: true, get() { return this.closest('[hidden]') ? 0 : this.classList.contains('timeline') ? 168 : 56 } },
    clientHeight: { get() { return this.offsetHeight } },
    scrollHeight: { configurable: true, get() { return Number.parseInt(this.firstElementChild?.style.height || 0) + 20 } },
  })
  proto.getBoundingClientRect = function () {
    const height = this.offsetHeight
    const y = Number.parseInt(this.style.transform.match(/\d+/)?.[0] || '0')
    const top = this.classList.contains('timeline-row') ? 40 + y - this.closest('.timeline').scrollTop : 30
    return { top, height, bottom: top + height, width: this.offsetWidth }
  }
  proto.scrollTo = function ({ top }) {
    const y = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, top))
    if (this.scrollTop === y) return
    this.scrollTop = y
    setTimeout(() => this.dispatchEvent(new window.Event('scroll')), 0)
  }
  const { createRoot } = await import('react-dom/client')
  root = createRoot(query('main'))
  memory = new Map()
  navigation = { current: null }
  open = vi.fn()
})
afterEach(async () => {
  try {
    await act(async () => root.unmount())
    expect(navigation.current).toBeNull()
  } finally {
    setLanguage('zh-Hant')
    vi.useRealTimers()
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

// An inactive Chromium renderer can run the initial follow frame and apply
// scrollTop, but not deliver its scroll event or another frame after reload.
function singleFrame() {
  const frames = new Map()
  let id = 0
  window.requestAnimationFrame = fn => { frames.set(++id, fn); return id }
  window.cancelAnimationFrame = key => frames.delete(key)
  const proto = window.HTMLElement.prototype
  Object.defineProperties(proto, {
    offsetHeight: { get() { return this.classList.contains('timeline') ? 589 : this.dataset.index % 2 ? 1000 : 81 } },
    scrollHeight: { get() { return Number.parseInt(this.firstElementChild?.style.height || 0) + 22 } },
  })
  proto.scrollTo = function ({ top }) {
    this.scrollTop = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, top))
  }
  const scroll = vi.fn()
  document.addEventListener('scroll', scroll, true)
  return async () => {
    expect(frames.size).toBe(1)
    const [run] = frames.values()
    frames.clear()
    await act(async () => run())
    expect(scroll).not.toHaveBeenCalled()
    expect(frames.size).toBe(0)
  }
}

it('mounts the end of a reopened timeline with only one frame and no scroll event', async () => {
  const frame = singleFrame()
  await render(scope('A'), turns(7))
  expect(row('message:21')).toBeNull()
  await frame()
  expect(area().scrollTop).toBe(7000)
  expect(area().scrollTop).toBe(bottom())
  expect(offset('message:21')).toBe(-423)
  expect(query('.timeline-latest')).toBeNull()
})

it.each(['wheel', 'pointerdown'])('a %s gesture cancels the pending follow frame during a live turn', async type => {
  const frame = singleFrame()
  await render(scope('A'), turns(7).slice(0, -1), { running: true })
  await act(async () => {
    area().dispatchEvent(type === 'wheel' ? new window.WheelEvent(type, { bubbles: true, deltaY: -20 })
      : new window.MouseEvent(type, { bubbles: true }))
    area().scrollTop = 200
  })
  await frame()
  expect(area().scrollTop).toBe(200)
  expect(query('.timeline-latest')).not.toBeNull()
})

it('restores the partially read row after switching and prepending, then follows only on request', async () => {
  const a = scope('A'), b = scope('B')
  await render(a, data.slice(12))
  await tick()
  expect(area().scrollTop).toBe(bottom())
  await read(56 * 35 + 27)
  expect(offset('message:66')).toBe(-17)
  expect(memory.size).toBe(0)
  await render(b)
  await tick()
  expect(memory.get(a)).toMatchObject({ id: 'message:66', anchor: '66.digest', top: -17 })
  expect(JSON.stringify([...memory])).not.toContain('private')
  expect(localStorage.length).toBe(0)
  expect(area().scrollTop).toBe(bottom())
  await render(a)
  await tick()
  expect(offset('message:66')).toBe(-17)
  expect(query('[data-search-target]')).toBeNull()
  expect(query('[aria-current="step"]')).toBeNull()
  await render(a, turns(42))
  await tick()
  expect(offset('message:66')).toBe(-17)
  await act(async () => query('.timeline-latest').click())
  await tick()
  expect(area().scrollTop).toBe(bottom())
  await render(b)
  await render(a, turns(44))
  await tick()
  expect(memory.has(a)).toBe(false)
  expect(area().scrollTop).toBe(bottom())
})

it('steps between human prompts, supports repeated jumps and lets manual scrolling win', async () => {
  const records = turns(20)
  records.at(-3).fact.origin = { kind: 'host' }
  records.at(-6).fact.origin = { kind: 'goal' }
  records.at(-9).fact = { type: 'steer/admitted', inputId: 'turn-49', text: 'steered', steerId: 's' }
  await render(scope('A'), records)
  await tick()
  await command('step', -1)
  expect(offset('message:49')).toBe(8)
  expect(query('[aria-current="step"]')).toBe(row('message:49'))
  await command('step', -1)
  expect(offset('message:46')).toBe(8)
  await command('step', 1)
  expect(offset('message:49')).toBe(8)
  await command('step', 1)
  expect(area().scrollTop).toBe(bottom())
  expect(query('[aria-current="step"]')).toBeNull()
  await command('jump', 'message:3')
  expect(offset('message:3')).toBe(8)
  await read(900)
  await command('jump', 'message:3')
  expect(offset('message:3')).toBe(8)
  await act(async () => { navigation.current.jump('message:49') })
  await read(720)
  expect(area().scrollTop).toBe(720)
  await read(bottom())
  await render(scope('A'), turns(21))
  await tick()
  expect(area().scrollTop).toBe(bottom())
})

it('uses the original earlier admission for prompt navigation and reading bookmarks', async () => {
  const key = scope('queued')
  const promptAdmission = turns(1, 3)[0]
  const records = [
    ...turns(4, 8),
    { revision: 20, historyAnchor: '20.digest', fact: { type: 'turn/start', inputId: 'turn-3' }, promptAdmission },
    { revision: 21, historyAnchor: '21.digest', fact: { type: 'turn/end', inputId: 'turn-3', start: 20, answer: 'Done' } },
    ...turns(5, 22),
  ]
  await render(key, records)
  await tick()
  await command('jump', 'message:22')
  await command('step', -1)
  expect(query('[aria-current="step"]')).toBe(row('message:3'))
  expect(offset('message:3')).toBe(8)
  await read(area().scrollTop + 18)
  await render(scope('other'))
  await tick()
  expect(memory.get(key)).toMatchObject({ id: 'message:3', revision: 3, anchor: '3.digest' })
  const earlier = vi.fn()
  await render(key, records, { history: { earlier, loading: false } })
  await tick()
  expect(offset('message:3')).toBe(-10)
  expect(earlier).not.toHaveBeenCalled()
})

it('isolates side chats, branches, generation changes and anchored history, with a single shortcut for deep history', async () => {
  const a = scope('A')
  memory.set(a, { id: 'message:3', top: -4, revision: 3, anchor: '3.digest' })
  const earlier = vi.fn()
  const options = { history: { earlier } }
  for (const key of [scope('A', 'side'), scope('branch'), scope('A', 'main', 'new')]) {
    await render(key, data.slice(72), options)
    await tick()
    expect(area().scrollTop).toBe(bottom())
    expect(query('.neo-reading-history')).toBeNull()
  }
  await render('history', data, { readingScope: undefined, historical: true, targetSeq: 6 })
  await tick()
  expect(navigation.current).toBeNull()
  expect(query('[data-search-target]').dataset.rowId).toBe('message:6')
  for (const [locale, text] of [['zh-Hant', '回到上次閱讀位置'], ['zh-Hans', '回到上次阅读位置'], ['en', 'Back to where you left off']]) {
    setLanguage(locale)
    await render(a, data.slice(72), options)
    await tick()
    expect(query('.neo-reading-history button').textContent).toBe(text)
  }
  expect(earlier).not.toHaveBeenCalled()
  await act(async () => query('.neo-reading-history button').click())
  expect(open).toHaveBeenCalledExactlyOnceWith('3.digest')
  await act(async () => query('.neo-reading-history button:last-child').click())
  expect(query('.neo-reading-history')).toBeNull()
  expect(memory.has(a)).toBe(false)
})

it('restores a bookmark on the previous page once and respects an explicit jump during a late page load', async () => {
  const key = scope('A')
  const earlier = vi.fn()
  const options = loading => ({ history: { earlier, loading } })
  const save = () => memory.set(key, { id: 'message:33', top: -12, revision: 33, anchor: '33.digest' })
  save()
  await render(key, data.slice(60), options(false))
  await render(key, data.slice(60), options(true))
  await tick()
  await render(key, data)
  await tick()
  expect(earlier).toHaveBeenCalledOnce()
  expect(offset('message:33')).toBe(-12)
  await render(scope('B'))
  save()
  await render(key, data.slice(60), options(false))
  await render(key, data.slice(60), options(true))
  await tick()
  await command('jump', 'message:87')
  expect(offset('message:87')).toBe(8)
  await render(key, data)
  await tick()
  expect(offset('message:87')).toBe(8)
  expect(earlier).toHaveBeenCalledTimes(2)
})

it('loads at most one older page per previous-prompt action and resumes from the end after Latest', async () => {
  const key = scope('A')
  const earlier = vi.fn()
  const options = loading => ({ history: { earlier, loading } })
  await render(key, data.slice(60), options(false))
  await tick()
  await command('jump', 'message:61')
  await command('step', -1)
  await render(key, data.slice(60), options(true))
  await command('step', -1)
  await render(key, data, options(false))
  await tick()
  expect(earlier).toHaveBeenCalledOnce()
  expect(offset('message:58')).toBe(8)
  await act(async () => query('.timeline-latest').click())
  await tick()
  expect(area().scrollTop).toBe(bottom())
  expect(query('[aria-current="step"]')).toBeNull()
  await command('step', -1)
  expect(query('[aria-current="step"]')?.dataset.rowId).toBe('message:118')
  expect(area().scrollTop).toBe(bottom())
})

it('waits for a visible viewport and never stores a zero-height reading sample', async () => {
  // Both the virtualizer (ownerDocument.defaultView) and the reader
  // (globalThis) must be notified that the viewport is visible again.
  const listeners = new Set()
  window.ResizeObserver = class {
    constructor(callback) { this.callback = callback }
    observe(target) { if (target.classList.contains('timeline')) listeners.add(this.callback) }
    unobserve() { listeners.delete(this.callback) }
    disconnect() { listeners.delete(this.callback) }
  }
  vi.stubGlobal('ResizeObserver', window.ResizeObserver)
  const key = scope('A')
  await render(key)
  await tick()
  await read(56 * 35 + 27)
  expect(offset('message:54')).toBe(-17)
  query('main').hidden = true
  await render(scope('B'))
  expect(memory.get(key)).toMatchObject({ id: 'message:54', top: -17 })
  await render(key)
  await tick()
  const listenersBefore = listeners.size
  expect(listenersBefore).toBeGreaterThan(1)
  query('main').hidden = false
  await act(async () => { for (const notify of listeners) notify([{ target: area() }]) })
  await tick()
  expect(offset('message:54')).toBe(-17)
  expect(listeners.size).toBe(listenersBefore - 1)
})

it('rejects a different event with the same revision and caps window memory', async () => {
  const key = scope('A')
  memory.set(key, { id: 'message:33', top: -12, revision: 33, anchor: '33.old' })
  await render(key)
  await tick()
  expect(area().scrollTop).toBe(bottom())
  expect(open).not.toHaveBeenCalled()
  memory.clear()
  for (let i = 0; i < 200; i++) memory.set('old-' + i, {})
  await read(56 * 35 + 27)
  await render(scope('B'))
  expect(memory.size).toBe(200)
  expect(memory.has('old-0')).toBe(false)
  expect(memory.has(key)).toBe(true)
})

it('still reveals the saved row if the reopened content has become shorter than the original offset', async () => {
  const key = scope('A')
  memory.set(key, { id: 'message:33', top: -400, revision: 33, anchor: '33.digest' })
  await render(key)
  await tick()
  expect(offset('message:33')).toBe(8)
})

it('keeps prompt shortcuts out of IME and text entry, apart from the workbench composer', () => {
  const input = document.createElement('input')
  for (const [code, action] of [['BracketLeft', 'previousPrompt'], ['BracketRight', 'nextPrompt']]) {
    const key = { code, ctrlKey: true, altKey: true }
    expect(keyAction(key)).toBe(action)
    expect(keyAction({ ...key, ctrlKey: false, metaKey: true })).toBe(action)
    expect(keyAction({ ...key, isComposing: true })).toBeUndefined()
    expect(keyAction({ ...key, keyCode: 229 })).toBeUndefined()
    expect(keyAction({ ...key, target: input })).toBeUndefined()
    expect(keyAction({ ...key, target: input }, true)).toBe(action)
  }
})
