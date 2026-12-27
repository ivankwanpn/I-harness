import { JSDOM } from 'jsdom'
import React, { act, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { usePanelDismiss, useProgressDisplay } from '../src/activity-panel.mjs'

let root, width, notify, bridge
const view = { sessionId: 'dedicated', birth: 'a'.repeat(64), headRevision: 2, workspaceEdits: true,
  live: { start: 2, inputId: 'one' }, records: [{ revision: 2, fact: { type: 'turn/start', inputId: 'one' } }] }
const first = { sessionId: view.sessionId, revision: 3, turn: view.live,
  items: [{ id: 'a', status: 'completed', content: 'first' }, { id: 'b', status: 'in_progress', content: 'second' }] }
function Chat({ current, blocked }) {
  const progress = useProgressDisplay(bridge, current, JSON.stringify([current.sessionId, current.birth]), blocked, current.agents)
  const panel = useRef(null)
  usePanelDismiss(panel, progress.trigger, progress.close, progress.visible && !progress.docked)
  return (
    <div ref={progress.thread}>
      <button id="toggle" ref={progress.trigger} onClick={progress.toggle} aria-expanded={progress.visible}
        data-running={Boolean(progress.running)} data-agents={progress.agentCount}>
        {progress.done}/{progress.total}
      </button>
      <aside hidden={!progress.visible} ref={panel}><button id="row">live</button></aside>
      <button id="outside">outside</button><div role="dialog"><button id="modal">modal</button></div>
    </div>
  )
}
const render = (current = view, blocked = false) => act(async () => root.render(<Chat current={current} blocked={blocked} />))
const adjust = (size) => act(async () => width([{ contentRect: { width: size } }]))
const element = (id) => document.getElementById(id)
const open = () => !document.querySelector('aside').hidden
const click = () => act(async () => element('toggle').click())
const key = (id, options = {}) => act(async () => {
  element(id).dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, ...options }))
})

beforeEach(() => {
  const { window } = new JSDOM('<main></main>')
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb) { width = cb }
    observe() {}
    disconnect() {}
  })
  root = createRoot(document.querySelector('main'))
  bridge = {
    request: vi.fn(async () => first),
    onEvent(listener) { notify = listener; return () => {} },
  }
})
afterEach(async () => {
  await act(async () => root.unmount())
  window.close()
  vi.unstubAllGlobals()
})
it('keeps the overlay out of a narrow transcript until requested, protects IME and modal input, and returns focus', async () => {
  await render()
  await adjust(810)
  expect(open()).toBe(false)
  expect(element('toggle').textContent).toBe('1/2')
  await click()
  expect(open()).toBe(true)
  await key('row', { isComposing: true })
  await key('modal')
  expect(open()).toBe(true)
  element('row').focus()
  await key('row')
  expect(open()).toBe(false)
  expect(document.activeElement).toBe(element('toggle'))
  await click()
  await act(async () => element('outside').dispatchEvent(new window.Event('pointerdown', { bubbles: true })))
  expect(open()).toBe(false)
  await click()
  await render(view, true)
  await render()
  expect(open()).toBe(false)
  expect(bridge.request.mock.calls).toEqual([['todos', { sessionId: view.sessionId, birth: view.birth }]])
})

it('keeps a manual dismissal through narrow and wide layouts until the user reopens progress', async () => {
  await render()
  await adjust(1260)
  expect(open()).toBe(true)
  await click()
  expect(open()).toBe(false)
  await render({ ...view, unrelated: 1 })
  expect(open()).toBe(false)
  await adjust(880)
  expect(open()).toBe(false)
  await adjust(1300)
  expect(open()).toBe(false)
  await click()
  expect(open()).toBe(true)
  await adjust(810)
  expect(open()).toBe(true)
  await render(view, true)
  await render()
  expect(open()).toBe(false)
})

it('keeps automatically opened progress visible after completion until dismissed', async () => {
  await render()
  await adjust(1259)
  expect(open()).toBe(false)
  await adjust(1260)
  expect(open()).toBe(true)
  await adjust(880)
  expect(open()).toBe(false)
  await adjust(1300)
  expect(open()).toBe(true)
  await act(async () => notify({
    type: 'todos/changed', sessionId: view.sessionId, birth: view.birth,
    snapshot: { ...first, revision: 4, items: first.items.map((r) => ({ ...r, status: 'completed' })) },
  }))
  expect(open()).toBe(true)
  expect(element('toggle').dataset.running).toBe('false')
  expect(element('toggle').textContent).toBe('2/2')
  await render({ ...view, live: null })
  expect(open()).toBe(true)
  await click()
  expect(open()).toBe(false)
  await adjust(800)
  await adjust(1300)
  expect(open()).toBe(false)
  await render({ ...view, live: { start: 10, inputId: 'two' } })
  expect(element('toggle').textContent).toBe('0/0')
  expect(open()).toBe(false)
})

it('does not inherit a wide auto-open or current counts from an earlier plan on a different session', async () => {
  await render()
  await adjust(1400)
  expect(open()).toBe(true)
  const other = { ...view, sessionId: 'other', birth: 'b'.repeat(64), live: { start: 8, inputId: 'next' } }
  bridge.request.mockResolvedValue({ ...first, sessionId: other.sessionId })
  await render(other)
  await adjust(1400)
  expect(open()).toBe(false)
  expect(element('toggle').textContent).toBe('0/0')
  expect(element('toggle').dataset.running).toBe('false')
  await adjust(810)
  await act(async () => notify({
    type: 'todos/changed', sessionId: other.sessionId, birth: other.birth,
    snapshot: { ...first, sessionId: other.sessionId, turn: other.live, revision: 4 },
  }))
  expect(element('toggle').textContent).toBe('1/2')
  expect(open()).toBe(false)
})

it('signals a remaining agent without opening an overlay or requesting another roster', async () => {
  const idle = { ...view, live: null, agents: [{ member: { status: 'running' } }] }
  await render(idle)
  await adjust(1400)
  expect(open()).toBe(false)
  expect(element('toggle').dataset.running).toBe('true')
  expect(element('toggle').dataset.agents).toBe('1')
  await render({ ...idle, agents: [{ member: { status: 'idle' } }] })
  expect(open()).toBe(false)
  expect(element('toggle').dataset.running).toBe('false')
  expect(bridge.request.mock.calls).toEqual([['todos', { sessionId: view.sessionId, birth: view.birth }]])
})

it('keeps a visible plan through a Team report without attributing that work to the next input', async () => {
  await render()
  await adjust(1400)
  expect(open()).toBe(true)
  await render({ ...view, live: null })
  const report = { inputId: 'teammate:~tm-c-' + 'a'.repeat(24), origin: { kind: 'host', purpose: 'teammate' } }
  const human = { inputId: 'follow-up', origin: { kind: 'human' } }
  await render({ ...view, pending: [human, report], live: { start: 8, inputId: report.inputId } })
  expect(open()).toBe(true)
  expect(element('toggle').textContent).toBe('0/0')
  expect(element('toggle').dataset.running).toBe('false')
  await render({ ...view, pending: [report, human], live: { start: 10, inputId: human.inputId } })
  expect(open()).toBe(false)
  expect(element('toggle').textContent).toBe('0/0')
})
