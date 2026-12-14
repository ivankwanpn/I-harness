import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CatalogPicker } from '../src/CatalogPicker.jsx'
import { CodingPlansSettings, ConnectionsSettings } from '../src/ConnectionsSettings.jsx'

let dom, root, bridge
beforeEach(async () => {
  dom = new JSDOM('<main></main>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.fetch = vi.fn().mockRejectedValue(new Error('Network access is disabled'))
  vi.stubGlobal('fetch', window.fetch)
  bridge = {
    onEvent: () => () => {},
    request: vi.fn().mockRejectedValue(new Error('Unexpected bridge request')),
  }
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
})

afterEach(async () => {
  try {
    await act(async () => root.unmount())
    expect(window.fetch).not.toHaveBeenCalled()
  } finally {
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

const all = (selector) => Array.from(document.querySelectorAll(selector))
const button = (name) => all('button').find((el) => el.textContent.trim() === name)
const provider = (row) => all('button').find((el) => el.querySelector('strong')?.textContent === row.name)
const boxes = () => all('input[type=checkbox]')
const box = (id) => boxes().find((el) => el.getAttribute('aria-label') === id)
const visibleIds = () => boxes().map((el) => el.getAttribute('aria-label'))
const search = () => document.querySelector('input[type=search]')

async function click(target) {
  const el = typeof target === 'string' ? button(target) : target
  expect(el, 'Missing control ' + target).toBeDefined()
  expect(el.disabled).toBe(false)
  await act(async () => el.click())
}

async function fill(el, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
    el.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  expect(el.value).toBe(value)
}

const manual = { id: 'alpha-1', name: '手動別名' }
const connection = {
  id: 'lab-a',
  name: '測試連線 A',
  revision: 'rev-a',
  protocol: 'openai-responses',
  configured: true,
  credential: true,
  subscription: false,
  models: [manual],
  defaultModel: manual.id,
}
const mini = { id: 'beta-2', name: 'Orbit Mini' }
const pro = { id: 'gamma-3', name: 'Orbit Pro' }
const other = { id: 'delta-4', name: 'Comet' }
const catalog = {
  version: 'offer-a',
  models: [{ id: manual.id, name: 'Orbit Classic' }, mini, pro, other],
}
const providers = (...rows) => ({ rows: structuredClone(rows), protocols: [connection.protocol] })
const discover = ({ id, revision }) => ['settings/discover-models', { id, revision }]
const apply = ({ id, revision }, version, models) => [
  'settings/change-provider',
  { action: 'catalog', id, revision, version, models },
]

async function openConnections(...rows) {
  const snapshot = providers(...rows)
  bridge.request.mockResolvedValueOnce(snapshot)
  await act(async () => root.render(<ConnectionsSettings bridge={bridge} />))
  await click(provider(rows[0]))
  expect(bridge.request.mock.calls).toStrictEqual([['settings/providers']])
  return snapshot
}

function expectManualDefault() {
  const row = all('code').find((el) => el.textContent === manual.id).closest('li')
  expect(row.textContent).toContain(manual.name)
  expect(row.textContent).toContain('預設模型')
}

it('previews on demand, filters by ID or alias and commits only new matching IDs', async () => {
  const initial = await openConnections(connection)
  bridge.request.mockResolvedValueOnce(structuredClone(catalog))
  await click('取得模型清單')
  expect(visibleIds()).toEqual([manual.id, mini.id, pro.id, other.id])
  expect(box(manual.id).disabled).toBe(true)
  expect(box(manual.id).closest('label').textContent).toContain('已加入')
  expect(button('加入所選模型').disabled).toBe(true)
  expectManualDefault()

  await fill(search(), manual.id)
  expect(visibleIds()).toEqual([manual.id])
  expect(button('全選符合項目').disabled).toBe(true)
  await fill(search(), ' BETA-2 ')
  expect(visibleIds()).toEqual([mini.id])
  await fill(search(), 'orbit')
  expect(visibleIds()).toEqual([manual.id, mini.id, pro.id])
  await click('全選符合項目')
  expect(document.body.textContent).toContain('已選 2 項新增')
  await fill(search(), '')
  expect(box(mini.id).checked).toBe(true)
  expect(box(pro.id).checked).toBe(true)
  expect(box(other.id).checked).toBe(false)
  const reads = [['settings/providers'], discover(connection)]
  expect(bridge.request.mock.calls).toStrictEqual(reads)

  const saved = { ...connection, revision: 'rev-a2', models: [manual, mini, pro] }
  bridge.request.mockResolvedValueOnce(providers(saved))
  await click('加入所選模型')
  expect(bridge.request.mock.calls).toStrictEqual([
    ...reads,
    apply(connection, catalog.version, [mini.id, pro.id]),
  ])
  expect(initial).toStrictEqual(providers(connection))
  expect(search()).toBeNull()
  expectManualDefault()
  expect(document.body.textContent).toContain(mini.name)
  expect(document.body.textContent).toContain(pro.name)
  expect(document.body.textContent).not.toContain(other.name)
})

it('limits deselection to visible candidates and discards old picks when refreshing the picker', async () => {
  const change = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const row = structuredClone(connection)
  await act(async () => root.render(<CatalogPicker bridge={bridge} row={row} change={change} busy={false} />))
  bridge.request.mockResolvedValueOnce(structuredClone(catalog))
  await click('取得模型清單')
  await click(box(other.id))
  await fill(search(), 'Orbit')
  await click('全選符合項目')
  await click('取消全選')
  await fill(search(), 'missing')
  expect(visibleIds()).toEqual([])
  expect(document.querySelector('[role=status]').textContent).toContain('找不到符合')
  expect(button('全選符合項目').disabled).toBe(true)
  await fill(search(), '')
  expect(box(other.id).checked).toBe(true)
  expect(box(mini.id).checked).toBe(false)
  expect(box(pro.id).checked).toBe(false)
  await click('加入所選模型')
  expect(change.mock.calls).toStrictEqual([
    ['catalog', { version: catalog.version, models: [other.id] }, connection],
  ])
  expect(box(other.id).checked).toBe(true)

  bridge.request.mockResolvedValueOnce({ version: 'fresh', models: structuredClone([other, mini]) })
  await click('重新取得')
  expect(bridge.request.mock.calls).toStrictEqual([discover(connection), discover(connection)])
  expect(visibleIds()).toEqual([other.id, mini.id])
  expect(box(other.id).checked).toBe(false)
  expect(button('加入所選模型').disabled).toBe(true)
  await click(box(mini.id))
  await click('加入所選模型')
  expect(change).toHaveBeenCalledTimes(2)
  expect(change).toHaveBeenLastCalledWith('catalog', { version: 'fresh', models: [mini.id] }, connection)
  expect(bridge.request.mock.calls).toStrictEqual([discover(connection), discover(connection)])
  expect(search()).toBeNull()
})

it.each(['success', 'failure'])('ignores a late %s after switching connections', async (outcome) => {
  const second = {
    ...connection,
    id: 'lab-b',
    name: '測試連線 B',
    revision: 'rev-b',
    models: [],
    defaultModel: null,
  }
  await openConnections(connection, second)
  const first = Promise.withResolvers()
  bridge.request
    .mockResolvedValueOnce(first.promise)
    .mockResolvedValueOnce({ version: 'offer-b', models: [{ ...pro }] })
  await click('取得模型清單')
  expect(button('正在取得模型…').disabled).toBe(true)
  await click(provider(second))
  await click('取得模型清單')
  await click(box(pro.id))
  await act(async () => {
    if (outcome === 'success') first.resolve(structuredClone(catalog))
    else first.reject(new Error('第一條連線無法取得模型'))
  })
  expect(provider(second).getAttribute('aria-expanded')).toBe('true')
  expect(document.querySelector('[role=alert]')).toBeNull()
  expect(visibleIds()).toEqual([pro.id])
  expect(box(pro.id).checked).toBe(true)

  const saved = { ...second, revision: 'rev-b2', models: [pro] }
  bridge.request.mockResolvedValueOnce(providers(connection, saved))
  await click('加入所選模型')
  expect(bridge.request.mock.calls).toStrictEqual([
    ['settings/providers'],
    discover(connection),
    discover(second),
    apply(second, 'offer-b', [pro.id]),
  ])
})

it('closes an empty catalog without touching the manual draft or the default model', async () => {
  await openConnections(connection)
  await click('新增模型')
  await fill(document.querySelector('textarea'), 'local-only')
  bridge.request.mockResolvedValueOnce({ version: 'empty', models: [] })
  await click('取得模型清單')
  expect(document.querySelector('[role=status]').textContent).toContain('沒有回報可用的文字模型')
  expect(button('加入所選模型')).toBeUndefined()
  expect(boxes()).toHaveLength(0)
  await click('關閉清單')
  expect(document.querySelector('[role=status]')).toBeNull()
  expect(button('取得模型清單').disabled).toBe(false)
  expect(document.querySelector('textarea').value).toBe('local-only')
  expect(button('加入模型').disabled).toBe(false)
  expectManualDefault()
  expect(bridge.request.mock.calls).toStrictEqual([['settings/providers'], discover(connection)])
})

it('allows manual entry and a clean retry after discovery fails, without saving the preview', async () => {
  await openConnections(connection)
  const failure = new Error('測試供應商暫時無法取得模型')
  bridge.request.mockRejectedValueOnce(failure)
  await click('取得模型清單')
  expect(document.querySelector('[role=alert]').textContent).toContain(failure.message)
  expect(button('加入所選模型')).toBeUndefined()
  await click('新增模型')
  await fill(document.querySelector('textarea'), 'local-draft')
  bridge.request.mockResolvedValueOnce(structuredClone(catalog))
  await click('取得模型清單')
  expect(document.querySelector('[role=alert]')).toBeNull()
  await click(box(mini.id))
  await click('關閉清單')
  expect(search()).toBeNull()
  expect(document.querySelector('textarea').value).toBe('local-draft')
  expectManualDefault()
  expect(bridge.request.mock.calls).toStrictEqual([
    ['settings/providers'],
    discover(connection),
    discover(connection),
  ])
})

const plan = {
  provider: 'openai-codex',
  status: 'connected',
  account: 'c'.repeat(64),
  catalogVersion: '0.177.4',
  models: [mini, pro],
  windows: [],
}

it('distinguishes a connected Coding Plan from a linked catalog and shows the catalog version', async () => {
  bridge.request.mockResolvedValueOnce(structuredClone(plan))
  await act(async () => root.render(<CodingPlansSettings bridge={bridge} />))
  expect(document.body.textContent).toContain('已連接')
  expect(all('small').map((el) => el.textContent)).toContain('Codex 模型目錄版本 0.177.4')
  expect(document.body.textContent).not.toContain('已連結')
  expect(button('更新模型清單')).toBeUndefined()
  expect(bridge.request.mock.calls).toStrictEqual([['coding-plans/read']])
  bridge.request.mockResolvedValueOnce({ ...structuredClone(plan), linked: true })
  await click('把可用模型加入選單')
  expect(bridge.request.mock.calls).toStrictEqual([
    ['coding-plans/read'],
    ['coding-plans/change', { action: 'use-models', account: plan.account }],
  ])
  expect(document.body.textContent).toContain('已連結 2 個模型')
  expect(button('把可用模型加入選單')).toBeUndefined()
  expect(button('更新模型清單').disabled).toBe(false)
})

it('updates linked models for the displayed account and clears the previous catalog warning', async () => {
  const linked = { ...plan, linked: true, catalogIssue: '上次清單更新失敗' }
  bridge.request.mockResolvedValueOnce(structuredClone(linked))
  await act(async () => root.render(<CodingPlansSettings bridge={bridge} />))
  expect(document.body.textContent).toContain('已連結 2 個模型')
  expect(all('small').map((el) => el.textContent)).toContain('Codex 模型目錄版本 0.177.4')
  expect(document.querySelector('[role=alert]').textContent).toContain(linked.catalogIssue)
  const update = Promise.withResolvers()
  bridge.request.mockResolvedValueOnce(update.promise)
  await click('更新模型清單')
  expect(button('更新模型清單').disabled).toBe(true)
  await act(async () => update.resolve({ ...plan, linked: true, models: [mini, pro, other] }))
  expect(bridge.request.mock.calls).toStrictEqual([
    ['coding-plans/read'],
    ['coding-plans/change', { action: 'use-models', account: linked.account }],
  ])
  expect(document.querySelector('[role=alert]')).toBeNull()
  expect(document.body.textContent).toContain('已連結 3 個模型')
  expect(button('更新模型清單').disabled).toBe(false)
})
