import { expect, it } from 'vitest'
import { sidebarKey, sidebarTabs } from '../src/sidebar-tabs.mjs'
import { sourceTab } from '../src/source-tab.mjs'

it('restores precise source locations and distinguishes same-line revisions and separate receipts', () => {
  const data = new Map(),
    storage = { getItem: (k) => data.get(k), setItem: (k, v) => data.set(k, v) }
  const tabs = sidebarTabs(storage, 'selected-session')
  const keys = [10, 20, 30].map((revision) => sourceTab({ anchor: revision + '.' + 'a'.repeat(64) }))
  const pin = (i, tag) => {
    tabs.show(keys[i])
    tabs.rememberSource(keys[i], {
      receipt: keys[i].slice(7),
      index: 0,
      cursor: null,
      label: 'rates.ts:12',
      shortVersion: tag,
    })
  }
  pin(0, 'bbbbbbbb')
  expect(tabs.label(keys[0])).toBe('rates.ts:12')
  pin(1, 'cccccccc')
  expect(tabs.label(keys[0])).toBe('rates.ts:12 · bbbbbbbb')
  expect(tabs.label(keys[1])).toBe('rates.ts:12 · cccccccc')
  pin(2, 'bbbbbbbb')
  expect(tabs.label(keys[0])).toBe('rates.ts:12 · #10')
  expect(tabs.label(keys[2])).toBe('rates.ts:12 · #30')
  expect(sidebarTabs(storage, 'selected-session').label(keys[1])).toBe('rates.ts:12 · cccccccc')
  expect(sidebarTabs(storage, 'another-session').label(keys[1])).toBeUndefined()
})

it('restores the selected tool in its physical workspace and conversation, closes a neighbour and never duplicates a file', () => {
  const data = new Map()
  const storage = { getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value) }
  const info = { workspace: 'work', directoryId: 'original' }
  const first = sidebarKey(info, 'one'),
    next = sidebarKey(info, 'two')
  const tabs = sidebarTabs(storage, first)
  for (const key of ['files', 'file:src/a.ts', 'context', 'file:test/a.ts', 'file:src/a.ts']) tabs.show(key)
  expect(tabs.snapshot().tabs).toEqual(['files', 'file:src/a.ts', 'context', 'file:test/a.ts'])
  tabs.hide()
  expect(sidebarTabs(storage, first).snapshot()).toMatchObject({ current: 'file:src/a.ts', visible: false })
  tabs.show('file:src/a.ts')
  tabs.close('file:src/a.ts')
  expect(tabs.snapshot().current).toBe('context')
  tabs.close('files')
  expect(tabs.snapshot().current).toBe('context')
  expect(sidebarTabs(storage, next).snapshot().tabs).toEqual([])
  expect(
    sidebarTabs(storage, sidebarKey({ ...info, directoryId: 'replaced' }, 'one')).snapshot().tabs,
  ).toEqual([])
  tabs.close('context')
  tabs.close('file:test/a.ts')
  expect(tabs.snapshot()).toEqual({ tabs: [], current: null, visible: false })
  data.set(
    first,
    JSON.stringify({ visible: true, tabs: ['file:../bad', 'jobs', 'jobs', 42], current: 'file:../bad' }),
  )
  expect(sidebarTabs(storage, first).snapshot()).toEqual({ tabs: ['jobs'], current: 'jobs', visible: true })
})

it('opens independent launcher pages, consumes the selected one and restores closed tools at their original position', () => {
  const data = new Map(),
    memory = { getItem: (k) => data.get(k), setItem: (k, v) => data.set(k, v) }
  const store = sidebarTabs(memory, 'physical-one')
  store.reveal()
  const left = store.snapshot().current,
    right = store.newTab()
  expect(left).toMatch(/^new:/)
  expect(right).not.toBe(left)
  store.launch('files', right)
  expect(store.snapshot()).toEqual({ tabs: ['files', left], current: 'files', visible: true })
  store.show(left)
  store.launch('context', left)
  store.close('files')
  expect(store.recent()).toEqual([{ key: 'files', index: 0 }])
  const another = store.newTab()
  store.reopen('files', another)
  expect(store.snapshot()).toEqual({ tabs: ['files', 'context'], current: 'files', visible: true })
  expect(store.recent()).toEqual([])
  const a = store.newTab(),
    b = store.newTab()
  store.launch('files', a)
  expect(store.snapshot()).toEqual({ tabs: ['files', 'context', b], current: b, visible: true })
  store.close(b)
  expect(store.recent()).toEqual([])
  expect(sidebarTabs(memory, 'physical-one').snapshot()).toEqual(store.snapshot())
})

it('replaces only a preview file, keeps pinned files and reorders real tabs independently of new pages', () => {
  const store = sidebarTabs({ getItem: () => null, setItem() {} }, 'one')
  const first = store.newTab(),
    next = store.newTab()
  const picker = 'picker:' + crypto.randomUUID()
  store.launch(picker, next)
  store.openFile('src/a.ts', picker)
  expect(store.snapshot().tabs).toEqual(['file:src/a.ts', first])
  store.openFile('src/b.ts', 'file:src/a.ts')
  expect(store.snapshot().tabs).toEqual(['file:src/b.ts', first])
  store.pin('file:src/b.ts')
  store.openFile('src/a.ts', 'file:src/b.ts', true)
  expect(store.preview()).toBeUndefined()
  store.move('file:src/a.ts', 'file:src/b.ts')
  expect(store.snapshot().tabs).toEqual(['file:src/a.ts', 'file:src/b.ts', first])
})
