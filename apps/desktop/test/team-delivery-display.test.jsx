import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProposalDecision } from '../src/ProposalDecision.jsx'
import { adoptionText, completionText, teammateReport } from '../src/team-results.mjs'
import { timelineRows } from '../src/view.mjs'
import { setLanguage } from '../src/ui-language.mjs'

vi.mock('../build/retained.mjs', () => ({
  SettingsDialog: ({ title, children }) => (
    <section role="dialog" aria-label={title}>
      {children}
    </section>
  ),
  LightweightDiffPreview: ({ text }) => <pre>{text}</pre>,
}))

const proposal = { permission: 'propose', status: 'completed' }
const review = { permission: 'review', status: 'completed', receipt: { approved: true } }
const revision = 'a'.repeat(40)
const applied = 'c'.repeat(40)
const later = 'd'.repeat(40)
const preview = {
  revision,
  parentRevision: revision,
  target: 'b'.repeat(40),
  digest: 'e'.repeat(64),
  files: [
    { path: 'note.md', status: 'M' },
    { path: 'extra.md', status: 'A' },
  ],
}
const held = { ...preview, teamReviewRequired: true }
const stale = { ...preview, parentRevision: later, stale: true }
const previous = { ...preview, parentRevision: later, applied }

it('reports read-only analysis even when the reviewer approved it', () => {
  const tasks = [{ permission: 'read', status: 'completed' }, review]
  expect(completionText({ phase: 'completed', tasks })).toBe('唯讀分析完成')
})

it('distinguishes a completed edit from both team review and manual adoption', () => {
  expect(completionText({ phase: 'completed', tasks: [proposal] })).toBe('已產生編輯建議')
  const pending = { permission: 'review', status: 'claimed' }
  expect(completionText({ phase: 'active', tasks: [proposal, pending] })).toBeUndefined()
  expect(adoptionText(held)).toBe('尚未通過複核')
  expect(completionText({ phase: 'completed', tasks: [proposal, review] })).toBe('複核通過')
  expect(adoptionText(preview)).toBe('待你採納 · 父提案 aaaaaaaaaa')
})

it('identifies a changed parent separately from adoption at the current or an earlier revision', () => {
  expect(adoptionText(stale)).toBe('父提案已變更 · 原版本 aaaaaaaaaa · 目前 dddddddddd')
  expect(adoptionText({ ...preview, parentRevision: applied, applied })).toBe('已採納至 cccccccccc')
  expect(adoptionText(previous)).toBe('採納收據 cccccccccc · 目前版本 dddddddddd')
})

it('compares full revisions even when the displayed prefixes match', () => {
  const receipt = '1234567890' + 'a'.repeat(54)
  const parentRevision = '1234567890' + 'b'.repeat(54)
  expect(adoptionText({ revision: '0'.repeat(64), parentRevision, applied: receipt })).toBe(
    '採納收據 1234567890 · 目前版本 1234567890',
  )
})

it.each([
  ['preview unavailable', null],
  ['missing parent', { revision, applied }],
  ['missing base', { parentRevision: applied, applied }],
  ['short matching IDs', { revision, parentRevision: 'cccccccccc', applied: 'cccccccccc' }],
  ['invalid receipt', { ...preview, applied: 'x'.repeat(40) }],
  ['unverified despite matching base', { ...preview, stale: true }],
])('keeps adoption unverified for %s', (_, result) => {
  expect(adoptionText(result)).toBe('版本待確認')
})

describe('team suggestion display', () => {
  let dom, root
  beforeEach(() => {
    dom = new JSDOM('<main></main>', { url: 'http://127.0.0.1/' })
    vi.stubGlobal('window', dom.window)
    vi.stubGlobal('document', dom.window.document)
    vi.stubGlobal('localStorage', dom.window.localStorage)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  })

  afterEach(async () => {
    try {
      await act(async () => root?.unmount())
      root = undefined
      setLanguage('zh-Hant')
    } finally {
      dom.window.close()
      vi.unstubAllGlobals()
    }
  })

  const unit = { tool: 'run_workspace_check', id: 'unit', status: 'failed', exitCode: 1 }
  const interrupted = { status: 'interrupted', answer: null, verification: { scope: 'turn', checks: [unit], omitted: 0 } }

  it.each([
    ['zh-Hant', '已中斷', '失敗', '退出碼 1'],
    ['zh-Hans', '已中断', '失败', '退出码 1'],
    ['en', 'Interrupted', 'Failed', 'Exit code 1'],
  ])('shows the check receipt after an interrupted lead in %s', (language, status, result, exit) => {
    setLanguage(language)
    const inputId = 'teammate:~tm-c-' + 'a'.repeat(24)
    const text = JSON.stringify(interrupted)
    const facts = [
      { type: 'input/admitted', inputId, origin: { kind: 'host', purpose: 'teammate' }, text },
      { type: 'turn/interrupted', inputId: 'lead', start: 2 },
      { type: 'input/cancelled', inputId },
    ]
    const rows = timelineRows(facts.map((fact, i) => ({
      revision: i + 3, fact,
      ...(fact.type === 'input/cancelled' && { teammateReportOnly: true, teammateReportText: text }),
    })))
    const report = rows.find(r => r.id === 'teammate-report:3')
    expect(report).toMatchObject({ kind: 'message', role: 'assistant' })
    for (const token of [status, 'unit', result, exit]) expect(report.text).toContain(token)
    expect(facts[0].text).toBe(text)
  })

  it('keeps the original answer and only labels validated turn checks as passed', () => {
    setLanguage('en')
    const answer = 'Review **details**'
    const passed = { tool: 'run_confined_snapshot_check', id: 'smoke', status: 'passed', exitCode: 0 }
    const render = (checks, scope = 'turn') => teammateReport(JSON.stringify({
      status: 'completed', answer, verification: { scope, checks, omitted: 0 },
    }))
    const report = render([unit, passed])
    for (const token of [answer, 'unit', 'Failed', 'smoke', 'Passed', 'Exit code 0']) expect(report).toContain(token)
    expect(render([passed], 'session')).toBe(answer)
    const prose = JSON.stringify({ verification: { scope: 'turn', checks: [passed], omitted: 0 } })
    expect(teammateReport(JSON.stringify({ status: 'completed', answer: prose }))).toBe(prose)
    const v2 = { ...passed, tool: 'run_workspace_check', schemaVersion: 2, approvalSource: 'lead', durationMs: 152 }
    expect(render([v2])).toContain('Passed · Exit code 0 · Lead approved · Ran for 152 ms')
    expect(render([{ ...v2, approvalSource: 'human' }])).toContain('Human approved')
    expect(render([{ ...v2, status: 'unrun', exitCode: null, reason: 'approval-timeout' }])).toContain('Approval timed out')
    const invalidV2 = render([
      { ...v2, schemaVersion: 3 }, { ...v2, approvalSource: 'child' }, { ...v2, durationMs: -1 },
      { ...v2, outputTruncated: true }, { ...v2, outcomeUnknown: true }, { ...v2, reason: 'approval-error' },
    ])
    expect(invalidV2).not.toContain('Passed')
    expect(invalidV2).toContain('Unknown')
    const invalid = render([
      { ...passed, tool: 'read_file' }, { ...passed, id: 'bad\n# injected' },
      { ...passed, exitCode: 1 }, { ...passed, exitCode: '0' }, { ...passed, outputTruncated: true },
      { ...passed, status: 'failed' }, { ...passed, status: 'unknown' }, { ...passed, outcomeUnknown: true },
    ])
    expect(invalid).not.toContain('Passed')
    expect(invalid).not.toContain('injected')
    expect(invalid).toContain('Failed')
    expect(invalid).toContain('Unknown')
    expect(invalid).toContain('Recorded output truncated')
    const unrun = render([{ tool: 'run_confined_snapshot_command', id: null, status: 'unrun', exitCode: null }])
    expect(unrun).toContain('Isolated snapshot command · Not run')
    expect(unrun).not.toContain('Exit code')
  })

  it('preserves the receipt and current revision when switching languages', () => {
    setLanguage('zh-Hans')
    expect(adoptionText(previous)).toBe('采纳记录 cccccccccc · 当前版本 dddddddddd')
    expect(adoptionText(preview)).toBe('等待采纳 · 父提案 aaaaaaaaaa')
    setLanguage('en')
    expect(adoptionText(previous)).toBe('Applied at cccccccccc · Current revision dddddddddd')
    expect(adoptionText(preview)).toBe('Awaiting your approval · Parent aaaaaaaaaa')
  })

  const sessionId = 'team-display'
  const id = 'f'.repeat(64)
  async function openSuggestion(result) {
    const close = vi.fn()
    const refresh = vi.fn()
    const request = vi.fn(async (method, params) => {
      if (method === 'coding/preview') return result
      if (method === 'coding/detail') return { path: params.path, diff: '+ change in ' + params.path }
      if (method === 'coding/apply') return { revision: applied }
      throw new Error('Unexpected request ' + method)
    })
    root = createRoot(document.querySelector('main'))
    await act(async () => {
      root.render(
        <ProposalDecision
          bridge={{ request }}
          sessionId={sessionId}
          suggestionId={id}
          writable
          close={close}
          refresh={refresh}
        />,
      )
    })
    expect(request).toHaveBeenCalledWith('coding/preview', { sessionId, id })
    expect(document.querySelector('pre').textContent).toBe('+ change in note.md')
    return { request, refresh, close }
  }

  it.each([
    ['stale', stale, '父提案已變更。這份建議只供檢閱。'],
    ['teamReviewRequired', held, '團隊尚未通過審查。這份建議只供檢閱。'],
    ['receipt without a verified parent', { ...preview, parentRevision: undefined, applied }, '版本待確認'],
    ['already applied to the current revision', { ...preview, parentRevision: applied, applied }, '已採納至 cccccccccc'],
    ['already applied to an earlier revision', previous, '採納收據 cccccccccc · 目前版本 dddddddddd'],
  ])('allows inspection but no adoption when %s', async (_, result, status) => {
    const { request, refresh, close } = await openSuggestion(result)
    const initialStatus = document.querySelector('[role="status"]')?.textContent
    // Exercise every available action, including any mistakenly exposed apply button.
    for (const button of document.querySelectorAll('button')) await act(async () => button.click())
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      'coding/preview',
      'coding/detail',
      'coding/detail',
    ])
    expect(close).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    expect(initialStatus).toBe(status)
    expect(document.querySelector('pre').textContent).toBe('+ change in extra.md')
  })

  it('applies the reviewed suggestion only on an explicit click and shows the new receipt', async () => {
    const { request, refresh } = await openSuggestion(preview)
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent === '採納到父提案')
    expect(button.disabled).toBe(false)
    expect(request.mock.calls.map(([method]) => method)).toEqual(['coding/preview', 'coding/detail'])
    await act(async () => button.click())
    expect(request).toHaveBeenCalledTimes(3)
    expect(request).toHaveBeenLastCalledWith('coding/apply', {
      sessionId,
      id,
      revision,
      target: preview.target,
      digest: preview.digest,
    })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[role="dialog"]').getAttribute('aria-label')).toBe('已採納建議')
    expect(document.querySelector('[role="status"] code').textContent).toBe('cccccccccccc')
  })
})
