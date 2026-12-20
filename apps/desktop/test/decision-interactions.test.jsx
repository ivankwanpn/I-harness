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
it('labels launching a subagent consistently with the Team activity list', async () => {
  const { body, decide } = await preview('subagent', {
    role: 'test_engineer', description: '核對運費', prompt: '核對兩組邊界',
  })
  expect(document.body.textContent).toContain('允許啟動子代理嗎？')
  expect(document.body.textContent).not.toContain('啟動這位隊友')
  expect(body.textContent).toContain('子代理會收到上述任務')
  expect(body.textContent).toContain('核對兩組邊界')
  expect(decide).not.toHaveBeenCalled()
})

async function preview(tool, args, source = {}) {
  const decide = vi.fn()
  const item = {
    ...approval,
    tool,
    effect: 'write',
    argumentsJson: typeof args === 'string' ? args : JSON.stringify(args),
    source: { ...approval.source, ...source },
    repeatable: false,
  }
  await render(<ApprovalRequest item={item} decide={decide} />)
  const raw = document.querySelector('.neo-permission-detail')
  expect(raw.open).toBe(false)
  expect(raw.querySelector('pre').textContent).toBe(item.argumentsJson)
  expect(decide).not.toHaveBeenCalled()
  return { decide, raw, body: document.querySelector('.neo-permission-body') }
}
const diffRows = () => all('.neo-preview-lines [data-kind]').map((row) => [row.dataset.kind, row.textContent])
const version = '1234567890abcdef'.repeat(4)
const edit = { path: 'shipping.mjs', version, oldText: 'total > 500', newText: 'total >= 500' }

it.each(['edit_workspace_file', 'edit_source_workspace_file', 'edit_file', 'edit_source_file'])(
  'shows the proposed operator, path and exact version before deciding %s',
  async (tool) => {
    const workspaceEdits = tool.includes('workspace')
    const { raw, body, decide } = await preview(tool, { ...edit, ...(!workspaceEdits && { revision: 'r1' }) }, {
      workspaceEdits,
      ...(tool.includes('source') && { projectSource: { id: 'mounted' }, workspace: 'other-folder' }),
    })
    expect(diffRows()).toEqual([['delete', '-total > 500'], ['add', '+total >= 500']])
    expect(body.querySelector('mark').textContent).toBe('=')
    expect(body.querySelector('.neo-preview-path bdi').textContent).toBe(edit.path)
    expect(body.querySelector('.neo-preview-path [title]').title).toBe(version)
    expect(raw.querySelector('dl').textContent).toContain(version)
    if (workspaceEdits) expect(body.querySelector('.neo-permission-brief:last-of-type').textContent).toContain('修改將會停止')
    else expect(body.querySelector('.neo-preview-version').textContent).toContain('r1')
    if (tool.includes('source')) expect(body.querySelector('.neo-permission-brief').textContent).toContain('other-folder')
    await click(button('允許一次'))
    expect(decide.mock.calls).toEqual([[approval.token, 'allow', 'once']])
  },
)

it('focuses a small edit inside long unchanged context and distinguishes line endings and Unicode', async () => {
  const prefix = 'unchanged\n'.repeat(5000)
  await preview('edit_workspace_file', {
    ...edit, oldText: prefix + '🐈\r\nrest', newText: prefix + '🐕\nrest',
  })
  expect(diffRows()).toEqual([['delete', '-🐈␍␊'], ['add', '+🐕␊']])
  expect(all('mark').map((el) => el.textContent)).toEqual(['🐈', '🐕'])
  await preview('edit_workspace_file', { ...edit, newText: '' })
  expect(diffRows()).toEqual([['delete', '-total > 500']])
  expect(document.querySelector('.neo-preview-file').textContent).toContain('保留檔案')
})

it.each(['create_file', 'create_source_file', 'create_workspace_file', 'create_source_workspace_file'])(
  'distinguishes an empty file from missing content and bounds the visible %s preview', async (tool) => {
    const path = 'docs/example.md'
    await preview(tool, { path, content: '' })
    expect(document.querySelector('.neo-preview-file').textContent).toContain('建立空白檔案')
    const content = '<img src=x>\n' + 'x'.repeat(30000) + '\nline\n'.repeat(3000) + 'last row'
    const { body, raw } = await preview(tool, { path, content })
    expect(body.querySelector('img')).toBeNull()
    expect(diffRows()[0]).toEqual(['add', '+<img src=x>'])
    expect(diffRows().length).toBeLessThan(200)
    expect(body.querySelector('.neo-preview-lines').textContent.length).toBeLessThan(3000)
    expect(body.querySelector('.neo-preview-notice').textContent).toContain('僅顯示部分')
    const full = body.querySelector('.neo-preview-full')
    expect(full.querySelector('pre')).toBeNull()
    await act(async () => {
      full.querySelector('summary').click()
      await new Promise((resolve) => full.addEventListener('toggle', resolve, { once: true }))
    })
    expect(full.querySelector('pre').textContent).toBe(content)
    await act(async () => raw.querySelector('summary').click())
    expect(raw.open).toBe(true)
    expect(JSON.parse(raw.querySelector('pre').textContent).content).toBe(content)
  },
)

it.each(['apply_patch', 'apply_source_patch'])('groups %s moves, creates and deletes under one decision', async (tool) => {
  const input = [
    '*** Begin Patch', '*** Update File: a.js', '*** Move to: b.js', '@@', ' context', '-a', '+b',
    '*** Add File: c.js', '+<script>literal</script>', '*** Delete File: old.txt', '*** End Patch',
  ].join('\r\n')
  const { body, decide } = await preview(tool, { input, versions: { 'a.js': version }, revision: 'rev-2' })
  const files = all('details.neo-preview-file')
  expect(body.querySelector('.neo-change-preview').textContent).toContain('一次核准全部 3 個檔案')
  expect(files.map((f) => f.querySelector('bdi').textContent)).toEqual(['a.js → b.js', 'c.js', 'old.txt'])
  expect(files[0].open).toBe(true)
  expect(files[0].querySelector('[title]').title).toBe(version)
  expect(files[2].textContent).toContain('刪除整個檔案')
  expect(body.querySelector('script')).toBeNull()
  await act(async () => files[1].querySelector('summary').click())
  expect(files[1].open).toBe(true)
  expect(diffRows().slice(-3)).toEqual([['delete', '-a'], ['add', '+b'], ['add', '+<script>literal</script>']])
  expect(decide).not.toHaveBeenCalled()
  await click(button('拒絕'))
  expect(decide.mock.calls).toEqual([[approval.token, 'deny', 'once']])
})

it.each([
  ['create_workspace_file', { path: 'missing.txt' }],
  ['edit_workspace_file', { ...edit, newText: null }],
  ['edit_workspace_file', 'null'],
  ['apply_patch', { input: 'not a patch\n+line' }],
  ['apply_patch', '{broken'],
  ['todo_write', { todos: [{ status: '__proto__', content: 'unsafe' }] }],
])('keeps %s reviewable and deniable without a preview', async (tool, args) => {
  const { body, decide } = await preview(tool, args)
  expect(body.querySelector('.neo-preview-notice').textContent).toContain('無法產生預覽')
  if (args.input) expect(body.querySelector('.neo-permission-command').textContent).toBe(args.input)
  expect(all('button').map(label)).toEqual(['拒絕', '允許一次'])
  await click(button('拒絕'))
  expect(decide.mock.calls).toEqual([[approval.token, 'deny', 'once']])
})

it('shows the proposed whole session list and distinguishes clearing it from a workspace write', async () => {
  const todos = ['completed', 'in_progress', 'pending'].map((status, i) => ({ content: `task <${i}>`, status }))
  const source = { policy: 'ask-all', workspaceEdits: true }
  const { body } = await preview('todo_write', { todos }, source)
  expect(body.textContent).toContain('取代此會話的全部待辦')
  expect(body.textContent).not.toContain('直接寫入工作區')
  expect(all('.neo-preview-todos li').map((el) => el.textContent)).toEqual([
    '已完成task <0>', '進行中task <1>', '待處理task <2>',
  ])
  await preview('todo_write', { todos: [] }, source)
  expect(body.textContent).toContain('會清空此會話的待辦清單')
})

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
