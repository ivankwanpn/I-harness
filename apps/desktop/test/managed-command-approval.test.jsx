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
const commandItem = (args, extra = {}) => ({
  token: 'command-token',
  tool: 'run_command',
  effect: 'execute',
  argumentsJson: JSON.stringify(args),
  source: { workspace: 'C:\\work\\project', policy: 'full-access', confirmEachCall: true },
  repeatable: true,
  ...extra,
})

it('shows the exact raw command, working directory, default timeout, honest warning and once-only buttons', async () => {
  const decide = vi.fn()
  const command = 'echo "<script>alert(1)</script>" && echo \'%PATH%\' & echo done'
  await render(<ApprovalRequest item={commandItem({ command })} decide={decide} />)
  expect(card().querySelector('.neo-permission-command').textContent).toBe(command)
  expect(card().querySelector('.neo-command-approval script')).toBeNull()
  expect(card().querySelector('.neo-command-approval img')).toBeNull()
  const text = card().textContent
  expect(text).toContain('允許執行這條指令嗎？')
  expect(text).toContain('系統 shell')
  expect(text).toContain('C:\\work\\project')
  expect(text).toContain('120000')
  expect(text).toContain('Windows/POSIX')
  expect(text).toContain('使用者帳戶')
  expect(text).toContain('其他可存取的檔案')
  expect(text).toContain('網路')
  expect(text).toContain('工作區只是起始目錄，不是沙箱')
  expect(text).toContain('標準輸入已關閉')
  expect(text).toContain('終止整個程序樹')
  expect(text).toContain('不保證')
  expect(text).toContain('惡意')
  expect(text).toContain('只適用於這一次呼叫')
  expect(text).toContain('不會被記住')
  expect(text).toContain('永遠允許')
  expect(text).toContain('完整存取權也仍會逐次詢問')
  // A repeatable flag from any caller must not expose an always/session option.
  expect(buttons().map((el) => el.textContent.trim())).toEqual(['拒絕', '允許一次'])
  expect(text).not.toContain('展開可允許此會話')
  await click('允許一次')
  expect(decide.mock.calls).toEqual([['command-token', 'allow', 'once']])
})

it('shows an explicit numeric timeout and never renders an always option on deny', async () => {
  const decide = vi.fn()
  await render(
    <ApprovalRequest
      item={commandItem({ command: 'node --version', timeoutMs: 45000 })}
      decide={decide}
    />,
  )
  const text = card().textContent
  expect(text).toContain('45000')
  expect(text).not.toContain('120000')
  expect(card().querySelector('.neo-permission-command').textContent).toBe('node --version')
  expect(buttons().map((el) => el.textContent.trim())).toEqual(['拒絕', '允許一次'])
  await click('拒絕')
  expect(decide.mock.calls).toEqual([['command-token', 'deny', 'once']])
})
