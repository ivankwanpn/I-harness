import { JSDOM } from 'jsdom'
import React, { act, useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MessageSelection } from '../src/MessageSelection.jsx'
import { SelectionDraft } from '../src/selection-draft.jsx'
import { useComposerReferences } from '../src/use-composer-references.mjs'

const prompt = { revision: 1, fact: {
  type: 'input/admitted', inputId: 'q', origin: { kind: 'human' }, text: ' 原始提問。\n',
} }
const answer = { revision: 3, fact: {
  type: 'turn/end', inputId: 'q', start: 2, answer: '## 回覆\n\n第一句 **月結**。\n',
} }
const records = [prompt, answer]
let dom, root, thread, scope, draft, bridge, copy, props
const find = selector => document.querySelector(selector)
const buttons = () => [...document.querySelectorAll('[role=menuitem]')]
const labels = () => buttons().map(item => item.textContent)
const run = label => act(async () => {
  const button = buttons().find(item => item.textContent === label)
  button.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }))
  button.click()
})
const key = value => act(async () => {
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }))
})
async function open(selector, x = 50, y = 48) {
  const target = find(selector)
  const event = new window.MouseEvent('contextmenu', {
    bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2,
  })
  await act(async () => {
    target.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 2 }))
    target.dispatchEvent(event)
    target.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, button: 2 }))
  })
  return event.defaultPrevented
}
function select(selector) {
  const node = find(selector).firstChild
  document.getSelection().setBaseAndExtent(node, node.length, node, 0)
}

function TestChat({ records, aside, branch, selectionVersion, disabled, row }) {
  const editor = useRef(null)
  const { selectionDraft } = useComposerReferences({
    sessionId: 'main', birth: 'a'.repeat(64), selectionVersion, disabled, scope, bridge, draft, editor,
    issue: vi.fn(), closeDrawer() {}, locked: () => false, update(next) { draft.current = next },
  })
  return <SelectionDraft.Provider value={selectionDraft}>
    <textarea ref={editor} defaultValue={draft.current.text} />
    <MessageSelection thread={thread} records={records} aside={aside} branch={branch} />
    <div className="timeline" tabIndex={0}>
      <div className="timeline-row" data-row-id="message:1">
        <div className="timeline-message timeline-user">引用「報表」<span>原始提問</span></div>
      </div>
      <div className="timeline-row" data-row-id={row}>
        <div className="timeline-message timeline-assistant">
          <p>第一句 <strong>月結</strong>。<a href="#file"><i>檔案</i></a><span data-workspace-link="">連結</span></p>
          <div className="message-actions"><button>工具</button>速度</div>
        </div>
      </div>
      <div data-row-id="tool:2:c"><div className="timeline-tool">工具輸出</div></div>
    </div>
  </SelectionDraft.Provider>
}
const render = updates => act(async () => {
  Object.assign(props, updates)
  root.render(<TestChat {...props} />)
})
beforeEach(async () => {
  dom = new JSDOM('<section class="neo-thread-body"></section>', { pretendToBeVisual: true })
  const { window } = dom
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  copy = vi.fn(async () => {})
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: copy } })
  vi.stubGlobal('navigator', window.navigator)
  window.HTMLElement.prototype.getBoundingClientRect = () => new window.DOMRect(0, 0, 300, 200)
  window.Range.prototype.getBoundingClientRect = () => new window.DOMRect(30, 40, 160, 50)
  window.Range.prototype.getClientRects = () => [
    new window.DOMRect(30, 40, 60, 16), new window.DOMRect(120, 40, 70, 16), new window.DOMRect(30, 75, 80, 15),
  ]
  const { createRoot } = await import('react-dom/client')
  thread = { current: find('section') }
  root = createRoot(thread.current)
  draft = { current: { text: '保留這份草稿', delivery: 'queue' } }
  bridge = { request: vi.fn() }
  scope = { current: { id: 'main' } }
  props = { records, aside: vi.fn(), branch: vi.fn(), selectionVersion: 1, row: 'message:3' }
  await render()
})
afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})

it('copies the exact committed text and offers branching only from a verified human prompt', async () => {
  expect(await open('strong')).toBe(true)
  expect(labels()).toEqual(['複製訊息原文'])
  expect(document.activeElement).toBe(buttons()[0])
  await key('Enter')
  expect(copy).toHaveBeenCalledExactlyOnceWith(answer.fact.answer)
  expect(document.activeElement).toBe(find('.timeline'))
  expect(find('[role=status]').textContent).toBe('已複製')
  await open('.timeline-user')
  expect(labels()).toEqual(['複製訊息原文', '從此提問分支'])
  await run('複製訊息原文')
  expect(copy).toHaveBeenLastCalledWith(prompt.fact.text)
  await open('.timeline-user')
  await key('End')
  await key('Enter')
  expect(props.branch).toHaveBeenCalledExactlyOnceWith(prompt.fact)
  expect(bridge.request).not.toHaveBeenCalled()
})

it('uses a backward selection only inside an actual fragment of the message under the pointer', async () => {
  select('strong')
  await open('strong', 100, 48)
  expect(labels()).toEqual(['複製訊息原文'])
  await key('Escape')
  expect(document.activeElement).toBe(find('.timeline'))
  select('strong')
  await open('.timeline-user span')
  expect(labels()).toEqual(['複製訊息原文', '從此提問分支'])
  await key('Escape')
  select('strong')
  await open('strong', 140, 48)
  expect(labels()).toEqual(['複製選取文字', '引用至草稿', '在側邊追問'])
  await run('複製選取文字')
  expect(copy).toHaveBeenCalledExactlyOnceWith('月結')
  select('.timeline-user span')
  await open('.timeline-user span')
  await run('在側邊追問')
  expect(props.aside).toHaveBeenCalledExactlyOnceWith('提問節錄', '原始提問')
  expect(draft.current).toEqual({ text: '保留這份草稿', delivery: 'queue' })
})

it('uses the existing quote action and preserves the original draft, caret and delivery', async () => {
  const editor = find('textarea')
  editor.setSelectionRange(1, 4, 'backward')
  select('strong')
  await open('strong')
  document.getSelection().removeAllRanges()
  await run('引用至草稿')
  expect(draft.current).toMatchObject({ text: '保留這份草稿', delivery: 'queue',
    references: [{ name: '回覆節錄', content: '月結' }] })
  expect(document.activeElement).toBe(editor)
  expect([editor.selectionStart, editor.selectionEnd, editor.selectionDirection]).toEqual([1, 4, 'backward'])
  expect(find('.neo-quote-actions')).toBeNull()
  expect(bridge.request).not.toHaveBeenCalled()
})

it('keeps the left-selection toolbar and lets the focused timeline open the same selection by keyboard', async () => {
  const timeline = find('.timeline')
  timeline.focus()
  select('strong')
  await act(async () => {
    find('strong').dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, button: 0 }))
    await new Promise(resolve => window.requestAnimationFrame(resolve))
  })
  expect(find('.neo-quote-actions')).not.toBeNull()
  await act(async () => {
    timeline.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }))
  })
  expect(find('.neo-quote-actions')).toBeNull()
  expect(labels()).toEqual(['複製選取文字', '引用至草稿', '在側邊追問'])
  await key('Escape')
  expect(document.activeElement).toBe(timeline)
  document.getSelection().removeAllRanges()
  await key('ContextMenu')
  expect(find('[role=menu]')).toBeNull()
})

it('does not apply a stale selection or erase a newly highlighted passage', async () => {
  select('strong')
  await open('strong')
  select('.timeline-user span')
  await run('引用至草稿')
  expect(draft.current.references).toBeUndefined()
  expect(document.getSelection().toString()).toBe('原始提問')
  expect(copy).not.toHaveBeenCalled()
  await open('.timeline-user span')
  select('strong')
  await act(async () => { document.dispatchEvent(new window.Event('selectionchange')) })
  expect(find('[role=menu]')).toBeNull()
  expect(document.getSelection().toString()).toBe('月結')
})

it('does not substitute a whole message for a selection across messages or controls', async () => {
  const selected = document.getSelection()
  selected.setBaseAndExtent(find('.timeline-user span').firstChild, 0, find('strong').firstChild, 2)
  expect(await open('strong')).toBe(false)
  selected.setBaseAndExtent(find('strong').firstChild, 0, find('.message-actions button').firstChild, 2)
  expect(await open('strong')).toBe(false)
  expect(find('[role=menu]')).toBeNull()
  expect(copy).not.toHaveBeenCalled()
})

it('leaves link routing, controls, tools, transient and unverified messages alone', async () => {
  select('strong')
  for (const target of ['i', '[data-workspace-link]', 'button', 'textarea', '.message-actions', '.timeline-tool']) {
    expect(await open(target), target).toBe(false)
    expect(find('[role=menu]')).toBeNull()
  }
  for (const row of ['assistant:3', 'interrupted:3:4', 'team:3', 'question:3:c', 'message:8', 'message:1']) {
    await render({ row })
    expect(await open('strong'), row).toBe(false)
  }
  for (const origin of [undefined, { kind: 'goal' }, { kind: 'host' }]) {
    await render({ records: [{ ...prompt, fact: { ...prompt.fact, origin } }] })
    expect(await open('.timeline-user')).toBe(false)
  }
  expect(copy).not.toHaveBeenCalled()
})

it('rechecks the page boundary, draft ownership and permissions before applying a choice', async () => {
  const carrier = { revision: 2, fact: { type: 'turn/start', inputId: 'q' }, promptAdmission: prompt }
  await render({ records: [carrier, answer] })
  await open('.timeline-user')
  expect(labels()).toContain('從此提問分支')
  await render({ branch: undefined })
  expect(find('[role=menu]')).toBeNull()
  await open('.timeline-user')
  expect(labels()).toEqual(['複製訊息原文'])
  await render({ records: [{ ...carrier, fact: { ...carrier.fact, inputId: 'different' } }, answer] })
  expect(find('[role=menu]')).toBeNull()
  expect(await open('.timeline-user')).toBe(false)
  select('strong')
  await open('strong')
  await render({ selectionVersion: 2 })
  expect(find('[role=menu]')).toBeNull()
  await render({ disabled: true, aside: undefined })
  select('strong')
  await open('strong')
  expect(labels()).toEqual(['複製選取文字', '引用至草稿'])
  expect(buttons()[1].disabled).toBe(true)
  await render({ records: [prompt, { ...answer, fact: { ...answer.fact, answer: 'replacement' } }] })
  expect(find('[role=menu]')).toBeNull()
  expect(draft.current.references).toBeUndefined()
})

it('declines a recycled row and reports clipboard refusal without exposing its error', async () => {
  await open('strong')
  find('.timeline-assistant').parentElement.dataset.rowId = 'message:4'
  await run('複製訊息原文')
  expect(copy).not.toHaveBeenCalled()
  copy.mockRejectedValueOnce(Error('private failure'))
  await open('.timeline-user')
  await run('複製訊息原文')
  expect(find('[role=alert]').textContent).toBe('複製失敗')
})
