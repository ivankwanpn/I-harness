import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { TurnElapsed, RemainingWork } from '../src/TurnStatus.jsx'
import { applyNotice, turnPhase } from '../src/view.mjs'
import { backgroundWork, listedAgents } from '../src/agent-list.mjs'
import { setLanguage } from '../src/ui-language.mjs'

const sessionId = 'sample'
const birth = 'a'.repeat(64)
const turn = { inputId: 'a', start: 2 }
const startedAt = Date.UTC(2026, 11, 27, 10)

function setup() {
  const { window } = new JSDOM('<main></main>', { url: 'https://local.test/', pretendToBeVisual: true })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('localStorage', window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.querySelector('main'))
  onTestFinished(async () => {
    await act(async () => root.unmount())
    setLanguage('zh-Hant')
    vi.useRealTimers()
    window.close()
    vi.unstubAllGlobals()
  })
  return node => act(async () => root.render(node))
}

it('keeps the original trusted turn clock through steering and subsequent model steps', () => {
  const initial = { sessionId, birth, sequence: 0, headRevision: 1, records: [], pending: [{ inputId: turn.inputId }] }
  const begin = timestamp => applyNotice(initial, {
    type: 'committed', sessionId, sequence: 1,
    record: { revision: 2, startedAt: timestamp, fact: { type: 'turn/start', inputId: turn.inputId } },
  })
  const update = (view, step) => applyNotice(view, {
    type: 'model/activity', sessionId, sequence: view.sequence + 1, ...turn, step, phase: 'reasoning',
  })
  const first = update(begin(startedAt), 2)
  const steered = applyNotice(first, {
    type: 'committed', sessionId, sequence: 3,
    record: { revision: 3, fact: { ...turn, type: 'steer/applied', steerIds: ['s'] } },
  })
  expect(update(steered, 5).live).toMatchObject({ ...turn, step: 5, startedAt })
  expect(update(begin(undefined), 2).live).not.toHaveProperty('startedAt')
})

it('uses only outstanding calls from the current step, never inner script text, old batches or interaction cards', () => {
  const request = { revision: 3, fact: { type: 'tool/request', ...turn, calls: [
    { id: '1', name: 'run_command' }, { id: '2', name: 'wait_agent' },
  ] } }
  const done = (callId, ref = 3) => ({ revision: 4, fact: { type: 'tool/result', ...turn, callId, request: ref } })
  const view = { live: { ...turn, step: 2, phase: 'tool' }, records: [request, done('1', 1)] }
  expect(turnPhase(view)).toBe('等候 2 項工具結果')
  expect(turnPhase({ ...view, records: [request, done('1')] })).toBe('等候子代理回報')
  expect(turnPhase({ ...view, records: [request, done('2')] })).toBe('等候命令結果')
  expect(turnPhase({ ...view, records: [request, done('1'), done('2')] })).toBe('已收到工具結果')
  for (const stale of [{ inputId: 'other' }, { start: 9 }, { step: 5 }])
    expect(turnPhase({ ...view, live: { ...view.live, ...stale } })).toBe('正在執行工具')
  for (const hidden of [{ approval: {} }, { question: {} }, { unconfirmed: {} }])
    expect(turnPhase({ ...view, ...hidden })).toBe('')
  expect(turnPhase({ ...view, gap: true })).toBe('正在讀取會話…')
  const script = { ...request, fact: { ...request.fact, calls: [
    { name: 'run_code', id: 'op', argumentsPreview: 'tools.wait_agent(); tools.run_command()' },
  ] } }
  expect(turnPhase({ ...view, records: [script] })).toBe('等候程式執行結果')
  expect(turnPhase({ ...view, live: { ...view.live, phase: 'quiet' } })).toBe('等待供應商傳回進度')
})

it('ticks only the visible timer and resumes from the same timestamp without live announcements', async () => {
  const render = setup()
  vi.useFakeTimers({ now: startedAt + 59_000, toFake: ['Date', 'setInterval', 'clearInterval'] })
  const timer = () => document.querySelector('[role=timer]')
  let frames = 0
  function Parent({ live }) {
    frames++
    return <TurnElapsed live={live} />
  }
  await render(<Parent live={turn} />)
  expect(timer()).toBeNull()
  await render(<Parent live={{ ...turn, startedAt }} />)
  expect(timer().textContent).toBe('00:59')
  expect(timer().getAttribute('aria-live')).toBe('off')
  await act(async () => vi.advanceTimersByTime(1000))
  expect(timer().textContent).toBe('01:00')
  expect(frames).toBe(2)
  const visibility = state => act(async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
    document.dispatchEvent(new window.Event('visibilitychange'))
  })
  await visibility('hidden')
  expect(vi.getTimerCount()).toBe(0)
  vi.advanceTimersByTime(3_600_000)
  await visibility('visible')
  expect(timer().textContent).toBe('1:01:00')
  await act(async () => setLanguage('en'))
  expect(timer().title).toBe('Time elapsed this turn 1:01:00')
  await render(<Parent live={{ ...turn, startedAt: Date.now() + 1000 }} />)
  expect(timer().textContent).toBe('00:00')
  await render(<Parent />)
  expect(timer()).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
})

it('links remaining work to the existing progress surface only after a real terminal event', async () => {
  const render = setup()
  const view = { sessionId, birth, records: [{ revision: 4, fact: { type: 'turn/stopped', ...turn } }],
    jobs: [
      { id: 'linked', owned: true, status: 'running' },
      { id: 'review', owned: true, kind: 'review', trigger: 'operator', status: 'preparing' },
      { id: 'lost', owned: false, status: 'running' },
      { id: 'foreign', birth: 'b'.repeat(64), owned: true, status: 'running' },
    ] }
  const agents = listedAgents(view, { sessionId, birth,
    members: [{ id: 'child', status: 'running' }, { id: 'idle', status: 'idle' }],
    teams: [{ birth, id: 't', phase: 'active', running: true, roles: {},
      tasks: [{ id: 'one', role: 'reviewer', status: 'claimed', jobId: 'linked' }] }],
  })
  const work = backgroundWork(view, agents, [{ status: 'stopping' }, { status: 'unconfirmed' }])
  expect(work).toMatchObject({ shellCount: 1, jobCount: 1, agentCount: 3 })
  const click = vi.fn()
  const show = (patch = {}, counts = work) => render(<RemainingWork
    view={{ ...view, ...patch }} progress={{ ...counts, trigger: { current: { click } } }} />)
  await show()
  const button = document.querySelector('button')
  expect(button.textContent).toBe('主回合已停止，仍有 3 個子代理 · 1 項背景工作')
  expect(click).not.toHaveBeenCalled()
  await act(async () => button.click())
  expect(click).toHaveBeenCalledTimes(1)
  await act(async () => setLanguage('zh-Hans'))
  await show()
  expect(button.textContent).toContain('3 个子智能体')
  await act(async () => setLanguage('en'))
  await show()
  expect(button.textContent).toContain('3 subagents · 1 background job')
  for (const patch of [{ live: turn }, { gap: true }, { unconfirmed: {} }, { records: [] },
    { records: [{ fact: { type: 'turn/start' } }] }]) {
    await show(patch)
    expect(document.querySelector('button')).toBeNull()
  }
  await show({}, { agentCount: 0, jobCount: 0 })
  expect(document.querySelector('button')).toBeNull()
})
