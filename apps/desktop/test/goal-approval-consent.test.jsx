import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { GoalBar, GoalProvider } from '../src/GoalDock.jsx'
import { SessionGoal } from '../src/SessionGoal.jsx'
import { activeApprovalPolicy } from '../src/ToolApproval.jsx'

vi.mock('../build/retained.mjs', () => ({ listenForegroundEscape: () => () => {} }))

const sessionId = 'goal-fixture'
const sessionScope = 'folder-fixture'
const goal = {
  ref: { sessionId, id: 'goal-1', revision: 2 },
  status: 'active',
  objective: '完成核准流程測試',
}
const choice = { profile: null, model: 'model-a' }
const intentKey = JSON.stringify(['goal-run-intent', sessionScope, sessionId])
let dom, root

beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'https://goal.test/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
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
function button(name) {
  return Array.from(document.querySelectorAll('button')).find(
    (el) => (el.getAttribute('aria-label') ?? el.textContent.trim()) === name,
  )
}
async function click(name) {
  const el = button(name)
  expect(el, 'Missing control ' + name).toBeTruthy()
  expect(el.disabled).toBe(false)
  await act(async () => el.click())
}
function bridgeFor(handlers) {
  const unexpected = []
  onTestFinished(() => expect(unexpected).toEqual([]))
  return {
    request: vi.fn(async (method, params) => {
      if (!Object.hasOwn(handlers, method)) {
        unexpected.push(method)
        throw Error('Unexpected bridge request: ' + method)
      }
      return handlers[method](params)
    }),
    onEvent: vi.fn(() => () => {}),
  }
}
const startedRun = (request) => ({
  goalId: goal.ref.id,
  runId: request.operationId,
  owned: true,
  phase: 'ready',
  round: 0,
  anchor: { selection: request.selection },
})
const starts = (bridge) => bridge.request.mock.calls.filter(([method]) => method === 'goal-run/start')

function Harness({
  bridge,
  approval = 'full-access',
  fullAccessActive = false,
  ensureFullAccess,
  writable = true,
  sourceRun = null,
}) {
  return (
    <GoalProvider
      bridge={bridge}
      sessionId={sessionId}
      sessionScope={sessionScope}
      sourceRun={sourceRun}
      choice={choice}
      writable={writable}
      approval={approval}
      fullAccessActive={fullAccessActive}
      ensureFullAccess={ensureFullAccess}
      offline={false}
      openPanel={() => {}}
    >
      <GoalBar />
    </GoalProvider>
  )
}

it('asks for native full-access consent before starting a remembered Goal after restart', async () => {
  const events = []
  const bridge = bridgeFor({
    'goal/read': ({ sessionId: id }) => {
      expect(id).toBe(sessionId)
      return goal
    },
    'goal-run/start': ({ sessionId: id, request }) => {
      expect(id).toBe(sessionId)
      events.push('start')
      return startedRun(request)
    },
  })
  const ensureFullAccess = vi.fn(async () => {
    events.push('confirm')
    return true
  })
  await render(<Harness bridge={bridge} ensureFullAccess={ensureFullAccess} />)
  await click('開始持續工作')
  expect(events).toEqual(['confirm', 'start'])
  expect(ensureFullAccess).toHaveBeenCalledOnce()
  expect(starts(bridge)).toHaveLength(1)
  expect(starts(bridge)[0][1]).toEqual({
    sessionId,
    request: {
      operationId: expect.stringMatching(/^[\w-]{1,128}$/),
      expected: goal.ref,
      selection: { profile: null, model: 'model-a' },
      mode: 'proposal',
      approval: 'full-access',
    },
  })
  expect(JSON.parse(localStorage.getItem(intentKey))).toMatchObject({
    request: { approval: 'full-access', mode: 'proposal' },
  })
})

it('does not start or store an intent when native confirmation is cancelled, and asks again next time', async () => {
  const events = []
  const bridge = bridgeFor({
    'goal/read': () => goal,
    'goal-run/start': ({ request }) => {
      events.push('start')
      return startedRun(request)
    },
  })
  const ensureFullAccess = vi
    .fn()
    .mockImplementationOnce(async () => {
      events.push('cancelled')
      return false
    })
    .mockImplementationOnce(async () => {
      events.push('confirm')
      return true
    })
  await render(<Harness bridge={bridge} ensureFullAccess={ensureFullAccess} />)
  await click('開始持續工作')
  expect(events).toEqual(['cancelled'])
  expect(ensureFullAccess).toHaveBeenCalledTimes(1)
  expect(starts(bridge)).toHaveLength(0)
  expect(localStorage.getItem(intentKey)).toBeNull()
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(button('開始持續工作')).toBeTruthy()
  await click('開始持續工作')
  expect(ensureFullAccess).toHaveBeenCalledTimes(2)
  expect(events).toEqual(['cancelled', 'confirm', 'start'])
  expect(starts(bridge)).toHaveLength(1)
  expect(starts(bridge)[0][1].request.approval).toBe('full-access')
})

it('confirms native full access before resuming and keeps the saved run receipt when cancelled', async () => {
  const previous = {
    goalId: goal.ref.id,
    runId: 'previous-run',
    version: 4,
    owned: false,
    phase: 'paused',
    round: 1,
    anchor: { selection: choice },
    requiresResume: false,
  }
  const events = []
  let currentGoal = { ...goal, status: 'paused' }
  const bridge = bridgeFor({
    'goal/read': () => currentGoal,
    'goal/edit': ({ command }) => {
      events.push('edit:' + command.type)
      currentGoal = { ...goal, status: 'active' }
      return currentGoal
    },
    'goal-run/start': ({ request }) => {
      events.push('start')
      return { ...previous, ...startedRun(request), phase: 'ready' }
    },
  })
  const ensureFullAccess = vi
    .fn()
    .mockImplementationOnce(async () => {
      events.push('cancelled')
      return false
    })
    .mockImplementationOnce(async () => {
      events.push('confirm')
      return true
    })
  await render(<Harness bridge={bridge} ensureFullAccess={ensureFullAccess} sourceRun={previous} />)
  await click('恢復持續工作')
  expect(events).toEqual(['edit:resume', 'cancelled'])
  expect(starts(bridge)).toHaveLength(0)
  expect(button('恢復持續工作')).toBeTruthy()
  await click('恢復持續工作')
  expect(events).toEqual(['edit:resume', 'cancelled', 'confirm', 'start'])
  expect(starts(bridge)).toHaveLength(1)
  expect(starts(bridge)[0][1].request).toMatchObject({
    approval: 'full-access',
    resume: { runId: previous.runId, version: previous.version },
  })
  expect(ensureFullAccess).toHaveBeenCalledTimes(2)
})

it.each([
  ['full-access', true, false],
  ['full-access', false, true],
  ['ask-all', false, false],
  ['ask-changes', false, false],
])(
  'needs native consent only for remembered full access without an active grant (%s, active=%s, prompt=%s)',
  async (approval, fullAccessActive, prompts) => {
    const bridge = bridgeFor({
      'goal/read': () => goal,
      'goal-run/start': ({ request }) => startedRun(request),
    })
    const ensureFullAccess = vi.fn(async () => true)
    await render(
      <Harness
        bridge={bridge}
        approval={approval}
        fullAccessActive={fullAccessActive}
        ensureFullAccess={ensureFullAccess}
      />,
    )
    await click('開始持續工作')
    expect(ensureFullAccess).toHaveBeenCalledTimes(prompts ? 1 : 0)
    expect(starts(bridge)).toHaveLength(1)
    expect(starts(bridge)[0][1].request.approval).toBe(approval)
  },
)

it('describes the Goal scope from the active grant instead of remembered full access', () => {
  expect(activeApprovalPolicy('full-access', true, true)).toBe('full-access')
  expect(activeApprovalPolicy('full-access', false, true)).toBe('ask-changes')
  expect(activeApprovalPolicy('full-access', false, false)).toBe('scoped')
  expect(activeApprovalPolicy('ask-all', false, true)).toBe('ask-all')
})

it('labels the Goal scope as full access only after the active grant is confirmed', async () => {
  const bridge = bridgeFor({
    'goal/read': () => goal,
    models: () => ({ choices: [choice], preferred: choice }),
  })
  function Scope({ active }) {
    return (
      <GoalProvider
        bridge={bridge}
        sessionId={sessionId}
        sessionScope={sessionScope}
        sourceRun={null}
        choice={choice}
        writable
        approval="full-access"
        fullAccessActive={active}
        ensureFullAccess={vi.fn(async () => true)}
        offline={false}
        openPanel={() => {}}
      >
        <SessionGoal
          bridge={bridge}
          sessionId={sessionId}
          writable
          approval={activeApprovalPolicy('full-access', active, true)}
        />
      </GoalProvider>
    )
  }
  await render(<Scope active={false} />)
  const panel = () => document.querySelector('[aria-label="會話目標"]').textContent
  expect(panel()).toContain('本次範圍 · 會話 Git 提案')
  expect(panel()).not.toContain('完整存取權')
  await render(<Scope active={true} />)
  expect(panel()).toContain('本次範圍 · 完整存取權')
})
