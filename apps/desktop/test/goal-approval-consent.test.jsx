import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { GoalBar, GoalProvider } from '../src/GoalDock.jsx'
import { GoalV3Dock } from '../src/GoalV3Dock.jsx'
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
  goalId: request.expected.id,
  runId: request.operationId,
  owned: true,
  phase: 'ready',
  round: 0,
  anchor: { selection: request.selection },
})
const starts = (bridge) => bridge.request.mock.calls.filter(([method]) => method === 'goal-run/start')

it('authorizes a first /goal once and binds it to the conversation materialized by consent', async () => {
  const entryRef = { current: null }
  const birth = 'f'.repeat(64)
  const grant = Promise.withResolvers()
  const ensureFullAccess = vi.fn(() => grant.promise)
  const control = vi.fn(({ command }) => ({
    sessionId, birth, supported: true, activation: 'armed', seq: 1,
    ref: { sessionId, id: command.commandId, revision: 1 },
    goal: { id: command.commandId, objective: command.objective, status: 'active' },
  }))
  const bridge = bridgeFor({
    'goal-v3/read': () => ({ sessionId, supported: true, preparable: true, birth: null, seq: 0, goal: null, ref: null }),
    'goal-v3/control': control,
  })
  await render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
    choice={choice} approval="full-access" ensureFullAccess={ensureFullAccess} />)
  let first
  await act(async () => {
    first = entryRef.current.open(goal.objective)
    expect(entryRef.current.canCompose).toBe(false)
    expect(await entryRef.current.open(goal.objective)).toBe(false)
  })
  expect(ensureFullAccess).toHaveBeenCalledOnce()
  expect(control).not.toHaveBeenCalled()
  expect(document.querySelector('textarea')).toBeNull()
  await act(async () => {
    grant.resolve(birth)
    expect(await first).toBe(true)
  })
  expect(control).toHaveBeenCalledExactlyOnceWith({
    sessionId, birth, expectedSeq: 0,
    command: { type: 'create', commandId: expect.any(String), objective: goal.objective, expected: null },
    start: { selection: choice, mode: 'workspace', approval: 'full-access' },
  })
  expect(document.querySelector('.neo-goal-strip').textContent).toContain(goal.objective)
})

it('does not reuse pending /goal consent when the same session ID points to a new conversation', async () => {
  const entryRef = { current: null }
  const firstBirth = 'f'.repeat(64)
  let birth = firstBirth
  const grant = Promise.withResolvers()
  const bridge = bridgeFor({
    'goal-v3/read': () => ({ sessionId, birth, supported: true, seq: 0, goal: null, ref: null }),
  })
  const show = () => render(<GoalV3Dock bridge={bridge} sessionId={sessionId} entryRef={entryRef}
    sessionBirth={birth} choice={choice} approval="full-access" ensureFullAccess={() => grant.promise} />)
  await show()
  let submitted
  await act(async () => { submitted = entryRef.current.open(goal.objective) })
  birth = 'e'.repeat(64)
  await show()
  await act(async () => {
    grant.resolve(firstBirth)
    expect(await submitted).toBe(false)
  })
  expect(entryRef.current.canCompose).toBe(true)
  expect(bridge.request.mock.calls.map(([method]) => method)).toEqual(['goal-v3/read', 'goal-v3/read'])
})

function Harness({
  bridge,
  approval = 'full-access',
  fullAccessActive = false,
  ensureFullAccess,
  writable = true,
  sourceRun = null,
  entryRef,
  onComposeGoal,
  onStatusOpened,
  onCreated,
  openSource,
  openJob,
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
    >
      <GoalBar bridge={bridge} sessionId={sessionId} entryRef={entryRef} onStatusOpened={onStatusOpened}
        onComposeGoal={onComposeGoal} onCreated={onCreated} openSource={openSource} openJob={openJob} />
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
  await click('繼續目標')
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

const panel = () => document.querySelector('.neo-goal-details')
const created = command => ({ ...goal, objective: command.objective, ref: { ...goal.ref, id: command.commandId } })
async function openGoal(entryRef, text) {
  let accepted
  await act(async () => { accepted = await entryRef.current.open(text) })
  return accepted
}
async function enterObjective(value) {
  const field = document.querySelector('.neo-goal-editor textarea')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field, value)
    field.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
function expectTextOnly() {
  expect(document.querySelector('.neo-goal-panel,input,select')).toBeNull()
  expect(document.body.textContent).not.toMatch(/建立並開始|僅儲存目標|手動標為完成|標記受阻|儲存並開始|帶入輸入框|調整限制/)
}

it.each(['details', 'dismissed', 'menu', 'objective'])('preserves the original delayed status intent in proposals (%s)', async kind => {
  const entryRef = { current: null }
  const statusCommand = {}
  const opened = vi.fn()
  const first = Promise.withResolvers()
  const bridge = bridgeFor({ 'goal/read': () => first.promise })
  await render(<Harness bridge={bridge} entryRef={entryRef} onStatusOpened={opened} />)
  await act(async () => {
    if (kind === 'menu') await entryRef.current.open()
    else expect(await entryRef.current.open(kind === 'objective' ? 'Verify' : '', statusCommand)).toBe(false)
  })
  expect(opened).not.toHaveBeenCalled()
  if (kind === 'dismissed') await click('關閉')
  await act(async () => first.resolve(null))
  if (kind === 'details') {
    expect(panel().textContent).toContain('尚未設定目標')
    expect(opened).toHaveBeenCalledExactlyOnceWith(statusCommand)
  } else expect(opened).not.toHaveBeenCalled()
  expect(bridge.request).toHaveBeenCalledOnce()
})

it('uses the composer for a new read-only goal, even when the initial read is delayed', async () => {
  const entryRef = { current: null }
  const onComposeGoal = vi.fn()
  const first = Promise.withResolvers()
  const bridge = bridgeFor({
    'goal/read': () => first.promise,
    'goal/edit': ({ command }) => created(command),
    'goal-run/start': ({ request }) => startedRun(request),
  })
  await render(<Harness bridge={bridge} entryRef={entryRef} onComposeGoal={onComposeGoal}
    writable={false} approval="scoped" />)
  expect(await openGoal(entryRef,'Do not send later')).toBe(false)
  expect(panel().textContent).toContain('正在讀取目標')
  await act(async () => first.resolve(null))
  expect(bridge.request).toHaveBeenCalledOnce()
  expect(panel().textContent).toContain('再送出一次')
  await act(async () => entryRef.current.onDraftChange())
  expect(panel()).toBeNull()
  expect(await openGoal(entryRef)).toBe(true)
  expect(panel().textContent).toContain('尚未設定目標')
  expect(panel().querySelector('form,textarea')).toBeNull()
  await click('建立新目標')
  expect(onComposeGoal).toHaveBeenCalledExactlyOnceWith()
  expect(bridge.request).toHaveBeenCalledOnce()
  expect(panel()).toBeNull()
  expect(await openGoal(entryRef,'Inspect this file')).toBe(true)
  expect(starts(bridge)[0][1].request).toMatchObject({ mode:'read', approval:'scoped', selection:choice })
})

it('does not replace an unfinished goal or send a composer draft over an inline edit', async () => {
  const entryRef = { current: null }
  const bridge = bridgeFor({ 'goal/read': () => goal })
  await render(<Harness bridge={bridge} entryRef={entryRef} />)
  expect(entryRef.current.canCompose).toBe(false)
  expect(await openGoal(entryRef,'Replace the original')).toBe(false)
  expect(panel().querySelector('[role=alert]').textContent).toContain('已有未完成的目標')
  expect(panel().textContent).toContain(goal.objective)
  expect(panel().querySelector('form,textarea')).toBeNull()
  await act(async () => entryRef.current.onDraftChange())
  expect(panel()).toBeNull()
  await click('修改目標')
  await enterObjective('Unsaved change')
  expect(await openGoal(entryRef,'New input')).toBe(false)
  expect(document.querySelector('textarea').value).toBe('Unsaved change')
  const publish = bridge.onEvent.mock.calls[0][0]
  await act(async () => publish({type:'goal/changed',sessionId,
    goal:{...goal,ref:{...goal.ref,id:'another'},objective:'From another window'}}))
  expect(document.querySelector('textarea')).toBeNull()
  expect(document.querySelector('.neo-goal-strip').textContent).toContain('From another window')
  expect(bridge.request).toHaveBeenCalledOnce()
})

it('uses the same three strip actions and issues one version-bound clear without a second form', async () => {
  const removal = Promise.withResolvers()
  const bridge = bridgeFor({
    'goal/read': () => goal,
    'goal/edit': () => removal.promise,
  })
  await render(<Harness bridge={bridge} sourceRun={{goalId:goal.ref.id,runId:'active',phase:'ready',owned:true}} />)
  const buttons = [...document.querySelectorAll('[data-goal-bar] button')]
  const names = ['修改目標','清除目標','暫停持續工作']
  expect(buttons.map(b => b.title)).toEqual(names)
  expect(buttons.map(b => b.getAttribute('aria-label'))).toEqual(names)
  await act(async () => {
    buttons[1].click()
    buttons[1].click()
  })
  expect(bridge.request.mock.calls.filter(([method]) => method === 'goal/edit')).toEqual([
    ['goal/edit',{sessionId,command:{type:'clear',expected:goal.ref,actor:'user',commandId:expect.any(String)}}],
  ])
  expect(buttons[1].disabled).toBe(true)
  expect(document.querySelector('form,.neo-goal-confirm')).toBeNull()
  await act(async () => removal.resolve(null))
  expect(document.querySelector('.neo-goal-dock')).toBeNull()
  expect(starts(bridge)).toEqual([])
})

it('creates over a completed goal using the current route without resuming its old run', async () => {
  const entryRef = { current: null }
  const sourceRun = {goalId:goal.ref.id,runId:'finished',version:7,phase:'complete',
    anchor:{selection:{profile:'old',model:'previous'}}}
  const bridge = bridgeFor({
    'goal/read': () => ({...goal,status:'complete'}),
    'goal/edit': ({command}) => created(command),
    'goal-run/start': ({request}) => startedRun(request),
  })
  await render(<Harness bridge={bridge} entryRef={entryRef} sourceRun={sourceRun} approval="ask-changes" />)
  expect(entryRef.current.canCompose).toBe(true)
  expect(await openGoal(entryRef,'Review a different report')).toBe(true)
  expect(bridge.request).toHaveBeenCalledWith('goal/edit',{
    sessionId, command:{type:'create',actor:'user',commandId:expect.any(String),expected:goal.ref,
      objective:'Review a different report'},
  })
  expect(starts(bridge)).toHaveLength(1)
  expect(starts(bridge)[0][1].request.selection).toEqual(choice)
  expect(starts(bridge)[0][1].request).not.toHaveProperty('resume')
})

it('retains the original edit revision and keeps a rejected draft in the shared editor', async () => {
  const changed = { ...goal, ref:{...goal.ref,revision:goal.ref.revision + 1} }
  let observed = goal
  const bridge = bridgeFor({
    'goal/read': () => observed,
    'goal-run/read': () => null,
    'goal/edit': () => { throw Error('Stale revision') },
  })
  await render(<Harness bridge={bridge} />)
  await click('修改目標')
  await enterObjective('Mine')
  observed = changed
  await act(async () => bridge.onEvent.mock.calls[0][0]({type:'goal/changed',sessionId,goal:changed}))
  await click('儲存修改')
  expect(bridge.request).toHaveBeenCalledWith('goal/edit', {
    sessionId,command:{type:'change',objective:'Mine',actor:'user',commandId:expect.any(String),expected:goal.ref},
  })
  expect(document.querySelector('textarea').value).toBe('Mine')
  expect(document.querySelector('[role=alert]').textContent).toBe('Stale revision')
  expect(starts(bridge)).toEqual([])
  await click('取消')
  expect(document.querySelector('textarea')).toBeNull()
})

it('keeps completion evidence and opens its original source and background receipt without dispatch', async () => {
  const entryRef = { current: null }
  const openSource = vi.fn(), openJob = vi.fn()
  const source = {anchor:'source1'}
  const sourceRun = {goalId:goal.ref.id,runId:'finished',round:2,phase:'complete',anchor:{selection:choice},
    completion:{facts:[
      {id:'tool:1',label:'Invoice',summary:'Original file',source,digest:'file'},
      {id:'job:verify-1',label:'Verification',summary:'Passed',digest:'job'},
    ]}}
  const bridge = bridgeFor({
    'goal/read': () => ({ ...goal, status:'complete', completion:{actor:'host',evidence:[]} }),
  })
  await render(<Harness bridge={bridge} entryRef={entryRef} sourceRun={sourceRun}
    openSource={openSource} openJob={openJob} />)
  expect(document.querySelector('.neo-goal-dock')).toBeNull()
  expect(await openGoal(entryRef)).toBe(true)
  expect(panel().querySelector('textarea,form')).toBeNull()
  expect(panel().querySelector('.neo-goal-proof').textContent).toContain(choice.model)
  await click('查看來源紀錄 · Invoice')
  await click('查看工作收據')
  expect(openSource).toHaveBeenCalledExactlyOnceWith(source)
  expect(openJob).toHaveBeenCalledExactlyOnceWith('verify-1')
  expect(bridge.request).toHaveBeenCalledOnce()
})

it('rejects a missing route and never arms a competing creation returned from storage', async () => {
  const entryRef = { current: null }
  const onCreated = vi.fn()
  const bridge = bridgeFor({
    'goal/read': () => null,
    'goal/edit': () => goal,
    'goal-run/read': () => null,
  })
  await render(<Harness bridge={bridge} entryRef={entryRef} onCreated={onCreated}
    selection={null} approval="scoped" />)
  expect(await openGoal(entryRef,goal.objective)).toBe(false)
  expect(bridge.request).toHaveBeenCalledOnce()
  expect(document.querySelector('[role=alert]').textContent).toContain('請選擇')
  await render(<Harness bridge={bridge} entryRef={entryRef} onCreated={onCreated} approval="scoped" />)
  expect(await openGoal(entryRef,goal.objective)).toBe(false)
  expect(document.querySelector('[role=alert]').textContent).toContain('目標操作失敗')
  expect(starts(bridge)).toEqual([])
  expect(onCreated).not.toHaveBeenCalled()
  expect(localStorage.getItem(intentKey)).toBeNull()
})

it('creates and starts a text-only legacy goal once on the current model, effort and approval scope', async () => {
  const selection = { profile: 'current', model: 'model-b', reasoningEffort: 'high' }
  const commands = []
  const entryRef = {current:null}
  const onCreated = vi.fn()
  const bridge = bridgeFor({
    'goal/read': () => null,
    'goal/edit': ({ command }) => { commands.push(command); return created(command) },
    'goal-run/start': ({ request }) => startedRun(request),
    'goal-run/pause': ({ runId }) => ({ goalId: commands[0].commandId, runId, phase: 'paused', owned: false }),
  })
  await render(<Harness bridge={bridge} entryRef={entryRef} onCreated={onCreated} selection={selection} approval="ask-all" />)
  expectTextOnly()
  expect(document.querySelector('.neo-goal-dock')).toBeNull()
  expect(entryRef.current).toMatchObject({sessionId,canCompose:true})
  await act(async () => {
    const first = entryRef.current.open('  ' + goal.objective + '  ')
    expect(entryRef.current.canCompose).toBe(false)
    expect(await entryRef.current.open(goal.objective)).toBe(false)
    expect(await first).toBe(true)
  })
  expect(onCreated).toHaveBeenCalledExactlyOnceWith(sessionId,goal.objective)
  expect(document.querySelector('textarea')).toBeNull()
  expect(entryRef.current.canCompose).toBe(false)
  expect(commands).toEqual([{
    type: 'create', expected: null, actor: 'user', commandId: expect.any(String), objective: goal.objective,
  }])
  expect(starts(bridge)).toHaveLength(1)
  expect(starts(bridge)[0][1].request).toMatchObject({
    expected: created(commands[0]).ref, selection, mode: 'proposal', approval: 'ask-all',
  })
  await click('暫停持續工作')
  expect(bridge.request).toHaveBeenCalledWith('goal-run/pause', {
    sessionId, runId: starts(bridge)[0][1].request.operationId,
  })
  expect(starts(bridge)).toHaveLength(1)
})

it('does not dispatch a newly created goal if native consent is declined', async () => {
  const entryRef = {current:null}
  const bridge = bridgeFor({ 'goal/read': () => null, 'goal/edit': ({command}) => created(command) })
  const ensureFullAccess = vi.fn(async () => false)
  await render(<Harness bridge={bridge} entryRef={entryRef} ensureFullAccess={ensureFullAccess} />)
  expect(await openGoal(entryRef,goal.objective)).toBe(false)
  expect(ensureFullAccess).toHaveBeenCalledOnce()
  expect(starts(bridge)).toEqual([])
  expect(localStorage.getItem(intentKey)).toBeNull()
  expect(document.querySelector('.neo-goal-strip').textContent).toContain(goal.objective)
  expect(button('繼續目標').disabled).toBe(false)
  expect(document.querySelector('textarea')).toBeNull()
})

it('keeps only status and objective in the strip and shows the blocking reason and round in details', async () => {
  const run = {
    goalId: goal.ref.id, runId: 'earlier', phase: 'blocked', round: 2,
    reason: 'Missing receipt', nextAction: 'Private suggestion', elapsedMs: 65000,
    usage: { knownTokens: 1234, complete: true }, anchor: { selection: choice },
  }
  const bridge = bridgeFor({ 'goal/read': () => goal })
  const entryRef = {current:null}
  await render(<Harness bridge={bridge} entryRef={entryRef} sourceRun={run} />)
  const strip = document.querySelector('.neo-goal-strip')
  expect(strip.querySelector('time')).toBeNull()
  expect(strip.textContent).toBe('受阻的目標' + goal.objective)
  expect(strip.querySelector('.neo-goal-overview').title).toBe(run.reason)
  expect(strip.querySelector('[aria-label="恢復目標"]')?.disabled).toBe(false)
  expect(strip.querySelector('button.neo-goal-overview')).toBeNull()
  expect(panel()).toBeNull()
  expect(await openGoal(entryRef)).toBe(true)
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
  await render(<Harness bridge={bridge} sourceRun={sourceRun} writable={false} approval="scoped" />)
  await click('修改目標')
  expectTextOnly()
  expect(document.querySelector('.neo-goal-editor textarea').value).toBe(goal.objective)
  await enterObjective('New objective')
  await click('儲存修改')
  expect(commands).toEqual([{
    type: 'change', objective: 'New objective', expected: goal.ref, commandId: expect.any(String), actor: 'user',
  }])
  expect(starts(bridge)).toEqual([])
  expect(document.querySelector('.neo-goal-strip').textContent).toContain('New objective')
  await click('繼續目標')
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
  await click('繼續目標')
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
  const entryRef = {current:null}
  await render(<Harness bridge={bridge} entryRef={entryRef} />)
  expectTextOnly()
  for (const label of ['恢復目標', '繼續目標', '暫停持續工作'])
    expect(button(label)).toBeUndefined()
  if (status === 'complete') {
    expect(document.querySelector('.neo-goal-dock')).toBeNull()
    expect(await openGoal(entryRef)).toBe(true)
    expect(panel().querySelector('.neo-goal-proof').textContent).toContain('Existing receipt')
    expect(button('建立新目標')).toBeTruthy()
  } else {
    expect(document.querySelector('.neo-goal-strip').textContent).toContain('預算已用完')
    expect(button('修改目標')).toBeTruthy()
  }
  await click('清除目標')
  expect(document.querySelector('.neo-goal-dock')).toBeNull()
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
  await click('繼續目標')
  expect(events).toEqual(['cancelled'])
  expect(ensureFullAccess).toHaveBeenCalledTimes(1)
  expect(starts(bridge)).toHaveLength(0)
  expect(localStorage.getItem(intentKey)).toBeNull()
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(button('繼續目標')).toBeTruthy()
  await click('繼續目標')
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
  await click('繼續目標')
  expect(events).toEqual(['edit:resume', 'cancelled'])
  expect(starts(bridge)).toHaveLength(0)
  expect(button('繼續目標')).toBeTruthy()
  await click('繼續目標')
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
    await click('繼續目標')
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
  const entryRef = { current: null }
  const bridge = bridgeFor({ 'goal/read': () => goal })
  await render(<Harness bridge={bridge} entryRef={entryRef} />)
  expect(await openGoal(entryRef)).toBe(true)
  expect(panel().textContent).toContain('本次範圍 · 會話 Git 提案')
  expect(panel().textContent).not.toContain('完整存取權')
  await render(<Harness bridge={bridge} entryRef={entryRef} fullAccessActive />)
  expect(panel().textContent).toContain('本次範圍 · 完整存取權')
})
