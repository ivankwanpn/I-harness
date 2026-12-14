import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { WorkspaceFileBrowser } from '../src/SidebarFiles.jsx'

// The project command dialog is not mounted by the file tree.
vi.mock('../build/retained.mjs', () => ({}))

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('app'))
  vi.useFakeTimers()
})

afterEach(async () => {
  try {
    await act(async () => root?.unmount())
  } finally {
    vi.useRealTimers()
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

const rows = () => Array.from(document.querySelectorAll('[role="treeitem"]'), (el) => el.textContent)
const watchIssue = () =>
  Array.from(document.querySelectorAll('[role="status"]'), (el) => el.textContent).find((s) =>
    s.includes('監看'),
  )

async function advance(ms) {
  await act(async () => {
    vi.advanceTimersByTime(ms)
  })
}

function hint({ sessionId, watchId }, revision, terminal = false) {
  return {
    type: 'workspace/file-hint',
    sessionId,
    watchId,
    revision: String(revision),
    reason: terminal ? 'watcher-error' : 'change',
    terminal,
  }
}

function browser(firstWatch = { available: true }) {
  const listeners = new Set()
  const reads = [],
    watches = [],
    closed = [],
    unwatched = [],
    unexpected = []
  const choose = vi.fn()
  const setQuery = vi.fn()
  onTestFinished(() => expect(unexpected).toEqual([]))
  const bridge = {
    onEvent: vi.fn((listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }),
    async request(method, params) {
      if (method === 'files/watch') {
        watches.push(params)
        return watches.length === 1 ? firstWatch : { available: true }
      }
      if (method === 'files/unwatch') {
        unwatched.push(params)
        return true
      }
      if (method === 'suggestFiles') {
        const { promise, resolve } = Promise.withResolvers()
        reads.push({ ...params, resolve })
        return promise
      }
      if (method === 'closeFilePicker') {
        closed.push(params)
        return true
      }
      unexpected.push(method)
      throw Error('Unexpected bridge request: ' + method)
    },
  }
  function show(sessionId, live = true) {
    return act(async () => {
      root.render(
        <WorkspaceFileBrowser
          bridge={bridge}
          sessionId={sessionId}
          workspace="/fixture"
          live={live}
          query=""
          setQuery={setQuery}
          choose={choose}
        />,
      )
    })
  }
  function emit(event) {
    return act(async () => {
      for (const listener of listeners) listener(event)
    })
  }
  return { bridge, reads, watches, closed, unwatched, listeners, show, emit, choose }
}

function finish(read, path, revision) {
  const source = revision ? 'proposal' : 'workspace'
  return act(async () => read.resolve({ source, revision, items: [{ path, kind: 'file' }] }))
}

it('keeps the pending sidebar index through 100 spaced hints and refreshes once with the latest rows', async () => {
  const { show, watches, emit, reads, closed } = browser()
  await show('one')
  expect(watches).toMatchObject([
    { sessionId: 'one', kind: 'directory', path: '.', watchId: expect.any(String) },
  ])
  const listing = {
    sessionId: 'one',
    surface: 'sidebar',
    tree: true,
    query: '',
    pickerId: expect.any(String),
  }
  expect(reads).toMatchObject([listing])

  // Flush React between hints so that separate refreshes cannot be hidden by batching.
  for (let n = 1; n <= 100; n++) {
    await emit(hint(watches[0], n))
    await advance(70)
  }
  expect({ listings: reads.length, cancellations: closed.length }).toEqual({ listings: 1, cancellations: 0 })
  expect(watches).toHaveLength(1)
  await finish(reads[0], 'before.txt')
  await advance(1000)
  expect(reads).toMatchObject([listing, listing])
  expect(reads[1].pickerId).not.toBe(reads[0].pickerId)
  await finish(reads[1], 'latest.txt')
  await advance(1000)
  expect(rows()).toEqual(['latest.txt'])
  expect(reads).toHaveLength(2)
  expect(closed).toEqual([{ sessionId: 'one', surface: 'sidebar', pickerId: reads[0].pickerId }])
})

async function listWithPendingWatch() {
  const pending = Promise.withResolvers()
  const tree = browser(pending.promise)
  await tree.show('one')
  await advance(16)
  expect(tree.watches).toMatchObject([
    { sessionId: 'one', path: '.', kind: 'directory', watchId: expect.any(String) },
  ])
  expect(tree.reads).toMatchObject([{ sessionId: 'one', surface: 'sidebar', tree: true, query: '' }])
  await finish(tree.reads[0], 'initial.txt')
  expect(rows()).toEqual(['initial.txt'])
  return { ...tree, reply: (result) => act(async () => pending.resolve(result)) }
}

async function closeRootTree({ reads, watches, closed, listeners, unwatched }) {
  expect(watches).toHaveLength(1)
  await act(async () => root.render(null))
  expect(listeners.size).toBe(0)
  expect(unwatched).toEqual([{ sessionId: 'one', watchId: watches[0].watchId }])
  expect(closed).toEqual(reads.map(({ sessionId, surface, pickerId }) => ({ sessionId, surface, pickerId })))
}

it('reconciles a snapshot taken before subscription even if the index returns after the watch', async () => {
  const pending = Promise.withResolvers()
  const tree = browser(pending.promise)
  await tree.show('one')
  await advance(16)
  expect(tree.reads).toHaveLength(1)
  await act(async () => pending.resolve({ available: true }))
  await advance(65)
  expect(tree.closed).toEqual([])
  await finish(tree.reads[0], 'prior.txt')
  await advance(70)
  expect(tree.reads).toHaveLength(2)
  await finish(tree.reads[1], 'late-addition.txt')
  await advance(500)
  expect(rows()).toEqual(['late-addition.txt'])
  expect(tree.reads).toHaveLength(2)
  await closeRootTree(tree)
})

it.each(['active', 'interrupted'])(
  'lists before the root watch replies and reconciles once after a late reply (%s)',
  async (status) => {
    const tree = await listWithPendingWatch()
    const { reads, watches, closed, listeners, emit, reply } = tree
    await advance(1000)
    expect(rows()).toEqual(['initial.txt'])
    expect(reads).toHaveLength(1)
    expect(closed).toEqual([])

    // A terminal event can arrive before the watch acknowledgement. Both share one refresh.
    if (status === 'interrupted') await emit(hint(watches[0], 1, true))
    await reply({ available: true })
    await advance(1000)
    expect(reads).toHaveLength(2)
    expect(reads[1].pickerId).not.toBe(reads[0].pickerId)
    await finish(reads[1], 'during-setup.txt')
    await advance(5000)
    expect(rows()).toEqual(['during-setup.txt'])
    expect(reads).toHaveLength(2)
    expect(closed).toEqual([{ sessionId: 'one', surface: 'sidebar', pickerId: reads[0].pickerId }])
    if (status === 'interrupted') expect(watchIssue()).toContain('重新整理')
    else {
      expect(watchIssue()).toBeUndefined()
      expect(listeners.size).toBe(1)
    }
    await closeRootTree(tree)
  },
)

it('keeps the visible tree without rebuilding when root watch setup is aborted', async () => {
  const tree = await listWithPendingWatch()
  await tree.reply({ available: false, reason: 'closed' })
  await advance(5000)
  expect(watchIssue()).toContain('重新整理')
  expect(rows()).toEqual(['initial.txt'])
  expect(tree.reads).toHaveLength(1)
  expect(tree.closed).toEqual([])
  await closeRootTree(tree)
})

it('manually refreshes immediately and releases the pending root watch on close', async () => {
  const tree = await listWithPendingWatch()
  const { reads, closed, watches, listeners, unwatched, reply } = tree
  await act(async () => document.querySelector('button[aria-label="重新整理檔案"]').click())
  expect(reads).toHaveLength(2)
  expect(reads[1].pickerId).not.toBe(reads[0].pickerId)
  expect(closed).toEqual([{ sessionId: 'one', surface: 'sidebar', pickerId: reads[0].pickerId }])
  await finish(reads[1], 'manual.txt')
  await advance(1000)
  expect(rows()).toEqual(['manual.txt'])
  expect(reads).toHaveLength(2)
  expect(listeners.size).toBe(1)

  await closeRootTree(tree)
  // Also release a subscription granted after cancellation, without reopening the picker.
  await reply({ available: true })
  await advance(5000)
  expect(unwatched.slice(1)).toEqual([{ sessionId: 'one', watchId: watches[0].watchId }])
  expect(reads).toHaveLength(2)
  expect(watches).toHaveLength(1)
  expect(listeners.size).toBe(0)
})

it.each(['unavailable', 'interrupted'])(
  'retries an %s directory watch with one manual refresh',
  async (failure) => {
    const { show, emit, watches, reads, listeners } = browser(
      failure === 'unavailable' ? { available: false, reason: 'unavailable' } : undefined,
    )
    await show('one')
    await finish(reads[0], 'before.txt')
    if (failure === 'interrupted') await emit(hint(watches[0], 1, true))
    expect(watchIssue()).toContain('重新整理')
    expect(watches).toHaveLength(1)

    await act(async () => document.querySelector('button[aria-label="重新整理檔案"]').click())
    expect(watches).toHaveLength(2)
    expect(watches[1]).toMatchObject({
      sessionId: 'one',
      kind: 'directory',
      path: '.',
      watchId: expect.any(String),
    })
    expect(watches[1].watchId).not.toBe(watches[0].watchId)
    expect(listeners.size).toBe(1)
    expect(watchIssue()).toBeUndefined()
    expect(reads).toHaveLength(2)
    expect(reads[1].pickerId).not.toBe(reads[0].pickerId)
    await finish(reads[1], 'manual.txt')
    // A delayed event from the failed watch has the same session but a retired watch ID.
    await emit(hint(watches[0], 2, true))
    await advance(1000)
    expect(watchIssue()).toBeUndefined()
    expect(rows()).toEqual(['manual.txt'])
    expect(reads).toHaveLength(2)

    await emit(hint(watches[1], 3))
    await advance(1000)
    expect(reads).toHaveLength(3)
    await finish(reads[2], 'live.txt')
    expect(rows()).toEqual(['live.txt'])
  },
)

it('releases each session on switch and close and ignores a late listing and queued hints', async () => {
  const { show, emit, watches, reads, listeners, closed, unwatched } = browser()
  await show('one')
  const [oldListener] = listeners
  await emit(hint(watches[0], 1))
  await show('two')
  expect(reads.map((r) => r.sessionId)).toEqual(['one', 'two'])
  expect(watches.map((w) => w.sessionId)).toEqual(['one', 'two'])
  const firstPicker = { sessionId: 'one', surface: 'sidebar', pickerId: reads[0].pickerId }
  const firstWatch = { sessionId: 'one', watchId: watches[0].watchId }
  expect(closed).toEqual([firstPicker])
  expect(unwatched).toEqual([firstWatch])
  expect(listeners.has(oldListener)).toBe(false)
  expect(listeners.size).toBe(1)

  await finish(reads[1], 'current.txt')
  const late = hint(watches[0], 2, true)
  await act(async () => oldListener(late))
  await emit(late)
  await finish(reads[0], 'stale.txt')
  await advance(1000)
  expect(rows()).toEqual(['current.txt'])
  expect(watchIssue()).toBeUndefined()
  expect(reads).toHaveLength(2)
  expect(closed).toEqual([firstPicker])

  await emit(hint(watches[1], 1))
  await act(async () => root.render(null))
  await advance(1000)
  expect(listeners.size).toBe(0)
  expect(closed).toEqual([firstPicker, { sessionId: 'two', surface: 'sidebar', pickerId: reads[1].pickerId }])
  expect(unwatched).toEqual([firstWatch, { sessionId: 'two', watchId: watches[1].watchId }])
  expect(reads).toHaveLength(2)
  expect(watches).toHaveLength(2)
})

it('lists a fixed Git proposal without subscribing to workspace changes', async () => {
  const { show, bridge, watches, reads, choose } = browser()
  const revision = 'a'.repeat(40)
  await show('proposal', false)
  await finish(reads[0], 'pinned.txt', revision)
  await advance(1000)
  expect(rows()).toEqual(['pinned.txt'])
  await act(async () => document.querySelector('[role="treeitem"]').click())
  expect(choose).toHaveBeenCalledWith('pinned.txt', revision, false)
  expect(watches).toEqual([])
  expect(bridge.onEvent).not.toHaveBeenCalled()
  expect(reads).toHaveLength(1)
})
