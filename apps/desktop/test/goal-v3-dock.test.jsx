import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { GoalEditor, GoalV3Dock } from '../src/GoalV3Dock.jsx'
import { setLanguage } from '../src/ui-language.mjs'

vi.mock('../build/retained.mjs', () => ({ listenForegroundEscape: () => () => {} }))

const sessionId = 'session-v3'
const birth = 'f'.repeat(64)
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
  birth,
  seq: fields.seq ?? fields.revision ?? fields.goal?.revision ?? 1,
  goal: goal(fields.goal),
  ref: { ...ref(fields.revision ?? fields.goal?.revision ?? 1), id: fields.goal?.id ?? 'goal-1' },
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
const emptyView = () => ({
  sessionId, supported: true, preparable: true, birth: null, ref: null, goal: null, seq: 0, activation: 'disarmed',
})
const createdView = ({ command }) => viewOf({
  activation: 'armed', goal: { id: command.commandId, objective: command.objective },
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
const strip = () => document.querySelector('.neo-goal-strip')
const form = () => document.querySelector('.neo-goal-v3-form')
const overview = () => document.querySelector('.neo-goal-strip .neo-goal-overview')
const commands = bridge => bridge.request.mock.calls.filter(([name]) => name === 'goal-v3/control').map(([, p]) => p)
function compact(label, action) {
  const title = overview()
  expect(title?.tagName).toBe('DIV')
  expect(title.closest('button, a, [role="button"], [tabindex]')).toBeNull()
  expect(title.hasAttribute('aria-expanded')).toBe(false)
  expect(title.querySelector('.neo-goal-v3-status').textContent).toBe(label)
  const text = title.querySelector('.neo-goal-v3-objective').textContent
  expect(strip().textContent).toBe(label + text)
  if (label !== '受阻的目標') expect(title.hasAttribute('title')).toBe(false)
  const buttons = [...strip().querySelectorAll('button')]
  expect(buttons.map(el => el.getAttribute('aria-label'))).toEqual(
    action ? ['修改目標', '清除目標', action] : ['修改目標', '清除目標'],
  )
  for (const el of buttons) {
    expect(el.querySelector('svg')).toBeTruthy()
    expect(el.textContent.trim()).toBe('')
  }
}
function textOnlyForm() {
  const node = form()
  expect(node.querySelectorAll('textarea')).toHaveLength(1)
  expect(node.querySelector('input, select, details')).toBeNull()
  expect(node.textContent).not.toMatch(/輪數上限|Token 停止門檻|僅儲存目標|調整限制/)
  expect(button('僅儲存目標')).toBeUndefined()
  return node.querySelector('textarea')
}
function readOnlyDetails() {
  const details = document.querySelector('.neo-goal-details')
  expect(details).toBeTruthy()
  expect(details.querySelector('input, textarea, select, form, [contenteditable]')).toBeNull()
  expect(details.textContent).not.toMatch(/tokens|部分用量|已超出|自動續輪已計|上次未能結案|優先處理你的訊息|最早可重試時間/i)
  for (const name of ['標記完成', '標記受阻', '調整限制', 'Mark complete', 'Mark blocked', 'Adjust limits'])
    expect(button(name)).toBeUndefined()
  return details
}
function expectCreate(payload, objective, expected = null) {
  expect(payload.command).toEqual({ type: 'create', commandId: expect.any(String), expected, objective })
  expect(payload.start).toMatchObject({ mode: 'workspace' })
}
async function enterGoal(entryRef, text) {
  let accepted
  expect(entryRef.current?.open).toBeTypeOf('function')
  await act(async () => { accepted = await entryRef.current.open(text) })
  return accepted
}
async function keydown(el, key, options = {}) {
  await act(async () => {
    el.dispatchEvent(new window.KeyboardEvent('keydown', { key, cancelable: true, bubbles: true, ...options }))
  })
}
const changed = bridge => act(async () => {
  for (const receive of bridge.listeners) receive({ sessionId, type: 'goal-v3/changed', birth })
})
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

  it('rereads only this session on a tool edit and removes the blocked strip and editor on clear', async () => {
    let current = viewOf({ seq: 7, goal: { revision: 2, status: 'blocked',
      blockedReason: { code: 'model-reported', message: '等待核准' } } })
    const bridge = bridgeFor({ 'goal-v3/read': () => current })
    const notify = id => act(async () => {
      for (const receive of bridge.listeners)
        receive({ sessionId: id, type: 'goal-v3/changed', event: 'goal-v3/tool-applied' })
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} choice={{ profile: null, model: 'model-a' }} approval="scoped" />)
    compact('受阻的目標', '恢復目標')
    current = viewOf({ seq: 8, goal: { ...current.goal, revision: 3, objective: '等待新版發票' } })
    await notify('other-session')
    expect(bridge.request).toHaveBeenCalledTimes(1)
    expect(overview().textContent).not.toContain(current.goal.objective)
    await notify(sessionId)
    expect(overview().textContent).toContain(current.goal.objective)
    await click('修改目標')
    expect(textOnlyForm().value).toBe(current.goal.objective)
    current = { ...emptyView(), birth, seq: 9, preparable: false }
    await notify(sessionId)
    expect(strip()).toBeNull()
    expect(form()).toBeNull()
    expect(bridge.request.mock.calls).toEqual(Array(3).fill(['goal-v3/read', { sessionId }]))
  })

  it('edits only the objective, preserves existing limits and hides the strip on model completion', async () => {
    const entryRef = { current: null }
    let current = viewOf({ goal: { usedTokens: 12, budgetTokens: 100 } })
    const bridge = bridgeFor({
      'goal-v3/read': async () => current,
      'goal-v3/control': async ({ command }) => {
        const revision = current.ref.revision + 1
        const { type } = command
        const patch = {
          resume: { status: 'active', roundsStarted: current.goal.roundsStarted + 1, openRound: current.goal.roundsStarted + 1 },
          pause: { status: 'paused', roundsClosed: 1, openRound: null, usedTokens: 42 },
          edit: { objective: command.objective },
        }[type]
        current = viewOf({ activation: type === 'resume' ? 'armed' : 'disarmed', goal: { ...current.goal, ...patch, revision } })
        return current
      },
    })
    const choice = { profile: null, model: 'model-a' }
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} choice={choice} approval="scoped" />)
    await flush()
    expect(document.querySelector('[role="group"][aria-label="會話目標"]')).toBeTruthy()
    compact('待繼續的目標', '繼續目標')
    expect(overview().textContent).toContain(current.goal.objective)
    expect(document.body.textContent).not.toContain('tokens')
    for (const name of ['標記完成', '標記受阻', '調整限制', '暫停持續工作']) expect(button(name)).toBeUndefined()
    await act(async () => overview().click())
    expect(document.querySelector('.neo-goal-details')).toBeNull()
    await enterGoal(entryRef)
    expect(readOnlyDetails().textContent).toContain(current.goal.objective)
    expect(document.body.textContent).not.toContain('/ 100')
    await click('關閉')
    await click('繼續目標')
    expect(commands(bridge).at(-1)).toMatchObject({
      sessionId, birth, command: { type: 'resume', expected: ref(1), commandId: expect.any(String) },
      start: { selection: choice, mode: 'workspace', approval: 'scoped' },
    })
    compact('進行中的目標', '暫停持續工作')
    await enterGoal(entryRef)
    expect(readOnlyDetails().textContent).toContain('目標進行中')
    await click('關閉')
    await click('暫停持續工作')
    expect(commands(bridge).at(-1).command).toMatchObject({ type: 'pause', expected: ref(2) })
    compact('已暫停的目標', '繼續目標')
    await enterGoal(entryRef)
    expect(readOnlyDetails().textContent).toContain('目標已暫停')
    await click('關閉')
    await click('修改目標')
    const field = textOnlyForm()
    expect(field.value).toBe(current.goal.objective)
    setValue(field, '修改後的目標內容')
    await click('儲存修改')
    expect(commands(bridge).at(-1).command).toEqual({
      type: 'edit', commandId: expect.any(String), expected: ref(3), objective: '修改後的目標內容',
    })
    expect(overview().textContent).toContain('修改後的目標內容')
    expect(form()).toBeNull()
    await enterGoal(entryRef)
    const details = readOnlyDetails()
    expect(details.textContent).toContain('已啟動 1 個自動回合，上限 4 個')
    expect(current.goal).toMatchObject({ usedTokens: 42, budgetTokens: 100, maxGoalRounds: 4 })
    await click('關閉')
    await click('繼續目標')
    expect(commands(bridge).map(({ command }) => command.type)).toEqual(['resume', 'pause', 'edit', 'resume'])
    expect(new Set(commands(bridge).map(call => call.command.commandId)).size).toBe(4)
    current = viewOf({ goal: {
      ...current.goal, status: 'complete', revision: 6, roundsClosed: 2, openRound: null,
      completion: { actor: 'model', revision: 6 },
    } })
    await changed(bridge)
    expect(strip()).toBeNull()
    expect(button('建立新目標')).toBeUndefined()
    await enterGoal(entryRef)
    expect(readOnlyDetails().textContent).toContain('目標已完成')
    expect(button('建立新目標')).toBeTruthy()
    expect(commands(bridge)).toHaveLength(4)
  })

  it('refreshes safely after a stale revision conflict, shows an alert and reacts to goal-v3/changed events', async () => {
    const entryRef = { current: null }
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
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} choice={{ profile: null, model: 'model-a' }}
      approval="scoped" entryRef={entryRef} />)
    await flush()
    compact('進行中的目標', '暫停持續工作')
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
    expect(strip()).toBeNull()
    await enterGoal(entryRef)
    expect(document.body.textContent).toContain('模型工具完成後的目標')
    expect(document.body.textContent).toContain('目標已完成')
  })

  it('omits metering, wait details and diagnostics while retaining a historical completion', async () => {
    const controlRef = { current: null }
    const entryRef = { current: null }
    let current = {
      ...viewOf({ activation: 'armed', hint: 'usage-pending', goal: { budgetTokens: 100000, roundsStarted: 1 } }),
      usagePending: true, usage: { goalId: 'goal-1', complete: false, knownTokens: null },
    }
    const bridge = bridgeFor({ 'goal-v3/read': () => current })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} controlRef={controlRef} entryRef={entryRef} />)
    expect(controlRef.current).toEqual({ sessionId, birth, ref: current.ref, seq: current.seq })
    expect(strip().textContent).not.toContain('用量待核對')
    await enterGoal(entryRef)
    expect(readOnlyDetails().textContent).toContain('已啟動 1 個自動回合，上限 4 個')
    expect(document.body.textContent).not.toContain('已計 0')
    current = { ...current, coordinator: { hint: 'user-input' }, usage: { ...current.usage, knownTokens: 75000 } }
    await changed(bridge)
    expect(readOnlyDetails().textContent).not.toMatch(/75,?000|100,?000|用量待核對/)
    current = { ...current, activation: 'disarmed', usagePending: false,
      goal: { ...current.goal, status: 'complete', completion: { actor: 'user' }, usedTokens: 105000 } }
    await changed(bridge)
    expect(strip()).toBeNull()
    await enterGoal(entryRef)
    expect(readOnlyDetails().textContent).toContain('目標已完成')
    expect(document.body.textContent).not.toContain('依使用者決定結案')
    expect(document.body.textContent).not.toMatch(/暫不開新輪|105,?000|100,?000|5,?000/)
    expect(commands(bridge)).toEqual([])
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
    expect(strip().textContent).not.toContain('等待上一輪結果')
    expect(button('暫停持續工作')).toBeTruthy()
    expect(button('繼續目標')).toBeUndefined()
  })

  it('keeps an inline edit local through IME input, Escape and cancel, then saves Enter once', async () => {
    let current = viewOf({ activation: 'armed' })
    const bridge = bridgeFor({
      'goal-v3/read': () => current,
      'goal-v3/control': ({ command }) => {
        current = viewOf({ goal: { objective: command.objective, revision: 2 } })
        return current
      },
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} />)
    await click('修改目標')
    const field = form().querySelector('textarea')
    setValue(field, '輸入法組字')
    await keydown(field, 'Enter', { isComposing: true })
    await keydown(field, 'Enter', { keyCode: 229 })
    await keydown(field, 'Enter', { shiftKey: true })
    expect(commands(bridge)).toEqual([])
    expect(form().querySelector('textarea').value).toBe('輸入法組字')
    await keydown(field, 'Escape')
    expect(form()).toBeNull()
    await click('修改目標')
    expect(form().querySelector('textarea').value).toBe(current.goal.objective)
    setValue(form().querySelector('textarea'), '丟棄這次編輯')
    await click('取消')
    expect(form()).toBeNull()
    expect(commands(bridge)).toEqual([])
    await click('修改目標')
    const changedField = textOnlyForm()
    setValue(changedField, '   ')
    await keydown(changedField, 'Enter')
    expect(commands(bridge)).toHaveLength(0)
    setValue(changedField, '只儲存文字')
    await keydown(changedField, 'Enter')
    expect(commands(bridge)).toHaveLength(1)
    expect(commands(bridge)[0].command).toEqual({
      type: 'edit', objective: '只儲存文字', expected: ref(1), commandId: expect.any(String),
    })
    expect(form()).toBeNull()
  })

  it('edits an open round in the strip without consuming a composer draft or starting another round', async () => {
    const entryRef = { current: null }, controlRef = { current: null }
    const ensureFullAccess = vi.fn(), saved = Promise.withResolvers()
    let current = viewOf({ activation: 'armed', goal: { revision: 2, roundsStarted: 1, openRound: 1 } })
    const bridge = bridgeFor({ 'goal-v3/read': () => current, 'goal-v3/control': () => saved.promise })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} sessionBirth={birth}
      entryRef={entryRef} controlRef={controlRef} approval="full-access" ensureFullAccess={ensureFullAccess} />)
    compact('進行中的目標', '暫停持續工作')
    await click('修改目標')
    setValue(textOnlyForm(), '未保存的修改')
    await act(async () => entryRef.current.onDraftChange())
    expect(textOnlyForm().value).toBe('未保存的修改')
    await click('取消')
    expect(overview().textContent).toContain(current.goal.objective)
    expect(commands(bridge)).toEqual([])

    await click('修改目標')
    const objective = '核對新資料\n保留上輪結果'
    expect(textOnlyForm().value).toBe(current.goal.objective)
    setValue(textOnlyForm(), objective)
    await click('儲存修改')
    expect(button('儲存修改').disabled).toBe(true)
    expect(commands(bridge)).toEqual([{
      sessionId, birth, command: { type: 'edit', expected: ref(2), objective, commandId: expect.any(String) },
    }])
    // The host publishes its changed event before the control reply.
    current = viewOf({ activation: 'disarmed', goal: { ...current.goal, revision: 3, objective } })
    await changed(bridge)
    await act(async () => saved.resolve(current))
    expect(form()).toBeNull()
    compact('待繼續的目標', '繼續目標')
    expect(overview().querySelector('.neo-goal-v3-objective').textContent).toBe(objective)
    expect(controlRef.current).toEqual({ sessionId, birth, ref: ref(3), seq: 3 })
    expect(commands(bridge)).toHaveLength(1)
    expect(ensureFullAccess).not.toHaveBeenCalled()
  })

  it('never rebases an open-round edit onto a revision changed by another writer', async () => {
    let current = viewOf({ activation: 'armed', goal: { revision: 2, roundsStarted: 1, openRound: 1 } })
    const bridge = bridgeFor({
      'goal-v3/read': () => current,
      'goal-v3/control': () => { throw Object.assign(Error('目標已被更新'), { code: 'GOAL_V3_STALE_GOAL' }) },
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} sessionBirth={birth} />)
    await click('修改目標')
    setValue(textOnlyForm(), '舊版本草稿')
    current = viewOf({ goal: { ...current.goal, revision: 3, objective: '另一處已儲存的內容' } })
    await changed(bridge)
    await click('儲存修改')
    expect(commands(bridge)).toMatchObject([{ sessionId, birth, command: { type: 'edit', expected: ref(2) } }])
    expect(form()).toBeNull()
    expect(overview().textContent).toContain(current.goal.objective)
    expect(document.querySelector('[role="alert"]').textContent).toContain('目標已被更新')
  })

  it.each(['new chat', 'replacement birth'])('ignores an old running edit reply after a %s', async change => {
    const saved = Promise.withResolvers(), controlRef = { current: null }
    const original = viewOf({ activation: 'armed', goal: { revision: 2, roundsStarted: 1, openRound: 1 } })
    let current = original
    const bridge = bridgeFor({ 'goal-v3/read': () => current, 'goal-v3/control': () => saved.promise })
    const show = () => render(<GoalV3Dock bridge={bridge} sessionId={current.sessionId}
      sessionBirth={current.birth} controlRef={controlRef} />)
    await show()
    await click('修改目標')
    setValue(textOnlyForm(), '原會話的修改')
    await click('儲存修改')
    const target = change === 'new chat' ? 'another-session' : sessionId
    current = { ...original, birth: 'b'.repeat(64), sessionId: target, ref: { ...original.ref, sessionId: target },
      goal: { ...original.goal, objective: '新會話的目標' } }
    await show()
    await act(async () => saved.resolve(viewOf({ goal: { revision: 3, objective: '原會話的修改' } })))
    expect(form()).toBeNull()
    expect(overview().textContent).toContain('新會話的目標')
    expect(controlRef.current).toMatchObject({ sessionId: target, birth: current.birth, ref: current.ref })
    expect(commands(bridge)).toMatchObject([{ sessionId, birth, command: { type: 'edit', expected: ref(2) } }])
  })

  it('shows only usage for a bare /goal, then delegates composition back to the original input', async () => {
    const entryRef = { current: null }
    const compose = vi.fn()
    const bridge = bridgeFor({ 'goal-v3/read': emptyView })
    await render(<><button type="button">入口</button>
      <GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} onComposeGoal={compose} />
    </>)
    button('入口').focus()
    expect(entryRef.current.canCompose).toBe(true)
    expect(await enterGoal(entryRef)).toBe(true)
    expect(entryRef.current.canCompose).toBe(false)
    expect(readOnlyDetails().textContent).toContain('尚未設定目標')
    expect(readOnlyDetails().textContent).toContain('在輸入框輸入 /goal 和目標內容')
    expect(document.activeElement).toBe(button('關閉'))
    await keydown(button('關閉'), 'Escape')
    expect(document.activeElement).toBe(button('入口'))
    expect(document.querySelector('.neo-goal-details')).toBeNull()
    expect(compose).not.toHaveBeenCalled()
    expect(await enterGoal(entryRef, '  \n')).toBe(true)
    await click('建立新目標')
    expect(compose).toHaveBeenCalledExactlyOnceWith()
    expect(document.querySelector('.neo-goal-v3')).toBeNull()
    expect(entryRef.current.canCompose).toBe(true)
    expect(commands(bridge)).toEqual([])
  })

  it('keeps the shared editor draft local through refresh, IME, busy and disabled states', async () => {
    const save = vi.fn()
    const dismiss = vi.fn()
    const show = props => render(<GoalEditor initial="起始內容" save={save} dismiss={dismiss} {...props} />)
    await show({})
    const field = textOnlyForm()
    expect(field.value).toBe('起始內容')
    setValue(field, '  修改內容\n  第二行   ')
    await keydown(field, 'Escape', { isComposing: true })
    await keydown(field, 'Enter', { keyCode: 229 })
    await keydown(field, 'Enter', { shiftKey: true })
    await show({ initial: '更新中的版本', busy: true })
    expect(field.readOnly).toBe(true)
    expect(button('儲存修改').disabled).toBe(true)
    expect(button('取消').disabled).toBe(true)
    await keydown(field, 'Escape')
    await keydown(field, 'Enter')
    await show({ disabled: true })
    expect(field.readOnly).toBe(false)
    expect(button('取消').disabled).toBe(false)
    await keydown(field, 'Enter')
    expect(save).not.toHaveBeenCalled()
    expect(dismiss).not.toHaveBeenCalled()
    await show({})
    expect(field.value).toBe('  修改內容\n  第二行   ')
    await keydown(field, 'Enter')
    expect(save).toHaveBeenCalledExactlyOnceWith('修改內容\n  第二行')
    await keydown(field, 'Escape')
    expect(dismiss).toHaveBeenCalledExactlyOnceWith()
  })

  it.each(['goal/read', 'goal-v3/read'])('keeps the composer routed during delayed %s and waits for another send', async blocked => {
    const entryRef = { current: null }
    const reading = Promise.withResolvers()
    const bridge = bridgeFor({
      'goal-v3/read': () => blocked === 'goal-v3/read' ? reading.promise : emptyView(),
      'goal-v3/control': createdView,
    })
    const show = legacyReady => render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      legacyReady={legacyReady} choice={{ model: 'fixture' }} />)
    await show(blocked !== 'goal/read')
    expect(entryRef.current).toMatchObject({ sessionId, canCompose: false })
    expect(document.querySelector('.neo-goal-v3')).toBeNull()
    expect(await enterGoal(entryRef, 'Verify files')).toBe(false)
    expect(document.querySelector('[role=status]').textContent).toBe('正在讀取目標…')
    if (blocked === 'goal/read') await show(true)
    else await act(async () => reading.resolve(emptyView()))
    expect(document.querySelector('[role=status]').textContent).toBe('目標狀態已更新，請再送出一次。')
    expect(commands(bridge)).toEqual([])
    expect(entryRef.current.canCompose).toBe(true)
    expect(await enterGoal(entryRef, 'Verify files')).toBe(true)
    expect(commands(bridge)).toHaveLength(1)
    expectCreate(commands(bridge)[0], 'Verify files')
    expect(document.querySelector('[role=status]')).toBeNull()
  })

  it.each(['success', 'retry', 'cancel', 'unsupported', 'edit', 'menu', 'objective', 'switch'])(
    'acknowledges only the submitted bare /goal that actually opens after a delayed read (%s)', async kind => {
      const entryRef = { current: null }
      const statusCommand = {}
      const opened = vi.fn()
      const reading = Promise.withResolvers()
      const done = viewOf({ goal: { status: 'complete', roundsClosed: 1, roundsStarted: 1 } })
      const read = vi.fn().mockResolvedValue(done).mockReturnValueOnce(reading.promise)
      const bridge = bridgeFor({ 'goal-v3/read': read })
      const mount = (id = sessionId) => render(<GoalV3Dock bridge={bridge} sessionId={id}
        onStatusOpened={opened} entryRef={entryRef} />)
      await mount()
      await act(async () => {
        if (kind === 'menu') await entryRef.current.open()
        else expect(await entryRef.current.open(kind === 'objective' ? 'Inspect' : '', statusCommand)).toBe(false)
      })
      expect(opened).not.toHaveBeenCalled()
      if (kind === 'cancel') await click('關閉')
      if (kind === 'edit') await act(async () => entryRef.current.onDraftChange())
      if (kind === 'switch') await mount('another')
      if (kind === 'retry') {
        await act(async () => reading.reject(Error('late read failed')))
        expect(opened).not.toHaveBeenCalled()
        await click('重新讀取')
      } else await act(async () => reading.resolve(kind === 'unsupported' ? { supported: false } : done))
      if (kind === 'success' || kind === 'retry') {
        expect(readOnlyDetails().textContent).toContain('目標已完成')
        expect(opened).toHaveBeenCalledExactlyOnceWith(statusCommand)
        await changed(bridge)
        expect(opened).toHaveBeenCalledOnce()
      } else expect(opened).not.toHaveBeenCalled()
      expect(commands(bridge)).toEqual([])
    })

  it('opens only read-only details after the plus action waits for an empty chat', async () => {
    const entryRef = { current: null }
    const compose = vi.fn()
    const reading = Promise.withResolvers()
    const bridge = bridgeFor({ 'goal-v3/read': () => reading.promise })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} onComposeGoal={compose} />)
    expect(entryRef.current.canCompose).toBe(false)
    expect(await enterGoal(entryRef)).toBe(false)
    expect(document.querySelector('[role=status]').textContent).toBe('正在讀取目標…')
    await act(async () => reading.resolve(emptyView()))
    expect(readOnlyDetails().textContent).toContain('尚未設定目標')
    expect(compose).not.toHaveBeenCalled()
    expect(commands(bridge)).toEqual([])
    await click('建立新目標')
    expect(compose).toHaveBeenCalledOnce()
  })

  it('keeps focus and a new composer draft when an earlier bare /goal lookup finishes', async () => {
    const entryRef = { current: null }
    const reading = Promise.withResolvers()
    const bridge = bridgeFor({ 'goal-v3/read': () => reading.promise })
    await render(<>
      <GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} />
      <textarea aria-label="composer" onChange={() => entryRef.current.onDraftChange()} />
    </>)
    const composer = document.querySelector('textarea')
    composer.focus()
    expect(await enterGoal(entryRef)).toBe(false)
    expect(document.querySelector('[role=status]')).toBeTruthy()
    setValue(composer, '接著處理其他檔案')
    expect(document.querySelector('[role=status]')).toBeNull()
    await act(async () => reading.resolve(emptyView()))
    expect(document.activeElement).toBe(composer)
    expect(composer.value).toBe('接著處理其他檔案')
    expect(document.querySelector('.neo-goal-details')).toBeNull()
    expect(button('關閉')).toBeUndefined()
    expect(commands(bridge)).toEqual([])
  })

  it('withdraws an initial read failure when the user moves on, while retaining an explicit retry path', async () => {
    const entryRef = { current: null }
    const read = vi.fn().mockRejectedValueOnce(Error('unavailable')).mockImplementationOnce(emptyView)
    const bridge = bridgeFor({ 'goal-v3/read': read })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} />)
    expect(await enterGoal(entryRef, 'Verify files')).toBe(false)
    expect(document.querySelector('[role=alert]').textContent).toBe('目標讀取失敗。')
    await act(async () => entryRef.current.onDraftChange())
    expect(document.querySelector('.neo-goal-v3')).toBeNull()
    expect(read).toHaveBeenCalledOnce()
    expect(await enterGoal(entryRef)).toBe(false)
    await click('重新讀取')
    expect(readOnlyDetails().textContent).toContain('尚未設定目標')
    expect(commands(bridge)).toEqual([])
  })

  it('offers an immediate retry when a failed refresh disables an active strip, even without a lookup', async () => {
    const entryRef = { current: null }
    const retry = Promise.withResolvers()
    const read = vi.fn()
      .mockResolvedValueOnce(viewOf({ activation: 'armed' }))
      .mockRejectedValueOnce(Error('temporary failure'))
      .mockReturnValueOnce(retry.promise)
    const bridge = bridgeFor({
      'goal-v3/read': read,
      'goal-v3/control': () => viewOf({ goal: { status: 'paused', revision: 3 } }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} />)
    compact('進行中的目標', '暫停持續工作')
    await changed(bridge)
    expect(document.querySelector('[role=alert]').textContent).toBe('目標讀取失敗。')
    expect(button('關閉')).toBeUndefined()
    expect([...strip().querySelectorAll('button')].map(btn => btn.disabled)).toEqual([true, true, true])
    await act(async () => entryRef.current.onDraftChange())
    await click('重新讀取')
    expect(document.querySelector('[role=status]').textContent).toBe('正在讀取目標…')
    expect(button('重新讀取')).toBeUndefined()
    await act(async () => retry.resolve(viewOf({ activation: 'armed', revision: 2, goal: { revision: 2 } })))
    expect(read).toHaveBeenCalledTimes(3)
    expect(document.querySelector('[role=alert], [role=status]')).toBeNull()
    expect([...strip().querySelectorAll('button')].map(btn => btn.disabled)).toEqual([false, false, false])
    expect(commands(bridge)).toEqual([])
    await click('暫停持續工作')
    expect(commands(bridge)[0].command).toMatchObject({ type: 'pause', expected: ref(2) })
  })

  it('does not resurrect an abandoned command warning after a late failure and failed recovery read', async () => {
    const entryRef = { current: null }
    const delayed = Promise.withResolvers()
    const bridge = bridgeFor({
      'goal-v3/read': vi.fn().mockImplementationOnce(emptyView).mockRejectedValueOnce(Error('read failed')),
      'goal-v3/control': () => delayed.promise,
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} choice={{ model: 'fixture' }} />)
    let sent
    await act(async () => { sent = entryRef.current.open('Verify files') })
    await act(async () => entryRef.current.onDraftChange())
    await act(async () => {
      delayed.reject(Error('lost reply'))
      expect(await sent).toBe(false)
    })
    expect(document.querySelector('.neo-goal-v3')).toBeNull()
    expect(commands(bridge)).toHaveLength(1)
  })

  it('retries an initial v3 read only after explicit demand, and never submits during recovery', async () => {
    const entryRef = { current: null }
    const second = Promise.withResolvers()
    const read = vi.fn().mockRejectedValueOnce(Error('private diagnostic')).mockReturnValueOnce(second.promise)
    const bridge = bridgeFor({ 'goal-v3/read': read, 'goal-v3/control': createdView })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} choice={{ model: 'fixture' }} />)
    expect(entryRef.current.canCompose).toBe(false)
    expect(document.body.textContent).toBe('')
    expect(await enterGoal(entryRef, 'Verify files')).toBe(false)
    expect(document.querySelector('[role=alert]').textContent).toBe('目標讀取失敗。')
    expect(document.body.textContent).not.toContain('private diagnostic')
    expect(read).toHaveBeenCalledOnce()
    await click('重新讀取')
    expect(read).toHaveBeenCalledTimes(2)
    expect(button('重新讀取')).toBeUndefined()
    expect(document.querySelector('[role=status]').textContent).toBe('正在讀取目標…')
    await act(async () => second.resolve(emptyView()))
    expect(entryRef.current.canCompose).toBe(true)
    expect(commands(bridge)).toEqual([])
    expect(await enterGoal(entryRef, 'Verify files')).toBe(true)
    expect(commands(bridge)).toHaveLength(1)
  })

  it('waits for the earlier work check and returns to the same composer after retry', async () => {
    const entryRef = { current: null }
    const retry = vi.fn()
    const compose = vi.fn()
    const bridge = bridgeFor({ 'goal-v3/read': emptyView })
    const show = (ready, error) => render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      legacyReady={ready} legacyError={error} retryLegacy={retry} onComposeGoal={compose} />)
    await show(false, 'unavailable')
    expect(entryRef.current.canCompose).toBe(false)
    expect(document.body.textContent).toBe('')
    expect(await enterGoal(entryRef)).toBe(false)
    await click('重新讀取')
    expect(retry).toHaveBeenCalledOnce()
    await show(false)
    expect(document.querySelector('[role=status]').textContent).toBe('正在讀取目標…')
    await show(true)
    expect(readOnlyDetails().textContent).toContain('尚未設定目標')
    expect(compose).not.toHaveBeenCalled()
    expect(entryRef.current.canCompose).toBe(false)
    await click('建立新目標')
    expect(compose).toHaveBeenCalledOnce()
    expect(entryRef.current.canCompose).toBe(true)
    expect(document.querySelector('.neo-goal-v3')).toBeNull()
    expect(bridge.request.mock.calls.map(([method]) => method)).toEqual(['goal-v3/read'])
  })

  it('keeps an unsupported command in the composer and shows an actionable, dismissible notice', async () => {
    const entryRef = { current: null }
    const reading = Promise.withResolvers()
    const bridge = bridgeFor({ 'goal-v3/read': () => reading.promise })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} />)
    expect(await enterGoal(entryRef, 'Verify files')).toBe(false)
    await act(async () => reading.resolve({ supported: false, reason: 'legacy', goal: null }))
    expect(entryRef.current).toMatchObject({ sessionId, canCompose: false })
    expect(document.querySelector('[role=alert]').textContent).toBe('此會話不支援目標。')
    expect(button('重新讀取')).toBeUndefined()
    await click('關閉')
    expect(document.body.textContent).toBe('')
    expect(await enterGoal(entryRef)).toBe(false)
    expect(document.querySelector('[role=alert]').textContent).toBe('此會話不支援目標。')
    await act(async () => entryRef.current.onDraftChange())
    expect(document.body.textContent).toBe('')
    expect(await enterGoal(entryRef, 'Verify files')).toBe(false)
    expect(form()).toBeNull()
    expect(button('建立新目標')).toBeUndefined()
    expect(commands(bridge)).toEqual([])
  })

  it('ignores the result of a delayed lookup after a chat switch', async () => {
    const entryRef = { current: null }
    const reading = Promise.withResolvers()
    const bridge = bridgeFor({
      'goal-v3/read': p => p.sessionId === sessionId ? reading.promise : { ...emptyView(), sessionId: p.sessionId },
    })
    const show = id => render(<GoalV3Dock bridge={bridge} sessionId={id} entryRef={entryRef} />)
    await show(sessionId)
    const old = entryRef.current
    expect(await enterGoal(entryRef)).toBe(false)
    await show('other')
    await act(async () => reading.resolve(viewOf()))
    expect(entryRef.current).toMatchObject({ sessionId: 'other', canCompose: true })
    expect(await old.open('original')).toBe(false)
    expect(document.body.textContent).toBe('')
    expect(commands(bridge)).toEqual([])
  })

  it('does not consume a draft, ask for access or invoke a model without a selected route', async () => {
    const entryRef = { current: null }
    const grant = vi.fn()
    const bridge = bridgeFor({ 'goal-v3/read': emptyView })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      approval="full-access" ensureFullAccess={grant} />)
    expect(await enterGoal(entryRef, '整理發票')).toBe(false)
    expect(grant).not.toHaveBeenCalled()
    expect(document.querySelector('[role=alert]').textContent).toContain('請選擇這次持續工作使用的模型')
    expect(form()).toBeNull()
    await click('關閉')
    expect(document.querySelector('.neo-goal-v3')).toBeNull()
    expect(commands(bridge)).toEqual([])
  })

  it('keeps the draft when the returned goal is not the one that was submitted', async () => {
    const entryRef = { current: null }
    const onCreated = vi.fn()
    const bridge = bridgeFor({
      'goal-v3/read': emptyView,
      'goal-v3/control': () => viewOf({ goal: { id: 'unrelated', objective: '不同的目標' } }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      choice={{ model: 'fixture' }} onCreated={onCreated} />)
    expect(await enterGoal(entryRef, '確認目前版本')).toBe(false)
    expect(onCreated).not.toHaveBeenCalled()
    expect(strip()).toBeNull()
    expect(document.querySelector('[role=alert]').textContent).toContain('目標操作失敗')
    expect(commands(bridge)).toHaveLength(1)
  })

  it('reuses the exact create command for a lost response, without creating an extra editor', async () => {
    const entryRef = { current: null }
    const created = vi.fn()
    const control = vi.fn().mockRejectedValueOnce(Error('Reply lost')).mockImplementation(createdView)
    const bridge = bridgeFor({ 'goal-v3/read': emptyView, 'goal-v3/control': control })
    const draft = '核對發票\n  保留縮排'
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      choice={{ model: 'fixture' }} approval="delegate" onCreated={created} />)
    expect(await enterGoal(entryRef, draft)).toBe(false)
    expect(created).not.toHaveBeenCalled()
    expect(document.querySelector('[role=alert]').textContent).toContain('Reply lost')
    expect(form()).toBeNull()
    expect(await enterGoal(entryRef, draft)).toBe(true)
    const [first, second] = commands(bridge)
    expectCreate(first, draft)
    expect(first.start.approval).toBe('delegate')
    expect(second).toStrictEqual(first)
    expect(created).toHaveBeenCalledExactlyOnceWith(sessionId, draft)
    expect(document.querySelector('[role=alert]')).toBeNull()
  })

  it.each([
    ['complete', 'disarmed'],
    ['active', 'armed'],
    ['active', 'disarmed'],
    ['paused', 'disarmed'],
  ])('consumes a lost create reply once when its exact goal is %s and %s', async (status, activation) => {
    const entryRef = { current: null }
    const created = vi.fn()
    let current = { ...emptyView(), birth, preparable: false }
    const bridge = bridgeFor({
      'goal-v3/read': () => current,
      'goal-v3/control': ({ command }) => {
        current = viewOf({ activation, goal: { id: command.commandId, objective: command.objective, status } })
        throw Error('Reply lost')
      },
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      choice={{ model: 'fixture' }} onCreated={created} />)
    expect(await enterGoal(entryRef, 'Verify files')).toBe(true)
    expect(commands(bridge)).toHaveLength(1)
    expect(created).toHaveBeenCalledExactlyOnceWith(sessionId, 'Verify files')
    expect(document.body.textContent).not.toContain('Reply lost')
    if (status === 'complete') expect(strip()).toBeNull()
    else expect(overview().textContent).toContain('Verify files')
    if (status === 'active' && activation === 'disarmed') {
      expect(button('繼續目標')).toBeTruthy()
      expect(document.querySelector('[role=alert]').textContent).toContain('操作已保存，但工作尚未開始')
    } else expect(document.querySelector('[role=alert]')).toBeNull()
  })

  it.each(['other id', 'other birth'])('never acknowledges a different goal with identical text after a lost reply (%s)', async mismatch => {
    const entryRef = { current: null }
    const created = vi.fn()
    let current = { ...emptyView(), birth, preparable: false }
    const bridge = bridgeFor({
      'goal-v3/read': () => current,
      'goal-v3/control': ({ command }) => {
        current = { ...viewOf({ goal: { id: mismatch === 'other id' ? 'other' : command.commandId,
          objective: command.objective, status: 'complete' } }), birth: mismatch === 'other birth' ? 'b'.repeat(64) : birth }
        throw Error('Reply lost')
      },
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      choice={{ model: 'fixture' }} onCreated={created} />)
    expect(await enterGoal(entryRef, 'Verify files')).toBe(false)
    expect(commands(bridge)).toHaveLength(1)
    expect(created).not.toHaveBeenCalled()
    expect(document.querySelector('[role=alert]').textContent).toBe('Reply lost')
  })

  it('does not create another completed goal if both the reply and its first recovery read were lost', async () => {
    const entryRef = { current: null }
    const created = vi.fn()
    let recorded
    const read = vi.fn().mockImplementationOnce(emptyView).mockRejectedValueOnce(Error('Temporary read failure'))
      .mockImplementation(() => recorded)
    const bridge = bridgeFor({
      'goal-v3/read': read,
      'goal-v3/control': ({ command }) => {
        recorded = viewOf({ goal: { id: command.commandId, objective: command.objective, status: 'complete' } })
        throw Error('Reply lost')
      },
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      choice={{ model: 'fixture' }} onCreated={created} />)
    expect(await enterGoal(entryRef, 'Verify files')).toBe(false)
    expect(document.querySelector('[role=alert]').textContent).toBe('目標讀取失敗。')
    await click('重新讀取')
    expect(read).toHaveBeenCalledTimes(3)
    expect(created).not.toHaveBeenCalled()
    expect(document.querySelector('[role=status]').textContent).toBe('目標狀態已更新，請再送出一次。')
    expect(await enterGoal(entryRef, 'Verify files')).toBe(true)
    expect(created).toHaveBeenCalledExactlyOnceWith(sessionId, 'Verify files')
    expect(commands(bridge)).toHaveLength(1)
    expect(document.querySelector('.neo-goal-v3')).toBeNull()
  })

  it('keeps the submitted draft and offers resume when the saved goal could not start', async () => {
    const entryRef = { current: null }
    const created = vi.fn()
    const bridge = bridgeFor({
      'goal-v3/read': emptyView,
      'goal-v3/control': params => ({ ...createdView(params), activation: 'disarmed', activationFailed: true }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      choice={{ model: 'fixture' }} onCreated={created} />)
    expect(await enterGoal(entryRef, '校對')).toBe(false)
    expect(created).toHaveBeenCalledExactlyOnceWith(sessionId, '校對')
    expect(document.querySelector('[role=alert]').textContent).toContain('操作已保存，但工作尚未開始')
    compact('待繼續的目標', '繼續目標')
    expect(await enterGoal(entryRef, '校對')).toBe(false)
    expect(commands(bridge)).toHaveLength(1)
  })

  it('shows the current objective after a concurrent creation wins and never overwrites it', async () => {
    const entryRef = { current: null }
    const created = vi.fn()
    let current = emptyView()
    const bridge = bridgeFor({
      'goal-v3/read': () => current,
      'goal-v3/control': () => {
        current = viewOf({ goal: { objective: '另一個目標' } })
        throw Object.assign(Error('Already exists'), { code: 'GOAL_V3_GOAL_EXISTS' })
      },
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      choice={{ model: 'fixture' }} onCreated={created} />)
    expect(await enterGoal(entryRef, '本機草稿')).toBe(false)
    expect(created).not.toHaveBeenCalled()
    expect(readOnlyDetails().textContent).toContain('另一個目標')
    expect(readOnlyDetails().querySelector('[role=alert]').textContent).toContain('已有未完成的目標')
    expect(await enterGoal(entryRef, '本機草稿')).toBe(false)
    expect(commands(bridge)).toHaveLength(1)
  })

  it('submits a multiline objective once, with the displayed sequence, active model and approval', async () => {
    const entryRef = { current: null }
    const onCreated = vi.fn()
    const choice = { profile: 'native', model: 'model-a', reasoningEffort: 'max' }
    const bridge = bridgeFor({
      'goal-v3/read': emptyView,
      'goal-v3/control': createdView,
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      choice={choice} approval="ask-changes" onCreated={onCreated} />)
    expect(strip()).toBeNull()
    const objective = '整理發票\n  核對金額 🧾'
    expect(await enterGoal(entryRef, '  ' + objective + '  ')).toBe(true)
    expect(form()).toBeNull()
    expect(button('建立並開始')).toBeUndefined()
    expect(commands(bridge)).toHaveLength(1)
    expectCreate(commands(bridge)[0], objective)
    expect(onCreated.mock.calls).toEqual([[sessionId, objective]])
    expect(commands(bridge)[0]).toMatchObject({
      sessionId, birth: null, expectedSeq: 0,
      start: { selection: choice, mode: 'workspace', approval: 'ask-changes' },
    })
    compact('進行中的目標', '暫停持續工作')
    expect(entryRef.current.canCompose).toBe(false)
    expect(await enterGoal(entryRef, '不要覆蓋這筆草稿')).toBe(false)
    expect(readOnlyDetails().textContent).toContain(objective)
    expect(readOnlyDetails().querySelector('[role=alert]').textContent).toContain('已有未完成的目標')
    expect(form()).toBeNull()
    expect(commands(bridge)).toHaveLength(1)
    await click('修改目標')
    setValue(textOnlyForm(), '尚未提交的修改')
    expect(await enterGoal(entryRef, '另一個草稿')).toBe(false)
    expect(textOnlyForm().value).toBe('尚未提交的修改')
    await click('取消')
    expect(commands(bridge)).toHaveLength(1)
  })

  it('opens a completed Goal only on request and binds a replacement to the completed version', async () => {
    const entryRef = { current: null }
    const compose = vi.fn()
    const done = viewOf({ goal: { status: 'complete', revision: 6, completion: { actor: 'model' } } })
    const bridge = bridgeFor({
      'goal-v3/read': () => done,
      'goal-v3/control': createdView,
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} choice={{ model: 'fixture' }}
      onComposeGoal={compose} />)
    expect(strip()).toBeNull()
    expect(button('建立新目標')).toBeUndefined()
    expect(entryRef.current.canCompose).toBe(true)
    await enterGoal(entryRef)
    expect(document.body.textContent).toContain('目標已完成')
    await click('建立新目標')
    expect(compose).toHaveBeenCalledExactlyOnceWith()
    expect(form()).toBeNull()
    expect(commands(bridge)).toEqual([])
    expect(await enterGoal(entryRef, '追查下一筆')).toBe(true)
    expect(form()).toBeNull()
    expect(commands(bridge)).toHaveLength(1)
    expectCreate(commands(bridge)[0], '追查下一筆', done.ref)
  })

  it('clears directly once, disables pending controls and fences the next empty-state creation', async () => {
    const entryRef = { current: null }
    const controlRef = { current: null }
    const pending = Promise.withResolvers()
    const bridge = bridgeFor({
      'goal-v3/read': () => viewOf({ activation: 'armed', seq: 8 }),
      'goal-v3/control': params => params.command.type === 'clear' ? pending.promise : createdView(params),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} controlRef={controlRef} choice={{ model: 'fixture' }} />)
    const remove = button('清除目標')
    expect(remove).toBeTruthy()
    await act(async () => { remove.click(); remove.click() })
    expect(commands(bridge)).toHaveLength(1)
    expect(commands(bridge)[0]).toMatchObject({ sessionId, birth, command: { type: 'clear', expected: ref(1) } })
    expect(commands(bridge)[0].start).toBeUndefined()
    expect(remove.disabled).toBe(true)
    await act(async () => pending.resolve({
      sessionId, supported: true, birth, seq: 9, goal: null, ref: null, activation: 'disarmed',
    }))
    expect(strip()).toBeNull()
    expect(controlRef.current).toEqual({ sessionId, birth, ref: null, seq: 9 })
    expect(await enterGoal(entryRef, '新的目標')).toBe(true)
    expectCreate(commands(bridge)[1], '新的目標')
    expect(commands(bridge)[1]).toMatchObject({ birth, expectedSeq: 9 })
  })

  it('preserves a newer goal while an old edit or control reply is outstanding', async () => {
    let current = viewOf()
    const pending = Promise.withResolvers()
    const bridge = bridgeFor({
      'goal-v3/read': () => current,
      'goal-v3/control': () => pending.promise,
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} />)
    await click('修改目標')
    setValue(form().querySelector('textarea'), '第一個目標的草稿')
    current = viewOf({ goal: { id: 'B', objective: '第二個目標' } })
    await changed(bridge)
    expect(form()).toBeNull()
    expect(overview().textContent).toContain('第二個目標')
    expect(commands(bridge)).toHaveLength(0)
    await click('清除目標')
    expect(commands(bridge)[0].command.expected.id).toBe('B')
    current = viewOf({ goal: { id: 'C', objective: '第三個目標' } })
    await changed(bridge)
    await act(async () => pending.resolve({ ...current, ref: null, goal: null }))
    expect(overview().textContent).toContain('第三個目標')
    expect(commands(bridge)).toHaveLength(1)
  })

  it('keeps full access opt-in, prevents double authorization and sends the exact interruption only on resume', async () => {
    const grant = Promise.withResolvers()
    const confirm = vi.fn().mockResolvedValueOnce(false).mockImplementationOnce(() => grant.promise)
    const interruption = { birth, interrupted: { inputId: 'unfinished', start: 11 } }
    const choice = { profile: 'local', model: 'verified', reasoningEffort: 'high' }
    const bridge = bridgeFor({
      'goal-v3/read': () => viewOf(),
      'goal-v3/control': () => viewOf({ activation: 'armed', goal: { revision: 2 } }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} choice={choice} approval="full-access"
      interruption={interruption} ensureFullAccess={confirm} />)
    await click('繼續目標')
    expect(confirm).toHaveBeenCalledOnce()
    expect(commands(bridge)).toEqual([])
    const resume = button('繼續目標')
    await act(async () => { resume.click(); resume.click() })
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(commands(bridge)).toEqual([])
    expect(resume.disabled).toBe(true)
    await act(async () => grant.resolve(true))
    expect(commands(bridge)).toHaveLength(1)
    expect(commands(bridge)[0]).toMatchObject({
      ...interruption, command: { type: 'resume', expected: ref(1) },
      start: { selection: choice, mode: 'workspace', approval: 'full-access' },
    })
    await click('暫停持續工作')
    expect(commands(bridge)[1]).not.toHaveProperty('interrupted')
    expect(commands(bridge)[1]).not.toHaveProperty('start')
  })

  it('does not carry a pending permission decision or an old interruption across sessions', async () => {
    const grant = Promise.withResolvers()
    const previous = viewOf()
    const other = 'second-session'
    const latest = { ...viewOf(), sessionId: other, birth: 'e'.repeat(64), ref: { ...ref(1), sessionId: other } }
    const bridge = bridgeFor({
      'goal-v3/read': p => p.sessionId === other ? latest : previous,
      'goal-v3/control': () => latest,
    })
    const props = {
      bridge, choice: { model: 'm' }, approval: 'full-access', ensureFullAccess: () => grant.promise,
      interruption: { birth, interrupted: { inputId: 'old', start: 3 } },
    }
    await render(<GoalV3Dock {...props} sessionId={sessionId} />)
    await click('繼續目標')
    await render(<GoalV3Dock {...props} sessionId={other} fullAccessActive />)
    await act(async () => grant.resolve(true))
    expect(commands(bridge)).toHaveLength(0)
    await click('繼續目標')
    expect(commands(bridge)).toHaveLength(1)
    expect(commands(bridge)[0]).toMatchObject({ sessionId: other, birth: latest.birth, command: { expected: latest.ref } })
    expect(commands(bridge)[0]).not.toHaveProperty('interrupted')
  })

  it('disables command buttons and /goal editing offline', async () => {
    const entryRef = { current: null }
    const bridge = bridgeFor({ 'goal-v3/read': () => viewOf({ activation: 'armed' }) })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} offline />)
    compact('進行中的目標', '暫停持續工作')
    expect(await enterGoal(entryRef, '留下草稿')).toBe(false)
    expect(entryRef.current.canCompose).toBe(false)
    expect(form()).toBeNull()
    for (const name of ['修改目標', '清除目標', '暫停持續工作']) {
      expect(button(name)?.disabled, name).toBe(true)
      await act(async () => button(name).click())
    }
    expect(commands(bridge)).toHaveLength(0)
  })

  it('refuses creation and status entry in an offline empty chat without asking for access', async () => {
    const entryRef = { current: null }
    const grant = vi.fn()
    const bridge = bridgeFor({ 'goal-v3/read': emptyView })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} offline
      choice={{ model: 'fixture' }} approval="full-access" ensureFullAccess={grant} />)
    expect(entryRef.current.canCompose).toBe(false)
    expect(await enterGoal(entryRef)).toBe(false)
    expect(await enterGoal(entryRef, '保留的目標草稿')).toBe(false)
    expect(grant).not.toHaveBeenCalled()
    expect(document.querySelector('.neo-goal-v3')).toBeNull()
    expect(commands(bridge)).toEqual([])
  })

  it('shows only a localized round-limit explanation without revealing diagnostics', async () => {
    const server = 'Goal reached its configured limit of 2 rounds; no further round will be dispatched.'
    const current = {
      ...viewOf({ goal: { status: 'blocked', blockedReason: { code: 'round-limit', message: server },
        roundsStarted: 2, roundsClosed: 2, maxGoalRounds: 2, budgetTokens: 800, usedTokens: 543 } }),
      lastVerification: { reason: 'missing-read', path: 'timeline.test.mjs' },
    }
    const bridge = bridgeFor({ 'goal-v3/read': () => current })
    const entryRef = { current: null }
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} choice={{ model: 'fixture' }} />)
    compact('受阻的目標', '恢復目標')
    expect(overview().title).toBe('已達輪數上限')
    await click('恢復目標')
    expect(strip().querySelector('[role="alert"]').textContent).toBe('已達輪數上限')
    expect(bridge.request.mock.calls.filter(([k]) => k === 'goal-v3/read')).toHaveLength(2)
    expect(commands(bridge)).toHaveLength(0)
    await enterGoal(entryRef)
    const details = readOnlyDetails()
    expect(details.textContent).toContain('已受阻')
    expect(details.textContent).toContain('已達輪數上限')
    expect(details.textContent).toContain('已啟動 2 個自動回合，上限 2 個')
    expect(document.body.innerHTML).not.toMatch(/timeline\.test\.mjs|missing-read|缺少可核對的讀取紀錄|543|800/)
    expect(document.body.innerHTML).not.toContain(server)
    expect(document.body.textContent).not.toContain('missing-read')
    expect(details.textContent).not.toContain('調高上限')
    await click('關閉')
    expect(commands(bridge)).toHaveLength(0)
  })

  it('cannot expand access or restart an exhausted Goal through its strip, details or /goal', async () => {
    const entryRef = { current: null }
    const confirm = vi.fn(async () => true)
    const current = {
      ...viewOf({ goal: { status: 'active', roundsStarted: 1, roundsClosed: 1, budgetTokens: 250, usedTokens: 275 } }),
      budget: { budgetTokens: 250, usedTokens: 275, exhausted: true, overBy: 25 },
    }
    const bridge = bridgeFor({ 'goal-v3/read': () => current })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      choice={{ model: 'fixture' }} approval="full-access" ensureFullAccess={confirm} />)
    compact('受阻的目標', '恢復目標')
    expect(overview().title).toBe('已達 Token 停止門檻')
    await click('恢復目標')
    expect(strip().querySelector('[role="alert"]').textContent).toBe('已達 Token 停止門檻')
    expect(commands(bridge)).toHaveLength(0)
    expect(confirm).not.toHaveBeenCalled()
    expect(button('調整限制')).toBeUndefined()
    expect(button('修改目標')).toBeTruthy()
    expect(button('清除目標')).toBeTruthy()
    expect(await enterGoal(entryRef, '不能變更新的上限')).toBe(false)
    const details = readOnlyDetails()
    expect(details.textContent).toContain('已受阻')
    expect(details.textContent).toContain('已達 Token 停止門檻')
    expect(details.textContent).not.toMatch(/250|275|已超出/)
    await click('關閉')
    await click('修改目標')
    expect(textOnlyForm().value).toBe(current.goal.objective)
    await click('取消')
    expect(commands(bridge)).toHaveLength(0)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('keeps Pause active during the last running round without granting full access', async () => {
    const confirm = vi.fn(async () => true)
    const current = viewOf({
      activation: 'armed', goal: { maxGoalRounds: 2, roundsStarted: 2, roundsClosed: 1, openRound: 2 },
    })
    const bridge = bridgeFor({
      'goal-v3/read': () => current,
      'goal-v3/control': () => viewOf({ goal: { ...current.goal, status: 'paused', revision: 2 } }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} choice={{ model: 'fixture' }}
      approval="full-access" ensureFullAccess={confirm} />)
    compact('進行中的目標', '暫停持續工作')
    await click('暫停持續工作')
    expect(confirm).not.toHaveBeenCalled()
    expect(commands(bridge)).toEqual([{
      birth, sessionId, command: { type: 'pause', commandId: expect.any(String), expected: ref(1) },
    }])
  })

  it('accepts a model block from the bridge while never offering human termination buttons', async () => {
    let current = viewOf({ activation: 'armed' })
    const entryRef = { current: null }
    const bridge = bridgeFor({ 'goal-v3/read': () => current })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} />)
    compact('進行中的目標', '暫停持續工作')
    current = viewOf({
      goal: { revision: 2, status: 'blocked', blockedReason: { code: 'model-reported', message: '等待核准' } },
    })
    await changed(bridge)
    compact('受阻的目標', '恢復目標')
    expect(document.body.textContent).not.toContain('等待核准')
    expect(overview().title).toBe('等待核准')
    await enterGoal(entryRef)
    expect(readOnlyDetails().textContent).toContain('已受阻')
    expect(readOnlyDetails().textContent).toContain('等待核准')
    expect(commands(bridge)).toEqual([])
  })

  it('resumes the displayed revision if a live Goal becomes blocked with its status open', async () => {
    let current = viewOf({ activation: 'armed' })
    const entryRef = { current: null }
    const bridge = bridgeFor({
      'goal-v3/read': () => current,
      'goal-v3/control': () => viewOf({ activation: 'armed', goal: { revision: 3 } }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} choice={{ model:'fixture' }} />)
    await enterGoal(entryRef)
    current = viewOf({ goal: { revision:2, status:'blocked', blockedReason:{ code:'model-reported', message:'Waiting' } } })
    await changed(bridge)
    expect(readOnlyDetails().textContent).toContain('Waiting')
    await click('恢復目標')
    expect(commands(bridge).map(p => p.command)).toEqual([
      { type:'resume', commandId:expect.any(String), expected:ref(2) },
    ])
    compact('進行中的目標', '暫停持續工作')
  })

  it.each(['original-first', 'notice-first', 'older-fails', 'permission'])(
    'honors one blocked resume while the last round closes (%s)', async order => {
      const before = viewOf({ seq: 25, goal: { revision: 2, status: 'blocked',
        roundsStarted: 3, roundsClosed: 2, blockedReason: { code: 'model-reported', message: 'Waiting' } } })
      const closed = { ...before, seq: 27, goal: { ...before.goal, roundsClosed: 3 } }
      const current = viewOf({ seq: 28, activation: 'armed', goal: { revision: 3, roundsStarted: 4, roundsClosed: 3 } })
      const first = Promise.withResolvers(), next = Promise.withResolvers()
      const snapshots = [before, first.promise, next.promise, closed]
      let reads = 0
      const bridge = bridgeFor({
        'goal-v3/read': () => snapshots[reads++],
        'goal-v3/control': () => current,
      })
      const choice = { profile: 'control', model: 'book', reasoningEffort: 'max' }
      const grant = vi.fn(async () => birth)
      const approval = order === 'permission' ? 'full-access' : 'ask-changes'
      await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} sessionBirth={birth}
        choice={choice} approval={approval} ensureFullAccess={grant} />)
      const resume = button('恢復目標')
      await act(async () => { resume.click(); resume.click() })
      await changed(bridge)
      if (order !== 'notice-first') {
        await act(async () => order === 'older-fails' ? first.reject(Error('old read')) : first.resolve(before))
        expect(commands(bridge)).toEqual([])
        expect(grant).not.toHaveBeenCalled()
      }
      if (order === 'original-first') {
        await changed(bridge)
        await act(async () => next.resolve(before))
      } else await act(async () => next.resolve(closed))
      expect(commands(bridge)).toEqual([{
        sessionId, birth, command: { type: 'resume', commandId: expect.any(String), expected: ref(2) },
        start: { mode: 'workspace', approval, selection: choice },
      }])
      expect(grant).toHaveBeenCalledTimes(approval === 'full-access' ? 1 : 0)
      if (order === 'notice-first') await act(async () => first.resolve(before))
      expect(commands(bridge)).toHaveLength(1)
      expect(reads).toBe(order === 'original-first' ? 4 : 3)
      compact('進行中的目標', '暫停持續工作')
    },
  )

  it.each(['pause', 'clear', 'complete', 'replace', 'edit', 'cap', 'rearm', 'failure', 'switch', 'permission'])(
    'does not turn an overlapping resume check into fresh authority after %s', async change => {
      const base = viewOf({ goal: { revision: 2, status: 'blocked', roundsStarted: 3, roundsClosed: 3 } })
      const check = Promise.withResolvers()
      const permission = Promise.withResolvers()
      const grant = vi.fn(() => permission.promise)
      let snapshot = base
      const bridge = bridgeFor({ 'goal-v3/read': () => snapshot })
      const dock = id => <GoalV3Dock bridge={bridge} sessionId={id} sessionBirth={birth}
        choice={{ model: 'book' }} approval="full-access" ensureFullAccess={grant} />
      await render(dock(sessionId))
      snapshot = check.promise
      await click('恢復目標')
      if (change === 'switch') {
        snapshot = { ...emptyView(), sessionId: 'other' }
        await render(dock('other'))
      } else {
        snapshot = {
          pause: viewOf({ goal: { revision: 3, status: 'paused' } }),
          clear: emptyView(),
          complete: viewOf({ goal: { revision: 3, status: 'complete' } }),
          replace: viewOf({ goal: { id: 'successor', revision: 2, status: 'blocked' } }),
          edit: viewOf({ goal: { revision: 3, status: 'blocked' } }),
          cap: { ...base, budget: { exhausted: true } },
          rearm: viewOf({ activation: 'armed', goal: { revision: 2 } }),
          failure: null,
          permission: base,
        }[change]
        await changed(bridge)
      }
      if (change === 'permission') {
        expect(grant).toHaveBeenCalledOnce()
        snapshot = viewOf({ goal: { revision: 3, status: 'paused' } })
        await changed(bridge)
      } else expect(grant).not.toHaveBeenCalled()
      await act(async () => { permission.resolve(birth); check.resolve(base) })
      expect(commands(bridge)).toEqual([])
      if (change === 'cap') expect(strip().querySelector('[role=alert]').textContent).toBe('已達 Token 停止門檻')
      if (change === 'failure') expect(button('重新讀取')).toBeTruthy()
    },
  )

  it.each(['same', 'edit', 'paused', 'clear', 'armed', 'other birth', 'other grant', 'denied', 'exhausted'])(
    'checks the same blocked goal after a notice during native confirmation (%s)', async change => {
      const old = viewOf({ seq: 27, goal: { status: 'blocked', revision: 2, roundsStarted: 3, roundsClosed: 3,
        blockedReason: { code: 'model-reported', message: 'Waiting' } } })
      const consent = Promise.withResolvers()
      const grant = vi.fn(() => consent.promise)
      const choice = { profile: 'profile', model: 'book', reasoningEffort: 'max' }
      let snapshot = old
      const bridge = bridgeFor({
        'goal-v3/read': () => snapshot,
        'goal-v3/control': () => viewOf({ activation: 'armed', goal: { revision: 3 } }),
      })
      await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} sessionBirth={birth}
        choice={choice} approval="full-access" ensureFullAccess={grant} />)
      await click('恢復目標')
      expect(grant).toHaveBeenCalledOnce()
      expect(commands(bridge)).toEqual([])
      const alternate = '7'.repeat(64)
      if (change === 'edit') snapshot = viewOf({ goal: { revision: 3, status: 'blocked' } })
      if (change === 'paused') snapshot = viewOf({ goal: { revision: 3, status: 'paused' } })
      if (change === 'armed') snapshot = viewOf({ activation: 'armed', goal: { revision: 2 } })
      if (change === 'clear') snapshot = { ...old, goal: null, ref: null, seq: 28 }
      if (change === 'other birth') snapshot = { ...old, birth: alternate }
      if (change === 'exhausted') snapshot = { ...old, budget: { exhausted: true } }
      await act(async () => {
        for (const notify of bridge.listeners)
          notify({ type: 'goal-v3/changed', event: 'goal-v3/halted', sessionId, birth })
      })
      expect(commands(bridge)).toEqual([])
      const grantResult = change === 'other grant' ? alternate : change === 'denied' ? false : birth
      await act(async () => consent.resolve(grantResult))
      expect(grant).toHaveBeenCalledOnce()
      if (change === 'same') {
        expect(commands(bridge)).toEqual([{
          sessionId, birth,
          command: { type: 'resume', expected: ref(2), commandId: expect.any(String) },
          start: { mode: 'workspace', approval: 'full-access', selection: choice },
        }])
        compact('進行中的目標', '暫停持續工作')
      } else expect(commands(bridge)).toEqual([])
    },
  )

  it.each(['current', 'edited', 'replaced', 'cleared', 'armed', 'late-threshold'])(
    'rechecks a blocked goal before resuming only its original authorization (%s)', async state => {
      const old = viewOf({ goal: { revision: 2, status: 'blocked',
        blockedReason: { code: 'model-reported', message: 'Waiting for a file' } } })
      let snapshot = old
      const bridge = bridgeFor({
        'goal-v3/read': () => snapshot,
        'goal-v3/control': () => viewOf({ activation: 'armed', goal: { revision: 3 } }),
      })
      const grant = vi.fn(async () => true)
      const choice = { profile: 'subscription', model: 'fixture', reasoningEffort: 'max' }
      await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} choice={choice}
        approval="full-access" ensureFullAccess={grant} />)
      compact('受阻的目標', '恢復目標')
      if (state === 'edited') snapshot = viewOf({ goal: { revision: 3, status: 'blocked' } })
      if (state === 'replaced') snapshot = viewOf({ goal: { id: 'goal-2', revision: 2, status: 'blocked' } })
      if (state === 'cleared') snapshot = { ...old, goal: null, ref: null, seq: 3 }
      if (state === 'armed') snapshot = viewOf({ activation: 'armed', goal: { revision: 2 } })
      if (state === 'late-threshold') snapshot = { ...old, budget: { exhausted: true } }
      await click('恢復目標')
      if (state === 'current') {
        expect(grant).toHaveBeenCalledOnce()
        expect(commands(bridge)).toEqual([{
          sessionId, birth, command: { type: 'resume', expected: ref(2), commandId: expect.any(String) },
          start: { mode: 'workspace', approval: 'full-access', selection: choice },
        }])
        compact('進行中的目標', '暫停持續工作')
      } else {
        expect(grant).not.toHaveBeenCalled()
        expect(commands(bridge)).toEqual([])
        if (state === 'late-threshold') expect(strip().querySelector('[role="alert"]').textContent).toBe('已達 Token 停止門檻')
      }
    },
  )

  it('does not authorize an empty command, and declines draft consumption until full access is granted', async () => {
    const entryRef = { current: null }
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(birth)
    const bridge = bridgeFor({ 'goal-v3/read': emptyView, 'goal-v3/control': createdView })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      choice={{ model: 'fixture' }} approval="full-access" ensureFullAccess={confirm} />)
    expect(await enterGoal(entryRef, '   ')).toBe(true)
    expect(readOnlyDetails().textContent).toContain('尚未設定目標')
    expect(commands(bridge)).toEqual([])
    expect(confirm).not.toHaveBeenCalled()
    await click('關閉')
    expect(await enterGoal(entryRef, '核對版本')).toBe(false)
    expect(commands(bridge)).toEqual([])
    expect(confirm).toHaveBeenCalledOnce()
    expect(form()).toBeNull()
    expect(await enterGoal(entryRef, '核對版本')).toBe(true)
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(commands(bridge)).toHaveLength(1)
    expectCreate(commands(bridge)[0], '核對版本')
    expect(commands(bridge)[0]).toMatchObject({ birth, expectedSeq: 0, start: { approval: 'full-access' } })
  })

  it.skipIf(!process.env.IH_AUDIT_GATEWAY)('keeps a first /goal draft after a real model-selection error and retries once with a valid route', async () => {
    const { mkdir, mkdtempDisposable } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { startLocalModels } = await import('@ih-neo/test-support')
    const { startWorkspaceWorker } = await import('./fixtures/workspace-worker.mjs')
    const temp = await mkdtempDisposable(join(tmpdir(), 'neo-draft-route-'))
    const workspace = join(temp.path, 'project')
    await mkdir(workspace)
    const received = []
    const reply = Promise.withResolvers()
    const peer = await startLocalModels({
      usage: () => ({ prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 }),
      handleTool({ body }) {
        received.push(body.model)
        return reply.promise
      },
    })
    const worker = startWorkspaceWorker(temp.path, {
      IH_NEO_BASE_URL: peer.baseUrl, IH_NEO_PROTOCOL: 'chat', IH_NEO_MODEL: 'fixture', IH_NEO_API_KEY: 'synthetic',
    })
    onTestFinished(async () => {
      if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill()
      await worker.exited
      reply.resolve({ text: 'Closed.' })
      await peer.close()
      await temp.remove()
    })
    const client = worker.client('draft')
    await client('init', { workspace })
    expect((await client('open', { sessionId })).birth).toBeUndefined()
    const initial = Promise.withResolvers()
    const refreshed = Promise.withResolvers()
    let failure
    const bridge = bridgeFor({
      'goal-v3/read': async params => {
        const state = await client('goal-v3/read', params)
        if (failure) refreshed.resolve(state)
        else initial.resolve(state)
        return state
      },
      'goal-v3/control': async params => {
        try {
          return await client('goal-v3/control', params)
        } catch (error) {
          failure = error
          throw error
        }
      },
    })
    const entryRef = { current: null }
    const show = choice => render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} choice={choice} approval="scoped" />)
    await show({ profile: 'unconfigured', model: 'missing' })
    await act(async () => { await initial.promise })
    const objective = '核對這份草稿'
    expect(await enterGoal(entryRef, objective)).toBe(false)
    expect(form()).toBeNull()
    expect(failure.code).toBe('MODEL_CHOICE_UNAVAILABLE')
    const empty = await refreshed.promise
    expect(empty).toMatchObject({ seq: 0, goal: null, ref: null })
    expect(received).toEqual([])
    expect(commands(bridge)[0]).toMatchObject({ birth: null, expectedSeq: 0 })
    console.log('Rejected first Goal', { error: failure.code, requests: received.length, materialized: !!empty.birth })
    expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    await show({ profile: null, model: 'fixture' })
    expect(commands(bridge)).toHaveLength(1)
    expect(await enterGoal(entryRef, objective)).toBe(true)
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(commands(bridge)).toHaveLength(2)
    expect(commands(bridge)[1]).toMatchObject({
      birth: empty.birth, expectedSeq: 0,
      start: { mode: 'workspace', approval: 'scoped', selection: { profile: null, model: 'fixture' } },
    })
    expectCreate(commands(bridge)[0], objective)
    expectCreate(commands(bridge)[1], objective)
    expect(commands(bridge)[1].command.commandId).not.toBe(commands(bridge)[0].command.commandId)
    // The command leaves the normal round limit unchanged. Stop the test
    // at its first actual delivery, before the model can request a continuation.
    await vi.waitFor(() => expect(received).toEqual(['fixture']), { timeout: 9000 })
    const state = await client('goal-v3/read', { sessionId })
    expect(state.goal).toMatchObject({ objective, roundsStarted: 1, openRound: 1 })
    await client('goal-v3/control', { sessionId, birth: state.birth,
      command: { type: 'pause', expected: state.ref, commandId: 'stop-fixture' } })
    reply.resolve({ text: 'Closed.' })
    expect(received).toEqual(['fixture'])
    console.log('Blank Goal route correction', { error: failure.code, requests: received.length })
  }, 30000)


  it.each(['first message', 'mode enabled while viewing empty status'])(
    'binds /goal to the new birth of the same empty chat after %s', async source => {
      const entryRef = { current: null }
      const controlRef = { current: null }
      let current = { sessionId, supported: true, preparable: true, birth: null, seq: 0,
        goal: null, ref: null, activation: 'disarmed' }
      const bridge = bridgeFor({
        'goal-v3/read': () => current,
        'goal-v3/control': createdView,
      })
      const show = sessionBirth => render(<GoalV3Dock bridge={bridge} sessionId={sessionId} sessionBirth={sessionBirth}
        entryRef={entryRef} controlRef={controlRef} choice={{ profile: null, model: 'fixture' }} approval="scoped" />)
      const draft = '同一個聊天的目標'
      await show(undefined)
      expect(controlRef.current).toBeNull()
      if (source !== 'first message') {
        expect(await enterGoal(entryRef)).toBe(true)
        expect(readOnlyDetails().textContent).toContain('尚未設定目標')
      }
      // A normal admission or mode switch materializes the text journal. No Goal event was emitted.
      current = { ...current, birth, preparable: false }
      await show(birth)
      await flush()
      expect(controlRef.current).toEqual({ sessionId, birth, ref: null, seq: 0 })
      expect(commands(bridge)).toEqual([])
      expect(document.querySelector('.neo-goal-details')).toBeNull()
      expect(await enterGoal(entryRef, draft)).toBe(true)
      expect(form()).toBeNull()
      expect(commands(bridge)).toHaveLength(1)
      expectCreate(commands(bridge)[0], draft)
      expect(commands(bridge)[0]).toMatchObject({
        sessionId, birth, expectedSeq: 0,
        start: { selection: { profile: null, model: 'fixture' }, mode: 'workspace', approval: 'scoped' },
      })
    },
  )

  it.each(['other chat', 'replacement birth', 'other goal'])(
    'rejects an old draft through its stale entry when the view changes (%s)', async change => {
      const entryRef = { current: null }
      const controlRef = { current: null }
      const otherBirth = 'b'.repeat(64)
      const target = change === 'other chat' ? 'another-chat' : sessionId
      let current = { sessionId, supported: true, birth: change === 'replacement birth' ? birth : null,
        goal: null, ref: null, seq: 0, activation: 'disarmed' }
      const bridge = bridgeFor({ 'goal-v3/read': () => current })
      const show = (id, sessionBirth) => render(<GoalV3Dock bridge={bridge} entryRef={entryRef} controlRef={controlRef}
        sessionId={id} sessionBirth={sessionBirth} choice={{ model: 'fixture' }} />)
      await show(sessionId, current.birth ?? undefined)
      expect(await enterGoal(entryRef)).toBe(true)
      const oldDetails = readOnlyDetails()
      const oldEntry = entryRef.current
      current = change === 'other goal'
        ? { ...viewOf({ goal: { id: 'replacement', objective: '另一個目標' } }), birth: otherBirth }
        : { ...current, sessionId: target, birth: otherBirth }
      await show(target, otherBirth)
      await flush()
      expect(controlRef.current).toMatchObject({ sessionId: target, birth: otherBirth })
      expect(form()).toBeNull()
      expect(oldDetails.isConnected).toBe(false)
      expect(oldEntry.canCompose).toBe(false)
      expect(await oldEntry.open('舊聊天的草稿')).toBe(false)
      expect(commands(bridge)).toHaveLength(0)
      if (change === 'other goal') {
        expect(overview().textContent).toContain('另一個目標')
        expect(await enterGoal(entryRef, '舊聊天的草稿')).toBe(false)
      }
    },
  )

  it('distinguishes completion within the initial human turn from a missing response', async () => {
    const bridge = bridgeFor({
      'goal-v3/read': async () => viewOf({ activation: 'disarmed',
        goal: { status: 'complete', roundsStarted: 0, roundsClosed: 0, maxGoalRounds: null } }),
    })
    const entryRef = { current: null }
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} />)
    await flush()
    await enterGoal(entryRef)
    expect(readOnlyDetails().textContent).toContain('未另開自動回合')
    expect(commands(bridge)).toHaveLength(0)
  })

  it('keeps an uncapped goal resumable beyond 256 rounds and never prints an artificial cap', async () => {
    const bridge = bridgeFor({
      'goal-v3/read': async () => viewOf({ activation: 'disarmed',
        goal: { status:'paused', roundsStarted: 257, roundsClosed:257, maxGoalRounds: null, budgetTokens:null } }),
    })
    const entryRef = { current:null }
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
      choice={{profile:null, model:'model-a'}} approval="ask-changes" />)
    await flush()
    expect(overview().textContent).not.toContain('已達輪數上限')
    expect(button('繼續目標').disabled).toBe(false)
    await enterGoal(entryRef)
    expect(readOnlyDetails().textContent).toContain('已啟動 257 個自動回合')
    expect(readOnlyDetails().textContent).not.toMatch(/上限|null|256/)
  })

  it('localizes the compact v3 controls in English', async () => {
    setLanguage('en')
    const bridge = bridgeFor({
      'goal-v3/read': async () => viewOf({ activation: 'disarmed', goal: { roundsStarted: 1, usedTokens: 20 } }),
    })
    const entryRef = { current: null }
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} choice={{ profile: null, model: 'model-a' }} approval="scoped" />)
    await flush()
    expect(overview().textContent).toContain('Goal on hold')
    expect(overview().tagName).toBe('DIV')
    expect(overview().hasAttribute('title')).toBe(false)
    expect(button('Clear goal')).toBeTruthy()
    expect(document.body.textContent).not.toContain('Auto-continuations charged')
    await enterGoal(entryRef)
    expect(readOnlyDetails().textContent).toContain('Waiting for you to continue')
    expect(document.body.textContent).toContain('1 of 4 automatic turns started')
    expect(document.body.textContent).not.toContain('Auto-continuations charged 20 tokens')
    expect(document.body.textContent).not.toContain('20 tokens used')
    expect(button('Continue goal')).toBeTruthy()
    expect(button('Edit goal')).toBeTruthy()
    readOnlyDetails()
  })

  it.each([
    ['en', 'No goal set', 'Type /goal followed by your objective', 'Create new goal'],
    ['zh-Hans', '尚未设置目标', '在输入框输入 /goal 和目标内容', '创建新目标'],
  ])('localizes the read-only empty goal and compose action in %s', async (language, label, hint, action) => {
    setLanguage(language)
    const entryRef = { current: null }
    const compose = vi.fn()
    const bridge = bridgeFor({ 'goal-v3/read': emptyView })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} onComposeGoal={compose} />)
    expect(await enterGoal(entryRef)).toBe(true)
    expect(readOnlyDetails().textContent).toContain(label)
    expect(readOnlyDetails().textContent).toContain(hint)
    await click(action)
    expect(compose).toHaveBeenCalledOnce()
    expect(commands(bridge)).toEqual([])
  })
})
