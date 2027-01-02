import { JSDOM } from 'jsdom'
import React, { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TurnChangeCard, TurnReviewPanel, TurnReviews } from '../src/TurnChanges.jsx'
import { locale, setLanguage } from '../src/ui-language.mjs'
import { timelineRows } from '../src/view.mjs'

vi.mock('../build/retained.mjs', () => ({
  LightweightDiffPreview: ({ text }) => <pre>{text}</pre>,
  SettingsDialog: ({ children }) => <div role="dialog">{children}</div>,
}))

const query = { sessionId: 'parent', birth: 'a'.repeat(64), start: 2, inputId: 'lead' }
const version = 'b'.repeat(64)
const previous = locale()
let root, request

beforeEach(() => {
  const { window } = new JSDOM('<main></main>', { url: 'https://turn.test/' })
  window.HTMLElement.prototype.scrollIntoView = () => {}
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('localStorage', window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.querySelector('main'))
})

afterEach(async () => {
  await act(async () => root.unmount())
  setLanguage(previous)
  window.close()
  vi.unstubAllGlobals()
})

function summary(count, teamEdits) {
  return {
    source: 'workspace', version, canRewind: false, teamEdits,
    statistics: { files: count, insertions: count * 2, deletions: count, binary: 0 },
    files: Array.from({ length: count }, (_, i) => ({
      path: `src/lead-${i}.ts`, status: 'M', insertions: 2, deletions: 1, restore: 'preview',
    })),
  }
}

function Conversation({ view, bridge }) {
  const [tab, show] = useState()
  const [answer] = timelineRows(view.records)
  return (
    <TurnReviews bridge={bridge} view={view} tabs={{ show }}>
      {answer.changes && <TurnChangeCard turn={answer.changes} />}
      {tab && <TurnReviewPanel tab={tab} />}
    </TurnReviews>
  )
}

async function render(hints, data, language = 'zh-Hant') {
  setLanguage(language)
  request = vi.fn(async (method, { path }) => {
    if (method === 'turn/restore-preview')
      return { path, action: 'restore', digest: 'c'.repeat(64), diff: '-new\n+old' }
    if (method !== 'turn/changes') throw Error(method)
    return path ? { path, version, diff: '-old\n+new' } : data
  })
  const { sessionId, birth, start, inputId } = query
  const fact = { type: 'turn/end', start, inputId, answer: 'Finished.' }
  const view = { sessionId, birth, workspaceEdits: true, records: [{ revision: 9, fact, ...hints }] }
  await act(async () => root.render(<Conversation view={view} bridge={{ request }} />))
}

it('skips ordinary answers and keeps direct edits reviewable without a team total', async () => {
  await render({}, null)
  expect(request).not.toHaveBeenCalled()
  await render({ changeRevision: 4 }, summary(1))
  expect(request.mock.calls).toEqual([['turn/changes', query]])
  expect(document.body.textContent).toContain('本回合記錄了 1 個檔案的編輯操作')
  expect(document.querySelector('.neo-change-detail').textContent).toBe('查看編輯紀錄')
  expect(document.querySelector('.neo-team-edit-summary')).toBeNull()
})

it('does not infer a count from a delegation hint or inconsistent totals', async () => {
  await render({ teamReview: true }, null)
  expect(request.mock.calls).toEqual([['turn/changes', query]])
  expect(document.querySelector('.neo-turn-changes')).toBeNull()
  await render({ changeRevision: 4 }, summary(1, { total: 35, direct: 1, additional: 31 }))
  expect(document.querySelector('.neo-team-edit-summary')).toBeNull()
  expect(document.querySelector('.neo-change-file')).not.toBeNull()
})

it.each([
  ['zh-Hant', '本回合共編輯 1 個檔案', '主代理 0 個 · 隊友另編輯 1 個'],
  ['zh-Hans', '本轮共编辑 1 个文件', '主代理 0 个 · 队友另编辑 1 个'],
  ['en', '1 file edited this turn', 'Lead agent: 0 · Teammates edited 1 more'],
])('shows only verified teammate counts in %s, with no empty review or restore', async (language, title, split) => {
  await render({ teamReview: true }, summary(0, { total: 1, direct: 0, additional: 1 }), language)
  expect(request.mock.calls).toEqual([['turn/changes', query]])
  const card = document.querySelector('.neo-turn-changes')
  expect(card.textContent).toContain(title)
  expect(card.textContent).toContain(split)
  expect(card.querySelector('button, .neo-diff-stat, .neo-turn-files')).toBeNull()
})

it('separates the 35/4/31 total from the lead-only lines, list, detail and restore preview', async () => {
  await render({ changeRevision: 7 }, summary(4, { total: 35, direct: 4, additional: 31 }))
  const card = document.querySelector('.neo-turn-changes')
  expect(card.textContent).toContain('本回合共編輯 35 個檔案')
  expect(card.textContent).toContain('主代理 4 個 · 隊友另編輯 31 個')
  expect(card.querySelector('header').textContent).toContain('主代理的檔案與增刪行數')
  expect(card.querySelector('header .neo-diff-stat').textContent).toBe('+8 −4')
  const more = card.querySelector('.neo-change-more')
  expect(more.textContent).toContain('顯示主代理另外 1 個檔案')
  await act(async () => more.click())
  expect(card.querySelectorAll('.neo-change-file')).toHaveLength(4)
  const open = card.querySelector('.neo-change-detail')
  expect(open.textContent).toBe('查看主代理編輯紀錄')
  await act(async () => open.click())
  const panel = document.querySelector('.neo-turn-review')
  expect(panel.querySelectorAll('.neo-change-file')).toHaveLength(4)
  const preview = panel.querySelector('.neo-restore-file')
  expect(preview.textContent).toContain('預覽復原主代理的編輯')
  await act(async () => preview.click())
  const detail = { ...query, path: 'src/lead-0.ts', version }
  expect(request).toHaveBeenCalledWith('turn/changes', detail)
  expect(request).toHaveBeenLastCalledWith('turn/restore-preview', detail)
})
