import { JSDOM } from 'jsdom'
import React, { act, useLayoutEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reasoningRows, useReasoningRows } from '../src/ModelPresentation.jsx'
import { timelineRows } from '../src/view.mjs'
import { workStages } from '../../../baseline/packages/desktop/src/renderer/session/work-stages.ts'

const sessionId = 'reasoning-fixture'
const first = { inputId: 'turn', start: 2, step: 4 }
const retry = { ...first, contextRetry: 1 }
const rejected = { ...first, status: 'failed', capacity: 4096 }
const failed = { ...rejected, text: 'Before rejection' }
const completed = { ...retry, status: 'completed', text: 'After reduction' }
const firstId = 'reasoning:2:4'

function timeline(complete) {
  const turn = { id: first.inputId, complete }
  const rows = [
    { id: 'message:1', kind: 'message', role: 'user', text: 'Check', seqs: [1], turn },
    { id: 'tool:3:read', kind: 'tool', name: 'read_file', turn },
  ]
  if (complete)
    rows.push({ id: 'message:5', kind: 'message', role: 'assistant', text: 'Done', seqs: [5], turn })
  return rows
}

it('projects a summary once, distinct fold epochs once each and no inferred events on replay', () => {
  const budget = { source: 'summary', summaryKey: 'selected', summarySelectionVersion: 1 }
  const receipts = [
    { ...first, status: 'completed', historyBudget: budget },
    { ...first, step: 5, historyBudget: budget, activeContext: { epoch: 1, step: 5, coveredBatches: 3 } },
    { ...first, step: 6, activeContext: { epoch: 1, step: 5, coveredBatches: 3 } },
    { ...first, step: 7, activeContext: { epoch: 2, step: 7, coveredBatches: 5 } },
    { ...first, step: 8, historyBudget: { source: 'checkpoint' } },
    { ...first, step: 9, status: 'unconfirmed', activeContext: { epoch: 3, step: 9 } },
  ]
  const rows = timeline(true)
  const result = reasoningRows(rows, new Map(receipts.map(r => [r.step, r])))
  const marks = result.filter(r => r.label === 'context')
  expect(marks.map(m => m.id)).toEqual(['history-used:selected:1', 'fold:2:1', 'fold:2:2'])
  expect(marks[2].title).toContain('5')
  expect(result.filter(r => rows.includes(r))).toEqual(rows)
})

const failedRow = {
  id: firstId,
  label: 'reasoning',
  detail: failed.text,
  transient: false,
  title: expect.stringContaining('未完成'),
}
const completedRow = {
  label: 'reasoning',
  detail: completed.text,
  transient: false,
  title: expect.not.stringMatching(/未完成|已停止/),
}

it('distinguishes a redirected model step from stopping the entire turn', () => {
  const status = stream => reasoningRows(timeline(true), new Map([
    ['old', { ...failed, status: 'stopped', stream }],
  ])).find(r => r.id === firstId)?.title
  expect(status({ redirected: true })).toBe('思考過程（已轉入新引導）')
  expect(status({ stopSource: 'operator' })).toBe('思考過程（已停止）')
  expect(status()).toBe('思考過程（已停止）')
})

it('keeps distinct, stable disclosure IDs in request order between the tool and the answer', () => {
  const streaming = { ...retry, status: 'streaming', text: 'After' }
  const live = reasoningRows(
    timeline(false),
    new Map([
      ['first', failed],
      ['retry', streaming],
    ]),
  )
  expect(live).toMatchObject([
    { id: 'message:1' },
    { id: 'tool:3:read' },
    failedRow,
    { label: 'reasoning', detail: streaming.text, transient: true },
  ])
  const retryId = live[3].id
  expect(retryId).toMatch(/\S/)
  expect(new Set(live.map((row) => row.id)).size).toBe(live.length)

  // The original reading can arrive after the retry has already started.
  const saved = reasoningRows(
    timeline(true),
    new Map([
      ['retry', completed],
      ['first', failed],
    ]),
  )
  expect(saved).toMatchObject([
    { id: 'message:1' },
    { id: 'tool:3:read' },
    failedRow,
    { ...completedRow, id: retryId },
    { id: 'message:5', text: 'Done' },
  ])
  // A completed turn folds its reasoning into the single work group, like DSH's
  // turn process and ZCode's 已工作 group, so the disclosures keep the Turn
  // identity instead of splitting the group apart.
  expect(saved[2].turn).toMatchObject({ complete: true })
  expect(saved[3].turn).toMatchObject({ complete: true })
  expect(saved[2].turn.id).toBe(saved[0].turn.id)
})

const presentation = (reading) => ({ type: 'model/presentation', reading })
const chunk = (attempt, text, offset = 0) => ({ type: 'model/reasoning-text', ...attempt, text, offset })
const streamingRetry = { ...completed, status: 'streaming' }
const partialAnswer = '  回覆 🧪\r\n尚未寫完'

it.each(['failed', 'stopped', 'incomplete'])('hands off the %s preview to exactly one interrupted answer', status => {
  const inputId = 'turn'
  const blocks = new Map([['first', { inputId, start: 2, step: 2, status, partialAnswer, text: '思考摘要' }]])
  const events = [
    { revision: 1, fact: { type: 'input/admitted', inputId, text: '問題' } },
    { revision: 2, fact: { type: 'turn/start', inputId } },
  ]
  const before = timelineRows(events)
  const answers = rows => rows.filter(r => r.role === 'assistant')
  // The display receipt can arrive before the streaming preview is removed.
  expect(answers(reasoningRows(before, blocks, 2))).toEqual([])
  const outcome = status === 'stopped' ? 'turn/stopped' : 'turn/failed'
  const rows = timelineRows([...events, { revision: 3, fact: { type: outcome, inputId, start: 2 } }])
  const projected = reasoningRows(rows, blocks)
  const expected = [{ kind: 'message', text: partialAnswer, interrupted: true, stepStartSeq: 2 }]
  expect(answers(projected)).toMatchObject(expected)
  expect(projected.find(row => row.label === 'reasoning').detail).toBe('思考摘要')
  expect(projected.at(-1).label).toBe(outcome)
  expect(answers(workStages(projected, new Map()))).toMatchObject(expected)
  // A crash after the display receipt but before a terminal turn fact leaves no live preview.
  expect(answers(reasoningRows(before, blocks))).toMatchObject(expected)
  const settled = timelineRows([...events, { revision: 3, fact: { type: 'turn/end', inputId, answer: 'Done' } }])
  expect(answers(reasoningRows(settled, blocks)).map(row => row.text)).toEqual(['Done'])
})

function expectDisplayIssue(rows, operation) {
  const messages = rows.map((r) => [r.title, r.detail].join(' ')).filter((text) => operation.test(text))
  expect(messages).toContainEqual(expect.stringMatching(/未|無法|失敗|沒有/))
}

describe('useReasoningRows across a context retry', () => {
  let dom, root
  beforeEach(async () => {
    dom = new JSDOM('<div id="app"></div>', { pretendToBeVisual: true })
    vi.stubGlobal('window', dom.window)
    vi.stubGlobal('document', dom.window.document)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame)
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame)
    const { createRoot } = await import('react-dom/client')
    root = createRoot(document.getElementById('app'))
  })

  afterEach(async () => {
    try {
      await act(async () => root?.unmount())
    } finally {
      dom.window.close()
      vi.unstubAllGlobals()
    }
  })

  async function frame() {
    await act(async () => {
      await new Promise(requestAnimationFrame)
    })
  }

  it('restores committed summaries when background rendering has paused', async () => {
    const pending = Promise.withResolvers()
    const view = await open(() => pending.promise, true)
    vi.stubGlobal('requestAnimationFrame', () => 1)
    await act(async () => pending.resolve([completed]))
    expect(view.disclosures()).toMatchObject([completedRow])
  })

  async function open(read = async () => [], complete = false) {
    let listener,
      rows,
      sequence = 0
    const source = timeline(complete)
    const bridge = {
      request: vi.fn(read),
      onEvent(fn) {
        listener = fn
        return () => {
          listener = undefined
        }
      },
    }
    function Probe() {
      const rendered = useReasoningRows(bridge, sessionId, source)
      useLayoutEffect(() => {
        rows = rendered
      }, [rendered])
      return null
    }
    await act(async () => root.render(<Probe />))
    await frame()
    expect(bridge.request.mock.calls).toEqual([
      ['model-display/read', { sessionId, inputs: [first.inputId] }],
    ])
    return {
      rows: () => rows,
      disclosures: () => rows.filter((r) => r.label === 'reasoning'),
      async emit(event) {
        await act(async () => listener({ sessionId, sequence: ++sequence, ...event }))
        await frame()
      },
    }
  }

  it('keeps the original ID and ignores late text for the already rejected request', async () => {
    const view = await open()
    await view.emit(chunk(first, failed.text))
    expect(view.disclosures()).toMatchObject([{ id: firstId, detail: failed.text, transient: true }])
    await view.emit(presentation(failed))
    expect(view.disclosures()).toMatchObject([failedRow])
    await view.emit(chunk(first, ' late', failed.text.length))
    expect(view.disclosures()).toMatchObject([failedRow])
  })

  it('shows each retry chunk before its receipt even when the rejected request had no text', async () => {
    const view = await open()
    await view.emit(presentation(rejected))
    expect(view.disclosures()).toEqual([])
    await view.emit(chunk(retry, 'After'))
    expect(view.disclosures()).toMatchObject([{ detail: 'After', transient: true }])
    const id = view.disclosures()[0].id
    expect(id).not.toBe(firstId)
    await view.emit(chunk(retry, ' reduction', 'After'.length))
    expect(view.disclosures()).toMatchObject([{ id, detail: completed.text, transient: true }])
    await view.emit(presentation(completed))
    expect(view.disclosures()).toMatchObject([{ ...completedRow, id }])
  })

  it('merges a delayed read of the failed attempt without replacing the live retry', async () => {
    const pending = Promise.withResolvers()
    const view = await open(() => pending.promise)
    await view.emit(chunk(retry, 'After'))
    expect(view.disclosures()).toMatchObject([{ detail: 'After', transient: true }])
    const id = view.disclosures()[0].id
    await act(async () => pending.resolve([failed]))
    await frame()
    expect(view.disclosures()).toMatchObject([failedRow, { id, detail: 'After', transient: true }])
    await view.emit(presentation({ ...retry, text: 'After', status: 'stopped' }))
    expect(view.disclosures()).toMatchObject([
      failedRow,
      { id, detail: 'After', transient: false, title: expect.stringContaining('已停止') },
    ])
  })

  it('ends a live retry returned by the host and flags its unconfirmed save', async () => {
    const view = await open(async () => [rejected, streamingRetry])
    expect(view.disclosures()).toMatchObject([{ detail: completed.text, transient: true }])
    const id = view.disclosures()[0].id
    await view.emit({ type: 'model/presentation-unconfirmed', ...retry })
    expect(view.disclosures()).toMatchObject([{ id, detail: completed.text, transient: false }])
    expectDisplayIssue(view.rows(), /保存|儲存|收據|寫入/)
  })

  it('keeps only an interrupted answer confirmed by the display journal after reopening', async () => {
    const view = await open()
    const answers = probe => probe.rows().filter(row => row.interrupted).map(row => row.text)
    await view.emit({ type: 'model/presentation-unconfirmed', ...first, partialAnswer })
    expect(answers(view)).toEqual([partialAnswer])
    expectDisplayIssue(view.rows(), /保存|儲存|收據|寫入/)
    expect(answers(await open())).toEqual([])
    const reading = { ...first, status: 'failed', partialAnswer }
    const saved = await open(async () => [reading])
    await saved.emit(presentation(reading))
    expect(answers(saved)).toEqual([partialAnswer])
    expect(saved.disclosures()).toEqual([])
  })

  it('keeps both attempts after a save failure and restores only confirmed text on reopen', async () => {
    const view = await open()
    await view.emit(presentation(failed))
    await view.emit(chunk(retry, completed.text))
    expect(view.disclosures()).toMatchObject([failedRow, { detail: completed.text, transient: true }])
    const id = view.disclosures()[1].id
    expect(id).not.toBe(firstId)
    await view.emit({ type: 'model/presentation-unconfirmed', ...retry })
    expect(view.disclosures()).toMatchObject([failedRow, { id, detail: completed.text, transient: false }])
    expectDisplayIssue(view.rows(), /保存|儲存|收據|寫入/)

    // Only the first receipt survived. Remounting must not invent a saved retry.
    const reopened = await open(async () => [failed], true)
    expect(reopened.disclosures()).toMatchObject([failedRow])
    expect(reopened.rows()).toContainEqual(expect.objectContaining({ id: 'message:5', text: 'Done' }))
  })

  it('reopens both receipts with the same IDs and independent final states', async () => {
    const live = await open(async () => [failed, streamingRetry])
    const reopened = await open(async () => [failed, completed], true)
    expect(reopened.disclosures()).toMatchObject([failedRow, completedRow])
    const id = reopened.disclosures()[1].id
    expect(id).not.toBe(firstId)
    expect(live.disclosures()).toMatchObject([failedRow, { id, detail: completed.text, transient: true }])
  })

  it('surfaces a failed display read on reopen and keeps the conversation available', async () => {
    const reopened = await open(async () => {
      throw Error('Fixture display read failed')
    }, true)
    expect(reopened.rows().filter((r) => r.kind === 'message')).toMatchObject([
      { id: 'message:1', text: 'Check' },
      { id: 'message:5', text: 'Done' },
    ])
    expectDisplayIssue(reopened.rows(), /讀取|載入|讀回/)
  })
})
