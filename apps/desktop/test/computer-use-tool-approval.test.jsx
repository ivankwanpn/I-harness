import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApprovalRequest } from '../src/ToolApproval.jsx'

// Only the separate approval policy picker depends on the generated desktop bundle.
vi.mock('../build/retained.mjs', () => ({}))

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'https://approval.test/' })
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
const card = () => document.querySelector('.neo-approval-request')
const buttons = () => [...document.querySelectorAll('button')]
const button = (name) => buttons().find((el) => el.textContent.trim() === name)
const click = (name) =>
  act(async () => {
    const el = button(name)
    expect(el, 'Missing button ' + name).toBeDefined()
    el.click()
  })
const controlItem = (args, extra = {}) => ({
  token: 'control-token',
  tool: 'cua_control',
  effect: 'execute',
  argumentsJson: JSON.stringify(args),
  source: { workspace: 'fixture', confirmEachCall: true },
  repeatable: true,
  ...extra,
})

it('shows a cua_control action with opaque handles, typed text, warning and once-only buttons', async () => {
  const decide = vi.fn()
  await render(
    <ApprovalRequest
      item={controlItem({
        action: 'typeText',
        appHandle: 'opaque-app-token',
        windowId: 'opaque-window-token',
        text: 'hello <script>alert("x")</script>',
        observeAfter: { query: 'Saved <img src="test">' },
      })}
      decide={decide}
    />,
  )
  const text = card().textContent
  expect(text).toContain('允許模型控制這台電腦嗎？')
  expect(text).toContain('typeText')
  expect(text).toContain('opaque-app-token')
  expect(text).toContain('opaque-window-token')
  expect(text).toContain('操作後會在同一個視窗查找控制項')
  expect(card().querySelector('.neo-control-approval p code').textContent)
    .toBe(JSON.stringify('Saved <img src="test">'))
  expect(text).toContain('輸入文字')
  expect(text).toContain('hello')
  expect(text).toContain('改動桌面上的前景應用程式')
  expect(text).toContain('把資料送出')
  expect(text).toContain('不再只是唯讀觀察')
  expect(text).toContain('應用程式、滑鼠和鍵盤仍須另行授權')
  expect(text).not.toContain('完整存取權也仍會詢問')
  expect(text).toContain('只限本次操作')
  // Even if a caller marks the item repeatable, control never offers an always option.
  expect(text).not.toContain('展開可允許此會話')
  expect(buttons().map((el) => el.textContent.trim())).toEqual(['拒絕', '允許一次'])
  expect(card().querySelector('.neo-control-approval script')).toBeNull()
  expect(card().querySelector('.neo-control-approval img')).toBeNull()
  await click('允許一次')
  expect(decide.mock.calls).toEqual([['control-token', 'allow', 'once']])
})

it('sends a once-only deny for a cua_control call', async () => {
  const decide = vi.fn()
  await render(
    <ApprovalRequest
      item={controlItem({
        action: 'pressKey',
        appHandle: 'app-handle',
        windowId: 'window-handle',
        key: 'a',
        modifiers: ['ctrl', 'shift'],
      })}
      decide={decide}
    />,
  )
  expect(card().textContent).toContain('ctrl + shift + a')
  expect(card().textContent).toContain('按鍵／修飾鍵')
  await click('拒絕')
  expect(decide.mock.calls).toEqual([['control-token', 'deny', 'once']])
})

it('truncates and escapes long typed values, keys and coordinates', async () => {
  const longText = 'A'.repeat(400) + '<img src=x onerror=alert(1)>TAIL_MARKER'
  const decide = vi.fn()
  await render(
    <ApprovalRequest
      item={controlItem({
        action: 'setValue',
        appHandle: 'H'.repeat(200),
        windowId: 'window-token',
        elementId: 'element-7',
        value: longText,
      })}
      decide={decide}
    />,
  )
  const text = card().textContent
  expect(text).toContain('setValue')
  expect(text).toContain('element-7')
  expect(text).toContain('輸入值')
  expect(text).toContain('已截斷')
  expect(text).not.toContain('TAIL_MARKER')
  expect(card().querySelector('.neo-control-approval img')).toBeNull()
  expect(text).toContain('…')
  // Opaque handles are bounded too.
  expect(text).not.toContain('H'.repeat(200))

  await render(
    <ApprovalRequest
      item={controlItem({
        action: 'drag',
        appHandle: 'app',
        windowId: 'win',
        from: { x: 10, y: 20 },
        to: { elementId: 'drop-target' },
        button: 'left',
      })}
      decide={decide}
    />,
  )
  const dragText = card().textContent
  expect(dragText).toContain('drag')
  expect(dragText).toContain('起點 座標 (10, 20)')
  expect(dragText).toContain('終點 elementId drop-target')
  expect(dragText).toContain('滑鼠按鍵')
  expect(dragText).toContain('left')
})
