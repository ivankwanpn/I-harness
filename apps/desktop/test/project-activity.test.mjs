import { afterEach, it, expect, vi } from 'vitest'
import { lastActivity, recordActivity, projectChangeCounts } from '../src/project-activity.mjs'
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
  const tree = { dates: new Map(), waiting: new Map(), activity: new Map(), questions: { sync: vi.fn() } }
  const emit = (scope, notice) => recordActivity(tree, scope, { sessionId: 'main', ...notice })
  const inactive = (event, waiting) =>
    emit('B', { type: 'navigation/activity', folderId: 'A', event, waiting })
  return { tree, emit, inactive }
}

it('carries a pending question or approval over a visit without leaking the answer to a same-name chat', () => {
  const { tree, emit, inactive } = setup()
  const first = { token: 'first' }
  emit('A', { type: 'question/pending', item: first })
  emit('B', { type: 'approval/pending', item: { token: 'second' } })
  inactive('question/pending')
  inactive('turn/end')
  expect(tree.waiting.get('A').get('main')).toBe('question/pending')
  expect(tree.waiting.get('B').get('main')).toBe('approval/pending')
  expect(tree.questions.sync.mock.calls).toEqual([['A', 'main', first]])
  inactive('question/pending', false)
  expect(tree.questions.sync).toHaveBeenLastCalledWith('A', 'main', null)
  expect(tree.waiting.has('A')).toBe(false)
  expect(tree.waiting.has('B')).toBe(true)
  inactive('approval/pending', true)
  emit('B', { type: 'approval/pending', item: null })
  expect(tree.waiting.get('A').get('main')).toBe('approval/pending')
  expect(tree.waiting.has('B')).toBe(false)
  inactive('approval/pending', false)
  expect(tree.waiting.size).toBe(0)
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
