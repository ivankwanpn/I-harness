import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { contextNotice, restoreMeasurements } from '../src/context-evidence.mjs'
import { contextIndicatorValue } from '../src/context-reading.mjs'
import { ContextOverview, InputMeterPanel } from '../src/InputMeter.jsx'

const selection = { profile: 'p', model: 'm' }
const turn = { inputId: 'question', start: 4 }
const old = { ...turn, ...selection, status: 'completed', step: 8, input: 74, capacity: 100, quality: 'reported' }
const viewOf = (records, choice) => ({ ...restoreMeasurements(records, choice), live: { ...turn, step: 8, selection } })
const present = (view, reading) => contextNotice(view, { type: 'model/presentation', reading })
const value = view => contextIndicatorValue(view, selection)
const estimated = { ...old, quality: 'estimated', input: 87, inputMeter: { capacity: 100, breakdown: { total: 87, coverage: 'complete' } } }
const cut = { epoch: 1, step: 8, contextRetry: 1, coveredBatches: 2 }
const choice = { version: 2, key: 'new' }

it('a same-step retry fold invalidates the report on live, restore and following estimates until remeasured', () => {
  const retry = { ...estimated, contextRetry: 1, activeContext: cut }
  const next = { ...estimated, step: 11, activeContext: cut }
  let live = contextNotice(viewOf([old]), { type: 'model/size', ...turn, step: 8, contextRetry: 1, decision: 'selected', selection, activeContext: cut })
  expect(value(live)).toMatchObject({ value: null, waiting: true })
  const records = [old]
  for (const row of [retry, next]) {
    records.push(row)
    live = present(live, row)
    for (const v of [live, viewOf(records)]) {
      expect(value(v)).toMatchObject({ value: null, waiting: true })
      expect(v.lastReported).toBeNull()
    }
  }
  const fresh = { ...old, step: 14, input: 58, activeContext: cut }
  for (const v of [present(live, fresh), viewOf([...records, fresh])])
    expect(value(v)).toMatchObject({ value: 58, waiting: false, estimated: false })
})

it('does not label an older live breakdown as current while the retry has no meter', () => {
  const view = viewOf([old])
  view.inputMeter = { ...turn, ...selection, step: 9, meter: estimated.inputMeter }
  const render = () => renderToStaticMarkup(<InputMeterPanel view={view} draft={{ text: '' }} />)
  expect(render()).toContain('本次已選擇的請求')
  view.live = { ...view.live, step: 9, contextRetry: 1 }
  view.modelSize = { ...turn, step: 9, selection, contextRetry: 1, decision: 'selected' }
  expect(render()).not.toContain('本次已選擇的請求')
  view.inputMeter.contextRetry = 1
  expect(render()).toContain('本次已選擇的請求')
})

it('does not reuse the original history report when a deferred summary first enters the request', () => {
  const deferred = { ...old, historyBudget: { source: 'checkpoint', deferredSummary: { key: choice.key, selectionVersion: choice.version } } }
  const used = { ...estimated, step: 9, historyBudget: { source: 'summary', summaryKey: choice.key, summarySelectionVersion: choice.version } }
  const view = viewOf([deferred], choice)
  expect(value(view).value).toBe(74)
  const selecting = contextNotice(view, { type: 'context/window', ...turn, window: { summary: choice } })
  expect(value(selecting)).toMatchObject({ value: null, waiting: true })
  for (const v of [present(view, used), viewOf([deferred, used], choice)]) {
    expect(value(v)).toMatchObject({ value: null, waiting: true })
    expect(value(present(v, { ...used, step: 12, quality: 'reported', input: 35 }))).toMatchObject({ value: 35, waiting: false })
  }
})

it('marks a real selection, not a stale selection, and rejects old notices and another session birth', () => {
  const view = { ...viewOf([old]), birth: 'current' }
  const notice = { type: 'context/selection', selection: choice }
  const pending = contextNotice(view, notice)
  expect(contextNotice(view, { ...notice, birth: 'old' })).toBe(view)
  expect(contextNotice(pending, notice)).toBe(pending)
  expect(value(pending).waiting).toBe(true)
  expect(renderToStaticMarkup(<ContextOverview view={pending} current={selection} />)).toContain('等待新實報')
  expect(present(pending, { ...old, step: 7 })).toBe(pending)
  expect(present(pending, { ...old, step: 9, inputId: 'other' })).toBe(pending)
  expect(value(present(pending, { ...old, step: 9 })).waiting).toBe(true)
})

it('replays the last cut after an estimated follow-up and does not count its carried epoch twice', () => {
  const fresh = { ...old, step: 8, contextRetry: 1, activeContext: cut, input: 44 }
  const after = { ...estimated, step: 11, activeContext: cut }
  const restored = viewOf([old, fresh, after])
  expect(value(restored)).toMatchObject({ value: 44, waiting: false, safetyValue: 87 })
  const plain = renderToStaticMarkup(<ContextOverview view={restored} current={selection} />)
  expect(plain).toContain('44 / 100')
  expect(plain).toContain('87 / 100')
  expect(plain).not.toContain('等待新實報')
})
