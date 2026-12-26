import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { rendererLanguage } from '../scripts/renderer-language.mjs'
import { approvalHistory } from '../src/approval-history.mjs'
import { publicFailure } from '../src/records.mjs'

const app = fileURLToPath(new URL('../', import.meta.url))
const entry = `
  export { initializeLanguage, setLanguage, useLanguage } from './ui-language.mjs'
  export { displayBridge } from './display-bridge.mjs'
  export { applyNotice, timelineRows } from './view.mjs'
  export { refusedBeforeAdmission, resolveDelivery } from './composer-delivery.mjs'
  export { matchingSlash } from './SlashMenu.jsx'
  export { ApprovalRequest, approvalDisplay } from './ToolApproval.jsx'
  export { ToolActivity, toolLabel } from './RecordedTool.jsx'
  export { UsageStatistics } from './UsageStatistics.jsx'
`

let script, dom, ui, root, stop
beforeAll(async () => {
  const { outputFiles } = await build({
    absWorkingDir: app,
    stdin: { contents: entry, resolveDir: path.join(app, 'src') },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'chrome130',
    external: ['react', 'react-dom', 'lucide-react'],
    plugins: [
      rendererLanguage(app),
      {
        // Only the separate policy picker needs the generated desktop bundle.
        name: 'omit-policy-picker-dependency',
        setup(builder) {
          builder.onResolve({ filter: /^\.\.\/build\/retained\.mjs$/ }, ({ path }) => ({
            path,
            external: true,
            sideEffects: false,
          }))
        },
      },
    ],
  })
  script = new Script(outputFiles[0].text)
})

beforeEach(() => {
  dom = new JSDOM('<main></main>', { url: 'http://127.0.0.1/' })
  const { window } = dom
  const module = {}
  script.runInNewContext({
    module,
    require: createRequire(import.meta.url),
    window,
    document: window.document,
    localStorage: window.localStorage,
    crypto: window.crypto,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
  })
  ui = module.exports
  stop = ui.initializeLanguage()
})

afterEach(async () => {
  try {
    if (root) await act(async () => root.unmount())
  } finally {
    root = undefined
    stop()
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

// The workbench subscribes once above these components.
async function mount(Component, props) {
  const { window } = dom
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  function WorkbenchChild() {
    ui.useLanguage()
    return React.createElement(Component, props)
  }
  const main = window.document.querySelector('main')
  root = createRoot(main)
  await act(async () => root.render(React.createElement(WorkbenchChild)))
  return main
}

const reviewer = '請先在「設定 → 代理偏好」選擇代審模型。'
const unavailable = '原本選擇的模型已無法使用，請重新選擇。'

test('localizes native request and delivery failures without changing codes or retry text', async () => {
  const code = 'REVIEWER_NOT_CONFIGURED'
  const failure = Object.assign(new Error(code + ' · ' + reviewer), { code })
  const primary = Object.assign(new Error('private-route'), {
    code: 'MODEL_CHOICE_UNAVAILABLE',
    publicMessage: unavailable,
  })
  const cleanup = Object.assign(new Error('private-diagnostic'), { code: 'CLEANUP_FAILED' })
  const error = Object.freeze(publicFailure(new AggregateError([primary, cleanup])))
  const port = {
    request: vi.fn().mockRejectedValue(failure),
    deliver: vi.fn().mockResolvedValue({ ok: false, error }),
  }
  const bridge = ui.displayBridge(port)
  const pending = Object.freeze({
    inputId: 'draft',
    text: reviewer,
    selection: Object.freeze({ profile: null, model: 'fixture' }),
  })
  const change = {
    sessionId: 's',
    birth: 'a'.repeat(64),
    inputId: 'a',
    start: 2,
    expectedRevision: 2,
    policy: 'delegate',
  }
  for (const [lang, hint, message] of [
    [
      'en',
      'Choose a review model in Settings → Agent preferences first.',
      'The selected model is no longer available. Choose another model.',
    ],
    ['zh-Hans', '请先在“设置 → 代理偏好”选择代审模型。', '原先选择的模型已不可用，请重新选择。'],
    ['zh-Hant', reviewer, unavailable],
  ]) {
    ui.setLanguage(lang)
    await expect(bridge.request('approval/change', change)).rejects.toMatchObject({
      code,
      message: code + ' · ' + hint,
    })
    const response = await bridge.deliver('submit', { sessionId: 's', ...pending })
    expect(response).toEqual({
      ok: false,
      error: { code: 'MODEL_CHOICE_UNAVAILABLE', message, cleanupCode: 'CLEANUP_FAILED' },
    })
    expect(ui.refusedBeforeAdmission('submit', response)).toBe(true)
    expect(port.request).toHaveBeenLastCalledWith('approval/change', change)
    expect(port.deliver).toHaveBeenLastCalledWith('submit', { sessionId: 's', ...pending })
    expect(JSON.stringify(response)).not.toContain('private-')
  }
  expect(failure.message).toBe(code + ' · ' + reviewer)
})

test('preserves data and external diagnostics while translating host failures on a live bridge', async () => {
  let emit
  const off = vi.fn()
  const value = Object.freeze({ message: reviewer, text: unavailable })
  const external = Object.freeze(new Error('fixture · ' + reviewer))
  const fault = Object.freeze({
    type: 'fault',
    sessionId: 's',
    sequence: 1,
    code: 'MODEL_NOT_CONFIGURED',
    message: '請先在工作台選擇模型。',
  })
  const framed = new Error('MODEL_NOT_CONFIGURED · 請先在工作台選擇模型。 · CLEANUP_FAILED')
  const request = vi.fn().mockRejectedValue(framed)
  const submit = { sessionId: 's', inputId: 'draft', text: '設定' }
  const bridge = ui.displayBridge({
    onEvent(callback) {
      emit = callback
      return off
    },
    request,
    deliver: async () => ({ ok: true, value }),
  })
  const receive = vi.fn()
  const unsubscribe = bridge.onEvent(receive)
  const view = { sessionId: 's', sequence: 0 }
  for (const [lang, hint] of [
    ['en', 'Select a model in the workbench first.'],
    ['zh-Hans', '请先在工作台中选择模型。'],
  ]) {
    ui.setLanguage(lang)
    await expect(bridge.request('submit', submit)).rejects.toMatchObject({
      message: 'MODEL_NOT_CONFIGURED · ' + hint + ' · CLEANUP_FAILED',
    })
    emit(fault)
    expect(ui.applyNotice(view, receive.mock.lastCall[0]).issue).toBe('MODEL_NOT_CONFIGURED · ' + hint)
    emit({ type: 'host/disconnected', message: fault.message })
    expect(receive).toHaveBeenLastCalledWith({ type: 'host/disconnected', message: hint })
  }
  const event = Object.freeze({ type: 'assistant/chunk', ...value })
  emit(event)
  expect(receive).toHaveBeenLastCalledWith(event)
  request.mockResolvedValueOnce(value).mockRejectedValueOnce(external)
  await expect(bridge.request('open', { sessionId: 's' })).resolves.toEqual(value)
  await expect(bridge.deliver('submit', submit)).resolves.toEqual({ ok: true, value })
  await expect(bridge.request('open', { sessionId: 's' })).rejects.toBe(external)
  unsubscribe()
  expect(off).toHaveBeenCalledOnce()
})

test('refreshes approval choices, remaining restrictions and pending access in the active language', () => {
  for (const [language, choices, consent, pending] of [
    ['en', ['Require approval', 'Delegate approval', 'Full access'], 'separate consent', 'Pending verification'],
    ['zh-Hans', ['要求批准', '代我批准', '完全访问权限'], '另行授权', '待验证'],
    ['zh-Hant', ['要求核准', '代我核准', '完整存取權'], '另行授權', '待驗證'],
  ]) {
    ui.setLanguage(language)
    const modes = ['ask-changes', 'delegate', 'full-access'].map((policy) => ui.approvalDisplay(policy))
    expect(modes.map((mode) => mode.label)).toEqual(choices)
    expect(modes[2].description).toContain(consent)
    expect(ui.approvalDisplay('ask-changes', true).label).toBe(choices[2] + ' · ' + pending)
  }
})

// Deliberately give the model and the host the same catalogued reason.
const reason = '無法核對代審結果。'
test.each([
  {
    origin: 'model',
    review: { jobId: 'private-job', model: '設定', reason },
    en: 'Review model 設定 needs your decision · 無法核對代審結果。',
    hans: '代审模型 設定 请你决定 · 無法核對代審結果。',
  },
  {
    origin: 'host',
    review: { code: 'REVIEW_UNAVAILABLE', model: '設定', reason },
    en: 'Could not verify the review from 設定. Your decision is needed. REVIEW_UNAVAILABLE',
    hans: '无法确认 設定 的审核结果，请你决定。 REVIEW_UNAVAILABLE',
  },
])(
  'shows the $origin review message on a pending approval across languages',
  async ({ review, en, hans }) => {
    const decide = vi.fn()
    const item = {
      token: 'private-token',
      tool: 'read_file',
      effect: 'read',
      argumentsJson: '{"path":"檔案"}',
      source: { policy: 'delegate', workspace: '/fixture', review },
    }
    const main = await mount(ui.ApprovalRequest, { item, decide })
    const details = main.querySelector('details')
    details.open = true
    for (const [lang, expected, allow] of [
      ['en', en, 'Allow once'],
      ['zh-Hans', hans, '允许一次'],
    ]) {
      await act(async () => ui.setLanguage(lang))
      expect(main.querySelector('.neo-permission-body > p:last-of-type').textContent).toBe(expected)
      expect(main.querySelector('.neo-permission-allow').textContent).toBe(allow)
      expect(main.querySelector('details[open] pre').textContent).toBe(item.argumentsJson)
      expect(main.innerHTML).not.toContain('private-')
      expect(JSON.stringify(dom.window.localStorage)).not.toContain('private-')
    }
    expect(decide).not.toHaveBeenCalled()
    await act(async () => main.querySelector('.neo-permission-allow').click())
    expect(decide.mock.calls).toEqual([['private-token', 'allow', 'once']])
  },
)

test.each([
  ['edit_workspace_file', { path: '設定.js', version: 'x', oldText: '設定 > 500', newText: '設定 >= 500' },
    '.neo-change-preview', 'File version', '文件版本', '設定 >= 500'],
  ['apply_patch', { input: '*** Begin Patch\n*** Delete File: 設定.js\n*** End Patch' },
    '.neo-change-preview', 'One decision covers changes to 1 file.', '一次批准全部 1 个文件', '設定.js'],
  ['todo_write', { todos: [{ content: '設定', status: 'in_progress' }] },
    '.neo-preview-todos', 'In progress', '进行中', '設定'],
  ['run_command', { command: 'echo 設定', timeoutMs: 2500 },
    '.neo-approval-request', 'Timeout: 2.5 s', '超时：2.5 秒', 'echo 設定'],
])('localizes pending %s without translating the proposed content or deciding', async (tool, args, selector, en, hans, literal) => {
  const decide = vi.fn()
  const item = { tool, argumentsJson: JSON.stringify(args), source: { workspace: '/fixture' }, token: 'pending' }
  const main = await mount(ui.ApprovalRequest, { item, decide })
  for (const [lang, expected] of [['en', en], ['zh-Hans', hans]]) {
    await act(async () => ui.setLanguage(lang))
    expect(main.querySelector(selector).textContent).toContain(expected)
    expect(main.querySelector(selector).textContent).toContain(literal)
    expect(main.querySelector('.neo-permission-detail pre').textContent).toBe(item.argumentsJson)
    if (lang === 'en' && tool === 'run_command') {
      expect(main.querySelector('h3').textContent).toBe('Run this command?')
      expect(main.querySelector('.neo-command-impact').textContent).toContain('Not sandboxed.')
      expect(main.querySelector('footer').textContent).toContain('For this action only.')
    }
  }
  expect(decide).not.toHaveBeenCalled()
})

test('keeps computer control once-only and typed text verbatim in both translated previews', async () => {
  const decide = vi.fn()
  const text = '允許此次會話 {app} $&'
  const item = {
    tool: 'cua_control', effect: 'execute', repeatable: true, token: 'pending',
    source: { workspace: '/fixture' },
    argumentsJson: JSON.stringify({ action: 'typeText', appHandle: '應用程式', text }),
  }
  const main = await mount(ui.ApprovalRequest, { item, decide })
  for (const [language, title, warning, once] of [
    ['en', 'Allow the model to control this computer?', 'It can change the foreground app or send data. It is not read-only.', 'For this action only.'],
    ['zh-Hans', '允许模型控制这台电脑吗？', '可以更改桌面上的前台应用程序或发送数据，不再只是只读观察。', '仅限本次操作。'],
  ]) {
    await act(async () => ui.setLanguage(language))
    const preview = main.querySelector('.neo-control-approval')
    expect(main.querySelector('h3').textContent).toBe(title)
    expect(preview.textContent).toContain(warning)
    expect(preview.textContent).toMatch(language === 'en' ? /mouse.*keyboard/i : /鼠标.*键盘/)
    expect(main.querySelector('footer').textContent).toContain(once)
    expect([...preview.querySelectorAll('dd code')].map((node) => node.textContent)).toEqual([
      'typeText', '應用程式', JSON.stringify(text),
    ])
    expect(main.querySelectorAll('footer button')).toHaveLength(2)
    expect(main.querySelector('.neo-repeat-trigger')).toBeNull()
  }
  expect(decide).not.toHaveBeenCalled()
})

test('projects localized approval origins without exposing grant or reviewer metadata', () => {
  const history = approvalHistory()
  const turn = { inputId: 'a', start: 2 }
  const audit = [
    { kind: 'creating-grant', repeat: 'session', grant: 'private-grant', scope: 'private-scope' },
    { kind: 'consuming-grant', grant: 'private-grant', scope: 'private-scope' },
    { kind: 'delegated-decision', reason: 'private-reason', job: 'private-job' },
    { kind: 'host-attested-decision', binding: { callDigest: 'private-digest' } },
  ]
  const calls = ['grant', 'reuse', 'review', 'host', 'legacy'].map((id) => ({ id, name: 'read_file' }))
  const decisions = calls.map(({ id }) => ({
    type: 'tool/approval',
    ...turn,
    request: 3,
    callId: id,
    decision: 'allow',
  }))
  audit.forEach((row, i) => history.add({ ...decisions[i], ...row }))
  const records = [
    { revision: 3, fact: { type: 'tool/request', ...turn, calls } },
    ...decisions.map((fact, i) => ({ revision: i + 4, fact, approvalOrigin: history.take(fact) })),
  ]
  for (const [lang, label, titles] of [
    [
      'en',
      'Approval',
      [
        'Allowed matching actions in this window',
        'Used an earlier approval',
        'Approved by reviewer',
        'Approved',
      ],
    ],
    [
      'zh-Hans',
      '批准',
      ['已允许本窗口中的相同操作', '沿用此前的批准', '代审已批准', '已批准'],
    ],
  ]) {
    ui.setLanguage(lang)
    const rows = ui.timelineRows(records, [], true)
    const approvals = rows.filter((row) => row.kind === 'other')
    expect(approvals.map((row) => [row.label, row.title])).toEqual(
      titles.map((title) => [label, title + ' · read_file']),
    )
    expect(JSON.stringify([records, rows])).not.toContain('private-')
  }
})

test('localizes the continuation explanation and keeps the original diagnostic on replay', () => {
  const code = 'MODEL_CONTINUATION_MISMATCH'
  const records = [{ revision: 6, fact: { type: 'turn/failed', inputId: 'failure', start: 2, code } }]
  for (const [lang, text] of [
    ['en', 'The model couldn’t continue this turn. The record of earlier work has been preserved.'],
    ['zh-Hans', '模型无法继续本轮对话。已保留此前的工作记录。'],
    ['zh-Hant', '模型無法接續這個回合。已保留先前的工作紀錄。'],
  ]) {
    ui.setLanguage(lang)
    expect(ui.timelineRows(records, [], true)).toMatchObject([{ code, title: text + ' · ' + code }])
  }
})

test('explains a model binding change without rewriting the queued message', () => {
  const code = 'MODEL_BINDING_CHANGED'
  const inputId = 'queued'
  const binding = { model: 'fixture', fingerprint: 'private-route' }
  const records = [
    { revision: 1, fact: { type: 'input/admitted', inputId, text: unavailable, binding } },
    { revision: 2, fact: { type: 'turn/start', inputId } },
    { revision: 3, fact: { type: 'turn/failed', inputId, start: 2, component: 'model', code } },
  ]
  for (const [lang, message] of [
    ['en', 'The model settings have changed since this message was queued. It wasn’t sent to the model'],
    ['zh-Hans', '排队时使用的模型设置已更改，此消息未发送给模型'],
  ]) {
    ui.setLanguage(lang)
    const rows = ui.timelineRows(records)
    expect(rows).toMatchObject([
      { role: 'user', text: unavailable },
      { code, title: message + ' · ' + code, blockedBeforeModel: true, inputLabel: unavailable },
    ])
    expect(JSON.stringify(rows)).not.toContain(binding.fingerprint)
  }
})

test('localizes recorded tools and states while preserving identifiers, arguments and output', async () => {
  const name = 'read_official_docs'
  const args = Object.freeze({ url: 'https://127.0.0.1/fixture', find: '設定' })
  const output = '文件內容已變更，請從頭重新讀取。'
  const main = await mount(ui.ToolActivity, {
    name,
    args,
    output,
    resultReceived: true,
    isError: true,
    expanded: true,
    envelope: { token: 'private-tool-token' },
  })
  const names = [
    name,
    'read_saved_output',
    'start_project_shell',
    'start_project_command',
    'read_command_output',
  ]
  for (const [lang, status, labels] of [
    [
      'en',
      'Execution failed',
      [
        'Read official documentation',
        'Read saved output',
        'Run isolated command',
        'Run project command',
        'Read command output',
      ],
    ],
    [
      'zh-Hans',
      '执行失败',
      ['查阅官方文档', '读取此前的输出', '运行隔离命令', '执行项目指令', '读取指令输出'],
    ],
    ['zh-Hant', '執行失敗', ['查閱官方文件', '讀取先前輸出', '執行隔離指令', '執行專案指令', '讀取指令輸出']],
  ]) {
    await act(async () => ui.setLanguage(lang))
    expect(names.map(ui.toolLabel)).toEqual(labels)
    const sources = [
      'list_project_sources',
      'read_source_file',
      'find_source_files',
      'search_source_text',
      'list_source_directory',
      'create_source_file',
      'edit_source_file',
      'apply_source_patch',
    ]
    expect(sources.map(ui.toolLabel)).toEqual(
      {
        en: [
          'List project sources',
          'Read source file',
          'Find source files',
          'Search source text',
          'List source directory',
          'Create source file',
          'Edit source file',
          'Apply source changes',
        ],
        'zh-Hans': [
          '列出项目来源',
          '读取源文件',
          '查找源文件',
          '搜索源文件内容',
          '列出来源目录',
          '新建源文件',
          '编辑源文件',
          '应用来源更改',
        ],
        'zh-Hant': [
          '列出專案來源',
          '讀取來源檔案',
          '尋找來源檔案',
          '搜尋來源文字',
          '列出來源目錄',
          '新增來源檔案',
          '編輯來源檔案',
          '套用來源變更',
        ],
      }[lang],
    )
    expect(ui.toolLabel('設定')).toBe('設定')
    expect(main.querySelector('.neo-recorded-name').textContent).toBe(labels[0])
    expect(main.querySelector('[data-tool-state="failed"] .neo-recorded-status').textContent).toBe(status)
    expect(main.querySelector('code').textContent).toBe(name)
    expect(Array.from(main.querySelectorAll('pre'), (p) => p.textContent)).toEqual([
      JSON.stringify(args, null, 2),
      output,
    ])
    expect(main.innerHTML).not.toContain('private-tool-token')
  }
})

test('translates a slash command and send action without changing the route or payload', () => {
  for (const [lang, command, detail, label] of [
    ['en', 'Steer', 'Add just this message to the current turn', 'Steer the current turn'],
    ['zh-Hans', '引导', '仅将这条消息加入当前轮次', '引导当前回合'],
    ['zh-Hant', '引導', '只把這筆訊息帶入目前回合', '引導目前回合'],
  ]) {
    ui.setLanguage(lang)
    expect(ui.matchingSlash('/steer', 6, 6)).toEqual([['steer', command, detail]])
    expect(ui.resolveDelivery({ text: '/steer 設定' }, true, 'queue')).toMatchObject({
      kind: 'steer',
      label,
      text: '設定',
      typed: true,
    })
  }
})

test('keeps the scope of missing final receipts across language changes without refetching', async () => {
  const queries = []
  const sessionOptions = [
    { sessionId: 's', title: '設定', receipts: 1 },
    { sessionId: 't', title: '其他', receipts: 0 },
  ]
  const usage = { models: [], attempts: 0, comparableAttempts: 0 }
  const bridge = {
    onEvent: () => () => {},
    async request(method, params) {
      if (method === 'usage/cache-comparison') return { enabled: false, revision: 0 }
      if (method !== 'usage/overview') throw Error('Unexpected request ' + method)
      if (params.release) return true
      const { query } = params
      queries.push(query)
      const sessions = sessionOptions.filter((s) => !query.sessionId || query.sessionId === s.sessionId)
      return {
        period: 7,
        timeZone: 'UTC',
        filter: { from: '2026-03-01', through: '2026-03-07' },
        sessionId: query.sessionId,
        sessionOptions,
        sessions: sessions.map((s) => ({ ...s, usage })),
        providers: [],
        routes: [],
        days: [],
        usage,
        modelWork: { receipts: 0, unconfirmed: sessions.length },
      }
    },
  }
  const main = await mount(ui.UsageStatistics, { bridge, workspace: '/fixture' })
  const notes = () => main.querySelector('.neo-usage-notes').textContent
  expect(notes()).toBe('所選範圍有 2 筆背景工作尚無最終用量收據。')
  await act(async () => ui.setLanguage('en'))
  expect(notes()).toBe('Final usage is pending for 2 background jobs in this selection.')
  expect(main.querySelector('.neo-usage-breakdown [role="status"]').textContent).toBe(
    'No usage receipts in the selected range.',
  )
  await act(async () => ui.setLanguage('zh-Hans'))
  expect(notes()).toBe('所选范围中有 2 个后台任务尚无最终用量记录。')
  const scope = main.querySelector('select[aria-label="用量统计范围"]')
  await act(async () => {
    scope.value = 's'
    scope.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  expect(notes()).toBe('本会话中有 1 个后台任务尚无最终用量记录。')
  await act(async () => ui.setLanguage('en'))
  expect(notes()).toBe('Final usage is pending for 1 background job in this session.')
  expect(main.querySelector('select[aria-label="Usage scope"]').value).toBe('s')
  expect(scope.selectedOptions[0].textContent).toBe('設定 · s')
  await act(async () => ui.setLanguage('zh-Hant'))
  expect(notes()).toBe('本會話範圍有 1 筆背景工作尚無最終用量收據。')
  expect(queries).toEqual([{ period: 7 }, { period: 7, sessionId: 's' }])
})
