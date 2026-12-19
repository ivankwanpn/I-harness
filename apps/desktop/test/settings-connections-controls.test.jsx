import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { CodingPlansSettings, ConnectionsSettings } from '../src/ConnectionsSettings.jsx'

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'https://desktop.invalid/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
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

const all = (selector, scope = document) => Array.from(scope.querySelectorAll(selector))
const button = (name, scope) => all('button', scope).find((el) => el.textContent.trim() === name)
const field = (name) => all('label').find((el) => el.firstChild.textContent === name)?.control
const provider = (name) => all('button').find((el) => el.querySelector('strong')?.textContent === name)

async function click(target) {
  const el = typeof target === 'string' ? button(target) : target
  expect(el, 'Missing control ' + target).toBeDefined()
  expect(el.disabled).toBe(false)
  await act(async () => el.click())
}

async function fill(name, value) {
  const el = field(name)
  expect(el, 'Missing field ' + name).toBeDefined()
  expect(el.disabled).toBe(false)
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
    el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
  expect(el.value).toBe(value)
}

async function mount(Page, snapshot) {
  const plans = Page === CodingPlansSettings
  const read = plans ? 'coding-plans/read' : 'settings/providers'
  const change = plans ? 'coding-plans/change' : 'settings/change-provider'
  const listeners = new Set()
  const navigate = vi.fn()
  const writes = []
  let reply
  // A rejected request can be caught by the page. Check every write outside React too.
  onTestFinished(() => expect(writes).toStrictEqual([]))
  const bridge = {
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async request(method, params) {
      if (method === read && params === undefined) return structuredClone(snapshot)
      writes.push([method, structuredClone(params)])
      const result = reply
      reply = undefined
      if (result === undefined) throw Error('Unexpected bridge request ' + method)
      if (result instanceof Error) throw result
      const value = await result
      if (method === change) snapshot = value
      return structuredClone(value)
    },
  }
  await act(async () => root.render(<Page bridge={bridge} navigate={navigate} />))
  return {
    navigate,
    async send(target, params, result, method = change) {
      expect(writes).toStrictEqual([])
      reply = result
      await click(target)
      expect(writes.splice(0)).toStrictEqual([[method, params]])
    },
    async changed(value = snapshot) {
      snapshot = value
      const type = plans ? 'coding-plans/changed' : 'models/changed'
      await act(async () => {
        for (const listener of listeners) listener({ type })
      })
    },
  }
}

const providers = (...rows) => ({ protocols: ['openai-completions', 'openai-responses'], rows })
const a = {
  id: 'team-a',
  name: '供應商 A',
  protocol: 'openai-responses',
  url: 'https://a.invalid/v1',
  models: [
    { id: 'base', name: 'base' },
    { id: 'shared', name: '共用模型' },
  ],
  configured: true,
  renameWritable: true,
  credential: false,
  credentialWritable: true,
  subscription: false,
  defaultModel: null,
  revision: 'rev-a1',
}
const b = { ...a, id: 'team-b', name: '供應商 B', url: 'https://b.invalid/v1', revision: 'rev-b1' }

function expectKeyGone(value) {
  expect(document.body.innerHTML).not.toContain(value)
  for (const el of all('input, textarea')) expect(el.value).not.toContain(value)
  for (const storage of [window.localStorage, window.sessionStorage]) {
    expect(JSON.stringify(storage)).not.toContain(value)
  }
}

it('creates the connection before accepting a key and clears it while the write is still pending', async () => {
  const { send, changed } = await mount(ConnectionsSettings, providers(b))
  await click('新增 API 連線')
  expect(document.querySelector('input[type=password]')).toBeNull()
  await fill('連線 ID', a.id)
  await fill('顯示名稱', a.name)
  await fill('協議', a.protocol)
  await fill('端點網址', a.url)
  await fill('模型 ID，每行一項', 'base\n shared \n\nbase')
  await send(
    '建立連線',
    {
      action: 'create',
      id: a.id,
      name: a.name,
      protocol: a.protocol,
      url: a.url,
      models: ['base', 'shared'],
    },
    providers(b, a),
  )

  expect(provider(a.name).getAttribute('aria-expanded')).toBe('true')
  const input = field('API 金鑰')
  expect(input.type).toBe('password')
  expect(input.autocomplete).toBe('new-password')
  expect(input.value).toBe('')
  const value = 'fixture-only-once'
  await fill('API 金鑰', value)
  const pending = Promise.withResolvers()
  await send('儲存金鑰', { action: 'credential', id: a.id, revision: a.revision, value }, pending.promise)
  expect(input.value).toBe('')
  expectKeyGone(value)
  await act(async () => pending.resolve(providers(b, { ...a, credential: true, revision: 'rev-a2' })))
  expect(provider(a.name).textContent).toContain('已設定憑證')
  expectKeyGone(value)
  await changed()
  expect(field('API 金鑰')).toBeUndefined()
  await click('管理金鑰')
  expect(field('API 金鑰').type).toBe('password')
  expect(field('API 金鑰').value).toBe('')
  expectKeyGone(value)
  await click('儲存金鑰')
})

it('never replays a rejected key on refresh or carries a draft across connections', async () => {
  const { send, changed } = await mount(ConnectionsSettings, providers(a, b))
  await click(provider(a.name))
  const value = 'fixture-rejected'
  await fill('API 金鑰', value)
  const conflict = Object.assign(Error('連線版本已變更'), { code: 'PROVIDER_CHANGED' })
  await send('儲存金鑰', { action: 'credential', id: a.id, revision: a.revision, value }, conflict)
  expect(document.querySelector('[role=alert]').textContent).toContain(conflict.message)
  expect(field('API 金鑰').value).toBe('')
  expectKeyGone(value)
  await click('重新整理')
  await changed(providers({ ...a, revision: 'rev-a2' }, b))
  expect(field('API 金鑰').value).toBe('')
  expectKeyGone(value)

  await fill('API 金鑰', 'fixture-unsaved')
  await click(provider(b.name))
  expect(field('API 金鑰').value).toBe('')
  await click(provider(a.name))
  expect(field('API 金鑰').value).toBe('')
})

it('targets each connection and its current revision for the same model ID and display name', async () => {
  const { send, changed } = await mount(ConnectionsSettings, providers(a, b))
  const shared = () =>
    all('code')
      .find((el) => el.textContent === 'shared')
      .closest('li')
  await click(provider(a.name))
  expect(shared().textContent).toContain('共用模型')
  const selectedA = { ...a, defaultModel: 'shared', revision: 'rev-a2' }
  await send(
    button('設為預設', shared()),
    { action: 'default', id: a.id, revision: a.revision, model: 'shared' },
    providers(b, selectedA),
  )
  expect(shared().textContent).toContain('預設模型')

  await click(provider(b.name))
  const latestB = { ...b, revision: 'rev-b2', credential: true }
  // B moves from first to last while expanded. Neither a cached index nor an ID-only model lookup works.
  await changed(providers(selectedA, latestB))
  expect(provider(a.name).getAttribute('aria-expanded')).toBe('false')
  expect(provider(b.name).getAttribute('aria-expanded')).toBe('true')
  expect(shared().textContent).toContain('共用模型')
  await send(
    button('設為預設', shared()),
    { action: 'default', id: b.id, revision: latestB.revision, model: 'shared' },
    providers(selectedA, { ...latestB, defaultModel: 'shared', revision: 'rev-b3' }),
  )
  expect(shared().textContent).toContain('預設模型')
})

it.each([false, true])(
  'blocks environment and conflicting key writes with credential=%s',
  async (credential) => {
    const env = { ...a, credential, credentialWritable: false }
    const conflict = { ...b, credential, credentialWritable: false, credentialIssue: '兩條連線共用金鑰名稱' }
    await mount(ConnectionsSettings, providers(env, conflict))
    for (const row of [env, conflict]) {
      await click(provider(row.name))
      expect(provider(row.name).getAttribute('aria-expanded')).toBe('true')
      expect(button('管理金鑰')).toBeUndefined()
      expect(button('儲存金鑰')).toBeUndefined()
      expect(document.querySelector('input[type=password]')).toBeNull()
      if (row === conflict) {
        expect(document.querySelector('[role=alert]').textContent).toContain(row.credentialIssue)
      } else {
        expect(document.body.textContent).toContain('由執行環境管理')
      }
    }
  },
)

it('keeps non-editable legacy IDs visible without offering any invalid write action', async () => {
  const old = {
    ...a,
    id: '_team',
    readOnlyReason: '此連線 ID 只能檢視。',
    renameWritable: false,
    credentialWritable: false,
  }
  await mount(ConnectionsSettings, providers(old))
  await click(provider(a.name))
  expect(document.body.textContent).toContain(old.readOnlyReason)
  expect(document.body.textContent).toContain('共用模型')
  expect(document.body.textContent).not.toContain('由執行環境管理')
  for (const action of ['重新命名', '新增模型', '設為預設', '儲存金鑰', '管理金鑰'])
    expect(button(action)).toBeUndefined()
})

it('offers rename only for writable names, independently of API key ownership', async () => {
  const old = { ...a, renameWritable: false }
  const current = { ...b, credentialWritable: false }
  const { send } = await mount(ConnectionsSettings, providers(old, current))
  await click(provider(a.name))
  expect(button('重新命名')).toBeUndefined()
  expect(button('儲存金鑰')).toBeDefined()
  await click(provider(b.name))
  expect(button('儲存金鑰')).toBeUndefined()
  await click('重新命名')
  await fill('顯示名稱', '分析工具')
  await send(
    '儲存名稱',
    { action: 'rename', id: b.id, revision: b.revision, name: '分析工具' },
    providers(old, { ...current, name: '分析工具', revision: 'rev-b2' }),
  )
  expect(provider('分析工具')).toBeDefined()
})

it('confirms the exact API connection, describes the affected key and default, and permits cancellation', async () => {
  const target = { ...a, credential: true, defaultModel: 'base', removal: 'with-key' }
  const { send } = await mount(ConnectionsSettings, providers(target, b))
  await click(provider(a.name))
  await click('移除供應商')
  const dialog = document.querySelector('dialog[open]')
  expect(dialog.textContent).toContain(a.name)
  expect(dialog.textContent).toContain(a.id)
  expect(dialog.textContent).toContain('預設模型將清空')
  expect(dialog.textContent).toContain('專用的本機 API 金鑰')
  await click(button('取消', dialog))
  expect(document.querySelector('dialog[open]')).toBeNull()
  expect(provider(a.name)).toBeDefined()
  await click('移除供應商')
  const pending = Promise.withResolvers()
  await send('確認移除', { action: 'remove', id: a.id, revision: a.revision }, pending.promise)
  expect(button('確認移除').disabled).toBe(true)
  await act(async () => pending.resolve(providers(b)))
  expect(provider(a.name)).toBeUndefined()
  expect(provider(b.name)).toBeDefined()
  expect(document.querySelector('dialog[open]')).toBeNull()
})

it('never carries a removal confirmation into a new provider revision or an unconfigured template', async () => {
  const target = { ...a, credential: true, credentialWritable: false, removal: 'connection' }
  const { changed } = await mount(ConnectionsSettings, providers(target))
  await click(provider(a.name))
  await click('移除供應商')
  expect(document.querySelector('dialog').textContent).toContain('共用或外部管理的金鑰會保留')
  await changed(providers({ ...target, revision: 'rev-a2' }))
  expect(button('確認移除')).toBeUndefined()
  await changed(providers({ ...a, configured: false, renameWritable: false, revision: 'builtin' }))
  expect(button('移除供應商')).toBeUndefined()
})

it('keeps subscription credentials out of the API list and routes management to Coding Plan', async () => {
  const subscription = { ...b, subscription: true, credential: true }
  const { navigate } = await mount(ConnectionsSettings, providers(a, subscription))
  expect(provider(a.name)).toBeDefined()
  expect(document.body.textContent).not.toContain(subscription.name)
  await click('管理訂閱')
  expect(navigate.mock.calls).toStrictEqual([['coding-plans']])
})

const disconnected = {
  provider: 'openai-codex',
  status: 'disconnected',
  account: null,
  label: null,
  plan: null,
  windows: [],
  models: [],
}
const connected = {
  ...disconnected,
  status: 'connected',
  account: 'a'.repeat(64),
  label: 'plan-a@example.invalid',
  plan: 'Plus',
  models: [{ id: 'fixture-codex', name: 'Fixture Codex' }],
}

it('waits for distinct clicks to start login and open authorization and allows cancellation', async () => {
  const { send, changed } = await mount(CodingPlansSettings, disconnected)
  expect(document.body.textContent).toContain('未連接')
  expect(document.body.textContent).toContain('不會自動開啟瀏覽器')
  await changed()
  const page = 'https://auth.openai.com/codex/device'
  const pending = { ...disconnected, status: 'pending', login: { code: 'DEMO-ONLY', url: 'https://wrong.invalid/?code=DEMO-ONLY' } }
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  await send('使用 ChatGPT 繼續', { action: 'start', account: null }, pending)
  await changed()
  expect(document.body.textContent).toContain('等待授權')
  expect(document.querySelector('code').textContent).toBe(pending.login.code)
  expect(document.querySelector('.neo-device-page span').textContent).toBe(page)
  expect(document.body.innerHTML).not.toContain('wrong.invalid')
  expect(document.querySelector('.neo-plan-login a')).toBeNull()
  expect(button('使用 ChatGPT 繼續')).toBeUndefined()
  expect(writeText).not.toHaveBeenCalled()
  await send('開啟授權頁', undefined, true, 'coding-plans/open-login')
  await changed()
  expect(document.body.textContent).toContain('已請求系統開啟瀏覽器')
  expect(document.body.textContent).toContain('正在等待 OpenAI 確認授權')
  expect(document.body.textContent).not.toContain('已連接')
  expect(writeText).not.toHaveBeenCalled()
  await click('複製網址')
  expect(writeText.mock.calls).toStrictEqual([[page]])
  expect(button('已複製網址')).toBeDefined()
  await send('重新開啟授權頁', undefined, true, 'coding-plans/open-login')
  await send('取消登入', { action: 'cancel', account: null }, disconnected)
  expect(document.body.textContent).toContain('已取消登入')
  expect(document.body.textContent).not.toContain(page)
  expectKeyGone(pending.login.code)
  expect(button('使用 ChatGPT 繼續')).toBeDefined()
})

it('keeps manual authorization available after a browser or clipboard failure and retires expired codes', async () => {
  const pending = { ...disconnected, status: 'pending', login: { code: 'DEMO-ONLY' } }
  const { send, changed } = await mount(CodingPlansSettings, pending)
  const failure = Error('DEMO-ONLY should never become an error detail')
  await send('開啟授權頁', undefined, failure, 'coding-plans/open-login')
  expect(document.querySelector('[role="alert"]').textContent).toContain('無法開啟瀏覽器')
  expect(document.body.textContent).toContain('手動開啟上方網址')
  expect(document.body.textContent).toContain('https://auth.openai.com/codex/device')
  expect(document.body.textContent).not.toContain(failure.message)
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(failure) } })
  await click('複製網址')
  expect(document.body.textContent).toContain('手動複製')
  expect(document.querySelector('code').textContent).toBe(pending.login.code)
  await send('重新開啟授權頁', undefined, true, 'coding-plans/open-login')
  expect(document.body.textContent).not.toContain('無法開啟瀏覽器')
  await changed(disconnected)
  expect(document.body.textContent).toContain('驗證碼已過期')
  expectKeyGone(pending.login.code)
  await send('使用 ChatGPT 繼續', { action: 'start', account: null }, failure)
  expect(document.querySelector('[role="alert"]').textContent).toContain('無法取得驗證碼')
  expectKeyGone(pending.login.code)
  await send('使用 ChatGPT 繼續', { action: 'start', account: null }, pending)
  expect(document.body.textContent).not.toContain('驗證碼已過期')
  expect(button('開啟授權頁')).toBeDefined()
})

it('isolates late browser replies from the next sign-in and offers recovery without a local code', async () => {
  const pending = { ...disconnected, status: 'pending', login: { code: 'OLD-CODE' } }
  const { send, changed } = await mount(CodingPlansSettings, pending)
  const open = Promise.withResolvers()
  await send('開啟授權頁', undefined, open.promise, 'coding-plans/open-login')
  expect(button('開啟授權頁').disabled).toBe(true)
  expect(button('取消登入').disabled).toBe(false)
  await changed({ ...pending, login: { code: 'NEW-CODE' } })
  await act(async () => open.resolve(true))
  expect(document.body.textContent).not.toContain('已請求系統開啟瀏覽器')
  expectKeyGone('OLD-CODE')
  expect(document.querySelector('code').textContent).toBe('NEW-CODE')
  const closed = Object.assign(Error('closed'), { code: 'SUBSCRIPTION_SIGN_IN_CLOSED' })
  await send('開啟授權頁', undefined, closed, 'coding-plans/open-login')
  expectKeyGone('NEW-CODE')
  expect(document.body.textContent).toContain('這次授權已結束')
  await changed({ ...disconnected, status: 'pending' })
  expect(document.body.textContent).toContain('此視窗沒有驗證碼')
  expect(button('開啟授權頁')).toBeUndefined()
  expect(button('取消登入').disabled).toBe(false)
  expect(button('重新檢查登入').disabled).toBe(false)
})

it('shows the connected plan and distinguishes missing usage from a reported zero', async () => {
  const { send, changed, navigate } = await mount(CodingPlansSettings, disconnected)
  await changed(connected)
  expect(document.body.textContent).toContain('已連接')
  expect(document.body.textContent).toContain(connected.label)
  expect(document.body.textContent).toContain(connected.plan)
  expect(button('使用 ChatGPT 繼續')).toBeUndefined()
  expect(document.body.textContent).toContain('目前沒有已回報的額度視窗')
  const usage = {
    ...connected,
    windows: [
      { name: '每週', usedPercent: null, resetsAt: null },
      { name: '五小時', usedPercent: 0, resetsAt: null },
    ],
  }
  await send('更新額度', { action: 'refresh', account: connected.account }, usage)
  const unknown = all('li').find((el) => el.textContent.includes('每週'))
  const zero = all('li').find((el) => el.textContent.includes('五小時'))
  expect(unknown.textContent).toContain('使用量未回報')
  expect(unknown.querySelector('progress')).toBeNull()
  expect(zero.querySelector('span').textContent).toBe('0% 已使用')
  expect(zero.querySelector('progress').getAttribute('value')).toBe('0')
  await send('把可用模型加入選單', { action: 'use-models', account: connected.account }, usage)
  await click('供應商與模型')
  expect(navigate.mock.calls).toStrictEqual([['providers']])
})

const other = { ...connected, account: 'b'.repeat(64), label: 'plan-b@example.invalid' }
const expired = { ...other, status: 'reauth-required' }

it('starts reauthorization for the saved account only on request', async () => {
  const { send, changed } = await mount(CodingPlansSettings, expired)
  expect(document.body.textContent).toContain('需要重新授權')
  expect(document.body.textContent).toContain(expired.label)
  await send(
    '使用 ChatGPT 繼續',
    { action: 'start', account: expired.account },
    { ...expired, status: 'pending' },
  )
  expect(document.body.textContent).toContain('等待授權')
  await changed(other)
  expect(document.body.textContent).toContain('已連接')
  expect(document.body.textContent).toContain(expired.label)
  expect(button('使用 ChatGPT 繼續')).toBeUndefined()
})

it('can keep or explicitly sign out the expired account without reauthorizing', async () => {
  const { send } = await mount(CodingPlansSettings, expired)
  await click('登出')
  await click('保留帳號')
  expect(button('確認登出此帳號')).toBeUndefined()
  expect(document.body.textContent).toContain(expired.label)
  await click('登出')
  await send('確認登出此帳號', { action: 'signout', account: expired.account }, disconnected)
  expect(document.body.textContent).toContain('未連接')
  expect(document.body.textContent).not.toContain(expired.label)
})

it.each([
  { from: connected, to: other },
  { from: expired, to: { ...connected, status: 'reauth-required' } },
  { from: connected, to: expired },
  { from: expired, to: connected },
])('resets sign-out confirmation on account switch ($from.status → $to.status)', async ({ from, to }) => {
  const { send, changed } = await mount(CodingPlansSettings, from)
  await click('登出')
  await click('保留帳號')
  expect(button('確認登出此帳號')).toBeUndefined()
  expect(document.body.textContent).toContain(from.label)

  await click('登出')
  expect(button('確認登出此帳號')).toBeDefined()
  await changed(to)
  expect(document.body.textContent).toContain(to.label)
  expect(document.body.textContent).not.toContain(from.label)
  expect(button('確認登出此帳號')).toBeUndefined()
  expect(button('保留帳號')).toBeUndefined()
  await click('登出')
  await send('確認登出此帳號', { action: 'signout', account: to.account }, disconnected)
  expect(document.body.textContent).toContain('未連接')
  expect(document.body.textContent).not.toContain(to.label)
})

it('requires another confirmation after the same account is signed in again', async () => {
  const { changed } = await mount(CodingPlansSettings, connected)
  await click('登出')
  await changed(disconnected)
  await changed(connected)
  expect(button('確認登出此帳號')).toBeUndefined()
  expect(button('登出')).toBeDefined()
})
