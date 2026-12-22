import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { GoalV3Dock } from '../src/GoalV3Dock.jsx'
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
const overview = () => document.querySelector('button.neo-goal-overview')
const commands = bridge => bridge.request.mock.calls.filter(([name]) => name === 'goal-v3/control').map(([, p]) => p)
function compact(label, action) {
  expect(overview()?.textContent).toContain(label)
  const buttons = [...strip().querySelectorAll('button')]
  expect(buttons[0]).toBe(overview())
  expect(buttons.slice(1).map(el => el.getAttribute('aria-label'))).toEqual(['修改目標', '清除目標', action])
  for (const el of buttons.slice(1)) {
    expect(el.querySelector('svg')).toBeTruthy()
    expect(el.textContent.trim()).toBe('')
  }
  expect(strip().textContent).not.toMatch(/tokens|輪數上限|標記完成|標記受阻/i)
}
async function toggleDetails() {
  expect(overview()).toBeTruthy()
  await act(async () => overview().click())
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

  it('keeps the default strip compact and edits the objective separately from limits and completion', async () => {
    const entryRef = { current: null }
    let current = viewOf({ goal: { usedTokens: 12, budgetTokens: 100 } })
    const bridge = bridgeFor({
      'goal-v3/read': async () => current,
      'goal-v3/control': async ({ command }) => {
        const revision = current.ref.revision + 1
        const { type, expected, commandId, ...args } = command
        const patch = {
          resume: { status: 'active', roundsStarted: 1, openRound: 1 },
          pause: { status: 'paused', roundsClosed: 1, openRound: null, usedTokens: 42 },
          edit: args,
          complete: { status: 'complete', completion: { actor: 'user', evidence: args.evidence, revision } },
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
    await toggleDetails()
    expect(document.body.textContent).toContain('等待你繼續')
    expect(document.body.textContent).toContain('自動續輪已計 12 tokens')
    expect(document.body.textContent).not.toContain('已用 12 tokens')
    expect(document.body.textContent).toContain('/ 100')
    for (const name of ['標記完成', '標記受阻', '調整限制']) expect(button(name)).toBeTruthy()
    await toggleDetails()
    await click('繼續目標')
    expect(commands(bridge).at(-1)).toMatchObject({
      sessionId, birth, command: { type: 'resume', expected: ref(1), commandId: expect.any(String) },
      start: { selection: choice, mode: 'workspace', approval: 'scoped' },
    })
    compact('進行中的目標', '暫停持續工作')
    await toggleDetails()
    expect(document.body.textContent).toContain('目標進行中')
    await toggleDetails()
    await click('暫停持續工作')
    expect(commands(bridge).at(-1).command).toMatchObject({ type: 'pause', expected: ref(2) })
    compact('已暫停的目標', '繼續目標')
    await toggleDetails()
    expect(document.body.textContent).toContain('目標已暫停')
    await toggleDetails()
    await click('修改目標')
    expect(form().querySelectorAll('textarea')).toHaveLength(1)
    expect(form().querySelectorAll('input')).toHaveLength(0)
    const field = form().querySelector('textarea')
    expect(field.value).toBe(current.goal.objective)
    setValue(field, '修改後的目標內容')
    await click('儲存修改')
    expect(commands(bridge).at(-1).command).toEqual({
      type: 'edit', commandId: expect.any(String), expected: ref(3), objective: '修改後的目標內容',
    })
    expect(overview().textContent).toContain('修改後的目標內容')
    expect(form()).toBeNull()
    await toggleDetails()
    await click('調整限制')
    const inputs = form().querySelectorAll('input')
    expect(form().textContent).toContain('輪數上限')
    expect(form().textContent).toContain('Token 停止門檻（選填）')
    expect(form().textContent).toContain('當前輪次可能超額')
    expect(form().querySelector('textarea')).toBeNull()
    expect([...inputs].map(el => el.value)).toEqual(['4', '100'])
    setValue(inputs[0], '6')
    setValue(inputs[1], '250')
    await act(async () => form().dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
    expect(commands(bridge).at(-1).command).toEqual({
      type: 'edit', commandId: expect.any(String), expected: ref(4), maxGoalRounds: 6, budgetTokens: 250,
    })
    expect(form()).toBeNull()
    if (!button('標記完成')) await toggleDetails()
    await click('標記完成')
    expect(form().textContent).toContain('完成依據（選填）')
    setValue(form().querySelector('textarea'), '已核對\n第二行')
    await act(async () => form().dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
    expect(commands(bridge).at(-1).command).toMatchObject({
      type: 'complete', expected: ref(5), evidence: ['已核對', '第二行'],
    })
    expect(new Set(commands(bridge).map(call => call.command.commandId)).size).toBe(5)
    expect(strip()).toBeNull()
    await enterGoal(entryRef)
    expect(document.body.textContent).toContain('依使用者決定結案')
    expect(button('建立新目標')).toBeTruthy()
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

  it('distinguishes delayed usage, missing totals, a selected threshold and a manual close', async () => {
    const controlRef = { current: null }
    const entryRef = { current: null }
    let current = { ...viewOf({activation:'armed', hint:'usage-pending',
      goal:{budgetTokens:100000, roundsStarted:1}}), birth:'a'.repeat(64),
      usagePending:true, usage:{goalId:'goal-1', complete:false, knownTokens:null} }
    const bridge = bridgeFor({ 'goal-v3/read': async () => current })
    const notify = () => act(async () => {
      for (const listener of bridge.listeners) listener({ sessionId, type: 'goal-v3/changed' })
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} controlRef={controlRef} entryRef={entryRef} />)
    await flush()
    expect(controlRef.current).toEqual({ sessionId, birth: current.birth, ref: current.ref, seq: current.seq })
    expect(document.body.textContent).not.toContain('用量待核對')
    await toggleDetails()
    expect(document.body.textContent).toContain('用量待核對，暫不開新輪')
    expect(document.body.textContent).not.toContain('已計 0')
    current = {...current, goal:{...current.goal, budgetTokens:null},
      usage:{...current.usage,knownTokens:75000}}
    await notify()
    expect(document.body.textContent).toContain('目標進行中')
    expect(document.body.textContent).toContain('部分用量待核對')
    current = {...current,goal:{...current.goal,status:'complete',completion:{actor:'user'},budgetTokens:100000}}
    await notify()
    expect(strip()).toBeNull()
    await enterGoal(entryRef)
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
    await toggleDetails()
    expect(document.body.textContent).toContain('等待上一輪結果')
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
    const changedField = form().querySelector('textarea')
    setValue(changedField, '只儲存文字')
    await keydown(changedField, 'Enter')
    expect(commands(bridge)).toHaveLength(1)
    expect(commands(bridge)[0].command).toEqual({
      type: 'edit', objective: '只儲存文字', expected: ref(1), commandId: expect.any(String),
    })
    expect(form()).toBeNull()
  })

  it('opens /goal in a blank chat and binds creation to the displayed sequence and active model', async () => {
    const entryRef = { current: null }
    const choice = { profile: 'native', model: 'model-a', reasoningEffort: 'max' }
    const bridge = bridgeFor({
      'goal-v3/read': () => ({
        sessionId, supported: true, preparable: true, birth: null, ref: null, goal: null, seq: 0, activation: 'disarmed',
      }),
      'goal-v3/control': ({ command }) => viewOf({ activation: 'armed', goal: { objective: command.objective } }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} choice={choice} approval="ask-changes" />)
    expect(strip()).toBeNull()
    expect(await enterGoal(entryRef, '整理發票')).toBe(true)
    expect(form().querySelector('textarea').value).toBe('整理發票')
    expect(commands(bridge)).toHaveLength(0)
    await click('建立並開始')
    expect(commands(bridge)).toHaveLength(1)
    expect(commands(bridge)[0]).toMatchObject({
      sessionId, birth: null, expectedSeq: 0, command: { type: 'create', objective: '整理發票', expected: null },
      start: { selection: choice, mode: 'workspace', approval: 'ask-changes' },
    })
    compact('進行中的目標', '暫停持續工作')
    expect(await enterGoal(entryRef, '不要覆蓋這筆草稿')).toBe(false)
    expect(button('調整限制')).toBeTruthy()
    expect(form()).toBeNull()
    expect(commands(bridge)).toHaveLength(1)
  })

  it('opens a completed Goal only on request and binds a replacement to the completed version', async () => {
    const entryRef = { current: null }
    const done = viewOf({ goal: { status: 'complete', revision: 6, completion: { actor: 'model' } } })
    const bridge = bridgeFor({
      'goal-v3/read': () => done,
      'goal-v3/control': ({ command }) => viewOf({ goal: { id: 'second', objective: command.objective } }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} />)
    expect(strip()).toBeNull()
    expect(button('建立新目標')).toBeUndefined()
    await enterGoal(entryRef)
    expect(document.body.textContent).toContain('目標已完成')
    await click('建立新目標')
    expect(form().querySelector('textarea').value).toBe('')
    await click('取消')
    expect(await enterGoal(entryRef, '追查下一筆')).toBe(true)
    expect(form().querySelector('textarea').value).toBe('追查下一筆')
    await click('僅儲存目標')
    expect(commands(bridge)).toHaveLength(1)
    expect(commands(bridge)[0].command).toMatchObject({ type: 'create', objective: '追查下一筆', expected: done.ref })
    expect(commands(bridge)[0].start).toBeUndefined()
  })

  it('clears directly once, disables pending controls and fences the next empty-state creation', async () => {
    const entryRef = { current: null }
    const controlRef = { current: null }
    const pending = Promise.withResolvers()
    const bridge = bridgeFor({
      'goal-v3/read': () => viewOf({ activation: 'armed', seq: 8 }),
      'goal-v3/control': ({ command }) => command.type === 'clear' ? pending.promise : viewOf({ goal: { id: 'next' } }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} controlRef={controlRef} />)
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
    await enterGoal(entryRef, '新的目標')
    await click('僅儲存目標')
    expect(commands(bridge)[1]).toMatchObject({
      birth, expectedSeq: 9, command: { type: 'create', expected: null, objective: '新的目標' },
    })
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

  it('disables command buttons and /goal editing offline while allowing details to be read', async () => {
    const entryRef = { current: null }
    const bridge = bridgeFor({ 'goal-v3/read': () => viewOf({ activation: 'armed' }) })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef} offline />)
    compact('進行中的目標', '暫停持續工作')
    expect(await enterGoal(entryRef, '留下草稿')).toBe(false)
    await toggleDetails()
    for (const name of ['修改目標', '清除目標', '暫停持續工作', '標記完成', '標記受阻', '調整限制']) {
      expect(button(name)?.disabled, name).toBe(true)
      await act(async () => button(name).click())
    }
    expect(commands(bridge)).toHaveLength(0)
  })

  it('shows a localized round-limit explanation and the last verified missing path only in details', async () => {
    const server = 'Goal reached its configured limit of 2 rounds; no further round will be dispatched.'
    const current = {
      ...viewOf({ goal: { status: 'blocked', blockedReason: { code: 'round-limit', message: server },
        roundsStarted: 2, roundsClosed: 2, maxGoalRounds: 2, budgetTokens: 800, usedTokens: 543 } }),
      lastVerification: { reason: 'missing-read', path: 'timeline.test.mjs' },
    }
    const bridge = bridgeFor({
      'goal-v3/read': () => current,
      'goal-v3/control': () => viewOf({ goal: { revision: 2, maxGoalRounds: 3 } }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} />)
    compact('受阻的目標', '調整限制')
    expect(document.body.textContent).not.toContain('timeline.test.mjs')
    expect(overview().getAttribute('aria-expanded')).toBe('false')
    await toggleDetails()
    expect(overview().getAttribute('aria-expanded')).toBe('true')
    const details = document.querySelector('.neo-goal-details')
    expect(details.textContent).toContain('已達輪數上限')
    expect(details.textContent).toContain('已用完 2 輪')
    expect(details.textContent).toContain('已啟動 2 輪，上限 2 輪')
    expect(details.textContent).toContain('自動續輪已計 543 tokens / 800')
    expect(details.textContent).toContain('缺少可核對的讀取紀錄')
    expect(details.textContent).toContain('timeline.test.mjs')
    expect(document.body.innerHTML).not.toContain(server)
    expect(document.body.textContent).not.toContain('missing-read')
    await click('關閉')
    await click('調整限制')
    const [cap, budget] = form().querySelectorAll('input')
    setValue(cap, '1')
    await click('儲存修改')
    expect(document.querySelector('[role="alert"]').textContent).toContain('輪數上限不能低於已開始的輪數')
    expect(commands(bridge)).toHaveLength(0)
    setValue(cap, '3')
    setValue(budget, '')
    await click('儲存修改')
    expect(commands(bridge)[0].command).toMatchObject({ type: 'edit', expected: ref(1), maxGoalRounds: 3, budgetTokens: null })
    expect(commands(bridge)[0].start).toBeUndefined()
  })

  it('keeps the reason for manual blocking in details and avoids sending a cancelled form', async () => {
    const bridge = bridgeFor({
      'goal-v3/read': () => viewOf({ activation: 'armed' }),
      'goal-v3/control': ({ command }) => viewOf({
        goal: { revision: 2, status: 'blocked', blockedReason: { code: 'user-reported', message: command.blockedReason } },
      }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} />)
    await toggleDetails()
    await click('標記受阻')
    setValue(form().querySelector('textarea'), '未提交的說明')
    await click('取消')
    expect(commands(bridge)).toHaveLength(0)
    await toggleDetails()
    await click('標記受阻')
    expect(form().querySelector('textarea').value).toBe('')
    setValue(form().querySelector('textarea'), ' 等待核准 ')
    await click('確認受阻')
    expect(commands(bridge)[0].command).toMatchObject({ type: 'blocked', blockedReason: '等待核准', expected: ref(1) })
    compact('受阻的目標', '繼續目標')
    expect(document.body.textContent).not.toContain('等待核准')
    await toggleDetails()
    expect(document.body.textContent).toContain('等待核准')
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
    const peer = await startLocalModels({
      usage: () => ({ prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 }),
      handleTool({ body }) {
        received.push(body.model)
        return { text: 'Reviewed.' }
      },
    })
    const worker = startWorkspaceWorker(temp.path, {
      IH_NEO_BASE_URL: peer.baseUrl, IH_NEO_PROTOCOL: 'chat', IH_NEO_MODEL: 'fixture', IH_NEO_API_KEY: 'synthetic',
    })
    onTestFinished(async () => {
      if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill()
      await worker.exited
      await peer.close()
      await temp.remove()
    })
    const client = worker.client('draft')
    await client('init', { workspace })
    expect((await client('open', { sessionId })).birth).toBeUndefined()
    const initial = Promise.withResolvers()
    const retried = Promise.withResolvers()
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
          const state = await client('goal-v3/control', params)
          retried.resolve(state)
          return state
        } catch (error) {
          if (failure) retried.reject(error)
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
    await enterGoal(entryRef, objective)
    await act(async () => form().querySelector('summary').click())
    const [cap, budget] = form().querySelectorAll('input')
    setValue(cap, '1')
    setValue(budget, '210')
    await act(async () => {
      button('建立並開始').click()
      await refreshed.promise
    })
    expect(failure.code).toBe('MODEL_CHOICE_UNAVAILABLE')
    const empty = await refreshed.promise
    expect(empty).toMatchObject({ seq: 0, goal: null, ref: null })
    expect(received).toEqual([])
    expect(commands(bridge)[0]).toMatchObject({ birth: null, expectedSeq: 0 })
    console.log('Rejected first Goal', { error: failure.code, requests: received.length,
      materialized: !!empty.birth, retained: form()?.querySelector('textarea')?.value === objective })
    expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    expect(form()?.querySelector('textarea')?.value).toBe(objective)
    await show({ profile: null, model: 'fixture' })
    expect(form().querySelector('textarea').value).toBe(objective)
    expect([...form().querySelectorAll('input')].map(item => item.value)).toEqual(['1', '210'])
    await act(async () => {
      button('建立並開始').click()
      await retried.promise
    })
    expect(commands(bridge)).toHaveLength(2)
    expect(commands(bridge)[1]).toMatchObject({
      birth: empty.birth, expectedSeq: 0, command: { objective, maxGoalRounds: 1, budgetTokens: 210 },
      start: { mode: 'workspace', approval: 'scoped', selection: { profile: null, model: 'fixture' } },
    })
    expect(commands(bridge)[1].command.commandId).not.toBe(commands(bridge)[0].command.commandId)
    await vi.waitFor(async () => {
      const state = await client('goal-v3/read', { sessionId })
      expect(state.goal).toMatchObject({ objective, roundsStarted: 1, roundsClosed: 1, status: 'blocked' })
    }, { timeout: 9000 })
    expect(received).toEqual(['fixture'])
    console.log('Blank Goal route correction', { error: failure.code, requests: received.length })
  }, 30000)


  it.each(['first message', 'mode enabled while editing'])(
    'binds /goal to the new birth of the same empty chat after %s', async source => {
      const entryRef = { current: null }
      const controlRef = { current: null }
      let current = { sessionId, supported: true, preparable: true, birth: null, seq: 0,
        goal: null, ref: null, activation: 'disarmed' }
      const bridge = bridgeFor({
        'goal-v3/read': () => current,
        'goal-v3/control': ({ command }) => viewOf({ activation: 'armed', goal: { objective: command.objective } }),
      })
      const show = sessionBirth => render(<GoalV3Dock bridge={bridge} sessionId={sessionId} sessionBirth={sessionBirth}
        entryRef={entryRef} controlRef={controlRef} choice={{ profile: null, model: 'fixture' }} approval="scoped" />)
      const draft = '同一個聊天的目標'
      await show(undefined)
      expect(controlRef.current).toBeNull()
      if (source !== 'first message') {
        expect(await enterGoal(entryRef, '最初內容')).toBe(true)
        setValue(form().querySelector('textarea'), draft)
        setValue(form().querySelectorAll('input')[0], '7')
        setValue(form().querySelectorAll('input')[1], '125')
      }
      // A normal admission or mode switch materializes the text journal. No Goal event was emitted.
      current = { ...current, birth, preparable: false }
      await show(birth)
      await flush()
      expect(controlRef.current).toEqual({ sessionId, birth, ref: null, seq: 0 })
      expect(commands(bridge)).toEqual([])
      if (source === 'first message') expect(await enterGoal(entryRef, draft)).toBe(true)
      expect(form()?.querySelector('textarea')?.value).toBe(draft)
      await click('建立並開始')
      expect(commands(bridge)).toHaveLength(1)
      expect(commands(bridge)[0]).toMatchObject({
        sessionId, birth, expectedSeq: 0, command: {
          type: 'create', expected: null, objective: draft,
          ...(source !== 'first message' && { maxGoalRounds: 7, budgetTokens: 125 }),
        },
        start: { selection: { profile: null, model: 'fixture' }, mode: 'workspace', approval: 'scoped' },
      })
    },
  )

  it.each(['other chat', 'replacement birth', 'other goal'])(
    'discards a stale creation draft when the view changes (%s)', async change => {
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
      expect(await enterGoal(entryRef, '舊聊天的草稿')).toBe(true)
      const oldSave = button('僅儲存目標')
      current = change === 'other goal'
        ? { ...viewOf({ goal: { id: 'replacement', objective: '另一個目標' } }), birth: otherBirth }
        : { ...current, sessionId: target, birth: otherBirth }
      await show(target, otherBirth)
      await flush()
      expect(controlRef.current).toMatchObject({ sessionId: target, birth: otherBirth })
      expect(form()).toBeNull()
      expect(oldSave.isConnected).toBe(false)
      await act(async () => oldSave.click())
      expect(commands(bridge)).toHaveLength(0)
      if (change === 'other goal') {
        expect(overview().textContent).toContain('另一個目標')
        expect(await enterGoal(entryRef, '舊聊天的草稿')).toBe(false)
      }
    },
  )

  it('localizes the compact v3 controls in English', async () => {
    setLanguage('en')
    const bridge = bridgeFor({
      'goal-v3/read': async () => viewOf({ activation: 'disarmed', goal: { roundsStarted: 1, usedTokens: 20 } }),
    })
    await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} choice={{ profile: null, model: 'model-a' }} approval="scoped" />)
    await flush()
    expect(overview().textContent).toContain('Goal on hold')
    expect(overview().getAttribute('aria-label')).toBe('Goal details')
    expect(button('Clear goal')).toBeTruthy()
    expect(document.body.textContent).not.toContain('Auto-continuations charged')
    await toggleDetails()
    expect(document.body.textContent).toContain('Waiting for you to continue')
    expect(document.body.textContent).toContain('1 of 4 rounds started')
    expect(document.body.textContent).toContain('Auto-continuations charged 20 tokens')
    expect(document.body.textContent).not.toContain('20 tokens used')
    expect(button('Continue goal')).toBeTruthy()
    expect(button('Edit goal')).toBeTruthy()
    expect(button('Mark complete')).toBeTruthy()
    expect(button('Mark blocked')).toBeTruthy()
    expect(button('Adjust limits')).toBeTruthy()
  })
})
