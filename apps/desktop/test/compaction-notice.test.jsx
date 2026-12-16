import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CompactionNotice } from '../src/CompactionNotice.jsx'
import { compactionStatus } from '../src/compaction-status.mjs'
import { applyNotice, initialView } from '../src/view.mjs'

const summary = (overrides = {}) => ({
  id: 'summary-1',
  seq: 1,
  kind: 'summary',
  status: 'running',
  trigger: 'automatic-summary',
  binding: { model: 'auto-model' },
  ...overrides,
})

it('derives an active compaction from live summary jobs and the manual request', () => {
  expect(compactionStatus([], false)).toBeNull()
  expect(compactionStatus([summary({ status: 'completed' })], false)).toBeNull()
  expect(compactionStatus([{ id: 'r', kind: 'review', status: 'running' }], false)).toBeNull()
  expect(compactionStatus([summary({ status: 'accepted' })], false)).toEqual({
    background: true,
    model: 'auto-model',
  })
  expect(compactionStatus([summary({ status: 'draining', binding: undefined })], false)).toEqual({
    background: true,
  })
  expect(compactionStatus([], true, 'manual-model')).toEqual({
    background: false,
    model: 'manual-model',
  })
  expect(compactionStatus([summary()], true, 'manual-model')).toEqual({
    background: false,
    model: 'manual-model',
  })
  expect(
    compactionStatus(
      [
        summary(),
        summary({
          id: 'summary-2',
          trigger: 'operator',
          status: 'preparing',
          binding: { model: 'job-model' },
        }),
      ],
      false,
    ),
  ).toEqual({ background: true, model: 'job-model' })
  expect(compactionStatus([summary({ stopRequested: true })], false)).toEqual({
    background: true,
    model: 'auto-model',
    stopping: true,
  })
})

it('follows summary job notices through the conversation view until the job settles', () => {
  let view = initialView({
    sessionId: 's',
    sequence: 0,
    events: [],
    pending: [],
    headRevision: 0,
  })
  view = applyNotice(view, {
    type: 'job',
    sessionId: 's',
    sequence: 1,
    job: summary({ status: 'preparing' }),
  })
  expect(compactionStatus(view.jobs)).toEqual({ background: true, model: 'auto-model' })
  view = applyNotice(view, {
    type: 'job',
    sessionId: 's',
    sequence: 2,
    job: summary({ seq: 2, status: 'completed' }),
  })
  expect(compactionStatus(view.jobs)).toBeNull()
  // A late duplicate with an older seq must not resurrect the indicator.
  expect(applyNotice(view, { type: 'job', sessionId: 's', sequence: 1, job: summary() })).toBe(view)
})

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'http://127.0.0.1/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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

const render = (element) => act(async () => root.render(element))

it('shows a spinning compaction notice while running and a neutral completion line', async () => {
  await render(<CompactionNotice status={{ background: false, model: 'deepseek-flash' }} />)
  let status = document.querySelector('.neo-compaction-status')
  expect(status.getAttribute('role')).toBe('status')
  expect(status.textContent).toContain('正在壓縮上下文…')
  expect(status.textContent).toContain('deepseek-flash')
  expect(status.querySelector('.neo-progress-running')).toBeTruthy()

  await render(<CompactionNotice status={{ background: true }} />)
  status = document.querySelector('.neo-compaction-status')
  expect(status.textContent).toContain('正在背景壓縮上下文…')

  await render(<CompactionNotice status={{ background: true, stopping: true }} />)
  status = document.querySelector('.neo-compaction-status')
  expect(status.textContent).toContain('正在停止…')

  await render(<CompactionNotice done="已壓縮較舊的上下文。" />)
  status = document.querySelector('.neo-compaction-status')
  expect(status.dataset.state).toBe('done')
  expect(status.textContent).toContain('已壓縮較舊的上下文。')
  expect(status.querySelector('.neo-progress-running')).toBeNull()

  await render(<CompactionNotice />)
  expect(document.querySelector('.neo-compaction-status')).toBeNull()
})
