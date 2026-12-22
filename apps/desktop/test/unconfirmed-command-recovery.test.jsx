import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ToolActivity } from '../src/RecordedTool.jsx'

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<main></main>', {url:'http://127.0.0.1/'})
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
})

afterEach(async () => {
  try { await act(async () => root?.unmount()) }
  finally { root = undefined; dom.window.close(); vi.unstubAllGlobals() }
})

async function show(element) {
  await act(async () => root.render(element))
  return document.querySelector('main')
}

it('shows an interrupted command through the ordinary history row only, with escaped output', async () => {
  const command = 'echo "<img src=x onerror=alert(1)>"'
  const main = await show(<ToolActivity name="run_command" args={{command}}
    output="COMMAND_CLEANUP_UNCONFIRMED" resultReceived waitState="unknown" />)
  expect(main.querySelector('img')).toBeNull()
  expect(main.querySelector('.neo-effect-review')).toBeNull()
  expect(main.textContent).not.toMatch(/確認此回合|我已核對|待確認/)
  expect(main.querySelectorAll('.tool-activity')).toHaveLength(1)
})

it('shows the unknown wait state as 結果未知 rather than an execution failure', async () => {
  const main = await show(
    <ToolActivity
      name="run_command"
      args={{ command: 'npm run build' }}
      output="COMMAND_CLEANUP_UNCONFIRMED · cleanup-unconfirmed"
      resultReceived
      waitState="unknown"
    />,
  )
  const row = main.querySelector('.tool-activity[data-tool-state="unknown"]')
  expect(row).toBeTruthy()
  expect(row.querySelector('.neo-recorded-status').textContent).toBe('結果未知')
  expect(row.textContent).not.toContain('執行失敗')
})
