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
  vi.stubGlobal('requestAnimationFrame', callback => window.setTimeout(callback, 0))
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
  panel = false,
  selection = choice,
  explicitChoice,
}) {
  return (
    <GoalProvider
      bridge={bridge}
      sessionId={sessionId}
      sessionScope={sessionScope}
      sourceRun={sourceRun}
      choice={selection}
      explicitChoice={explicitChoice}
      writable={writable}
      approval={approval}
      fullAccessActive={fullAccessActive}
      ensureFullAccess={ensureFullAccess}
      offline={false}
      openPanel={() => {}}
    >
      <GoalBar />
      {panel && <SessionGoal bridge={bridge} sessionId={sessionId} writable={writable}
        approval={activeApprovalPolicy(approval, fullAccessActive, writable)} />}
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

const panel = () => document.querySelector('.neo-goal-panel')
async function enterObjective(value) {
  const field = panel().querySelector('textarea')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field, value)
    field.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
function expectTextOnly() {
  expect(panel().querySelector('input,select')).toBeNull()
  expect(panel().textContent).not.toMatch(/僅儲存目標|手動標為完成|標記受阻|儲存並開始|帶入輸入框|調整限制/)
}

it('creates and starts a text-only legacy goal once on the current model, effort and approval scope', async () => {
  const selection = { profile: 'current', model: 'model-b', reasoningEffort: 'high' }
  const commands = []
  const bridge = bridgeFor({
    'goal/read': () => null,
    'goal/edit': ({ command }) => { commands.push(command); return goal },
    'goal-run/start': ({ request }) => startedRun(request),
    'goal-run/pause': ({ runId }) => ({ goalId: goal.ref.id, runId, phase: 'paused', owned: false }),
  })
  await render(<Harness bridge={bridge} panel selection={selection} approval="ask-all" />)
  expectTextOnly()
  expect(panel().querySelectorAll('button')).toHaveLength(1)
  expect(button('建立並開始').disabled).toBe(true)
  await enterObjective('  ' + goal.objective + '  ')
  await click('建立並開始')
  expect(commands).toEqual([{
    type: 'create', expected: null, actor: 'user', commandId: expect.any(String), objective: goal.objective,
  }])
  expect(starts(bridge)).toHaveLength(1)
  expect(starts(bridge)[0][1].request).toMatchObject({
    expected: goal.ref, selection, mode: 'proposal', approval: 'ask-all',
  })
  await click('暫停持續工作')
  expect(bridge.request).toHaveBeenCalledWith('goal-run/pause', {
    sessionId, runId: starts(bridge)[0][1].request.operationId,
  })
  expect(starts(bridge)).toHaveLength(1)
})

it('does not dispatch a newly created goal if native consent is declined', async () => {
  const bridge = bridgeFor({ 'goal/read': () => null, 'goal/edit': () => goal })
  const ensureFullAccess = vi.fn(async () => false)
  await render(<Harness bridge={bridge} panel ensureFullAccess={ensureFullAccess} />)
  await enterObjective(goal.objective)
  await click('建立並開始')
  expect(ensureFullAccess).toHaveBeenCalledOnce()
  expect(starts(bridge)).toEqual([])
  expect(localStorage.getItem(intentKey)).toBeNull()
  expect(panel().textContent).toContain(goal.objective)
})

it('keeps only status and objective in the strip and shows the blocking reason and round in details', async () => {
  const run = {
    goalId: goal.ref.id, runId: 'earlier', phase: 'blocked', round: 2,
    reason: 'Missing receipt', nextAction: 'Private suggestion', elapsedMs: 65000,
    usage: { knownTokens: 1234, complete: true }, anchor: { selection: choice },
  }
  const bridge = bridgeFor({ 'goal/read': () => goal })
  await render(<Harness bridge={bridge} panel sourceRun={run} />)
  const strip = document.querySelector('.neo-goal-strip')
  expect(strip.querySelector('time')).toBeNull()
  expect(strip.textContent).toBe('受阻的目標' + goal.objective)
  expect(strip.querySelector('.neo-goal-overview').title).toBe(run.reason)
  expect(strip.querySelector('[aria-label="恢復持續工作"]')?.disabled).toBe(false)
  expect(strip.querySelector('button.neo-goal-overview')).toBeNull()
  expect(panel().textContent).toContain('第 2 輪')
  expect(panel().textContent).toContain(run.reason)
  expect(panel().textContent).not.toMatch(/Private suggestion|tokens|下一步|累計執行時間/)
  expect(panel().querySelector('.neo-goal-sources')).not.toBeNull()
  expect(starts(bridge)).toEqual([])
})

it('edits only the objective and resumes a paused run with its original model and effort on explicit request', async () => {
  const original = { profile: 'pinned', model: 'model-old', reasoningEffort: 'low' }
  const sourceRun = {
    goalId: goal.ref.id, runId: 'original', version: 5, phase: 'paused', owned: false, round: 1,
    anchor: { selection: original },
  }
  let saved = { ...goal, status: 'paused', budgetTokens: 1000, usedTokens: 420 }
  const commands = []
  const bridge = bridgeFor({
    'goal/read': () => saved,
    'goal/edit': ({ command }) => {
      commands.push(command)
      saved = { ...saved, ref: { ...saved.ref, revision: saved.ref.revision + 1 },
        ...(command.type === 'change' ? { objective: command.objective } : { status: 'active' }) }
      return saved
    },
    'goal-run/start': ({ request }) => startedRun(request),
  })
  await render(<Harness bridge={bridge} panel sourceRun={sourceRun} writable={false} approval="scoped" />)
  await click('修改目標')
  expectTextOnly()
  expect(panel().querySelector('textarea').value).toBe(goal.objective)
  await enterObjective('New objective')
  await click('儲存修改')
  expect(commands).toEqual([{
    type: 'change', objective: 'New objective', expected: goal.ref, commandId: expect.any(String), actor: 'user',
  }])
  expect(starts(bridge)).toEqual([])
  expect(panel().textContent).toContain('New objective')
  await click('恢復持續工作')
  expect(commands.map(c => c.type)).toEqual(['change', 'resume'])
  expect(starts(bridge)[0][1].request).toMatchObject({
    selection: original, mode: 'read', approval: 'scoped', resume: { runId: 'original', version: 5 },
  })
})

it.each([
  { name: 'a new explicit selection', explicitChoice: true, replace: true },
  { name: 'a restored composer preference', explicitChoice: false },
  { name: 'an unavailable explicit selection', explicitChoice: true, unavailable: true },
  { name: 'an original round awaiting reconciliation', explicitChoice: true, current: 'goal-round:pending' },
])('resumes the correct legacy route with $name', async ({ explicitChoice, replace, unavailable, current }) => {
  const original = { profile: 'previous', model: 'old-model', reasoningEffort: 'low' }
  const next = { profile: 'chosen', model: 'new-model', reasoningEffort: 'high' }
  const prior = {
    goalId: goal.ref.id, runId: 'previous-run', version: 7, phase: 'paused', owned: false,
    current: current ?? null, anchor: { selection: original },
  }
  const bridge = bridgeFor({
    'goal/read': () => ({ ...goal, status: 'paused' }),
    'goal/edit': () => goal,
    'goal-run/start': ({ request }) => startedRun(request),
  })
  await render(<Harness bridge={bridge} sourceRun={prior} approval="ask-changes"
    selection={unavailable ? null : next} explicitChoice={explicitChoice} />)
  expect(starts(bridge)).toEqual([])
  await click('恢復持續工作')
  expect(starts(bridge)).toHaveLength(1)
  expect(starts(bridge)[0][1].request).toMatchObject({
    selection: replace ? next : original, approval: 'ask-changes', mode: 'proposal',
    resume: { runId: prior.runId, version: prior.version },
  })
})

it.each(['budget-exhausted', 'paused', 'complete'])('offers removal but no further dispatch for a %s goal at its limit', async status => {
  const current = { ...goal, status, budgetTokens: 80, usedTokens: 80,
    ...(status === 'complete' && { completion: { actor: 'user', evidence: ['Existing receipt'] } }) }
  const edits = []
  const bridge = bridgeFor({
    'goal/read': () => current,
    'goal/edit': ({ command }) => { edits.push(command); return null },
  })
  await render(<Harness bridge={bridge} panel />)
  expectTextOnly()
  for (const label of ['恢復目標', '開始持續工作', '恢復持續工作', '核對並恢復持續工作'])
    expect(button(label)).toBeUndefined()
  if (status === 'complete') {
    expect(document.querySelector('.neo-goal-dock')).toBeNull()
    expect(panel().querySelector('.neo-goal-proof').textContent).toContain('Existing receipt')
    expect(button('建立新目標')).toBeTruthy()
  } else {
    expect(panel().textContent).toContain('預算已用完')
    expect(button('修改目標')).toBeTruthy()
  }
  const remove = [...panel().querySelectorAll('button')].find(b => b.textContent.trim() === '移除目標')
  expect(remove).toBeTruthy()
  await act(async () => remove.click())
  await click('移除')
  expect(edits).toEqual([{ type: 'clear', expected: goal.ref, actor: 'user', commandId: expect.any(String) }])
  expect(starts(bridge)).toEqual([])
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
