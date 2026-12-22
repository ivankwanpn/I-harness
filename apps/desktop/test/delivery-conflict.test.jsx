import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { ProposalDelivery } from '../src/ProposalDelivery.jsx'

vi.mock('../build/retained.mjs', () => ({ SettingsDialog: ({ children }) => children }))

it('shows the observed conflict and any retained recovery path without issuing another delivery', () => {
  const bridge = { request: vi.fn() }
  const receipt = {
    status: 'partial', phase: 'settled', files: [{ path: 'invoice.txt', state: 'ready' }],
    observations: [{ path: 'invoice.txt', state: 'different' }],
    conflict: { path: 'invoice.txt', diff: '@@ -2 +2 @@\n-amount = 100\n+amount = 200 <external>' },
    recoveryPath: '.ih-edit-123456/invoice.txt',
  }
  const html = renderToStaticMarkup(<ProposalDelivery bridge={bridge} sessionId="fixture" initialReceipt={receipt} />)
  expect(html).toContain('部分檔案已相符')
  expect(html).toContain('invoice.txt · 套用時的首處差異')
  expect(html).toContain('-amount = 100\n+amount = 200 &lt;external&gt;')
  expect(html).toContain('.ih-edit-123456/invoice.txt')
  expect(bridge.request).not.toHaveBeenCalled()
})
