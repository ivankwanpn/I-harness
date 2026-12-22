import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { expect, it, vi } from 'vitest'
import { SessionDiagnostics } from '../src/SessionDiagnostics.jsx'

it('distinguishes live verification, a passive record and an interrupted owner in the local report', async () => {
  const dom = new JSDOM('<main></main>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main'))
  const uncertain = { active: 'outcome-unconfirmed', hold: 'held', fault: 'tool-outcome-unconfirmed' }
  const request = vi.fn()
    .mockResolvedValueOnce({
      observer: 'live', active: 'started', hold: 'none', fault: uncertain.fault, modelStage: 'receiving',
    })
    .mockResolvedValueOnce({ observer: 'journal-only', ...uncertain })
    .mockResolvedValueOnce({ observer: 'live', ...uncertain })
  const capture = () => ({ sessionId: 'sample' })
  const read = label => [...document.querySelectorAll('dt')].find(dt => dt.textContent === label).nextElementSibling.textContent
  const refresh = () => act(async () => document.querySelector('footer button').click())
  try {
    await act(async () => root.render(<SessionDiagnostics bridge={{ request }} capture={capture} />))
    expect(read('前景回合')).toBe('回合進行中')
    expect(read('最後觀測的模型階段')).toBe('收到模型回應')
    expect(read('本回合或最近回合的故障')).toBe('工具操作結果尚未確定')
    expect(document.body.textContent).not.toContain('回合已中斷')
    await refresh()
    expect(read('前景回合')).toBe('未能確認')
    expect(read('需要介入')).toBe('未能確認')
    expect(document.body.textContent).not.toContain('回合已中斷')
    await refresh()
    expect(read('前景回合')).toBe('回合已中斷')
    expect(request.mock.calls).toEqual(Array.from({ length: 3 }, () => ['diagnostics/read', capture()]))
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    vi.unstubAllGlobals()
  }
})
