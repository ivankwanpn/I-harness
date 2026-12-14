import { mkdir, mkdtempDisposable, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openLocalSettings, withResource } from '@ih-neo/local-session'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ConnectionsSettings } from '../src/ConnectionsSettings.jsx'
import { createDesktopHost } from '../src/host.mjs'

const small = { id: 'plain' }
const large = {
  id: 'lab/vision:1',
  name: '圖文版',
  contextWindow: 32768,
  maxTokens: 1024,
  inputTokenLimit: 28000,
  outputTokenLimit: 4096,
  protocol: 'anthropic-messages',
  inputModalities: ['text', 'image'],
}
const summary = ({ id, name }) => ({ id, name: name ?? id })
const connection = {
  id: 'studio',
  name: '模型實驗室',
  revision: 'studio-1',
  configured: true,
  renameWritable: true,
  credentialWritable: false,
  subscription: false,
  protocol: 'openai-completions',
  url: 'https://studio.invalid/v1',
  models: [summary(small), summary(large)],
  defaultModel: large.id,
}
const providers = (...rows) => ({
  rows: structuredClone(rows),
  protocols: ['openai-completions', 'openai-responses', 'anthropic-messages'],
})
const target = ({ id, revision }, model) => ({ id, revision, model })
const read = (row, model) => ['settings/model', target(row, model)]
const write = (row, model, fields) => [
  'settings/change-provider',
  { action: 'edit-model', ...target(row, model), fields },
]

let dom, root, request
beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'https://desktop.invalid/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.fetch = vi.fn().mockRejectedValue(Error('Model editing must stay offline'))
  vi.stubGlobal('fetch', window.fetch)
  request = vi.fn().mockRejectedValue(Error('Unexpected bridge request'))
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

const button = (label, scope = document) =>
  [...scope.querySelectorAll('button')].find((el) => (el.ariaLabel ?? el.textContent.trim()) === label)
const provider = (name) =>
  [...document.querySelectorAll('button')].find((el) => el.querySelector('strong')?.textContent === name)
const edit = (id) => button('編輯模型 ' + id)
const editor = () => document.querySelector('form[aria-label^="編輯模型 "]')
const field = (key) => editor().elements.namedItem(key)
const save = () => button('儲存模型', editor())
const alert = () => document.querySelector('[role=alert]')

async function click(el) {
  expect(el).toBeTruthy()
  expect(el.disabled).not.toBe(true)
  await act(async () => el.click())
}

async function typeValue(el, value) {
  expect(el.disabled).toBe(false)
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
    el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}

async function fill(key, value) {
  await typeValue(field(key), value)
  expect(field(key).value).toBe(value)
}

async function choose(key, label) {
  const option = [...field(key).options].find((item) => item.textContent === label)
  expect(option, label).toBeDefined()
  await fill(key, option.value)
}

async function openConnections(...rows) {
  request.mockResolvedValueOnce(providers(...rows))
  const navigate = vi.fn()
  const bridge = { request, onEvent: () => () => {} }
  await act(async () => root.render(<ConnectionsSettings bridge={bridge} navigate={navigate} />))
  await click(provider(rows[0].name))
  expect(request.mock.calls).toStrictEqual([['settings/providers']])
  request.mockClear()
  return navigate
}

async function openEditor(fields = large, row = connection) {
  request.mockResolvedValueOnce({ ...summary(fields), fields: structuredClone(fields) })
  await click(edit(fields.id))
  expect(request.mock.calls).toStrictEqual([read(row, fields.id)])
  request.mockClear()
  expect(editor().closest('li')).toBe(edit(fields.id).closest('li'))
  expect(save().disabled).toBe(true)
  await click(editor().querySelector('summary'))
  expect(editor().querySelector('details').open).toBe(true)
}

it('reads each row on demand and sends only the remaining change to the selected connection', async () => {
  const peer = { ...connection, id: 'peer', name: '另一條連線', revision: 'peer-3' }
  await openConnections(connection, peer)
  await openEditor(small)
  expect(field('id').value).toBe(small.id)
  for (const key of ['name', 'contextWindow', 'maxTokens', 'inputTokenLimit', 'outputTokenLimit'])
    expect(field(key).value, key).toBe('')
  for (const key of ['protocol', 'inputModalities'])
    expect(field(key).selectedOptions[0].textContent).toBe('跟隨連線')
  await fill('name', '未儲存')
  expect(edit(large.id).disabled).toBe(true)
  await click(button('取消', editor()))
  await openEditor(large)
  expect(field('id').value).toBe(large.id)
  expect(field('name').value).toBe(large.name)
  expect(field('contextWindow').value).toBe('32768')
  expect(field('maxTokens').value).toBe('1024')
  expect(field('inputTokenLimit').value).toBe('28000')
  expect(field('outputTokenLimit').value).toBe('4096')
  expect(field('protocol').selectedOptions[0].textContent).toBe('Anthropic Messages')
  expect(field('inputModalities').selectedOptions[0].textContent).toBe('文字與圖片')
  await click(provider(peer.name))
  expect(editor()).toBeNull()
  await openEditor(large, peer)
  await fill('maxTokens', '512')
  await fill('maxTokens', '1024')
  expect(save().disabled).toBe(true)
  await act(async () => editor().requestSubmit())
  expect(request).not.toHaveBeenCalled()
  await fill('name', '  工作模型  ')
  const pending = Promise.withResolvers()
  request.mockReturnValueOnce(pending.promise)
  await click(save())
  expect(save().disabled).toBe(true)
  expect(field('name').disabled).toBe(true)
  expect(edit(small.id).disabled).toBe(true)
  const saved = { ...peer, revision: 'peer-4', models: [summary(small), { id: large.id, name: '工作模型' }] }
  await act(async () => pending.resolve(providers(connection, saved)))
  expect(request.mock.calls).toStrictEqual([write(peer, large.id, { name: '工作模型' })])
  expect(editor()).toBeNull()
  expect(edit(large.id).closest('li').textContent).toContain('工作模型')
})

it('preserves the draft when trying to set the edited model as default', async () => {
  const row = { ...connection, defaultModel: small.id }
  await openConnections(row)
  await openEditor(large, row)
  const draft = { name: '新版圖文', contextWindow: '65536', maxTokens: '2048', outputTokenLimit: '8192' }
  for (const [key, value] of Object.entries(draft)) await fill(key, value)

  const makeDefault = () => button('設為預設', edit(large.id).closest('li'))
  request.mockResolvedValueOnce(providers({ ...row, revision: 'studio-2', defaultModel: large.id }))
  await act(async () => makeDefault().click())
  expect(editor()).not.toBeNull()
  expect(makeDefault().disabled).toBe(true)
  for (const control of [edit(small.id), edit(large.id), button('新增模型')]) {
    expect(control.disabled).toBe(true)
    await act(async () => control.click())
  }
  expect(request).not.toHaveBeenCalled()
  for (const [key, value] of Object.entries(draft)) expect(field(key).value).toBe(value)
  expect(save().disabled).toBe(false)

  await click(button('取消', editor()))
  await click(makeDefault())
  expect(request.mock.calls).toStrictEqual([
    ['settings/change-provider', { action: 'default', ...target(row, large.id) }],
  ])
  expect(edit(large.id).closest('li').textContent).toContain('預設模型')
})

it('blocks pending catalog, rename and key changes on the same connection while editing a model', async () => {
  const row = { ...connection, credential: true, credentialWritable: true }
  await openConnections(row)
  request.mockResolvedValueOnce({ version: 'catalog-1', models: [summary({ id: 'extra' })] })
  await click(button('取得模型清單'))
  await click(button('全選符合項目'))
  expect(button('加入所選模型').disabled).toBe(false)
  expect(request.mock.calls).toStrictEqual([
    ['settings/discover-models', { id: row.id, revision: row.revision }],
  ])
  request.mockClear()
  await click(button('重新命名'))
  await click(button('管理金鑰'))
  const rename = button('儲存名稱').form
  const credential = button('儲存金鑰').form
  await typeValue(rename.querySelector('input'), '新連線名稱')
  await typeValue(credential.querySelector('input'), 'fixture-only')
  expect(button('儲存名稱').disabled).toBe(false)

  await openEditor(large, row)
  await fill('name', '新模型名稱')
  for (const label of ['設為預設', '加入所選模型', '重新命名', '儲存名稱', '管理金鑰', '儲存金鑰'])
    expect(button(label).disabled, label).toBe(true)
  for (const form of [rename, credential]) await act(async () => form.requestSubmit())
  expect(request).not.toHaveBeenCalled()

  const updated = { ...large, name: '新模型名稱' }
  const saved = { ...row, revision: 'studio-2', models: [summary(small), summary(updated)] }
  request.mockResolvedValueOnce(providers(saved))
  await click(save())
  expect(request.mock.calls).toStrictEqual([write(row, large.id, { name: updated.name })])
  expect(editor()).toBeNull()
  for (const label of ['設為預設', '取得模型清單', '新增模型', '重新命名', '管理金鑰'])
    expect(button(label).disabled, label).toBe(false)
})

it('renames the default by its old ID and saves numeric limits, protocol and input types together', async () => {
  await openConnections(connection)
  await openEditor()
  const updated = {
    id: 'lab/text:2',
    name: '文字版',
    contextWindow: 65536,
    maxTokens: 2048,
    inputTokenLimit: 55000,
    outputTokenLimit: 8192,
    protocol: 'openai-responses',
    inputModalities: ['text'],
  }
  await fill('id', ' ' + updated.id + ' ')
  expect(editor().textContent).toContain('重新選擇模型')
  await fill('name', updated.name)
  await fill('contextWindow', '65536')
  await fill('maxTokens', '2048')
  await fill('inputTokenLimit', '55000')
  await fill('outputTokenLimit', '8192')
  await choose('protocol', 'OpenAI Responses')
  await choose('inputModalities', '文字')
  const saved = {
    ...connection,
    revision: 'studio-2',
    models: [summary(small), summary(updated)],
    defaultModel: updated.id,
  }
  request.mockResolvedValueOnce(providers(saved))
  await click(save())
  expect(request.mock.calls).toStrictEqual([write(connection, large.id, updated)])
  request.mockClear()
  expect(editor()).toBeNull()
  expect(edit(large.id)).toBeUndefined()
  const row = edit(updated.id).closest('li')
  expect(row.textContent).toContain(updated.name)
  expect(row.querySelector('code').textContent).toBe(updated.id)
  expect(row.textContent).toContain('預設模型')
  expect(button('設為預設', row)).toBeUndefined()
  expect(button('設為預設', edit(small.id).closest('li'))).toBeDefined()
  await openEditor(updated, saved)
  await choose('inputModalities', '文字與圖片')
  request.mockResolvedValueOnce(providers({ ...saved, revision: 'studio-3' }))
  await click(save())
  expect(request.mock.calls).toStrictEqual([write(saved, updated.id, { inputModalities: ['text', 'image'] })])
})

it('unsets cleared overrides explicitly and falls back to the model ID', async () => {
  await openConnections(connection)
  await openEditor()
  const cleared = {
    name: null,
    contextWindow: null,
    maxTokens: null,
    inputTokenLimit: null,
    outputTokenLimit: null,
    protocol: null,
    inputModalities: null,
  }
  for (const key of ['name', 'contextWindow', 'maxTokens', 'inputTokenLimit', 'outputTokenLimit'])
    await fill(key, '')
  await choose('protocol', '跟隨連線')
  await choose('inputModalities', '跟隨連線')
  const saved = { ...connection, revision: 'studio-2', models: [summary(small), summary({ id: large.id })] }
  request.mockResolvedValueOnce(providers(saved))
  await click(save())
  expect(request.mock.calls).toStrictEqual([write(connection, large.id, cleared)])
  const row = edit(large.id).closest('li')
  expect(row.textContent).toContain(large.id)
  expect(row.textContent).not.toContain(large.name)
  expect(row.textContent).toContain('預設模型')
})

it.each([
  ['id', '   ', null],
  ['id', ' plain ', '相同識別碼'],
  ['contextWindow', '0', '正整數'],
  ['maxTokens', '-1', '正整數'],
  ['inputTokenLimit', '1.5', '正整數'],
  ['outputTokenLimit', '9007199254740992', '正整數'],
])('blocks submission with invalid %s = "%s"', async (key, value, message) => {
  await openConnections(connection)
  await openEditor()
  await fill('name', '另一名稱')
  await fill(key, value)
  if (message) expect(alert().textContent).toContain(message)
  expect(save().disabled).toBe(true)
  await act(async () => editor().requestSubmit())
  expect(request).not.toHaveBeenCalled()
  await fill(key, String(large[key]))
  expect(save().disabled).toBe(false)
  expect(alert()).toBeNull()
})

it('keeps rejected display names editable without changing the list or retrying on cancel', async () => {
  await openConnections(connection)
  await openEditor(small)
  await fill('name', large.name)
  const duplicate = Object.assign(Error('這條連線已有相同顯示名稱的模型。'), { code: 'MODEL_ALREADY_EXISTS' })
  request.mockRejectedValueOnce(duplicate)
  await click(save())
  expect(alert().textContent).toContain(duplicate.message)
  expect(field('name').value).toBe(large.name)
  expect(field('name').disabled).toBe(false)
  await fill('name', '放棄此變更')
  await click(button('取消', editor()))
  expect(editor()).toBeNull()
  expect(edit(small.id).closest('li').textContent).not.toContain(large.name)
  expect(request.mock.calls).toStrictEqual([write(connection, small.id, { name: large.name })])
})

const stale = () => Object.assign(Error('連線已變更，請重新讀取。'), { code: 'PROVIDER_CHANGED' })

it('refreshes after a revision conflict without replaying the draft against the newer model', async () => {
  await openConnections(connection)
  await openEditor()
  await fill('maxTokens', '256')
  const latest = { ...connection, revision: 'studio-9' }
  request.mockRejectedValueOnce(stale()).mockResolvedValueOnce(providers(latest))
  await click(save())
  expect(alert().textContent).toContain(stale().message)
  expect(editor()).toBeNull()
  expect(request.mock.calls).toStrictEqual([
    write(connection, large.id, { maxTokens: 256 }),
    ['settings/providers'],
  ])
  request.mockClear()
  await openEditor({ ...large, maxTokens: 512 }, latest)
  expect(field('maxTokens').value).toBe('512')
  expect(request).not.toHaveBeenCalled()
})

it('never substitutes the list entry when the settings are read-only or the read is stale', async () => {
  await openConnections(connection)
  request.mockResolvedValueOnce(summary(small)).mockRejectedValueOnce(stale())
  await click(edit(small.id))
  expect(alert().textContent).toContain('沒有可單獨編輯的設定')
  expect(editor()).toBeNull()
  await click(button('取消'))
  await click(edit(large.id))
  expect(alert().textContent).toContain(stale().message)
  expect(editor()).toBeNull()
  await click(button('取消'))
  expect(alert()).toBeNull()
  expect(request.mock.calls).toStrictEqual([read(connection, small.id), read(connection, large.id)])
})

it('ignores a cancelled read and discards a draft on Escape outside IME composition', async () => {
  await openConnections(connection)
  const pending = Promise.withResolvers()
  request.mockReturnValueOnce(pending.promise)
  await click(edit(large.id))
  expect(document.querySelector('[role=status]').textContent).toContain('讀取模型')
  await click(button('取消'))
  expect(request.mock.calls).toStrictEqual([read(connection, large.id)])
  request.mockClear()
  await openEditor(small)
  await fill('name', '草稿')
  await act(async () => pending.resolve({ ...summary(large), fields: large }))
  expect(field('id').value).toBe(small.id)
  const escape = (isComposing) =>
    act(async () => {
      const event = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing })
      field('name').dispatchEvent(event)
    })
  await escape(true)
  expect(field('name').value).toBe('草稿')
  await escape(false)
  expect(editor()).toBeNull()
  expect(request).not.toHaveBeenCalled()
  await openEditor(small)
  expect(field('name').value).toBe('')
})

it('keeps subscription models on Coding Plan and read-only API rows out of the editor', async () => {
  const plan = {
    ...connection,
    id: 'plan',
    name: '訂閱連線',
    subscription: true,
    models: [summary({ id: 'plan-only' })],
  }
  const legacy = { ...connection, id: '_old', readOnlyReason: '只能檢視' }
  const template = { ...connection, id: 'built-in', name: '範本', renameWritable: false }
  const navigate = await openConnections(legacy, template, plan)
  expect(provider(plan.name)).toBeUndefined()
  expect(edit('plan-only')).toBeUndefined()
  expect(document.body.textContent).toContain(large.name)
  expect(edit(large.id)).toBeUndefined()
  await click(provider(template.name))
  expect(document.body.textContent).toContain(large.name)
  expect(edit(large.id)).toBeUndefined()
  await click(button('管理訂閱'))
  expect(navigate.mock.calls).toStrictEqual([['coding-plans']])
  expect(request).not.toHaveBeenCalled()
})

it(
  'shares the edited home default with a workspace through the offline gateway',
  { timeout: 15000 },
  async () => {
    const runtime = process.env.IH_AUDIT_GATEWAY || path.resolve(import.meta.dirname, '../../../.tmp/gateway')
    const env = process.env
    const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-model-editor-'))
    try {
      const base = await realpath(scratch.path)
      const config = path.join(base, 'config')
      const home = path.join(base, 'state')
      const openLocalRunner = vi.fn()
      const options = { runtime, home, desktopHome: path.join(base, 'desktop'), openLocalRunner }
      process.env = { IH_CONFIG_DIR: config, IH_NEO_HOME: home, HOME: base, USERPROFILE: base }
      await mkdir(config)
      const { id, name, protocol, url } = connection
      await withResource(await openLocalSettings(options), async ({ load }) => {
        const { SettingsStore, resolveSettingsPath } = await load('settings')
        const file = path.join(config, 'settings.json')
        expect(resolveSettingsPath()).toBe(file)
        await new SettingsStore({ path: file }).set({
          llm: {
            providers: { [id]: { displayName: name, protocol, baseURL: url, models: [small, large] } },
            defaultModel: { provider: id, model: large.id },
          },
        })
      })

      const updated = { ...large, id: 'lab/vision:2', name: '圖文新版', maxTokens: 1536 }
      const row = (directory) => directory.rows.find((item) => item.id === id)
      const events = []
      const listeners = new Set()
      const homeHost = await createDesktopHost({ ...options, mode: 'home' }, (event) => {
        events.push(event)
        for (const listener of listeners) listener(event)
      })
      const saved = await withResource(homeHost, async (host) => {
        expect(await host.request('bootstrap')).toMatchObject({ mode: 'home', workspace: null })
        request.mockImplementation(host.request)
        const bridge = {
          request,
          onEvent(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        }
        // The change event can start a list refresh before React has handled the save response.
        let next = 0
        async function response() {
          const pending = request.mock.results[next++].value
          await act(async () => {
            await pending
          })
          return pending
        }
        await act(async () => root.render(<ConnectionsSettings bridge={bridge} />))
        const initial = row(await response())
        await click(provider(name))
        await click(edit(large.id))
        expect(await response()).toStrictEqual({ ...summary(large), fields: large })
        await fill('id', updated.id)
        await fill('name', updated.name)
        await fill('maxTokens', '1536')
        await click(save())
        const result = row(await response())
        expect(request.mock.calls).toStrictEqual([
          ['settings/providers'],
          read(initial, large.id),
          write(initial, large.id, { id: updated.id, name: updated.name, maxTokens: 1536 }),
          ['settings/providers'],
        ])
        expect(row(await response())).toStrictEqual(result)
        expect(result.revision).not.toBe(initial.revision)
        expect(result.defaultModel).toBe(updated.id)
        expect(editor()).toBeNull()
        expect(edit(updated.id).closest('li').textContent).toContain('預設模型')
        await expect(host.request('settings/model', target(initial, large.id))).rejects.toMatchObject({
          code: 'PROVIDER_CHANGED',
        })
        await expect(host.request(...write(initial, small.id, { name: '舊版本' }))).rejects.toMatchObject({
          code: 'PROVIDER_CHANGED',
        })
        await expect(host.request(...write(result, small.id, { id: updated.id }))).rejects.toMatchObject({
          code: 'MODEL_ALREADY_EXISTS',
        })
        expect(await host.request('settings/model', target(result, updated.id))).toStrictEqual({
          ...summary(updated),
          fields: updated,
        })
        return result
      })
      expect(events).toStrictEqual([{ type: 'models/changed' }])
      expect(openLocalRunner).not.toHaveBeenCalled()
      expect(await readdir(base)).toEqual(['config'])

      const workspace = path.join(base, 'chosen')
      await mkdir(workspace)
      const workbench = await createDesktopHost({ ...options, workspace }, () => {})
      await withResource(workbench, async (host) => {
        expect((await host.request('bootstrap')).workspace).toBe(workspace)
        const current = row(await host.request('settings/providers'))
        expect(current).toStrictEqual(saved)
        expect(await host.request('settings/model', target(current, updated.id))).toStrictEqual({
          ...summary(updated),
          fields: updated,
        })
        expect(await host.request('settings/model', target(current, small.id))).toStrictEqual({
          ...summary(small),
          fields: small,
        })
        const { preferred, choices } = await host.request('models')
        expect(preferred).toStrictEqual({ profile: id, model: updated.id })
        expect(choices.filter((c) => c.profile === id)).toMatchObject([
          { model: small.id },
          { model: updated.id, label: updated.name, protocol: large.protocol, imageInput: true },
        ])
        expect(await host.request('list')).toEqual([])
        expect(await host.request('automations/list')).toEqual([])
      })
    } finally {
      process.env = env
      await scratch.remove()
    }
  },
)
