import { afterEach, it, expect, vi } from 'vitest'
import { activityNavigation, lastActivity, recordActivity, projectChangeCounts, sessionActivity } from '../src/project-activity.mjs'
import { projectRows } from '../src/project-rows.mjs'

afterEach(() => vi.unstubAllGlobals())

it('counts each repository separately and opens the first actual source that changed', () => {
  const statistics = { files: 1, insertions: 5, deletions: 2, binary: 0 }
  const first = { source: 'proposal', statistics }
  expect(projectChangeCounts(first)).toEqual(first)
  const sources = [
    { id: 'a', statistics },
    { id: 'b', available: false },
    { id: 'c', statistics: { ...statistics, binary: 1 } },
  ]
  expect(projectChangeCounts({ ...first, sources })).toEqual({
    source: 'proposal',
    sourceId: '',
    statistics: { files: 3, insertions: 15, deletions: 6, binary: 1 },
  })
  expect(projectChangeCounts({ source: 'proposal', sources })).toEqual({
    source: 'proposal',
    sourceId: 'a',
    statistics: { files: 2, insertions: 10, deletions: 4, binary: 1 },
  })
})

function setup() {
  const tree = { dates: new Map(), activity: new Map(), questions: { sync: vi.fn() } }
  const emit = (scope, notice) => recordActivity(tree, scope, { sessionId: 'main', birth: 'a'.repeat(64), ...notice })
  const inactive = (event, waiting) =>
    emit('B', { type: 'navigation/activity', folderId: 'A', event, waiting })
  return { tree, emit, inactive }
}

it('carries a pending question or approval over a visit without leaking the answer to a same-name chat', () => {
  const { tree, emit, inactive } = setup()
  const waiting = scope => sessionActivity(tree, scope, 'main', 'a'.repeat(64)).waiting
  const first = { token: 'first' }
  emit('A', { type: 'question/pending', item: first })
  emit('B', { type: 'approval/pending', item: { token: 'second' } })
  inactive('question/pending')
  inactive('turn/end')
  expect(waiting('A')).toBe('question/pending')
  expect(waiting('B')).toBe('approval/pending')
  expect(tree.questions.sync.mock.calls).toEqual([['A', 'main', first]])
  inactive('question/pending', false)
  expect(tree.questions.sync).toHaveBeenLastCalledWith('A', 'main', null)
  expect(waiting('A')).toBeUndefined()
  expect(waiting('B')).toBe('approval/pending')
  inactive('approval/pending', true)
  emit('B', { type: 'approval/pending', item: null })
  expect(waiting('A')).toBe('approval/pending')
  expect(waiting('B')).toBeUndefined()
  inactive('approval/pending', false)
  expect(waiting('A')).toBeUndefined()
})

it('keeps each pending kind separate and rejects stale turn and workspace signals', () => {
  const { tree, emit } = setup()
  const birth = 'a'.repeat(64)
  const send = (event, sourceSequence, props = {}) => emit('B', {
    type: 'navigation/activity', folderId: 'A', event, sourceSequence, ...props,
  })
  const state = () => sessionActivity(tree, 'A', 'main', birth)
  send('turn/end', 4, { revision: 3 })
  send('turn/start', 6, { revision: 5 })
  send('turn/failed', 5, { revision: 4 })
  expect(state()).toMatchObject({ running: true, unread: 'turn/end', unreadRevision: 3 })
  send('computer-use/pending', 7, { waiting: true })
  send('approval/pending', 8, { waiting: true })
  send('approval/pending', 9, { waiting: false })
  send('computer-use/pending', 6, { waiting: false })
  expect(state().waiting).toBe('computer-use/pending')
  send('disconnected', 10)
  expect(state()).toMatchObject({ running: false, waiting: undefined, unread: 'turn/end' })
  send('turn/start', 1, { revision: 2, birth: 'c'.repeat(64) })
  expect(state().unread).toBeUndefined()
  expect(sessionActivity(tree, 'A', 'main', 'c'.repeat(64))).toMatchObject({ running: true })
})

it('cycles only actionable identities in project order, excluding archives, side sessions and replacements', () => {
  const { tree, emit } = setup()
  const birth = 'a'.repeat(64)
  const a = { id: 'A', path: '/alpha', archived: [{ id: 'hidden', birth }] }
  const b = { id: 'B', path: '/beta' }
  const nav = { tree, state: { projects: [], folders: [a, b] }, pickConversation: vi.fn(),
    recordedSessions: [{ id: 'main', birth }, { id: 'old', birth: 'c'.repeat(64) }] }
  for (const sessionId of ['main', 'old', 'hidden', 'side-' + birth + '-aceaff10-79c6-4884-943e-0f2a06b174ba'])
    emit('A', { type: 'approval/pending', item: {}, sessionId })
  emit('A', { type: 'navigation/activity', folderId: 'B', event: 'question/pending', waiting: true })
  const current = activityNavigation(nav, 'A', 'main')
  expect(current.pendingCount).toBe(2)
  expect(current.nextPending()).toBe(true)
  expect(nav.pickConversation).toHaveBeenCalledExactlyOnceWith(b, 'main')
  expect(current.nextUnread()).toBe(false)
  expect(activityNavigation(nav, 'B', 'main').nextPending()).toBe(true)
  expect(nav.pickConversation).toHaveBeenLastCalledWith(a, 'main')
})

it('dates can move a project up the list without a catalog write or a folder read', () => {
  const data = new Map()
  vi.stubGlobal('localStorage', { getItem: (k) => data.get(k), setItem: (k, v) => data.set(k, v) })
  const { tree } = setup()
  const state = {
    folders: [
      { id: 'A', project: 'p', path: '/lib' },
      { id: 'B', path: '/docs', updatedAt: 30 },
    ],
    projects: [{ id: 'p', name: 'lib', updatedAt: 10, folderIds: ['A'], primaryFolderId: 'A' }],
  }
  const original = structuredClone(state)
  expect(projectRows(state, tree)[0].id).toBe('single:B')
  lastActivity(tree, 'A', 40)
  lastActivity(tree, 'A', 20)
  expect(projectRows(state, tree)[0]).toMatchObject({ id: 'p', updatedAt: 40 })
  expect(lastActivity(setup().tree, 'A')).toBe(40)
  expect(state).toEqual(original)
  expect([...data.values()]).toEqual(['40'])
})
