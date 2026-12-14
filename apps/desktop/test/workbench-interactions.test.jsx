import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { Marketplace } from '../src/ExtensionSettings.jsx'
import { IsolatedShell } from '../src/IsolatedShell.jsx'
import { LanguageStatus, useServiceStatus } from '../src/LanguageStatus.jsx'
import { ProjectTests } from '../src/ProjectTests.jsx'
import { SidebarFile } from '../src/SidebarFiles.jsx'
import { ApprovalRequest } from '../src/ToolApproval.jsx'

// Only the unmounted policy menu and project script dialog use the generated bundle.
vi.mock('../build/retained.mjs', () => ({}))

const sessionId = 'workbench-fixture'
const revision = 'a'.repeat(40)
const operationId = expect.stringMatching(/^[\w-]{1,128}$/)
let dom, root

beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('innerWidth', dom.window.innerWidth)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // React DOM detects native input event support when the client is first imported.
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

const render = (element) => act(async () => root.render(element))
function button(name) {
  return Array.from(document.querySelectorAll('button')).find(
    (el) => (el.getAttribute('aria-label') ?? el.textContent.trim()) === name,
  )
}
async function click(target) {
  const el = typeof target === 'string' ? button(target) : target
  expect(el, 'Missing control ' + target).toBeTruthy()
  expect(el.disabled).toBe(false)
  await act(async () => el.click())
}
async function expand() {
  const summary = document.querySelector('summary')
  await act(async () => {
    const toggled = new Promise((resolve) =>
      summary.parentElement.addEventListener('toggle', resolve, { once: true }),
    )
    summary.click()
    await toggled
  })
}
async function fill(field, value) {
  await act(async () => {
    // Use the DOM setter so React sees a user edit when it receives the input event.
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value)
    field.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

function mockBridge(handlers) {
  // A component can catch a rejected request, so also fail the test for unexpected calls.
  const unexpected = []
  onTestFinished(() => expect(unexpected).toEqual([]))
  return {
    request: vi.fn(async (method, params) => {
      if (!Object.hasOwn(handlers, method)) {
        unexpected.push(method)
        throw Error('Unexpected bridge request: ' + method)
      }
      return handlers[method](params)
    }),
  }
}

it.each([
  ['允許一次', 'allow'],
  ['拒絕', 'deny'],
])('explains who receives MCP resource text before deciding %s', async (label, decision) => {
  const item = {
    tool: 'read_mcp_resource',
    token: 'pending-read',
    effect: 'read',
    argumentsJson: JSON.stringify({ instanceId: 'docs', resourceId: 'guide' }),
    source: {
      workspace: 'fixture',
      service: { instance: 'docs', label: '範例文件庫', tool: '讀取 指南', executable: 'docs-server' },
    },
  }
  const decide = vi.fn()
  await render(<ApprovalRequest item={item} decide={decide} />)
  const card = document.querySelector('[aria-label="待核準操作"]')
  expect(card.querySelector('h3').textContent).toBe('允許把所選資源交給模型嗎？')
  const message = card.querySelector('p').textContent
  expect(message).toContain('範例文件庫 讀取 指南')
  expect(message).toContain('文字內容會傳給這次對話的模型')
  expect(message).toContain('二進位檔只提供大小與摘要')
  expect(decide).not.toHaveBeenCalled()
  await click(label)
  expect(decide.mock.calls).toEqual([[item.token, decision, 'once']])
  expect(button('允許一次').disabled).toBe(true)
  expect(button('拒絕').disabled).toBe(true)
})

function ServiceIndicator({ bridge }) {
  const value = useServiceStatus(bridge, sessionId)
  return <LanguageStatus bridge={bridge} id={sessionId} value={value} />
}

it('updates call actions on an existing selection when a call-only LSP starts and stops', async () => {
  const prefix = '/* 主程式 */ function '
  const content = prefix + 'run() {}'
  const path = 'src/run.ts'
  const version = 'b'.repeat(64)
  const file = {
    source: 'workspace',
    path,
    version,
    offset: 0,
    content,
    totalBytes: Buffer.byteLength(content),
  }
  const profile = { kind: 'lsp', id: 'typescript', label: 'TypeScript' }
  const service = { ...profile, id: 'ts-1', profileId: profile.id, state: 'ready', callHierarchy: true }
  const listeners = new Set()
  const ready = { revision: 7, profiles: [profile], instances: [service] }
  let status = { ...ready, instances: [] }
  function change(next) {
    status = next
    for (const listener of listeners) listener({ type: 'services/changed', sessionId })
  }
  const location = {
    path: 'src/main.ts',
    version: 'c'.repeat(64),
    offset: 24,
    line: 3,
    column: 5,
    matchBytes: 4,
  }
  const rootKey = 'd'.repeat(64)
  const calls = vi.fn(({ query }) => ({
    roots: [{ name: 'run', key: rootKey }],
    rootKey,
    calls: query.direction === 'incoming' ? [{ name: 'main', location, sites: [] }] : [],
  }))
  const bridge = mockBridge({
    previewFile: () => file,
    'services/status': () => status,
    'services/start': () => change(ready),
    'services/stop': () => change({ ...ready, instances: [{ ...service, state: 'closed' }] }),
    'services/calls': calls,
  })
  bridge.onEvent = (listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const choose = vi.fn()
  await render(
    <>
      <ServiceIndicator bridge={bridge} />
      <SidebarFile bridge={bridge} sessionId={sessionId} path={path} showJob={vi.fn()} choose={choose} />
    </>,
  )
  const code = document.querySelector('[aria-label="檔案內容"] code')
  await act(async () => {
    const range = document.createRange()
    range.setStart(code.firstChild, prefix.length)
    range.setEnd(code.firstChild, prefix.length + 3)
    window.getSelection().addRange(range)
    code.dispatchEvent(new window.Event('pointerup', { bubbles: true }))
  })
  expect(button('開啟語言服務以查找引用')).toBeDefined()
  expect(button('誰呼叫它')).toBeUndefined()
  await click('語言服務狀態')
  await click('啟動')
  expect(bridge.request).toHaveBeenCalledWith('services/start', {
    sessionId,
    profileId: profile.id,
    revision: 7,
  })
  await click('語言服務狀態')
  expect(button('查找引用')).toBeUndefined()
  expect(calls).not.toHaveBeenCalled()
  await click('誰呼叫它')
  const query = { instanceId: service.id, path, version, offset: Buffer.byteLength(prefix) }
  expect(calls.mock.calls).toEqual([[{ sessionId, query: { ...query, direction: 'incoming' } }]])
  const panel = document.querySelector('[aria-label="呼叫階層"]')
  expect(panel.querySelector('strong').textContent).toBe('run')
  const result = panel.querySelector('button[title="main"]')
  expect(result.textContent).toContain('src/main.ts:3:5')
  expect(choose).not.toHaveBeenCalled()
  await click(result)
  expect(choose.mock.calls).toEqual([[location.path, undefined, true, location]])
  await click('它呼叫誰')
  expect(calls).toHaveBeenLastCalledWith({ sessionId, query: { ...query, direction: 'outgoing', rootKey } })
  expect(panel.textContent).toContain('找不到相符的呼叫')
  expect(panel.textContent).not.toContain(location.path)
  // A status read started before stop can finish after the closed notification.
  const pending = Promise.withResolvers()
  await act(async () => change(pending.promise))
  await click('語言服務狀態')
  await click('停止')
  expect(bridge.request).toHaveBeenCalledWith('services/stop', { sessionId, instanceId: service.id })
  expect(button('開啟語言服務以查找引用')).toBeDefined()
  expect(document.querySelector('[aria-label="呼叫階層"]')).toBeNull()
  await act(async () => pending.resolve(ready))
  expect(button('啟動')).toBeDefined()
  expect(button('開啟語言服務以查找引用')).toBeDefined()
  expect(button('誰呼叫它')).toBeUndefined()
  expect(button('它呼叫誰')).toBeUndefined()
  expect(document.querySelector('[aria-label="呼叫階層"]')).toBeNull()
  await render(null)
  expect(listeners.size).toBe(0)
})

it.each(['resolve', 'reject'])(
  'keeps the marketplace list after leaving a pending preview (%s)',
  async (outcome) => {
    const source = 'claude'
    const entry = { name: 'sample', title: '範例外掛', commit: revision }
    const skill = { name: 'notes', path: 'skills/notes/SKILL.md' }
    const query = { source, plugin: entry.name, commit: revision, skill: skill.name }
    const preview = {
      ...query,
      path: skill.path,
      text: '範例技能文字',
      pin: { manifest: { version: '1.0' }, capabilities: [], pinSha256: '1'.repeat(64) },
      review: { kind: 'install', expectedPinSha256: null, afterRemoval: null },
    }
    const pending = Promise.withResolvers()
    const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(preview)
    const bridge = mockBridge({
      'market/list': () => ({ sources: [{ key: source }], revision, rows: [entry], total: 1 }),
      'market/detail': () => ({ ...entry, skills: [skill] }),
      'market/preview': read,
    })
    await render(<Marketplace bridge={bridge} />)
    await click(entry.title)
    await click('notes · 檢閱')
    expect(read.mock.calls).toEqual([[query]])
    expect(button('notes · 檢閱').disabled).toBe(true)
    await click('返回市集清單')
    expect(document.querySelector('input[type="search"]')).not.toBeNull()
    await act(async () => {
      if (outcome === 'resolve') pending.resolve(preview)
      else pending.reject(Error('預覽失敗'))
    })
    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(document.querySelector('input[type="search"]')).not.toBeNull()
    expect(document.body.textContent).not.toContain(preview.text)
    expect(button('返回外掛詳情')).toBeUndefined()
    // The same response must still open normally for an explicit new request.
    await click(entry.title)
    await click('notes · 檢閱')
    expect(read).toHaveBeenCalledTimes(2)
    expect(document.querySelector('pre').textContent).toBe(preview.text)
    expect(button('匯入這份技能說明').disabled).toBe(false)
    expect(bridge.request).not.toHaveBeenCalledWith('market/install', expect.anything())
  },
)

it('invalidates cached and in-flight test snapshots when choosing Node after editing the package', async () => {
  const dir = 'packages/web'
  const snapshot = (packageDir, id, runtimeKey) => ({
    packageDir,
    revision,
    runtimeKey,
    package: { name: packageDir, scripts: [{ name: 'test', command: 'vitest run', supported: true }] },
    dependencies: [{ id, vitestVersion: '3.2.7', bytes: 1024 }],
  })
  const old = snapshot('.', '1'.repeat(64), '2'.repeat(64))
  const fresh = snapshot(dir, '3'.repeat(64), '4'.repeat(64))
  const pending = Promise.withResolvers()
  const load = vi
    .fn()
    .mockResolvedValueOnce(old)
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(fresh)
  const start = vi.fn(() => ({ id: 'test-job' }))
  const openJob = vi.fn()
  const bridge = mockBridge({
    'tests/runtime': () => ({ source: 'workspace', configured: true, revision: 10 }),
    'tests/list': ({ query }) => (query.view === 'packages' ? { packages: ['.', dir] } : load(query)),
    'tests/pick-runtime': () => ({ source: 'workspace', configured: true, revision: 11 }),
    'tests/start': start,
  })
  await render(<ProjectTests bridge={bridge} view={{ sessionId, jobs: [] }} openJob={openJob} />)
  await expand()
  const field = document.querySelector('[aria-label="測試套件目錄"]')
  const dependency = () => document.querySelector('[aria-label="測試依賴"]')
  expect(dependency().value).toBe(old.dependencies[0].id)
  expect(button('執行測試').disabled).toBe(false)
  await fill(field, dir)
  expect(button('執行測試')).toBeUndefined()
  await click('讀取測試指令')
  expect(load.mock.calls).toEqual([[{ packageDir: '.' }], [{ packageDir: dir }]])
  await click('選擇 Linux Node')
  expect(bridge.request).toHaveBeenCalledWith('tests/pick-runtime', { sessionId, revision: 10 })
  await act(async () => pending.resolve(snapshot(dir, '7'.repeat(64), old.runtimeKey)))
  expect(dependency()).toBeNull()
  expect(button('執行測試')).toBeUndefined()
  // A directory mismatch alone can hide a stale snapshot. Switch back to expose it.
  await fill(field, '.')
  expect(dependency()).toBeNull()
  expect(button('執行測試')).toBeUndefined()
  expect(start).not.toHaveBeenCalled()
  await fill(field, dir)
  await click('讀取測試指令')
  expect(load).toHaveBeenNthCalledWith(3, { packageDir: dir })
  expect(dependency().value).toBe(fresh.dependencies[0].id)
  await click('執行測試')
  expect(start.mock.calls).toEqual([
    [
      {
        sessionId,
        intent: {
          operationId,
          revision,
          packageDir: dir,
          script: 'test',
          dependencyId: fresh.dependencies[0].id,
          runtimeKey: fresh.runtimeKey,
        },
      },
    ],
  ])
  expect(openJob.mock.calls).toEqual([['test-job']])
})

async function previewShell(interactive, overrides = {}) {
  const command = "  printf '%s\\n' '測試  shell'\n"
  const query = { command, revision, interactive }
  const plan = {
    ...query,
    target: { distribution: 'Ubuntu' },
    runtimeSha256: '5'.repeat(64),
    digest: '6'.repeat(64),
    ...overrides,
  }
  const start = vi.fn(() => ({ id: 'shell-job' }))
  const showJob = vi.fn()
  const bridge = mockBridge({
    review: () => ({ revision }),
    'commands/preview': () => plan,
    'commands/start': start,
  })
  await render(<IsolatedShell bridge={bridge} sessionId={sessionId} showJob={showJob} />)
  await expand()
  const field = document.querySelector('textarea')
  const checkbox = document.querySelector('input[type="checkbox"]')
  expect(button('預覽指令').disabled).toBe(true)
  await fill(field, command)
  if (interactive) await click(checkbox)
  await click('預覽指令')
  expect(bridge.request.mock.calls).toEqual([
    ['review', { sessionId }],
    ['commands/preview', { sessionId, query }],
  ])
  expect(showJob).not.toHaveBeenCalled()
  return { field, checkbox, query, plan, start, showJob }
}

it.each([true, false])(
  'submits the exact isolated command only after confirmation (interactive=%s)',
  async (interactive) => {
    const { field, checkbox, query, plan, start, showJob } = await previewShell(interactive)
    expect(field.value).toBe(query.command)
    expect(field.readOnly).toBe(true)
    expect(checkbox.disabled).toBe(true)
    expect(document.body.textContent).toContain('Git aaaaaaaaaa · WSL2 · Ubuntu · Node 5555555555')
    expect(document.body.textContent).toContain(
      '提案唯讀 · 網路隔離 · ' + (interactive ? '可送入文字' : '輸入關閉'),
    )
    await click('確認在背景執行')
    expect(start.mock.calls).toEqual([
      [{ sessionId, intent: { ...query, digest: plan.digest, operationId } }],
    ])
    expect(showJob.mock.calls).toEqual([['shell-job']])
    expect(field.value).toBe('')
    expect(button('確認在背景執行')).toBeUndefined()
  },
)

it('distinguishes a native Linux shell preview from a WSL distribution', async () => {
  const { start } = await previewShell(false, { target: {} })
  expect(document.body.textContent).toContain('Git aaaaaaaaaa · Linux · Node 5555555555')
  expect(document.body.textContent).not.toContain('WSL2')
  expect(start).not.toHaveBeenCalled()
})

it.each([
  ['command', 'printf changed'],
  ['revision', 'b'.repeat(40)],
  ['interactive', false],
])('rejects a shell preview with a changed %s', async (key, value) => {
  const { field, start } = await previewShell(true, { [key]: value })
  expect(document.querySelector('[role="alert"]').textContent).toContain('指令預覽已變更')
  expect(button('確認在背景執行')).toBeUndefined()
  expect(field.readOnly).toBe(false)
  expect(start).not.toHaveBeenCalled()
})
