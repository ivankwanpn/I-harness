import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { QuestionCard } from '../src/QuestionCard.jsx'
import { ApprovalRequest } from '../src/ToolApproval.jsx'
import { matchingSlash, SlashMenu, slashCommands } from '../src/SlashMenu.jsx'

// Only the separate approval policy picker depends on the generated desktop bundle.
vi.mock('../build/retained.mjs', () => ({}))

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('innerWidth', dom.window.innerWidth)
  vi.stubGlobal('innerHeight', dom.window.innerHeight)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('app'))
})

afterEach(async () => {
  try {
    await act(async () => root?.unmount())
  } finally {
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

const render = (element) => act(async () => root.render(element))
const all = (selector) => [...document.querySelectorAll(selector)]
const label = (el) => el.getAttribute('aria-label') ?? el.textContent.trim()
function button(name) {
  const matches = all('button').filter((el) => label(el) === name)
  expect(matches, 'Expected one button named ' + name).toHaveLength(1)
  return matches[0]
}
async function click(el) {
  expect(el.disabled).toBe(false)
  await act(async () => el.click())
}
async function press(key, init) {
  const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  await act(async () => {
    document.activeElement.dispatchEvent(event)
  })
  return event.defaultPrevented
}
async function type(input, text) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, text)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

const approval = {
  token: 'approval-1',
  tool: 'read_file',
  effect: 'read',
  argumentsJson: '{"path":"example.md"}',
  source: { workspace: 'fixture' },
  repeatable: true,
}
const more = '更多允許選項'
const session = '此會話持續允許相同操作'

it('offers only one-time approval when the operation cannot be remembered', async () => {
  const decide = vi.fn()
  await render(<ApprovalRequest item={{ ...approval, repeatable: false }} decide={decide} />)
  expect(all('button').map(label)).toEqual(['拒絕', '允許一次'])
  await click(button('允許一次'))
  expect(decide.mock.calls).toEqual([[approval.token, 'allow', 'once']])
})

it('keeps the sole session choice focused on arrows and returns to the trigger on Escape', async () => {
  const decide = vi.fn()
  await render(<ApprovalRequest item={approval} decide={decide} />)
  const trigger = button(more)
  await click(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(all('[role="menu"] [role="menuitem"]').map(label)).toEqual([session])
  expect(all('button').map(label)).toEqual(['拒絕', '允許一次', more, session])
  expect(document.body.textContent).not.toMatch(/(?:3|三)\s*次/)
  const option = button(session)
  expect(document.activeElement).toBe(option)
  for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
    expect(await press(key)).toBe(true)
    expect(document.activeElement).toBe(option)
  }
  expect(await press('Escape')).toBe(true)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(document.querySelector('[role="menu"]')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  expect(decide).not.toHaveBeenCalled()

  await click(trigger)
  await click(button(session))
  expect(decide.mock.calls).toEqual([[approval.token, 'allow', 'session']])
  expect(document.querySelector('[role="menu"]')).toBeNull()
})

it('ignores repeated decisions even before the buttons disable and allows a retry after failure', async () => {
  const pending = Promise.withResolvers()
  const decide = vi.fn().mockReturnValueOnce(pending.promise)
  await render(<ApprovalRequest item={approval} decide={decide} />)
  const once = button('允許一次')
  const deny = button('拒絕')
  await act(async () => {
    once.click()
    once.click()
    deny.click()
  })
  expect(decide.mock.calls).toEqual([[approval.token, 'allow', 'once']])
  for (const action of [once, deny, button(more)]) expect(action.disabled).toBe(true)

  await act(async () => pending.reject(new Error('核准失敗')))
  expect(document.querySelector('[role="alert"]').textContent).toContain('核准失敗')
  await click(deny)
  expect(decide.mock.calls).toEqual([
    [approval.token, 'allow', 'once'],
    [approval.token, 'deny', 'once'],
  ])
  expect(document.querySelector('[role="alert"]')).toBeNull()
})

const question = {
  token: 'question-1',
  requestId: 'batch-1',
  questions: [
    {
      id: 'format',
      label: '格式',
      question: '要輸出哪種格式？',
      options: [
        { id: 'text', label: '純文字', description: '方便閱讀' },
        { id: 'csv', label: '表格', description: '方便統計' },
        { id: 'json', label: 'JSON', description: '方便程式處理' },
      ],
    },
  ],
}

function expectNoVoiceControls() {
  const names = all('[aria-label], [title], [placeholder]').flatMap((el) => [
    el.getAttribute('aria-label'),
    el.title,
    el.placeholder,
  ])
  const voice = /麥克風|語音|錄音|\b(?:mic|microphone|voice)\b/i
  expect([document.body.textContent, ...names].join(' ')).not.toMatch(voice)
}

function expectAnswered(reply, answers) {
  expect(reply.mock.calls).toEqual([
    [question.token, { requestId: question.requestId, status: 'answered', answers }],
  ])
}

it.each([
  ['略過', ''],
  ['略過', '草稿'],
  ['略過並關閉問題', '草稿'],
])('dismisses via %s with draft "%s" without sending text or offering a microphone', async (name, draft) => {
  const reply = vi.fn()
  await render(<QuestionCard item={question} reply={reply} />)
  expect(all('button, [role="button"]')).toHaveLength(question.questions[0].options.length + 3)
  expect(all('button:not([aria-pressed])').map(label)).toEqual(['略過並關閉問題', '略過', '傳送'])
  expectNoVoiceControls()
  if (draft) await type(document.querySelector('input[aria-label="自行輸入回覆"]'), draft)
  await click(button(name))
  expect(reply.mock.calls).toEqual([[question.token, { requestId: question.requestId, status: 'dismissed' }]])
})

it('moves focus without answering and selects by number only outside IME composition', async () => {
  const reply = vi.fn()
  await render(<QuestionCard item={question} reply={reply} />)
  const options = all('[role="group"] button')
  const pressed = () => options.map((el) => el.getAttribute('aria-pressed'))
  options[0].focus()
  expect(await press('ArrowUp')).toBe(true)
  expect(options.indexOf(document.activeElement)).toBe(2)
  expect(await press('ArrowDown')).toBe(true)
  expect(options.indexOf(document.activeElement)).toBe(0)
  expect(await press('2', { isComposing: true })).toBe(false)
  expect(await press('2', { keyCode: 229 })).toBe(false)
  await press('4')
  expect(pressed()).toEqual(['false', 'false', 'false'])
  expect(button('傳送').disabled).toBe(true)
  await press('2')
  expect(pressed()).toEqual(['false', 'true', 'false'])
  expect(reply).not.toHaveBeenCalled()
  await click(button('傳送'))
  expectAnswered(reply, [{ questionId: 'format', kind: 'option', optionId: 'csv' }])
})

it('keeps digits in free text and waits for a non-composing Enter before sending once', async () => {
  const pending = Promise.withResolvers()
  const reply = vi.fn(() => pending.promise)
  await render(<QuestionCard item={question} reply={reply} />)
  const input = document.querySelector('input[aria-label="自行輸入回覆"]')
  input.focus()
  await type(input, '   ')
  await press('Enter')
  expect(button('傳送').disabled).toBe(true)
  const text = '  自訂格式 2  '
  await type(input, text)
  expect(button('傳送').disabled).toBe(false)
  await press('2')
  expect(input.value).toBe(text)
  expect(await press('Enter', { isComposing: true })).toBe(false)
  expect(await press('Enter', { keyCode: 229 })).toBe(false)
  expect(reply).not.toHaveBeenCalled()
  await press('Enter')
  expect(input.disabled).toBe(true)
  expect(button('略過').disabled).toBe(true)
  await press('Enter')
  expectAnswered(reply, [{ questionId: 'format', kind: 'text', text }])
  await act(async () => pending.resolve())
})

it('advances on Enter only after composition and sends the completed batch in question order', async () => {
  const reply = vi.fn()
  const note = { id: 'note', label: '附註', question: '要加上什麼附註？', options: [] }
  const item = { ...question, questions: [note, ...question.questions] }
  await render(<QuestionCard item={item} reply={reply} />)
  const input = document.querySelector('input[aria-label="自行輸入回覆"]')
  input.focus()
  await type(input, '初稿')
  await press('Enter', { isComposing: true })
  expect(document.querySelector('h3').textContent).toBe(note.question)
  await press('Enter')
  expect(document.querySelector('h3').textContent).toBe(question.questions[0].question)
  expect(input.value).toBe('')
  expect(reply).not.toHaveBeenCalled()
  await click(all('[role="group"] button')[0])
  await click(button('傳送'))
  expectAnswered(reply, [
    { questionId: 'note', kind: 'text', text: '初稿' },
    { questionId: 'format', kind: 'option', optionId: 'text' },
  ])
})

it('lists the desktop commands and dispatches the clicked command without advertising voice', async () => {
  // Keep this list independent of the menu data and aligned with runSlash in renderer.jsx.
  const supported = [
    'btw',
    'compact',
    'context',
    'fork',
    'goal',
    'model',
    'queue',
    'review',
    'settings',
    'skills',
    'steer',
    'todo',
    'usage',
  ]
  const rows = matchingSlash('/', 1, 1)
  expect(rows).toEqual(slashCommands)
  expect(rows.map(([key]) => key).sort()).toEqual(supported)

  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const editor = { current: document.createElement('textarea') }
  const choose = vi.fn()
  await render(<SlashMenu editor={editor} listId="commands" rows={rows} index={1} choose={choose} />)
  const options = all('[role="listbox"][aria-label="斜線命令"] [role="option"]')
  expect(options).toHaveLength(supported.length)
  expectNoVoiceControls()
  for (const [i, [key, name]] of rows.entries()) {
    expect(options[i].textContent).toContain('/' + key)
    expect(options[i].textContent).toContain(name)
    expect(options[i].getAttribute('aria-selected')).toBe(String(i === 1))
  }
  expect(choose).not.toHaveBeenCalled()
  for (const option of options) await click(option)
  expect(choose.mock.calls).toEqual(rows.map(([key]) => [key]))
})

it('matches slash prefixes and translated labels only at a collapsed end caret', () => {
  const keys = (text) => matchingSlash(text, text.length, text.length).map(([key]) => key)
  expect(keys('/Mo')).toEqual(['model'])
  expect(keys('/用量')).toEqual(['usage'])
  expect(keys('/voice')).toEqual([])
  expect(keys('/語音')).toEqual([])
  expect(matchingSlash('/model', 1, 6)).toBeNull()
  expect(matchingSlash('/model', 3, 3)).toBeNull()
  expect(matchingSlash('x/model', 7, 7)).toBeNull()
})
