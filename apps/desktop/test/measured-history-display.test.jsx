import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { it, expect } from 'vitest'
import { HistoryWindowStats } from '../src/HistoryWindowStats.jsx'

it.each(['live', 'reopened'])(
  'shows the effective expansion for %s readings without claiming a reduction',
  (phase) => {
    const budget = {
      configuredBytes: 98304,
      budgetSource: 'default',
      budgetBytes: 196608,
      selectedBytes: 184320,
      fullBytes: 264002,
      reason: 'history-budget',
      ...(phase === 'live' ? { completedTurns: 22, includedTurns: 20 } : { source: 'bounded' }),
    }
    const html = renderToStaticMarkup(<HistoryWindowStats budget={budget} />)
    expect(html).toContain('依模型容量擴大')
    expect(html).toContain('184,320 / 196,608 bytes')
    expect(html).not.toContain('縮減')
  },
)
