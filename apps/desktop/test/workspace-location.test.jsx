import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkspaceLocation } from '../src/WorkspaceLocation.jsx'
import { folderLabel } from '../src/project-rows.mjs'

vi.mock('../build/retained.mjs', () => ({
  SettingsDialog: ({ title, children, busy, onClose }) => (
    <div role="dialog" aria-label={title}>
      <button disabled={busy} onClick={onClose}>Close</button>{children}
    </div>
  ),
}))

const workspace = 'C:/工作區/總額'
const sessionId = 'here'
const selection = { profile: 'subscription', model: 'gpt-6.3-astra', reasoningEffort: 'max' }
const plan = {
  available: true, source: workspace, head: 'b'.repeat(40), branch: 'main',
  target: 'C:/neo/worktrees/總額 (worktree 1)', digest: 'c'.repeat(64),
  changes: { paths: 2, staged: 1, unstaged: 1, untracked: 1, conflicts: 0 },
}
let root, bridge, close
beforeEach(() => {
  const { window } = new JSDOM('<main></main>')
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  root = createRoot(document.querySelector('main'))
  close = vi.fn()
  bridge = { request: vi.fn().mockResolvedValue(plan) }
})
afterEach(async () => {
  await act(async () => root.unmount())
  window.close()
  vi.unstubAllGlobals()
})

const render = (state) => act(async () => {
  root.render(<WorkspaceLocation bridge={bridge} workspace={workspace} selection={selection}
    view={{ sessionId, ...state }} close={close} />)
})
const button = (label) => [...document.querySelectorAll('button')].find((el) =>
  (el.getAttribute('aria-label') ?? el.textContent.trim()) === label)
const text = () => document.body.textContent

it('never asks a plain folder to initialize Git and shows only folder actions', async () => {
  bridge.request.mockResolvedValueOnce({ available: false, reason: 'folder' })
  await render()
  expect(text()).toContain(workspace)
  expect(text()).not.toContain('Git')
  expect(button('建立並開啟工作樹')).toBeUndefined()
  await act(async () => button('複製工作區路徑').click())
  expect(bridge.request.mock.calls).toEqual([
    ['worktree/preview', { sessionId }], ['workspace/copy'],
  ])
  expect(text()).toContain('已複製路徑')
})

it('shows the base and local changes before opening one checkout, without passing a target path', async () => {
  await render()
  expect(bridge.request.mock.calls).toEqual([['worktree/preview', { sessionId }]])
  for (const part of [workspace, 'main', plan.head.slice(0, 10), '未追蹤 1', '已暫存 1', '未暫存 1', plan.target])
    expect(text()).toContain(part)
  await render({ live: { inputId: 'busy' } })
  expect(button('建立並開啟工作樹').disabled).toBe(true)
  await render({})
  bridge.request.mockResolvedValueOnce({ opened: true })
  await act(async () => {
    const open = button('建立並開啟工作樹')
    open.click()
    open.click()
  })
  expect(bridge.request.mock.calls.slice(1)).toEqual([
    ['navigation/worktree', { sessionId, digest: plan.digest, selection }],
  ])
  expect(close).toHaveBeenCalledOnce()
})

it('never immediately retries an uncertain checkout and obtains a fresh preview on request', async () => {
  await render()
  bridge.request.mockRejectedValueOnce(Error('Git changed'))
  await act(async () => button('建立並開啟工作樹').click())
  expect(button('建立並開啟工作樹')).toBeUndefined()
  expect(document.querySelector('[role="alert"]').textContent).toContain('Git changed')
  expect(text()).toContain(plan.target)
  bridge.request.mockResolvedValueOnce({ ...plan, branch: null })
  await act(async () => button('重新核對').click())
  expect(text()).toContain('分離的 HEAD')
  expect(bridge.request.mock.calls.map(([method]) => method)).toEqual([
    'worktree/preview', 'navigation/worktree', 'worktree/preview',
  ])
})

it('does not mix a second project into the current preview or expose a partial plan', async () => {
  bridge.request.mockResolvedValueOnce({ ...plan, source: 'C:/other' })
  await render()
  expect(button('建立並開啟工作樹')).toBeUndefined()
  expect(text()).not.toContain('C:/other')
})

it('names managed folders consistently and always prioritizes an explicit name', () => {
  expect(folderLabel({ path: plan.target })).toBe('總額 · 工作樹 1')
  expect(folderLabel({ path: plan.target.replaceAll('/', '\\') })).toBe('總額 · 工作樹 1')
  expect(folderLabel({ path: plan.target, name: '驗證' })).toBe('驗證')
  expect(folderLabel({ path: 'C:/user/總額 (worktree 1)' })).toBe('總額 (worktree 1)')
})
