import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createVisitHistory, useVisitHistory } from '../src/visit-history.mjs'

const a = { folderId: 'first', sessionId: 'main', birth: 'a'.repeat(64), title: 'Alpha' }
const b = { ...a, sessionId: 'second', birth: 'b'.repeat(64), title: 'Bravo' }
const c = { ...a, sessionId: 'third', birth: 'c'.repeat(64), title: 'Charlie' }
const remote = { ...b, folderId: 'other', sessionId: 'main' }

async function fixture() {
  const dom = new JSDOM('<main></main>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main'))
  onTestFinished(async () => {
    await act(async () => root.unmount())
    dom.window.close()
    vi.unstubAllGlobals()
  })
  const history = createVisitHistory()
  const first = { id: 'first' }, other = { id: 'other' }
  const nav = {
    state: { folders: [first, other] }, tree: { visits: history },
    open: vi.fn(async () => ({ opened: true })), recordedSessions: [],
  }
  const openLocal = vi.fn()
  let api, version = 0
  function Workbench({ folderId, sessionId, embedded }) {
    api = useVisitHistory({ navigation: nav, scope: folderId, current: sessionId, embedded, openLocal })
    return null
  }
  async function render(entry, embedded = false) {
    await act(async () => root.render(<Workbench key={entry.folderId} {...entry} embedded={embedded} />))
    return api
  }
  async function confirm(entry, embedded = false) {
    await render(entry, embedded)
    await act(async () => {
      const view = { ...entry, selectionVersion: ++version, draft: 'sensitive', approval: { token: 'secret' } }
      api.onOpen(view)
      api.onOpen({ ...view, headRevision: 8 })
    })
  }
  return { history, first, other, nav, openLocal, render, confirm, get api() { return api } }
}

it('keeps traversal history separate from real recency and truncates forward only after a successful new open', async () => {
  const f = await fixture()
  for (const entry of [a, b, c]) await f.confirm(entry)
  expect(f.api.recent).toEqual([b, a])
  await act(async () => {
    expect(f.api.back()).toBe(true)
    expect(f.api.back()).toBe(false)
  })
  expect(f.api.pending).toBe(true)
  expect(f.history.snapshot().index).toBe(2)
  expect(f.openLocal).toHaveBeenCalledExactlyOnceWith(b)
  await f.confirm(b)
  expect(f.api.recent).toEqual([c, a])
  expect(f.api.canForward).toBe(true)
  await act(async () => { f.api.forward() })
  await f.confirm(c)
  expect(f.history.snapshot().entries).toEqual([a, b, c])
  await act(async () => { f.api.back() })
  await f.confirm(b)
  await act(async () => { f.api.go(a) })
  await f.confirm(a)
  expect(f.history.snapshot().entries).toEqual([a, b, a])
  expect(f.api.canForward).toBe(false)
  expect(f.api.recent).toEqual([b, c])
  expect(JSON.stringify(f.history.snapshot())).not.toMatch(/sensitive|secret|headRevision/)
  expect(f.nav.open).not.toHaveBeenCalled()
})

it('does not commit a failed or superseded open during rapid A to B to A navigation', async () => {
  const f = await fixture()
  await f.confirm(a)
  await f.confirm(b)
  await act(async () => { f.api.back() })
  const failed = await f.render(a)
  await act(async () => failed.failed(a.sessionId, Error('offline')))
  expect(f.history.snapshot().index).toBe(1)
  await f.confirm(b)
  expect(f.api.pending).toBe(false)
  await act(async () => { f.api.back() })
  const previous = await f.render(a)
  await f.confirm(b)
  await act(async () => {
    previous.onOpen({ ...a, selectionVersion: 7 })
    previous.failed(a.sessionId, { code: 'VISIT_UNAVAILABLE' })
  })
  expect(f.history.snapshot().entries).toEqual([a, b])
  expect(f.history.snapshot().index).toBe(1)
  expect(f.api.pending).toBe(false)
  expect(f.api.canBack).toBe(true)
})

it('returns across folders through the verified destination and waits for the new view to open', async () => {
  const f = await fixture()
  await f.confirm(a)
  await f.confirm(remote)
  await act(async () => { f.api.back() })
  expect(f.nav.open).toHaveBeenCalledExactlyOnceWith(f.first, { sessionId: 'main', expectedBirth: a.birth })
  expect(f.api.pending).toBe(true)
  await f.confirm(a)
  expect(f.api.canForward).toBe(true)
  expect(f.api.recent).toEqual([remote])
  expect(f.openLocal).not.toHaveBeenCalled()
  f.nav.open.mockResolvedValueOnce({ opened: false, code: 'WORKSPACE_UNAVAILABLE' })
  await act(async () => { f.api.forward() })
  expect(f.api.pending).toBe(false)
  expect(f.api.canForward).toBe(true)
  f.nav.open.mockResolvedValueOnce({ opened: false, code: 'VISIT_UNAVAILABLE' })
  await act(async () => { f.api.forward() })
  expect(f.api.canForward).toBe(false)
  expect(f.api.recent).toEqual([])
})

it('ignores a superseded workspace failure while another destination is opening', async () => {
  const f = await fixture()
  for (const entry of [remote, a]) await f.confirm(entry)
  const late = Promise.withResolvers()
  f.nav.open.mockReturnValueOnce(late.promise)
  await act(async () => { f.api.back() })
  expect(f.api.pending).toBe(true)
  // Another explicit selection won the race. A late handover result cannot
  // clear the new request or prune an otherwise valid recent destination.
  await f.confirm(b)
  await act(async () => { f.api.back() })
  await act(async () => { late.resolve({ opened: false, code: 'VISIT_UNAVAILABLE' }) })
  expect(f.api.pending).toBe(true)
  expect(f.api.recent).toEqual([a, remote])
  await f.confirm(a)
  expect(f.api.canForward).toBe(true)
  expect(f.api.canBack).toBe(true)
})

it('skips an archived destination without reordering adjacent conversations or reviving its grant', async () => {
  const f = await fixture()
  for (const entry of [a, b, c]) await f.confirm(entry)
  f.first.archived = [{ id: b.sessionId, birth: b.birth }]
  await f.render(c)
  expect(f.api.recent).toEqual([a])
  await act(async () => { f.api.back() })
  expect(f.openLocal).toHaveBeenCalledExactlyOnceWith(a)
  await f.confirm(a)
  await act(async () => { f.api.forward() })
  expect(f.openLocal).toHaveBeenLastCalledWith(c)
})

it('promotes only the confirmed draft generation, and ignores side chats and archived or changed destinations', async () => {
  const f = await fixture()
  const draft = { ...a, birth: undefined }
  await f.confirm(draft)
  await f.confirm(remote)
  await act(async () => { f.api.back() })
  expect(f.nav.open).toHaveBeenCalledExactlyOnceWith(f.first, { sessionId: 'main', draft: true, expectedBirth: null })
  await f.confirm(draft)
  await f.confirm(a)
  expect(f.api.canForward).toBe(true)
  await f.confirm(b)
  await f.confirm(c)
  await f.confirm({ ...remote, sessionId: 'side-' + c.birth + '-aceaff10-79c6-4884-943e-0f2a06b174ba' })
  await f.confirm(remote, true)
  expect(f.api.canBack).toBe(false)
  expect(f.history.snapshot().entries).toEqual([a, b, c])
  f.first.archived = [{ id: b.sessionId, birth: b.birth }]
  f.nav.recordedSessions = [{ id: a.sessionId, birth: 'e'.repeat(64) }]
  await f.render(c)
  expect(f.api.canBack).toBe(false)
  // The other folder's real visit survives truncation of the forward branch.
  expect(f.api.recent).toEqual([remote])
  expect(f.api.go({ ...a, birth: 'e'.repeat(64) })).toBe(false)
})

it('bounds navigation in memory and keeps repeated reports of the same view adjacent', () => {
  const history = createVisitHistory()
  for (let i = 0; i < 80; i++) {
    history.onOpen({ ...a, sessionId: String(i) })
    history.onOpen({ ...a, sessionId: String(i) })
  }
  expect(history.snapshot()).toMatchObject({ index: 49, pending: null })
  expect(history.snapshot().entries).toHaveLength(50)
  expect(history.snapshot().recent.map(r => r.sessionId)).toEqual(Array.from({ length: 12 }, (_, i) => String(79 - i)))
})
