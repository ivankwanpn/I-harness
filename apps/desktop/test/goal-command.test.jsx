import { JSDOM } from 'jsdom'
import React, { act, useLayoutEffect } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { goalCommand } from '../src/SlashMenu.jsx'

let root, dom, openGoal, supported, recording, canCompose, statusOpened, attachVideo
let realDock
vi.mock('react-dom/client', async load => {
  const { createRoot } = await load()
  return { createRoot(node) { return (root = createRoot(node)) } }
})
vi.mock('../build/retained.mjs', () => ({
  ComposerSurface: ({ onSubmit, editor, error, leadingActions, trailingActions }) => (
    <form className="composer-surface" onSubmit={e => { e.preventDefault(); void onSubmit() }}>{editor}{error}{leadingActions}{trailingActions}</form>
  ),
  SearchInput: () => null,
  TitleBar: () => null,
  Timeline: () => null,
}))
vi.mock('../src/GoalV3Dock.jsx', async load => {
  const actual = await load()
  function FakeDock({ entryRef, sessionId, controlRef, onStatusOpened }) {
    useLayoutEffect(() => { statusOpened = onStatusOpened })
    useLayoutEffect(() => {
      if (!entryRef || !supported) return
      expect(entryRef).not.toBe(controlRef)
      entryRef.current = { sessionId, open: openGoal, get canCompose() { return canCompose } }
      return () => { entryRef.current = null }
    }, [sessionId, entryRef, controlRef])
    return <div data-goal-entry="" />
  }
  return { ...actual, GoalV3Dock: props => realDock ? <actual.GoalV3Dock {...props} /> : <FakeDock {...props} /> }
})
vi.mock('../src/ToolSidebar.jsx', () => ({
  ToolMenu: () => null,
  ToolSidebar: ({ layout }) => <aside data-tool={layout.current} />,
}))
vi.mock('../src/RecordingFrames.jsx', () => ({
  useVideoLibrary: () => {
    const [draft, setDraft] = React.useState(recording)
    attachVideo = setDraft
    return () => ({ draft })
  },
  VideoAttachment: ({ item }) => item ? <span data-video={item.id} /> : null,
}))

const find = selector => document.querySelector(selector)
const editor = () => find('.session-composer textarea.composer-input')
const type = text => act(async () => {
  const target = editor()
  target.focus()
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(target, text)
  target.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const enter = (key = 'Enter', options = {}) => act(async () => {
  editor().dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }))
})
const primary = () => find('[data-action=composer-primary]')

it('recognizes only a standalone goal command or a whitespace-delimited objective', () => {
  expect(goalCommand('/goal')).toBe('')
  expect(goalCommand(' /GOAL\tCheck edits  ')).toBe('Check edits')
  expect(goalCommand('/目標\n檢查檔案')).toBe('檢查檔案')
  expect(goalCommand('/目标 检查文件')).toBe('检查文件')
  for (const plain of ['/goals', '/goal-file', '/goal/file', 'Discuss /goal', '/queue /goal X'])
    expect(goalCommand(plain)).toBeNull()
})

async function start({ legacy, proposal, hasModel = true, video = false, eligible = true, live, reads } = {}) {
  vi.resetModules()
  realDock = Boolean(reads)
  supported = eligible
  canCompose = true
  openGoal = vi.fn(async () => true)
  recording = video ? { id: 'kept', media: {} } : null
  dom = new JSDOM('<div id="root"></div>', { url: 'https://desktop.invalid/', pretendToBeVisual: true })
  vi.stubGlobal('window', dom.window)
  for (const key of ['document', 'localStorage', 'self', 'Event', 'innerWidth', 'innerHeight',
    'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver']) vi.stubGlobal(key, window[key])
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.HTMLElement.prototype.scrollIntoView = () => {}
  window.HTMLCanvasElement.prototype.getContext = () => null
  const folder = { id: 'test', path: '/fixture/demo' }
  const choice = { profile: 'local', model: 'fixture' }
  const responses = {
    'window/location': {
      visit: 'active',
      config: { sessionScope: folder.id, workspace: folder.path, initialSession: 'main' },
      history: { sessions: [] },
    },
    'navigation/list': { revision: 1, folders: [folder], projects: [] },
    'navigation/sessions': { sessions: [] },
    'computer-use/pending': { items: [] },
    'approval/sessions': [],
    'window/language': null,
    'projects/discard': null,
    'goal/read': legacy ? { ref: { sessionId: 'main', id: 'old' }, status: 'active', objective: 'Earlier' } : null,
    ...reads,
    open: { sessionId: 'main', events: [], headRevision: 0, pending: [], sequence: 0, live,
      workspaceEdits: !proposal, ...(proposal && { proposal: 'refs/neo/snapshot', writable: true }) },
    models: hasModel ? { choices: [choice], preferred: choice } : { choices: [] },
  }
  const bridge = {
    deliver: vi.fn(async () => ({ ok: false })),
    onEvent: () => () => {},
    request: vi.fn(async (kind, params) => {
      if (kind === 'goal/edit') return {
        ref: { sessionId: 'main', id: params.command.commandId, revision: 1 },
        status: 'active', objective: params.command.objective,
      }
      if (kind === 'goal-run/start') return {
        goalId: params.request.expected.id, owned: true, phase: 'ready', runId: 'first',
      }
      if (Object.hasOwn(responses, kind)) return responses[kind]
      throw Error('Offline: ' + kind)
    }),
  }
  window.neo = { ...bridge, media: bridge, forWorkspace: () => bridge, onWorkspace: () => () => {} }
  await act(async () => { await import('../src/renderer.jsx') })
  return bridge
}

afterEach(async () => {
  try { await act(async () => root?.unmount()) }
  finally { root = undefined; dom?.window.close(); vi.unstubAllGlobals() }
})

it('completes the slash suggestion in the original composer before model selection and submits once', async () => {
  const bridge = await start({ hasModel: false })
  await type('/go')
  await act(async () => find('.neo-slash-menu [role=option]').click())
  expect(openGoal).not.toHaveBeenCalled()
  expect(find('[data-goal-entry]').nextElementSibling).toBe(find('.session-composer'))
  expect(editor().value).toBe('/goal ')
  expect(document.activeElement).toBe(editor())
  expect(find('.neo-goal-hint').textContent).toContain('輸入目標')
  expect(find('[data-tool=goal]')).toBeNull()
  await type('/goal Fill this in')
  expect(find('.neo-goal-hint')).toBeNull()
  expect(primary().disabled).toBe(false)
  await act(async () => primary().click())
  expect(openGoal).toHaveBeenLastCalledWith('Fill this in')
  expect(openGoal).toHaveBeenCalledTimes(1)
  expect(editor().value).toBe('')
  expect(bridge.deliver).not.toHaveBeenCalled()
}, 20000)

it('submits multiline text once and leaves a refused objective intact', async () => {
  const bridge = await start()
  const draft = '/goal Verify both\n  and report 🧪'
  openGoal.mockReturnValueOnce(false)
  await type(draft)
  await enter()
  expect(openGoal).toHaveBeenCalledWith('Verify both\n  and report 🧪')
  expect(editor().value).toBe(draft)
  await enter()
  expect(editor().value).toBe('')
  expect(bridge.deliver).not.toHaveBeenCalled()
}, 20000)

it('keeps normal message delivery for text mentioning the goal command', async () => {
  const bridge = await start()
  await type('Discuss /goal here')
  await enter()
  expect(openGoal).not.toHaveBeenCalled()
  expect(bridge.deliver).toHaveBeenCalledWith('submit', expect.objectContaining({ text: 'Discuss /goal here' }))
}, 20000)

it('keeps attachments together with their command and never starts a text-only goal', async () => {
  const bridge = await start({ video: true })
  await type('/goal Check clip')
  await enter()
  expect(openGoal).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('目標只支援文字')
  expect(editor().value).toBe('/goal Check clip')
  expect(find('[data-video=kept]')).not.toBeNull()
  expect(bridge.deliver).not.toHaveBeenCalled()
}, 20000)

it('uses Tab to complete, keeps IME input and only looks up status on bare Enter', async () => {
  const bridge = await start()
  await type('/go')
  await enter('Tab')
  expect(editor().value).toBe('/goal ')
  await enter('Enter', { isComposing: true })
  expect(openGoal).not.toHaveBeenCalled()
  await enter()
  expect(editor().value).toBe('')
  await type('/goal')
  await enter()
  expect(editor().value).toBe('')
  expect(openGoal.mock.calls.map(([text]) => text)).toEqual(['', ''])
  expect(bridge.deliver).not.toHaveBeenCalled()
}, 20000)

it('clears a delayed status command only if it is still the very same submission', async () => {
  const bridge = await start()
  openGoal.mockResolvedValue(false)
  await type(' /目標 ')
  await enter()
  const first = openGoal.mock.calls[0][1]
  expect(editor().value).toBe(' /目標 ')
  await type('接著處理其他檔案')
  await act(async () => statusOpened(first))
  expect(editor().value).toBe('接著處理其他檔案')
  await type(' /目標 ')
  await act(async () => statusOpened(first))
  expect(editor().value).toBe(' /目標 ')
  await enter()
  await act(async () => statusOpened(openGoal.mock.calls[1][1]))
  expect(editor().value).toBe('')
  expect(bridge.deliver).not.toHaveBeenCalled()
}, 20000)

it('preserves media attached before or during a delayed status lookup', async () => {
  const bridge = await start()
  openGoal.mockResolvedValue(false)
  await type('/goal')
  await enter()
  const first = openGoal.mock.calls[0][1]
  await act(async () => attachVideo({ id: 'added-later', media: {} }))
  expect(find('[data-video=added-later]')).toBeTruthy()
  await act(async () => statusOpened(first))
  expect(editor().value).toBe('/goal')
  await enter()
  expect(openGoal.mock.calls[1]).toEqual([])
  expect(editor().value).toBe('/goal')
  expect(bridge.deliver).not.toHaveBeenCalled()
}, 20000)

it.each(['v3 first', 'legacy first', 'edit', 'dismiss', 'objective', 'new goal engine'])(
  'keeps a status lookup with its original draft when the workspace Goal controls resolve (%s)', async kind => {
    const old = Promise.withResolvers(), modern = Promise.withResolvers()
    const bridge = await start({ reads: { 'goal/read': old.promise, 'goal-v3/read': modern.promise } })
    const text = kind === 'objective' ? '/goal Inspect' : '/goal'
    const v3 = { sessionId: 'main', supported: true, preparable: true, birth: null, seq: 0, goal: null }
    if (kind !== 'legacy first') await act(async () => modern.resolve(v3))
    await type(text)
    await act(async () => {
      primary().focus()
      primary().click()
    })
    expect(find('.neo-goal-details [role=status]')?.textContent).toContain('正在讀取目標')
    expect(editor().value).toBe(text)
    if (kind === 'edit') await type('Keep this draft')
    if (kind === 'dismiss') await act(async () => find('.neo-goal-details button').click())
    await act(async () => old.resolve(kind === 'new goal engine' ? null
      : { ref: { sessionId: 'main', id: 'prior', revision: 3 }, status: 'paused', objective: 'Earlier' }))
    if (kind === 'legacy first') await act(async () => modern.resolve(v3))
    const details = find('.neo-goal-details')
    if (['edit', 'dismiss', 'objective'].includes(kind)) {
      expect(details).toBeNull()
      expect(editor().value).toBe(kind === 'edit' ? 'Keep this draft' : text)
    } else {
      expect(details?.textContent).toContain(kind === 'new goal engine' ? '尚未設定目標' : 'Earlier')
      expect(editor().value).toBe('')
      expect(document.activeElement).toBe(details.querySelector('button'))
      await act(async () => document.activeElement.dispatchEvent(new window.KeyboardEvent(
        'keydown', { key: 'Escape', bubbles: true, cancelable: true })))
      expect(find('.neo-goal-details')).toBeNull()
      expect(document.activeElement).toBe(editor())
    }
    expect(bridge.deliver).not.toHaveBeenCalled()
    expect(bridge.request.mock.calls.filter(([kind]) => /^(?:goal|goal-run|goal-v3)\/(?:control|start|edit)$/.test(kind))).toEqual([])
  }, 20000)

it('does not turn an explicitly queued message into a goal', async () => {
  const bridge = await start({ live: { start: 2, step: 2, inputId: 'active', phase: 'requesting' } })
  await type('/que')
  await enter('Tab')
  expect(find('.neo-delivery-hint').textContent).toContain('排入下一回合')
  await type('/goal Just text')
  await enter()
  expect(openGoal).not.toHaveBeenCalled()
  expect(bridge.deliver).toHaveBeenCalledWith('submit', expect.objectContaining({ text: '/goal Just text' }))
}, 20000)

it('does not clear a second draft written while creation is pending', async () => {
  await start()
  let respond
  openGoal.mockImplementationOnce(() => new Promise(resolve => { respond = resolve }))
  await type('/goal Verify files')
  await enter()
  await type('Keep this next message')
  await act(async () => respond(true))
  expect(editor().value).toBe('Keep this next message')
}, 20000)

it('uses the plus menu to insert only in an empty composer and otherwise preserves the draft', async () => {
  const bridge = await start()
  const selectGoal = async () => {
    await act(async () => find('.composer-add').click())
    const goal = [...document.querySelectorAll('.neo-composer-add-menu button')].find(button =>
      button.querySelector('span')?.textContent === '目標')
    await act(async () => goal.click())
  }
  await selectGoal()
  expect(editor().value).toBe('/goal ')
  expect(document.activeElement).toBe(editor())
  expect(openGoal).not.toHaveBeenCalled()
  await type('A separate draft')
  await selectGoal()
  expect(editor().value).toBe('A separate draft')
  expect(openGoal.mock.calls).toEqual([[]])
  await type('')
  canCompose = false
  await selectGoal()
  expect(openGoal.mock.calls).toEqual([[], []])
  expect(editor().value).toBe('')
  expect(bridge.deliver).not.toHaveBeenCalled()
}, 20000)

it.each([{ legacy: true }, { eligible: false }])('keeps the draft without reviving the sidebar form for %j', async options => {
  const bridge = await start(options)
  await type('/goal Check the file')
  await enter()
  expect(find('[data-tool=goal]')).toBeNull()
  expect(find('.neo-goal-panel')).toBeNull()
  expect(editor().value).toBe('/goal Check the file')
  expect(openGoal).not.toHaveBeenCalled()
  expect(bridge.deliver).not.toHaveBeenCalled()
}, 20000)

it('uses the main composer in a Git proposal while preserving its file target and requiring one submit', async () => {
  const bridge = await start({ proposal: true })
  await type('/go')
  await enter('Tab')
  expect(editor().value).toBe('/goal ')
  const requests = name => bridge.request.mock.calls.filter(([kind]) => kind === name)
  expect(requests('goal/edit')).toHaveLength(0)
  await type('/goal Check the file')
  await enter()
  expect(requests('goal/edit')).toHaveLength(1)
  expect(requests('goal/edit')[0][1].command).toMatchObject({ type: 'create', objective: 'Check the file' })
  expect(requests('goal-run/start')).toHaveLength(1)
  expect(requests('goal-run/start')[0][1].request).toMatchObject({ mode: 'proposal', selection: { model: 'fixture' } })
  expect(editor().value).toBe('')
  expect(find('.neo-goal-strip').textContent).toContain('Check the file')
  expect(find('[data-tool=goal]')).toBeNull()
  expect(find('.neo-goal-panel')).toBeNull()
  expect(bridge.deliver).not.toHaveBeenCalled()
  expect(openGoal).not.toHaveBeenCalled()
}, 20000)
