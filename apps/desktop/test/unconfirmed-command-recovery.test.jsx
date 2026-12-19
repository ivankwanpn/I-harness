import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { rendererLanguage } from '../scripts/renderer-language.mjs'
import { ToolActivity } from '../src/RecordedTool.jsx'

const app = fileURLToPath(new URL('../', import.meta.url))
const entry = `export { UnconfirmedRecovery } from './renderer.jsx'`
const retainedStub = `
  const component = () => null
  export { component as ComposerSurface, component as TitleBar, component as Timeline, component as SearchInput, component as SettingsDialog, component as LightweightDiffPreview }
  export const listenForegroundEscape = () => () => {}
  export const groupActivities = () => []
`
const clientStub = `export function createRoot() { return { render() {}, unmount() {} } }`

let script, dom, ui, root

beforeAll(async () => {
  const { outputFiles } = await build({
    absWorkingDir: app,
    stdin: { contents: entry, resolveDir: path.join(app, 'src') },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'chrome130',
    loader: { '.css': 'empty', '.ttf': 'empty' },
    external: ['react', 'lucide-react'],
    plugins: [
      rendererLanguage(app),
      {
        name: 'stub-renderer-mount-and-retained-ui',
        setup(builder) {
          builder.onResolve({ filter: /^react-dom\/client$/ }, () => ({
            path: 'react-dom/client',
            namespace: 'stub-client',
          }))
          builder.onLoad({ filter: /.*/, namespace: 'stub-client' }, () => ({
            contents: clientStub,
            loader: 'js',
          }))
          builder.onResolve({ filter: /^\.\.\/build\/retained\.mjs$/ }, () => ({
            path: 'retained',
            namespace: 'stub-retained',
          }))
          builder.onLoad({ filter: /.*/, namespace: 'stub-retained' }, () => ({
            contents: retainedStub,
            loader: 'js',
          }))
        },
      },
    ],
  })
  const output = outputFiles.find((file) => file.path.endsWith('.js') || file.path === '<stdout>')
  expect(output, 'renderer bundle JavaScript output').toBeDefined()
  script = new Script(output.text)
})

beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'http://127.0.0.1/' })
  const { window } = dom
  window.HTMLCanvasElement.prototype.getContext = () => null
  const module = { exports: {} }
  script.runInNewContext({
    module,
    require: createRequire(import.meta.url),
    window,
    self: window,
    document: window.document,
    navigator: window.navigator,
    location: window.location,
    localStorage: window.localStorage,
    crypto: globalThis.crypto,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  })
  ui = module.exports
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(window.document.querySelector('main'))
})

afterEach(async () => {
  try {
    await act(async () => root?.unmount())
  } finally {
    root = undefined
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

async function show(element) {
  await act(async () => root.render(element))
  return dom.window.document.querySelector('main')
}

const button = (main, label) =>
  Array.from(main.querySelectorAll('button')).find((candidate) => candidate.textContent.trim() === label)

it('renders run_command recovery with escaped bounded command, actionable guidance and existing actions', async () => {
  const command = 'echo "<img src=x onerror=alert(1)>" && echo "<script>alert(1)</script>"'
  const unconfirmed = {
    inputId: 'turn-1',
    start: 1,
    tool: {
      name: 'run_command',
      callId: 'call-7',
      request: 2,
      revision: 3,
      code: 'COMMAND_CLEANUP_UNCONFIRMED',
      command,
      resultAnchor: '3.result-digest',
      requestAnchor: '2.request-digest',
      ref: 'ro1.result',
    },
  }
  const onJump = vi.fn(),
    onOpenOutput = vi.fn(),
    onAcknowledge = vi.fn()
  const main = await show(
    <ui.UnconfirmedRecovery
      unconfirmed={unconfirmed}
      sessionId="session-1"
      birth="birth-1"
      onJump={onJump}
      onOpenOutput={onOpenOutput}
      onAcknowledge={onAcknowledge}
    />,
  )
  const card = main.querySelector('.neo-alert.neo-effect-review .neo-uncertain-tool')
  expect(card).toBeTruthy()
  const text = card.textContent
  expect(text).toContain('外部操作結果待確認')
  expect(text).toContain('run_command · 呼叫 call-7 · 請求 #2')
  expect(text).toContain('原請求指令 ' + command)
  expect(card.querySelector('img')).toBeNull()
  expect(card.querySelector('script')).toBeNull()
  expect(Array.from(card.querySelectorAll('code')).at(-1).textContent).toBe(command)
  expect(text).toContain('指令可能已執行，或仍有衍生的子程序在背景執行。')
  expect(text).toContain('請先檢查系統程序、工作區檔案及已保存的輸出，核對實際結果。')
  expect(text).toContain('確認只會結束本回合，不會重送指令、終止仍在執行的程序或啟動佇列中的工作。')
  expect(text).not.toContain('工具已送出，可能已生效。')

  await act(async () => button(main, '查看送出的請求').click())
  expect(onJump.mock.calls).toEqual([
    [{ sessionId: 'session-1', anchor: '2.request-digest', expectedBirth: 'birth-1' }],
  ])
  await act(async () => button(main, '查看這次呼叫的紀錄').click())
  expect(onOpenOutput.mock.calls).toEqual([[{ ref: 'ro1.result', revision: 3 }]])
  await act(async () => button(main, '我已核對，結束本回合').click())
  expect(onAcknowledge).toHaveBeenCalledOnce()
})

it('keeps the generic recovery wording and target/version details for other tools and plain interruptions', async () => {
  const onJump = vi.fn(),
    onOpenOutput = vi.fn(),
    onAcknowledge = vi.fn()
  const unconfirmed = {
    inputId: 'turn-1',
    start: 1,
    tool: {
      name: 'held_change',
      callId: 'change-7',
      request: 3,
      revision: 5,
      code: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN',
      target: 'entry.ts',
      version: 'recorded-v1',
      resultAnchor: '5.result-digest',
      requestAnchor: '3.request-digest',
      ref: 'ro1.result',
    },
  }
  const main = await show(
    <ui.UnconfirmedRecovery
      unconfirmed={unconfirmed}
      sessionId="session-1"
      birth="birth-1"
      onJump={onJump}
      onOpenOutput={onOpenOutput}
      onAcknowledge={onAcknowledge}
    />,
  )
  const text = main.querySelector('.neo-uncertain-tool').textContent
  expect(text).toContain('原請求目標 entry.ts')
  expect(text).toContain('原請求版本 recorded-v1')
  expect(text).toContain(
    '工具已送出，可能已生效。請先核對外部結果。確認只會結束本回合，不會重送這個呼叫或啟動佇列。',
  )
  expect(text).not.toContain('原請求指令')
  expect(text).not.toContain('指令可能已執行')

  const plain = await show(
    <ui.UnconfirmedRecovery
      unconfirmed={{ inputId: 'turn-1', start: 1 }}
      sessionId="session-1"
      birth="birth-1"
      onJump={onJump}
      onOpenOutput={onOpenOutput}
      onAcknowledge={onAcknowledge}
    />,
  )
  expect(plain.querySelector('.neo-effect-review')).toBeNull()
  expect(plain.querySelector('.neo-uncertain-tool')).toBeNull()
  expect(plain.querySelector('.neo-alert').textContent).toBe(
    '這個視窗無法確認前一回合的結果。確認此回合已中斷',
  )
  await act(async () => button(plain, '確認此回合已中斷').click())
  expect(onAcknowledge).toHaveBeenCalledTimes(1)
})

it('shows the unknown wait state as 結果未知 rather than an execution failure', async () => {
  const main = await show(
    <ToolActivity
      name="run_command"
      args={{ command: 'npm run build' }}
      output="COMMAND_CLEANUP_UNCONFIRMED · cleanup-unconfirmed"
      resultReceived
      waitState="unknown"
    />,
  )
  const row = main.querySelector('.tool-activity[data-tool-state="unknown"]')
  expect(row).toBeTruthy()
  expect(row.querySelector('.neo-recorded-status').textContent).toBe('結果未知')
  expect(row.textContent).not.toContain('執行失敗')
})
