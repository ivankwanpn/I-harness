import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { GoalV3Dock } from '../src/GoalV3Dock.jsx'
import { setLanguage } from '../src/ui-language.mjs'

vi.mock('../build/retained.mjs', () => ({ listenForegroundEscape: () => () => {} }))

const sessionId = 'session-v3'
const ref = (revision) => ({ sessionId, id: 'goal-1', revision })
const goal = (overrides = {}) => ({
  id: 'goal-1',
  revision: 1,
  objective: '完成 v3 目標控制',
  status: 'active',
  roundsStarted: 0,
  roundsClosed: 0,
  openRound: null,
  maxGoalRounds: 4,
  budgetTokens: null,
  usedTokens: 0,
  ...overrides,
})
const viewOf = (fields = {}) => ({
  supported: true,
  sessionId,
  goal: goal(fields.goal),
  ref: ref(fields.revision ?? fields.goal?.revision ?? 1),
  budget: null,
  rounds: null,
  activation: fields.activation ?? 'disarmed',
  coordinator: {
    present: true,
    state: fields.activation === 'armed' ? 'armed' : 'active-disarmed',
    armed: fields.activation === 'armed',
    hint: fields.hint ?? null,
    phase: null,
    round: null,
    halted: null,
  },
})
let dom, root

beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'https://goal-v3.test/' })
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
    setLanguage('zh-Hant')
  } finally {
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

const render = (element) => act(async () => root.render(element))
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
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
function setValue(element, value) {
  const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
  act(() => {
    setter.call(element, value)
    element.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
function bridgeFor(handlers) {
  const listeners = new Set()
  const unexpected = []
  onTestFinished(() => expect(unexpected).toEqual([]))
  return {
    listeners,
    request: vi.fn(async (method, params) => {
      if (!Object.hasOwn(handlers, method)) {
        unexpected.push(method)
        throw Error('Unexpected bridge request: ' + method)
      }
      return handlers[method](params)
    }),
    onEvent: vi.fn((listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }),
  }
}

describe('GoalV3Dock compact human controls', () => {
  it('renders nothing when no v3 goal exists and never touches legacy goal requests', async () => {
    const bridge = bridgeFor({
      'goal-v3/read': async () => ({ supported: true, goal: null, activation: 'disarmed' }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} choice={{ profile: null, model: 'model-a' }} approval="scoped" />)
    await flush()
    expect(document.querySelector('.neo-goal-v3')).toBeNull()
    expect(document.body.textContent).toBe('')
    expect(bridge.request.mock.calls.map(([method]) => method)).toEqual(['goal-v3/read'])
  })

  it('offers explicit Continue for active-disarmed, arms with verified selection, pauses, edits and completes with generated command IDs and accessible forms', async () => {
    let current = viewOf({ activation: 'disarmed', goal: { roundsStarted: 0, usedTokens: 12, budgetTokens: 100 } })
    const calls = []
    const bridge = bridgeFor({
      'goal-v3/read': async () => current,
      'goal-v3/control': async (params) => {
        calls.push(params)
        const { command } = params
        if (command.type === 'resume') {
          current = viewOf({ activation: 'armed', revision: 2, goal: { revision: 2, status: 'active', roundsStarted: 1, openRound: 1 } })
        } else if (command.type === 'pause') {
          current = viewOf({ revision: 3, goal: { revision: 3, status: 'paused', roundsStarted: 1, roundsClosed: 1, usedTokens: 42 } })
        } else if (command.type === 'edit') {
          current = viewOf({
            revision: 4,
            goal: {
              revision: 4,
              status: 'paused',
              objective: command.objective,
              maxGoalRounds: command.maxGoalRounds,
              budgetTokens: command.budgetTokens,
              roundsStarted: 1,
              roundsClosed: 1,
              usedTokens: 42,
            },
          })
        } else if (command.type === 'complete') {
          current = viewOf({
            revision: 5,
            goal: {
              revision: 5,
              status: 'complete',
              objective: '完成後的目標',
              roundsStarted: 1,
              roundsClosed: 1,
              usedTokens: 42,
              completion: { actor: 'user', evidence: ['已核對'], revision: 5 },
            },
          })
        }
        return current
      },
    })
    const choice = { profile: null, model: 'model-a' }
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} choice={choice} approval="scoped" />)
    await flush()
    expect(document.querySelector('[role="group"][aria-label="會話目標"]')).toBeTruthy()
    expect(document.body.textContent).toContain('等待你繼續')
    expect(document.body.textContent).toContain('完成 v3 目標控制')
    expect(document.body.textContent).toContain('自動續輪已計 12 tokens')
    expect(document.body.textContent).not.toContain('已用 12 tokens')
    expect(document.body.textContent).toContain('/ 100')
    for (const name of ['繼續目標', '修改目標', '標記完成', '標記受阻']) expect(button(name)).toBeTruthy()
    expect(button('暫停持續工作')).toBeUndefined()

    await click('繼續目標')
    await flush()
    expect(calls.at(-1)).toMatchObject({
      sessionId,
      command: { type: 'resume', expected: ref(1) },
      start: { selection: { profile: null, model: 'model-a' }, mode: 'workspace', approval: 'scoped' },
    })
    expect(calls.at(-1).command.commandId).toEqual(expect.any(String))
    expect(document.body.textContent).toContain('目標進行中')
    expect(button('暫停持續工作')).toBeTruthy()

    await click('暫停持續工作')
    await flush()
    expect(calls.at(-1).command).toMatchObject({ type: 'pause', expected: ref(2) })
    expect(document.body.textContent).toContain('目標已暫停')
    expect(button('繼續目標')).toBeTruthy()

    await click('修改目標')
    const form = document.querySelector('.neo-goal-v3-form')
    expect(form).toBeTruthy()
    const textareas = form.querySelectorAll('textarea')
    const inputs = form.querySelectorAll('input')
    expect(form.textContent).toContain('目標內容')
    expect(form.textContent).toContain('輪數上限')
    expect(form.textContent).toContain('Token 停止門檻（選填）')
    expect(form.textContent).toContain('當前輪次可能超額')
    setValue(textareas[0], '修改後的目標內容')
    setValue(inputs[0], '6')
    setValue(inputs[1], '250')
    await act(async () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
    await flush()
    expect(calls.at(-1).command).toMatchObject({
      type: 'edit',
      expected: ref(3),
      objective: '修改後的目標內容',
      maxGoalRounds: 6,
      budgetTokens: 250,
    })
    expect(document.body.textContent).toContain('修改後的目標內容')
    expect(document.querySelector('.neo-goal-v3-form')).toBeNull()

    await click('標記完成')
    const completeForm = document.querySelector('.neo-goal-v3-form')
    expect(completeForm.textContent).toContain('完成依據（選填）')
    setValue(completeForm.querySelector('textarea'), '已核對\n第二行')
    await act(async () => completeForm.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
    await flush()
    expect(calls.at(-1).command).toMatchObject({
      type: 'complete',
      expected: ref(4),
      evidence: ['已核對', '第二行'],
    })
    expect(document.body.textContent).toContain('依使用者決定結案')
    expect(button('建立新目標')).toBeTruthy()
  })

  it('refreshes safely after a stale revision conflict, shows an alert and reacts to goal-v3/changed events', async () => {
    let readCount = 0
    let current = viewOf({ activation: 'armed', revision: 2, goal: { revision: 2, roundsStarted: 1, openRound: 1 } })
    const bridge = bridgeFor({
      'goal-v3/read': async () => {
        readCount++
        return current
      },
      'goal-v3/control': async () => {
        current = viewOf({ revision: 3, goal: { revision: 3, objective: '工具更新後的目標', roundsStarted: 1 } })
        throw Object.assign(new Error('目標已被更新（目前修訂 3），已重新載入。'), { code: 'GOAL_V3_STALE_GOAL' })
      },
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} choice={{ profile: null, model: 'model-a' }} approval="scoped" />)
    await flush()
    expect(document.body.textContent).toContain('目標進行中')
    await click('暫停持續工作')
    await flush()
    expect(document.querySelector('[role="alert"]').textContent).toContain('目標已被更新')
    expect(document.body.textContent).toContain('工具更新後的目標')
    const readsAfterConflict = readCount
    // Out-of-band revision change (for example a v3 model tool) triggers a refresh through the event.
    current = viewOf({ revision: 4, goal: { revision: 4, objective: '模型工具完成後的目標', status: 'complete' }, activation: 'disarmed' })
    await act(async () => {
      for (const listener of bridge.listeners) listener({ sessionId, type: 'goal-v3/changed' })
    })
    await flush()
    expect(readCount).toBeGreaterThan(readsAfterConflict)
    expect(document.body.textContent).toContain('模型工具完成後的目標')
    expect(document.body.textContent).toContain('目標已完成')
  })

  it('distinguishes delayed usage, missing totals, a selected threshold and a manual close', async () => {
    const controlRef = { current: null }
    let current = { ...viewOf({activation:'armed', hint:'usage-pending',
      goal:{budgetTokens:100000, roundsStarted:1}}), birth:'a'.repeat(64),
      usagePending:true, usage:{goalId:'goal-1', complete:false, knownTokens:null} }
    const bridge = bridgeFor({ 'goal-v3/read': async () => current })
    const notify = () => act(async () => {
      for (const listener of bridge.listeners) listener({ sessionId, type: 'goal-v3/changed' })
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} controlRef={controlRef} />)
    await flush()
    expect(controlRef.current).toEqual({birth:current.birth, ref:current.ref})
    expect(document.body.textContent).toContain('用量待核對，暫不開新輪')
    expect(document.body.textContent).not.toContain('已計 0')
    current = {...current, goal:{...current.goal, budgetTokens:null},
      usage:{...current.usage,knownTokens:75000}}
    await notify()
    expect(document.body.textContent).toContain('目標進行中')
    expect(document.body.textContent).toContain('部分用量待核對')
    current = {...current,goal:{...current.goal,status:'complete',completion:{actor:'user'},budgetTokens:100000}}
    await notify()
    expect(document.body.textContent).toContain('依使用者決定結案')
    expect(document.body.textContent).not.toContain('暫不開新輪')
    current = {...current,usagePending:false,goal:{...current.goal,usedTokens:105000}}
    await notify()
    expect(document.body.textContent).toContain('已超出 ' + (5000).toLocaleString() + ' tokens')
    expect(document.body.textContent).not.toContain('用量待核對')
    expect(bridge.request.mock.calls.every(([kind]) => kind === 'goal-v3/read')).toBe(true)
  })

  it('retains the resume identity on a lost response and offers pause while waiting for the earlier receipt', async () => {
    let current = { ...viewOf(), birth:'b'.repeat(64) }
    const sent = []
    const bridge = bridgeFor({
      'goal-v3/read': async () => current,
      'goal-v3/control': async params => {
        sent.push(params)
        if (sent.length === 1) throw Error('Reply lost')
        current = { ...current, coordinator: {hint:'waiting-for-prior-round'} }
        return current
      },
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} choice={{model:'m',reasoningEffort:'max'}} />)
    await flush()
    await click('繼續目標')
    await flush()
    await click('繼續目標')
    await flush()
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
    expect(sent[1]).toMatchObject({birth:current.birth,start:{selection:{reasoningEffort:'max'}}})
    expect(document.body.textContent).toContain('等待上一輪結果')
    expect(button('暫停持續工作')).toBeTruthy()
    expect(button('繼續目標')).toBeUndefined()
  })

  it('localizes the compact v3 controls in English', async () => {
    setLanguage('en')
    const bridge = bridgeFor({
      'goal-v3/read': async () => viewOf({ activation: 'disarmed', goal: { roundsStarted: 1, usedTokens: 20 } }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} choice={{ profile: null, model: 'model-a' }} approval="scoped" />)
    await flush()
    expect(document.body.textContent).toContain('Waiting for you to continue')
    expect(document.body.textContent).toContain('Round 1 of 4')
    expect(document.body.textContent).toContain('Auto-continuations charged 20 tokens')
    expect(document.body.textContent).not.toContain('20 tokens used')
    expect(button('Continue goal')).toBeTruthy()
    expect(button('Edit goal')).toBeTruthy()
    expect(button('Mark complete')).toBeTruthy()
    expect(button('Mark blocked')).toBeTruthy()
  })
})
