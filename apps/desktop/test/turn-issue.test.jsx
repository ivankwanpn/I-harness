import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TurnIssue } from '../src/TimelineSources.jsx'
import { timelineRows } from '../src/view.mjs'

vi.mock('../build/retained.mjs', () => ({
  groupActivities: () => [],
  LightweightDiffPreview: () => null,
  SettingsDialog: () => null,
}))

const row = {
  id: 'outcome:6',
  kind: 'other',
  label: 'turn/failed',
  inputId: 'input-1',
  inputRevision: 4,
  seqs: [6],
  inputLabel: '這什麼問題',
  title: '回合失敗 · QUOTA',
}

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<main></main>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot: create } = await import('react-dom/client')
  root = create(dom.window.document.querySelector('main'))
})
afterEach(async () => {
  await act(async () => root?.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})

async function render(issue) {
  await act(async () => root.render(React.createElement(TurnIssue, { row: issue })))
  return dom.window.document.querySelector('.neo-operation-issue')
}

it('does not label an internal continuation as a user message when quota is exhausted', async () => {
  const issue = await render({...row, automaticGoal:true, code:'QUOTA', httpStatus:402})
  expect(issue.querySelector('strong').textContent).toBe('目標未能繼續')
  expect(issue.querySelector('.neo-issue-input')).toBeNull()
  expect(issue.querySelector('details').textContent).toContain('HTTP 402')
})

it('distinguishes a confirmed goal outcome from a missing final reply with the existing failure details', async () => {
  const code = 'MODEL_CONTINUATION_MISMATCH'
  for (const [status, heading] of [['complete', '目標已完成，未送出最後回答'], ['blocked', '目標已受阻，未送出最後回答']]) {
    const [failure] = timelineRows([{
      revision: 6, fact: { type: 'turn/failed', code, inputId: row.inputId, start: 2 }, goalReplyMissing: status,
    }])
    const issue = await render(failure)
    expect(issue.querySelector('strong').textContent).toBe(heading)
    expect(issue.textContent.split(heading)).toHaveLength(2)
    expect(issue.querySelector('details code').textContent).toBe(code)
    expect(issue.querySelector('details').textContent).toContain('紀錄 #6')
    expect(issue.querySelector('button')).toBeNull()
  }
})

it('shows what a provider failure means instead of only its code', async () => {
  const issue = await render({ ...row, code: 'QUOTA' })
  expect(issue.querySelector('strong').textContent).toBe('回合未完成')
  expect(issue.querySelector('.neo-issue-input').textContent).toBe('原訊息 · 這什麼問題')
  expect(issue.querySelector('p').textContent).toBe('供應商額度不足。請查看供應商用量。')
  expect(issue.querySelector('details summary').textContent).toBe('查看錯誤詳情')
  expect(issue.querySelector('details code').textContent).toBe('QUOTA')
  expect(issue.querySelector('details').textContent).toContain('輸入 #4 · 紀錄 #6')
})

it('keeps the continuation diagnostic and receipt location inside the collapsed details', async () => {
  const code = 'MODEL_CONTINUATION_MISMATCH'
  const issue = await render({ ...row, code, title: '回合失敗 · ' + code })
  expect(issue.querySelector('p').textContent).toBe('模型無法接續這個回合。已保留先前的工作紀錄。')
  expect(issue.querySelector('details').open).toBe(false)
  expect(issue.querySelector('details code').textContent).toBe(code)
  expect(issue.querySelector('details').textContent).toContain('輸入 #4 · 紀錄 #6')
  expect(issue.querySelector('button')).toBeNull()
  expect(issue.textContent.split(code)).toHaveLength(2)
})

it('keeps the specific messages for local stops and unknown codes', async () => {
  expect((await render({ ...row, code: 'REQUEST_BYTES_EXCEEDED' })).querySelector('p').textContent).toBe(
    '請縮短輸入或減少附件，再提出新的請求。',
  )
  expect((await render({ ...row, code: 'MODEL_TRUNCATED' })).querySelector('p').textContent).toBe(
    '模型輸出遭截斷，這次回答未完成',
  )
  expect((await render({ ...row, code: 'RATE_LIMIT' })).querySelector('p').textContent).toBe(
    '供應商暫時限制請求。請稍後重試。',
  )
  const truncated = await render({ ...row, code: 'MODEL_TRUNCATED' })
  expect(truncated.querySelector('strong').textContent).toBe('回答未完成')
  expect((await render({ ...row, code: 'TOOL_REPEAT_NO_PROGRESS', component: 'session' })).querySelector('p').textContent).toBe(
    '回合失敗 · QUOTA',
  )
  const blocked = await render({ ...row, code: 'REQUEST_BYTES_EXCEEDED', blockedBeforeModel: true })
  expect(blocked.querySelector('strong').textContent).toBe('這一步未送至模型')
})
