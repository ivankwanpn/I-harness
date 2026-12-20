import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { ReviewPanel } from '../src/ReviewPanel.jsx'
import { parseGitStatus } from '../src/GitStatus.jsx'

// Keep the real review, delivery and receipt components. Only the bundled presentation is stubbed.
vi.mock('../build/retained.mjs', () => ({
  LightweightDiffPreview: ({ text }) => <pre>{text}</pre>,
  SettingsDialog: ({ title, closeLabel, onClose, busy, children }) => (
    <div role="dialog" aria-label={title}>
      <button disabled={busy} onClick={onClose}>
        {closeLabel}
      </button>
      {children}
    </div>
  ),
}))

const sessionId = 'sample'
const workspace = '/fixture/main'
const source = (key, name, writable = true) => ({
  id: key.repeat(64),
  name,
  workspace: '/fixture/' + key + '/' + name,
  available: true,
  writable,
})
const left = source('a', 'app')
const right = source('b', 'app')
const docs = source('c', 'docs', false)
const offline = { ...source('d', 'archive', false), available: false, workspace: undefined }
const sources = [left, right, docs, offline]
const primary = { sessionId }
const secondary = { sessionId, sourceId: left.id }
const first = 'src/index.ts'
const second = 'src/utils.ts'
const revision = '1'.repeat(40)
const version = '2'.repeat(64)
const files = [first, second].map((path) => ({ path, status: 'M' }))
const summary = { source: 'proposal', revision, version, files, skippedNames: 0 }
const delivery = {
  id: '4'.repeat(64),
  workspace: left.workspace,
  sourceId: left.id,
  revision,
  version,
  files: [{ path: first, state: 'ready', action: 'modify', before: { sha256: '5'.repeat(64) } }],
}
const preview = { ...delivery, token: 'fixture-token', canApply: true }
const receipt = {
  ...delivery,
  sessionId,
  phase: 'settled',
  status: 'applied',
  observations: [{ path: first, state: 'matches-result' }],
}
const observe = { ...secondary, id: receipt.id, observe: true }
const view = {
  sessionId,
  birth: '3'.repeat(64),
  records: [],
  proposal: 'refs/proposals/sample',
  hasProjectSources: true,
  fileSourceKind: 'proposal',
  writable: true,
  jobs: [{ id: 'checked', kind: 'verify_tests', revision, status: 'passed' }],
}

// All roots have the same paths, revision and review version. Only the requested root identifies the diff.
function review({ path, sourceId }) {
  if (!path) return summary
  const folder = sourceId === undefined ? workspace : sources.find((row) => row.id === sourceId).workspace
  return { source: 'proposal', revision, version, path, diff: '+ ' + folder + '/' + path }
}

let root
beforeEach(async () => {
  const { window } = new JSDOM('<main></main>')
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
})

afterEach(async () => {
  try {
    await act(async () => root.unmount())
  } finally {
    window.close()
    vi.unstubAllGlobals()
  }
})

async function mount(overrides = {}, initial = view, props = {}) {
  const listeners = new Set()
  const calls = []
  const unexpected = []
  const replies = {
    'project/sources': () => sources,
    review,
    'delivery/receipt': () => null,
    'delivery/close': () => {},
    ...overrides,
  }
  const bridge = {
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async request(kind, params) {
      calls.push([kind, params])
      if (Object.hasOwn(replies, kind)) return replies[kind](params)
      unexpected.push([kind, params])
      throw Error('Unexpected review request ' + kind)
    },
  }
  onTestFinished(() => {
    expect(unexpected).toEqual([])
    expect(listeners.size).toBe(0)
  })
  const render = (current) =>
    act(async () => {
      root.render(<ReviewPanel bridge={bridge} view={current} workspace={workspace} {...props} />)
    })
  await render(initial)
  return {
    render,
    sent: (kind) => calls.filter(([method]) => method === kind).map(([, params]) => params),
    changed: () =>
      act(async () => {
        for (const listener of [...listeners]) listener({ type: 'navigation/changed' })
      }),
  }
}

const find = (selector) => document.querySelector(selector)
const menu = () => find('select[aria-label="檢閱來源資料夾"]')
const search = () => find('input[aria-label="篩選變更檔案"]')
const dialog = () => find('[role="dialog"]')
const diff = () => find('pre')?.textContent
const button = (label) =>
  [...document.querySelectorAll('button')].find((el) => (el.ariaLabel ?? el.textContent.trim()) === label)
const apply = '套用到工作區…'
it('inspects live Git status and unstaged content without opening a proposal or changing the index', async () => {
  const current = { sessionId, workspaceEdits: true, records: [], fileSourceKind: 'workspace' }
  const f = await mount(
    {
      review: ({ gitView }) =>
        gitView
          ? { text: gitView === 'status' ? '## main\n M live.txt' : '+live work' }
          : { source: 'index', files: [] },
    },
    current,
  )
  const overview = find('.neo-git-overview')
  expect(overview.querySelector('.neo-git-branch bdi').textContent).toBe('main')
  expect(overview.querySelector('li bdi').textContent).toBe('live.txt')
  expect(overview.querySelector('li small').textContent).toBe('修改')
  expect(overview.querySelector('details').open).toBe(false)
  expect(diff()).toContain(' M live.txt')
  await click(overview.querySelector('[data-change-group="unstaged"] button'))
  expect(diff()).toBe('+live work')
  await click('已暫存')
  expect(document.body.textContent).toContain('目前沒有已暫存的檔案')
  expect(f.sent('review')).toEqual([
    { sessionId, gitView: 'status' },
    { sessionId, gitView: 'unstaged' },
    { sessionId },
  ])
  expect(f.sent('delivery/receipt')).toEqual([])
})

it('opens trusted paths for individual unstaged and untracked rows, without parsing display names', async () => {
  const entries = [
    { display: ' M 兩 個字.txt', path: '兩 個字.txt' },
    { display: '?? 草稿.txt', path: '草稿.txt' },
    { display: ' M different', path: 'other' },
  ]
  const openFile = vi.fn()
  const f = await mount(
    { review: ({ gitView, path }) => gitView === 'status'
      ? { text: '## main\n M 兩 個字.txt\n?? 草稿.txt\n M unverifiable', entries }
      : { text: path ? '-old\n+one' : '-old\n+everything' } },
    { sessionId, workspaceEdits: true, records: [] }, { openFile },
  )
  expect(document.querySelectorAll('li button.neo-git-path')).toHaveLength(2)
  await click(find('[data-change-group="untracked"] .neo-git-path'))
  expect(openFile).toHaveBeenCalledWith('草稿.txt')
  await click(find('[data-change-group="unstaged"] .neo-git-path'))
  expect(f.sent('review').at(-1)).toEqual({ sessionId, gitView: 'unstaged', path: '兩 個字.txt' })
  expect(diff()).toContain('+one')
  await click('全部未暫存變更')
  expect(diff()).toContain('+everything')
})

it('does not send an ordinary folder user to Git or blocked delivery actions', async () => {
  const f = await mount({ review: () => ({ noRepository: true, reason: 'GIT_REPOSITORY_REQUIRED' }) },
    { sessionId, workspaceEdits: true, records: [] })
  expect(document.body.textContent).toContain('不需要初始化 Git')
  expect(find('.neo-git-views')).toBeNull()
  expect(f.sent('delivery/receipt')).toEqual([])
})

it('distinguishes both sides of a file change and keeps paths, renames and conflicts literal', () => {
  const status = parseGitStatus('## main...origin/main [ahead 1]\r\nMM src/price.js\r\n?? 新餐牌 1.txt\r\nR  old.js -> new.js\r\nUU conflict.ts\r\n!! folder/\r\n')
  expect(status).toMatchObject({ branch: 'main...origin/main [ahead 1]', count: 5 })
  expect(status.rows.map(({ group, path }) => [group, path])).toEqual([
    ['staged', 'src/price.js'],
    ['unstaged', 'src/price.js'],
    ['untracked', '新餐牌 1.txt'],
    ['staged', 'old.js -> new.js'],
    ['conflicts', 'conflict.ts'],
    ['ignored', 'folder/'],
  ])
  expect(parseGitStatus('## main\n')).toEqual({ branch: 'main', count: 0, rows: [] })
  for (const output of ['partial status', '## main\n??', '## main\nZZ file', '## main\n M a\0file'])
    expect(parseGitStatus(output)).toBeNull()
})

async function click(target) {
  const el = typeof target === 'string' ? button(target) : target
  expect(el?.disabled, typeof target === 'string' ? target : 'Clickable file').toBe(false)
  await act(async () => el.click())
}

async function choose(id) {
  const select = menu()
  expect([...select.options].find((option) => option.value === id)?.disabled).toBe(false)
  // A user cannot fire change by picking the value already shown.
  expect(select.selectedOptions[0]?.value).not.toBe(id)
  await act(async () => {
    select.value = id
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  expect(menu().value).toBe(id)
}

it('lists the starting folder and distinct same-name roots, disabling read-only and unavailable sources', async () => {
  const { sent } = await mount()
  expect(sent('project/sources')).toStrictEqual([primary])
  expect(menu().value).toBe('')
  expect([...menu().options].map((o) => [o.value, o.textContent, o.disabled])).toEqual([
    ['', workspace, false],
    [left.id, left.workspace, false],
    [right.id, right.workspace, false],
    [docs.id, docs.workspace + ' · 唯讀', true],
    [offline.id, offline.name + ' · 無法存取', true],
  ])
  expect(diff()).toBe('+ ' + workspace + '/' + first)
  expect(button('復原上次編輯…')?.disabled).toBe(false)
  expect(button('隔離測試 · 通過')).toBeDefined()
  await choose(left.id)
  expect(menu().title).toBe(left.workspace)
  expect(button('復原上次編輯…')).toBeUndefined()
  expect(button('隔離測試 · 通過')).toBeUndefined()
  expect(button('在檔案總管中開啟工作區')).toBeUndefined()
  await click(find('button[title="' + second + '"]'))
  expect(diff()).toBe('+ ' + left.workspace + '/' + second)
  await choose('')
  expect(diff()).toBe('+ ' + workspace + '/' + first)
  expect(sent('review')).toStrictEqual([
    primary,
    { ...primary, path: first, version },
    secondary,
    { ...secondary, path: first, version },
    { ...secondary, path: second, version },
    primary,
    { ...primary, path: first, version },
  ])
  expect(sent('delivery/receipt')).toStrictEqual([primary, secondary, primary])
})

it('resets the tree, filter, diff and receipt even when both roots have the same path and version', async () => {
  const pending = Promise.withResolvers()
  const { sent } = await mount({
    review: (p) => (p.sourceId === right.id && p.path ? pending.promise : review(p)),
    'delivery/receipt': (p) => (p.sourceId === left.id ? receipt : null),
  })
  await choose(left.id)
  await act(async () => {
    const input = search()
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'index')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  expect(find('button[title="' + second + '"]')).toBeNull()
  expect(diff()).toBe('+ ' + left.workspace + '/' + first)
  expect(button('套用收據')).toBeDefined()
  await click('切換檢閱檔案樹')
  expect(search()).toBeNull()
  await choose(right.id)
  expect(search().value).toBe('')
  expect(find('button[title="' + second + '"]')).not.toBeNull()
  expect(diff()).toBeUndefined()
  expect(button('套用收據')).toBeUndefined()
  expect(button(apply).disabled).toBe(true)
  const request = { sessionId, sourceId: right.id, path: first, version }
  expect(sent('review').slice(-2)).toStrictEqual([{ sessionId, sourceId: right.id }, request])
  expect(sent('delivery/receipt').at(-1)).toStrictEqual({ sessionId, sourceId: right.id })
  await act(async () => pending.resolve(review(request)))
  expect(diff()).toBe('+ ' + right.workspace + '/' + first)
  expect(button(apply).disabled).toBe(false)
})

it('keeps preview, detail, confirmation, receipt checks and original export on the selected source', async () => {
  const detail = Promise.withResolvers()
  const { sent } = await mount({
    'delivery/preview': () => preview,
    'delivery/detail': () => detail.promise,
    'delivery/confirm': () => receipt,
    'delivery/receipt': (p) =>
      p.observe ? { ...receipt, current: [{ path: first, state: 'different' }] } : null,
    'delivery/save-original': () => ({ saved: true, path: '/fixture/export.ts' }),
  })
  await choose(left.id)
  await click(apply)
  expect(sent('delivery/preview')).toStrictEqual([
    { ...secondary, dialog: expect.any(String), version, paths: [first] },
  ])
  const target = { ...secondary, dialog: sent('delivery/preview')[0].dialog }
  const confirmation = { ...target, token: preview.token, confirm: preview.id }
  expect(sent('delivery/detail')).toStrictEqual([{ ...confirmation, path: first }])
  expect(dialog().textContent).toContain(left.workspace)
  expect(button('確認套用 1 個檔案').disabled).toBe(true)
  expect(sent('delivery/confirm')).toEqual([])
  await act(async () => detail.resolve('+ delivery diff'))
  expect(dialog().querySelector('pre').textContent).toBe('+ delivery diff')
  await click('確認套用 1 個檔案')
  expect(sent('delivery/confirm')).toStrictEqual([confirmation])
  expect(dialog().textContent).toContain('已套用並核對')
  expect(dialog().textContent).toContain(receipt.id)
  await click('核對目前工作檔')
  expect(sent('delivery/receipt')).toStrictEqual([primary, secondary, observe])
  expect(dialog().textContent).toContain('有其他變更')
  await click('另存原檔')
  expect(sent('delivery/save-original')).toStrictEqual([{ ...secondary, id: receipt.id, path: first }])
  expect(dialog().textContent).toContain('/fixture/export.ts')
  await click('關閉套用提案')
  expect(dialog()).toBeNull()
  expect(sent('delivery/close')).not.toHaveLength(0)
  for (const closed of sent('delivery/close')) expect(closed).toStrictEqual(target)
})

it('reconciles a failed confirmation against the same source and preview id', async () => {
  const { sent } = await mount({
    'delivery/preview': () => preview,
    'delivery/detail': () => '+ delivery diff',
    'delivery/confirm': () => {
      throw Error('missing reply')
    },
    'delivery/receipt': (p) => (p.observe ? receipt : null),
  })
  await choose(left.id)
  await click(apply)
  await click('確認套用 1 個檔案')
  expect(sent('delivery/confirm')).toHaveLength(1)
  expect(sent('delivery/receipt')).toStrictEqual([primary, secondary, observe])
  expect(dialog().textContent).toContain(receipt.id)
  expect(button('確認套用 1 個檔案')).toBeUndefined()
})

it('opens an issued receipt directly, observes it and closes the old dialog when switching roots', async () => {
  const pending = Promise.withResolvers()
  const { sent } = await mount({
    'delivery/receipt': (p) => {
      if (p.observe) return pending.promise
      return p.sourceId === left.id ? { ...receipt, phase: 'issued', status: 'unconfirmed' } : null
    },
  })
  await choose(left.id)
  await click('套用收據')
  expect(sent('delivery/receipt')).toStrictEqual([primary, secondary, observe])
  expect(dialog().textContent).toContain(left.workspace)
  expect(button('核對目前工作檔').disabled).toBe(true)
  await choose(right.id)
  expect(dialog()).toBeNull()
  await act(async () => pending.resolve(receipt))
  expect(button('套用收據')).toBeUndefined()
  expect(document.body.textContent).not.toContain(receipt.id)
  expect(diff()).toBe('+ ' + right.workspace + '/' + first)
  expect(sent('delivery/close').at(-1)).toStrictEqual({ ...secondary, dialog: expect.any(String) })
})

it.each([
  ['removed', { ...left, workspace: undefined, available: false, writable: false }],
  ['read-only', { ...left, writable: false }],
])(
  'closes a pending preview when the active source becomes %s, ignoring older replies',
  async (_, revoked) => {
    const stale = Promise.withResolvers()
    const pending = Promise.withResolvers()
    const list = vi
      .fn()
      .mockResolvedValueOnce([left])
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue([revoked])
    const { sent, changed } = await mount({
      'project/sources': list,
      'delivery/receipt': (p) => (p.sourceId === left.id ? receipt : null),
      'delivery/preview': () => pending.promise,
    })
    await choose(left.id)
    expect(button('套用收據')).toBeDefined()
    await click(apply)
    expect(dialog().textContent).toContain('正在核對工作檔')
    const [request] = sent('delivery/preview')
    expect(request).toStrictEqual({ ...secondary, dialog: expect.any(String), version, paths: [first] })
    await changed()
    await changed()
    expect(sent('project/sources')).toStrictEqual([primary, primary, primary])
    expect(sent('delivery/close')).toStrictEqual([{ ...secondary, dialog: request.dialog }])
    expect(dialog()).toBeNull()
    expect(diff()).toBeUndefined()
    expect(button(apply)).toBeUndefined()
    expect(button('套用收據')).toBeUndefined()
    await act(async () => {
      stale.resolve([left])
      pending.resolve(preview)
    })
    expect(menu().selectedOptions[0].disabled).toBe(true)
    expect(find('[role="alert"]').textContent).toContain('無法使用')
    expect(dialog()).toBeNull()
    expect(sent('delivery/detail')).toEqual([])
    expect(sent('delivery/confirm')).toEqual([])
    expect(sent('review')).toHaveLength(4)
    await choose('')
    expect(diff()).toBe('+ ' + workspace + '/' + first)
  },
)

it('keeps the starting folder reachable if the last secondary disappears from the menu entirely', async () => {
  const { changed, sent } = await mount({
    'project/sources': vi.fn().mockResolvedValueOnce([left]).mockResolvedValue([]),
    'delivery/preview': () => preview,
    'delivery/detail': () => '+ prepared',
  })
  await choose(left.id)
  await click(apply)
  expect(button('確認套用 1 個檔案').disabled).toBe(false)
  await changed()
  expect(dialog()).toBeNull()
  expect(sent('delivery/close')).toStrictEqual([{ ...secondary, dialog: sent('delivery/preview')[0].dialog }])
  expect(sent('delivery/confirm')).toEqual([])
  // If the selector already displays the only choice, choosing it again cannot fire change.
  if (menu() && menu().selectedOptions[0]?.value !== '') await choose('')
  const displayed = menu()?.selectedOptions[0]?.textContent
  const issue = find('[role="alert"]')?.textContent
  expect(diff(), 'Selected ' + displayed + ' / ' + issue).toBe('+ ' + workspace + '/' + first)
})

it.each(['summary', 'detail'])('ignores a late %s and receipt after switching roots', async (stage) => {
  const old = Promise.withResolvers()
  const oldReceipt = Promise.withResolvers()
  const { sent } = await mount({
    review: (p) =>
      p.sourceId === left.id && (p.path ? 'detail' : 'summary') === stage ? old.promise : review(p),
    'delivery/receipt': (p) => (p.sourceId === left.id ? oldReceipt.promise : null),
  })
  await choose(left.id)
  expect(button(apply).disabled).toBe(true)
  expect(sent('delivery/receipt')).toStrictEqual([primary, secondary])
  await choose(right.id)
  expect(diff()).toBe('+ ' + right.workspace + '/' + first)
  await act(async () => {
    if (stage === 'summary') {
      old.resolve({ ...summary, files: [{ path: 'removed.ts', status: 'D' }] })
      oldReceipt.resolve(receipt)
    } else {
      old.resolve(review({ ...secondary, path: first }))
      oldReceipt.reject(Error('late receipt error'))
    }
  })
  expect(sent('review').filter((p) => p.sourceId === left.id)).toStrictEqual(
    stage === 'summary' ? [secondary] : [secondary, { ...secondary, path: first, version }],
  )
  expect(diff()).toBe('+ ' + right.workspace + '/' + first)
  expect(find('[role="alert"]')).toBeNull()
  expect(button('套用收據')).toBeUndefined()
  expect(button(apply).disabled).toBe(false)
})

it('drops the selected source and any late source list when a same-id session is replaced', async () => {
  const oldList = Promise.withResolvers()
  const { changed, render, sent } = await mount({
    'project/sources': vi
      .fn()
      .mockResolvedValueOnce([left])
      .mockReturnValueOnce(oldList.promise)
      .mockResolvedValue([right]),
  })
  await choose(left.id)
  await changed()
  await render({ ...view, birth: '6'.repeat(64) })
  await act(async () => oldList.reject(Error('old session error')))
  expect(sent('project/sources')).toStrictEqual([primary, primary, primary])
  expect([...menu().options].map((o) => o.value)).toEqual(['', right.id])
  expect(menu().value).toBe('')
  expect(diff()).toBe('+ ' + workspace + '/' + first)
  expect(find('[role="alert"]')).toBeNull()
})

it('preserves the original single-root proposal and delivery requests without a source id', async () => {
  const { sent } = await mount(
    {
      'delivery/preview': () => ({
        workspace,
        revision,
        version,
        files: delivery.files,
        id: '7'.repeat(64),
        token: 'primary',
        canApply: true,
      }),
      'delivery/detail': () => '+ primary preview',
    },
    { ...view, hasProjectSources: false },
  )
  expect(menu()).toBeNull()
  expect(sent('project/sources')).toEqual([])
  expect(sent('review')).toStrictEqual([primary, { ...primary, path: first, version }])
  expect(sent('delivery/receipt')).toStrictEqual([primary])
  expect(button('在檔案總管中開啟工作區')).toBeDefined()
  expect(button('復原上次編輯…')?.disabled).toBe(false)
  await click(apply)
  expect(dialog().textContent).toContain('+ primary preview')
  expect(sent('delivery/preview')).toStrictEqual([
    { sessionId, dialog: expect.any(String), version, paths: [first] },
  ])
  const target = { sessionId, dialog: sent('delivery/preview')[0].dialog }
  expect(sent('delivery/detail')).toStrictEqual([
    { ...target, token: 'primary', confirm: '7'.repeat(64), path: first },
  ])
  await click('關閉套用提案')
  expect(sent('delivery/close')).toStrictEqual([target])
})

it('reviews staged files without project or delivery requests when the session has no proposal', async () => {
  const { sent } = await mount(
    {
      review: (p) => ({ ...review(p), source: 'index' }),
    },
    { ...view, proposal: null, fileSourceKind: 'workspace', writable: false },
  )
  expect(menu()).toBeNull()
  expect(sent('project/sources')).toEqual([])
  expect(sent('review')).toStrictEqual([primary, { ...primary, path: first, version }])
  expect(sent('delivery/receipt')).toEqual([])
  expect(document.body.textContent).toContain('已暫存變更')
  expect(diff()).toBe('+ ' + workspace + '/' + first)
  expect(button(apply)).toBeUndefined()
})
