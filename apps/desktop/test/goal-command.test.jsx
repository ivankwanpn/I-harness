import { JSDOM } from 'jsdom'
import React, { act, useLayoutEffect } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { goalCommand } from '../src/SlashMenu.jsx'

let root, dom, openGoal, supported, recording
vi.mock('react-dom/client', async load => {
  const { createRoot } = await load()
  return { createRoot(node) { return (root = createRoot(node)) } }
})
vi.mock('../build/retained.mjs', () => ({
  ComposerSurface: ({ onSubmit, editor, trailingActions }) => (
    <form onSubmit={e => { e.preventDefault(); void onSubmit() }}>{editor}{trailingActions}</form>
  ),
  SearchInput: () => null,
  TitleBar: () => null,
}))
vi.mock('../src/GoalV3Dock.jsx', () => ({
  GoalV3Dock({ entryRef, sessionId, controlRef }) {
    useLayoutEffect(() => {
      if (!entryRef || !supported) return
      expect(entryRef).not.toBe(controlRef)
      entryRef.current = { sessionId, open: openGoal }
      return () => { entryRef.current = null }
    }, [sessionId, entryRef, controlRef])
    return <div data-goal-entry="" />
  },
}))
vi.mock('../src/ToolSidebar.jsx', () => ({
  ToolMenu: () => null,
  ToolSidebar: ({ layout }) => <aside data-tool={layout.current} />,
}))
vi.mock('../src/RecordingFrames.jsx', () => ({
  useVideoLibrary: () => () => ({ draft: recording }),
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
const enter = () => act(async () => {
  editor().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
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

async function start({ legacy, proposal, hasModel = true, video = false, eligible = true } = {}) {
  vi.resetModules()
  supported = eligible
  openGoal = vi.fn(() => true)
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
    open: { sessionId: 'main', events: [], headRevision: 0, pending: [], sequence: 0,
      workspaceEdits: !proposal, ...(proposal && { proposal: 'refs/neo/snapshot' }) },
    models: hasModel ? { choices: [choice], preferred: choice } : { choices: [] },
  }
  const bridge = {
    deliver: vi.fn(async () => ({ ok: false })),
    onEvent: () => () => {},
    async request(kind) {
      if (Object.hasOwn(responses, kind)) return responses[kind]
      throw Error('Offline: ' + kind)
    },
  }
  window.neo = { ...bridge, media: bridge, forWorkspace: () => bridge, onWorkspace: () => () => {} }
  await act(async () => { await import('../src/renderer.jsx') })
  return bridge
}

afterEach(async () => {
  try { await act(async () => root?.unmount()) }
  finally { root = undefined; dom?.window.close(); vi.unstubAllGlobals() }
})

it('opens the dock directly above the composer from the menu before the first message or model selection', async () => {
  const bridge = await start({ hasModel: false })
  await type('/go')
  await act(async () => find('.neo-slash-menu [role=option]').click())
  expect(openGoal.mock.calls).toEqual([[]])
  expect(find('[data-goal-entry]').nextElementSibling).toBe(find('.session-composer'))
  expect(editor().value).toBe('')
  expect(find('[data-tool=goal]')).toBeNull()
  await type('/goal Fill this in')
  expect(primary().disabled).toBe(false)
  await act(async () => primary().click())
  expect(openGoal).toHaveBeenLastCalledWith('Fill this in')
  expect(bridge.deliver).not.toHaveBeenCalled()
}, 20000)

it('prefills multiline text locally and leaves a refused objective intact', async () => {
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

it('leaves the attachment and the original command together when opening a goal', async () => {
  const bridge = await start({ video: true })
  await type('/goal Check clip')
  await enter()
  expect(openGoal).toHaveBeenCalledWith('Check clip')
  expect(editor().value).toBe('/goal Check clip')
  expect(find('[data-video=kept]')).not.toBeNull()
  expect(bridge.deliver).not.toHaveBeenCalled()
}, 20000)

it.each([{ legacy: true }, { proposal: true }, { eligible: false }])('keeps the original goal panel for %j', async options => {
  const bridge = await start(options)
  await type('/goal Check the file')
  await enter()
  expect(find('[data-tool=goal]')).not.toBeNull()
  expect(editor().value).toBe('/goal Check the file')
  expect(openGoal).not.toHaveBeenCalled()
  expect(bridge.deliver).not.toHaveBeenCalled()
}, 20000)
