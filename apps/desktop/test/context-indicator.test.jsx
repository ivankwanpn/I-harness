import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContextIndicator, contextIndicatorValue } from '../src/ContextIndicator.jsx'

const selection = { model: 'm', profile: 'p' }
const turn = { inputId: 'q', start: 3 }
const report = { ...turn, ...selection, step: 3, quality: 'reported', input: 74, capacity: 100 }
const size = (estimatedInputTokens = 95, inputCeilingTokens = 100) => ({
  ...turn, step: 6, selection, decision: 'selected',
  measurement: { coverage: 'complete', estimatedInputTokens, inputCeilingTokens },
})
const selected = { lastReading: report, modelSize: size() }
const meter = {
  breakdown: { coverage: 'complete', total: 95 },
  reportedTotals: { input: 74 },
  projection: { kind: 'estimate', estimatedInputTokens: 82 },
}

describe('contextIndicatorValue', () => {
  it('keeps the ring at 74 across report 74 → local 95 → report 74, including an estimated receipt', () => {
    const estimated = { ...report, step: 6, input: 95, quality: 'estimated', inputMeter: meter }
    const stable = { input: 74, capacity: 100, value: 74, estimated: false, blocked: false, model: 'm', waiting: false }
    expect(contextIndicatorValue({ lastReading: report }, selection)).toMatchObject({ ...stable, safetyValue: null })
    for (const view of [
      selected,
      { lastReading: estimated, lastReported: report },
      { ...selected, lastReading: { ...report, step: 6 } },
    ]) {
      expect(contextIndicatorValue(view, selection)).toEqual({
        ...stable, safetyInput: 95, safetyCapacity: 100, safetyValue: 95,
      })
    }
    const next = { ...report, step: 6, input: 76, inputMeter: meter }
    expect(contextIndicatorValue({ lastReading: next, lastReported: report }, selection))
      .toMatchObject({ value: 76, estimated: false, safetyValue: 95 })
  })

  it('does not carry a report into a different profile, model, session or birth', () => {
    for (const route of [{ ...selection, profile: 'other' }, { ...selection, model: 'other' }]) {
      expect(contextIndicatorValue(selected, route)).toMatchObject({ value: null, safetyValue: null })
      const view = { ...selected, modelSize: { ...size(), selection: route } }
      expect(contextIndicatorValue(view, route)).toMatchObject({ value: 95, estimated: true })
    }
    for (const scope of [{ sessionId: 'old' }, { birth: 'old' }]) {
      const view = { sessionId: 'new', birth: 'new', lastReported: { ...report, ...scope }, modelSize: size() }
      expect(contextIndicatorValue(view, selection)).toMatchObject({ value: 95, estimated: true })
    }
  })

  it('can carry the report into the next turn, but not an old safety budget or another live input', () => {
    const live = { inputId: 'next', start: 9, step: 9, selection }
    const lastReading = { ...report, inputMeter: meter }
    expect(contextIndicatorValue({ live, lastReading }, selection))
      .toMatchObject({ value: 74, estimated: false, safetyValue: null })
    expect(contextIndicatorValue({ live, lastReading, modelSize: { ...size(), ...live } }, selection))
      .toMatchObject({ value: 74, estimated: false, safetyValue: 95 })
    const conflict = { ...lastReading, start: 9, step: 9 }
    expect(contextIndicatorValue({ live, lastReading: conflict }, selection))
      .toMatchObject({ value: null, safetyValue: null })
  })

  it('does not borrow an input or limit from another request', () => {
    expect(contextIndicatorValue({ ...selected, modelSize: size(90, 200) }, selection))
      .toMatchObject({ input: 90, capacity: 200, value: 45, estimated: true, safetyValue: 45 })
    const lastReading = { ...report, step: 9, capacity: undefined }
    expect(contextIndicatorValue({ ...selected, lastReading }, selection))
      .toMatchObject({ input: 74, capacity: undefined, value: null, estimated: false, safetyValue: null })
    expect(contextIndicatorValue({ ...selected, modelSize: size(95, null) }, selection))
      .toMatchObject({ input: 95, capacity: undefined, value: null, safetyValue: null })
  })

  it('keeps unknown distinct from measured zero and ignores partial, projected and billed totals', () => {
    expect(contextIndicatorValue(null, selection)).toMatchObject({ value: null, safetyValue: null })
    const partial = { ...meter, breakdown: { coverage: 'incomplete', knownSubtotal: 50 } }
    const lastReading = { ...report, input: 0, inputMeter: partial }
    expect(contextIndicatorValue({ lastReading }, selection))
      .toMatchObject({ value: 0, estimated: false, safetyInput: undefined, safetyValue: null })
    const measurement = { ...size().measurement, coverage: 'incomplete' }
    expect(contextIndicatorValue({ modelSize: { ...size(), measurement } }, selection))
      .toMatchObject({ input: undefined, capacity: 100, value: null, safetyValue: null })
  })

  it('accepts only the matching request breakdown, not the previous step or pre-retry estimate', () => {
    const inputMeter = { ...turn, ...selection, step: 6, meter: { ...meter, capacity: 100 } }
    const modelSize = { ...size(), measurement: { inputCeilingTokens: 100 } }
    expect(contextIndicatorValue({ modelSize, inputMeter }, selection)).toMatchObject({ safetyValue: 95 })
    for (const stale of [{ step: 3 }, { inputId: 'other' }, { profile: 'other' }]) {
      expect(contextIndicatorValue({ modelSize, inputMeter: { ...inputMeter, ...stale } }, selection))
        .toMatchObject({ safetyValue: null })
    }
    const retry = { ...modelSize, contextRetry: 1 }
    const previous = { ...report, step: 6, inputMeter: meter }
    expect(contextIndicatorValue({ modelSize: retry, inputMeter, lastReading: previous }, selection))
      .toMatchObject({ value: null, safetyValue: null })
    const lastReading = { ...report, step: 6, contextRetry: 1, input: 53 }
    expect(contextIndicatorValue({ lastReading, modelSize: { ...size(), decision: 'blocked' } }, selection))
      .toMatchObject({ value: 53, blocked: false, safetyValue: null })
  })

  it('waits after an applied cut, not during compression, and can still show a fresh local budget', () => {
    const lastReading = { ...report, inputMeter: meter }
    const view = { lastReading, lastReported: report, contextPending: true }
    expect(contextIndicatorValue(view, selection))
      .toMatchObject({ input: undefined, value: null, waiting: true, safetyValue: null })
    expect(contextIndicatorValue({ ...view, modelSize: size(42) }, selection))
      .toMatchObject({ value: null, waiting: true, safetyValue: 42 })
    expect(contextIndicatorValue({ lastReading, compacting: true }, selection))
      .toMatchObject({ value: 74, waiting: false, safetyValue: 95 })
  })

  it('rounds sub-limit estimates down from 100 but preserves actual and blocked pressure', () => {
    expect(contextIndicatorValue({ modelSize: size(999, 1000) }, selection))
      .toMatchObject({ value: 99, safetyValue: 99, estimated: true })
    const lastReading = { ...report, input: 999, capacity: 1000 }
    expect(contextIndicatorValue({ lastReading }, selection)).toMatchObject({ value: 100, estimated: false })
    expect(contextIndicatorValue({ modelSize: size(100) }, selection))
      .toMatchObject({ value: 100, safetyValue: 100 })
    const modelSize = { ...size(108), decision: 'blocked' }
    expect(contextIndicatorValue({ modelSize }, selection))
      .toMatchObject({ blocked: true, estimated: true, value: 108, safetyValue: 108 })
    expect(contextIndicatorValue({ modelSize }, { ...selection, profile: 'other' }))
      .toMatchObject({ blocked: false, value: null, safetyValue: null })
  })
})

describe('ContextIndicator', () => {
  let root, editor, button, svg, click
  const tip = () => document.querySelector('[role=tooltip]')
  const pointer = (type, target, relatedTarget, pointerType = 'mouse') => act(async () => {
    target.dispatchEvent(new window.PointerEvent(type, { pointerType, relatedTarget, bubbles: true }))
  })
  const render = (view, current) => act(async () => {
    root.render(<><textarea /><ContextIndicator view={view} current={current} click={click} /></>)
  })

  beforeEach(async () => {
    const { window } = new JSDOM('<main></main>')
    vi.stubGlobal('window', window)
    vi.stubGlobal('document', window.document)
    vi.stubGlobal('innerWidth', 660)
    vi.stubGlobal('innerHeight', 470)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const { createRoot } = await import('react-dom/client')
    root = createRoot(document.querySelector('main'))
    click = vi.fn()
    await render({ lastReading: { input: 25, capacity: 100, quality: 'reported' } })
    editor = document.querySelector('textarea')
    button = document.querySelector('.neo-context-indicator')
    svg = button.querySelector('svg')
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    window.close()
    vi.unstubAllGlobals()
  })

  it('keeps the safety estimate in the open tooltip, not on the reported ring', async () => {
    await pointer('pointerover', svg, editor)
    await render(selected, selection)
    expect(button.getAttribute('aria-label')).toBe('上下文用量 74%')
    expect(svg.querySelector('.neo-ring-fill').getAttribute('stroke-dasharray')).toBe('74 100')
    expect(tip().textContent).toContain('最近實報輸入 74 tokens')
    expect(tip().textContent).toContain('本步安全估算約 95% · 95 / 100 tokens')
    await render({ lastReading: report, contextPending: true }, selection)
    expect(button.getAttribute('aria-label')).toContain('等待重新量測')
    expect(tip().textContent).not.toContain('%')
    expect(svg.querySelector('.neo-ring-fill')).toBeNull()
    await render({}, selection)
    expect(button.getAttribute('aria-label')).toContain('比例未知')
    expect(tip().textContent).not.toContain('0%')
    await render({ modelSize: { ...size(108), decision: 'blocked' } }, selection)
    expect(button.getAttribute('aria-label')).toContain('約 108%')
    expect(tip().textContent).toContain('這一步的請求未送出')
  })

  it('opens on the first pointerover from a mounted React editor even if its pointerout was lost', async () => {
    await pointer('pointerover', svg, editor)
    expect(tip()).not.toBeNull()
    expect(tip().textContent).toContain('25%')
    expect(button.getAttribute('aria-describedby')).toBe(tip().id)
    await pointer('pointerout', svg, editor)
    expect(tip()).toBeNull()
    expect(button.hasAttribute('aria-describedby')).toBe(false)
  })

  it.each(['Escape', 'click'])('keeps the tip dismissed after %s until the pointer re-enters', async action => {
    await pointer('pointerover', svg, null)
    expect(tip()).not.toBeNull()
    await act(async () => {
      if (action === 'click') button.click()
      else document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(click).toHaveBeenCalledTimes(action === 'click' ? 1 : 0)
    expect(tip()).toBeNull()
    const circle = svg.querySelector('circle')
    await pointer('pointerout', svg, circle)
    await pointer('pointerover', circle, svg)
    await pointer('pointermove', circle, null)
    expect(tip()).toBeNull()
    await pointer('pointerout', circle, editor)
    await pointer('pointerout', editor, svg)
    await pointer('pointerover', svg, editor)
    expect(tip()).not.toBeNull()
  })

  it('ignores touch while allowing keyboard focus independently of hover', async () => {
    await pointer('pointerover', svg, null, 'touch')
    expect(tip()).toBeNull()
    await act(async () => button.focus())
    expect(tip()).not.toBeNull()
    await pointer('pointerover', svg, null)
    await pointer('pointerout', svg, editor)
    expect(tip()).not.toBeNull()
    await act(async () => button.blur())
    expect(tip()).toBeNull()
  })
})
