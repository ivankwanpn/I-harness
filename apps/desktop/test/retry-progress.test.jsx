import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RetryProgress } from '../src/RetryProgress.jsx'

const now = new Date(2026, 11, 22, 15, 4, 55).getTime()
const live = { inputId: 'current', start: 10, step: 12 }
const waiting = {
  ...live, phase: 'waiting', code: 'RATE_LIMIT', httpStatus: 429,
  retriesUsed: 0, maxRetries: 2, stopped: false, nextAttemptAt: now + 2250,
}
const find = selector => document.querySelector(selector)
const progress = () => find('.neo-retry-progress')
const timer = () => find('[role=timer]')
let root, onStop
const show = (retry = waiting, props = {}) => act(async () => {
  root.render(<RetryProgress retry={retry} live={live} onStop={onStop} {...props} />)
})
const advance = ms => act(async () => { vi.advanceTimersByTime(ms) })

beforeEach(async () => {
  const dom = new JSDOM('<main class="neo-dock"></main>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(find('main'))
  onStop = vi.fn()
  vi.useFakeTimers({ now, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
})

afterEach(async () => {
  try {
    await act(async () => root.unmount())
  } finally {
    vi.useRealTimers()
    window.close()
    vi.unstubAllGlobals()
  }
})

it('shows the upcoming attempt, reason and local deadline without starting a retry at zero', async () => {
  await show()
  expect(progress().textContent).toContain('等候重試')
  expect(progress().textContent).toContain('第 1 / 2 次')
  expect(progress().textContent).toContain('請求頻率受限 · HTTP 429')
  const deadline = new Date(waiting.nextAttemptAt)
  expect(find('time').dateTime).toBe(deadline.toISOString())
  expect(find('time').textContent).toContain(deadline.toLocaleTimeString(undefined, { timeStyle: 'medium' }))
  expect(timer().textContent).toBe('剩餘 3 秒')
  await advance(250)
  expect(timer().textContent).toBe('剩餘 2 秒')
  await advance(2000)
  expect(timer().textContent).toBe('剩餘 0 秒')
  expect(vi.getTimerCount()).toBe(0)
  expect(progress().dataset.phase).toBe('waiting')
  expect(onStop).not.toHaveBeenCalled()
})

it('counts only admitted attempts and retires the old countdown on a new deadline or recovery', async () => {
  await show()
  await show({ ...waiting, phase: 'attempting', retriesUsed: 1 })
  expect(progress().textContent).toContain('模型服務重試中')
  expect(progress().textContent).toContain('第 1 / 2 次')
  expect(find('time')).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
  await show({ ...waiting, retriesUsed: 1, nextAttemptAt: now + 8000 })
  expect(progress().textContent).toContain('第 2 / 2 次')
  await show({ ...waiting, retriesUsed: 1, nextAttemptAt: now + 12000 })
  expect(timer().textContent).toBe('剩餘 12 秒')
  expect(vi.getTimerCount()).toBe(1)
  await show({ ...waiting, phase: 'recovered' })
  expect(progress()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['waiting', 'attempting'])('lets the live turn stop once while %s', async phase => {
  const retry = { ...waiting, phase, retriesUsed: 1, maxRetries: null }
  await show(retry)
  expect(find('button').type).toBe('button')
  expect(find('button').textContent).toBe('停止重試')
  expect(progress().textContent).not.toMatch(/null|undefined/)
  await act(async () => find('button').click())
  await show(retry, { stopping: true })
  expect(find('button').disabled).toBe(true)
  expect(find('button').textContent).toBe('正在停止…')
  await act(async () => find('button').click())
  expect(onStop.mock.calls).toEqual([['current']])
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['failed', 'stopped'])('shows a terminal %s with a retained deadline but no running wait', async phase => {
  await show()
  const retry = { ...waiting, phase, retriesUsed: 1, stopped: phase === 'stopped' }
  await show(retry, { live: null })
  expect(progress().textContent).toContain(phase === 'failed' ? '請求失敗，已停止重試' : '已停止重試')
  expect(progress().textContent).toContain('已重試 1 / 2 次')
  expect(find('time')).not.toBeNull()
  expect(find('button')).toBeNull()
  expect(timer()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
})

it.each([{ live: null }, { offline: true }])('keeps a saved snapshot passive for %j', async props => {
  await show(waiting, props)
  const before = progress().textContent
  expect(before).toContain('重試紀錄（僅供檢視）')
  expect(before).toContain('已重試 0 / 2 次')
  expect(find('button')).toBeNull()
  expect(timer()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
  await advance(60000)
  expect(progress().textContent).toBe(before)
  await show({ ...waiting, phase: 'attempting', retriesUsed: 1 }, props)
  expect(progress().textContent).not.toContain('重試中')
  expect(find('button')).toBeNull()
  expect(onStop).not.toHaveBeenCalled()
})

it('hides stale turns, later steps and absent progress without leaving a timer behind', async () => {
  for (const replacement of [{ inputId: 'next' }, { start: 20 }, { step: 13 }]) {
    await show()
    await show(waiting, { live: { ...live, ...replacement } })
    expect(progress()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  }
  await show(null)
  expect(progress()).toBeNull()
  expect(onStop).not.toHaveBeenCalled()
})

it('wraps a narrow linked chat around its stop control and includes the date across midnight', async () => {
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../src/retry-progress.css', import.meta.url), 'utf8')
  document.head.append(style)
  document.body.className = 'neo-linked-chat'
  find('main').style.width = '248px'
  const tomorrow = new Date(now + 86400000)
  await show({ ...waiting, nextAttemptAt: tomorrow.getTime() })
  expect(find('time').textContent).toContain(tomorrow.toLocaleDateString(undefined, { dateStyle: 'short' }))
  // jsdom resolves the layout rules but does not measure rendered line widths.
  const details = window.getComputedStyle(find('.neo-retry-details'))
  expect(details.flexWrap).toBe('wrap')
  expect(details.overflowWrap).toBe('anywhere')
  expect(details.minWidth).toBe('0px')
  expect(window.getComputedStyle(find('button')).flexShrink).toBe('0')
  expect(find('button').disabled).toBe(false)
})
