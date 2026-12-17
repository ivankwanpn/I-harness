import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { manualCompactOutcome } from '../src/manual-compact-result.mjs'
import { setLanguage } from '../src/ui-language.mjs'

const TOO_SMALL =
  '較舊內容太少或無法切成可摘要的範圍，未產生摘要；已保留完整歷史。'

let dom
beforeEach(() => {
  dom = new JSDOM('', { url: 'https://compact.test/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  setLanguage('zh-Hant')
})

afterEach(() => {
  setLanguage('zh-Hant')
  dom.window.close()
  vi.unstubAllGlobals()
})

it('distinguishes compacted history from older content that is too small to summarize', () => {
  expect(manualCompactOutcome({ status: 'nothing', reason: 'already-compacted' })).toEqual({
    done: '沒有可壓縮的較舊內容。',
  })
  const tooSmall = manualCompactOutcome({ status: 'nothing', reason: 'too-small' })
  expect(tooSmall).toEqual({ done: TOO_SMALL })
  expect(tooSmall.done).not.toContain('沒有可壓縮的較舊內容')
  // Older or partial hosts may omit the reason; only the explicit threshold gets the new explanation.
  expect(manualCompactOutcome({ status: 'nothing' })).toEqual({
    done: '沒有可壓縮的較舊內容。',
  })
})

it('keeps the other manual compact outcomes mapped to their status or issue messages', () => {
  expect(manualCompactOutcome({ status: 'completed', applied: true })).toEqual({
    done: '已壓縮較舊的上下文。',
  })
  expect(manualCompactOutcome({ status: 'completed', applied: false })).toEqual({
    issue: '摘要已完成，但歷史已變更，未自動套用。',
  })
  expect(manualCompactOutcome({ status: 'busy', jobId: 'job' })).toEqual({
    issue: '已有摘要工作正在進行。',
  })
  expect(manualCompactOutcome({ status: 'stopped' })).toEqual({ issue: '壓縮已停止。' })
  for (const result of [{ status: 'failed' }, { status: 'unconfirmed' }, undefined])
    expect(manualCompactOutcome(result)).toEqual({ issue: '壓縮未完成。' })
})

it.each([
  [
    'en',
    'The older content is too small or can’t be split into a worthwhile summary range, so no summary was generated; the full history was kept.',
    'There is no older content to compact.',
    'Older context compacted.',
  ],
  [
    'zh-Hans',
    '较旧内容太少或无法切成可摘要的范围，未生成摘要；已保留完整历史。',
    '没有可压缩的较旧内容。',
    '已压缩较旧的上下文。',
  ],
])('shows the truthful manual compact reason in %s', (language, tooSmall, already, compacted) => {
  setLanguage(language)
  expect(manualCompactOutcome({ status: 'nothing', reason: 'too-small' })).toEqual({ done: tooSmall })
  expect(manualCompactOutcome({ status: 'nothing', reason: 'already-compacted' })).toEqual({
    done: already,
  })
  expect(manualCompactOutcome({ status: 'completed', applied: true })).toEqual({ done: compacted })
})
