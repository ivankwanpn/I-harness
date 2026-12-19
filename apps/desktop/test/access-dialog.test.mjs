import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { hasLabel, label } from '@ih-neo/ui-language'
import { JSDOM } from 'jsdom'
import { expect, it } from 'vitest'

const html = readFileSync(new URL('../src/access-dialog.html', import.meta.url), 'utf8')
const preload = readFileSync(new URL('../src/access-preload.cjs', import.meta.url), 'utf8')
// Native labels are collected from the HTML by scripts/build.mjs, not the renderer plugin.
const keys = Array.from(html.matchAll(/ data-label>([^<]+)</g), (match) => match[1].trim())

it.each([
  [
    'zh-Hant',
    /系統帳戶權限.*連網.*讀寫工作區外的檔案/,
    '執行指令（run_command）和控制電腦（cua_control）仍會逐次詢問',
    /run_local_command.*可自動執行.*安裝軟體.*變更系統設定/,
    /提示注入.*遺失或洩露資料/,
  ],
  [
    'zh-Hans',
    /系统账户权限.*联网.*读写工作区外的文件/,
    '执行命令（run_command）和控制电脑（cua_control）仍会逐次询问',
    /run_local_command.*可自动执行.*安装软件.*更改系统设置/,
    /提示注入.*数据丢失或泄露/,
  ],
  [
    'en',
    /system account.*go online.*read or write files.*outside the workspace/,
    'Shell commands (run_command) and computer control (cua_control) still need approval every time',
    /run_local_command.*install software.*change system settings.*without prompting you/,
    /Prompt injection.*data loss or exposure/,
  ],
])(
  'distinguishes per-call approvals from automatic local commands before expanding details in %s',
  (language, scope, approvals, local, risk) => {
    const { window } = new JSDOM(html)
    const { document } = window
    try {
      const labels = Object.fromEntries(keys.map((key) => [key, label(language, key)]))
      const ipcRenderer = {
        once: (_, receive) => receive({}, { language, labels, folder: 'workspace', theme: 'dark' }),
        send() {},
      }
      runInNewContext(preload, { document, require: () => ({ ipcRenderer }) })
      const dialog = document.querySelector('[role="alertdialog"]')
      expect(dialog.getAttribute('aria-describedby')).toBe('description warning-text')
      expect(dialog.textContent).not.toMatch(/無須逐次|无需逐次|without asking each time|without additional prompts/)
      for (const hidden of dialog.querySelectorAll('[hidden]')) hidden.remove()
      const description = dialog.querySelector('#description').textContent
      expect(description).toMatch(scope)
      expect(description).toContain(approvals)
      expect(dialog.querySelector('ul').textContent).toMatch(local)
      expect(dialog.querySelector('#warning-text').textContent).toMatch(risk)
    } finally {
      window.close()
    }
  },
)

it('includes every native dialog label in the translation catalog', () => {
  for (const key of keys) expect(hasLabel(key), key).toBe(true)
})

it('allows long warnings to scroll independently of the buttons in short windows', () => {
  const { window } = new JSDOM(html)
  try {
    const body = window.document.querySelector('#body')
    const style = window.getComputedStyle(body)
    expect(style.overflowY).toBe('auto')
    expect(parseFloat(style.minHeight)).toBe(0)
    expect(body.querySelector('#warning-text')).not.toBeNull()
    expect(body.querySelector('#more').hidden).toBe(true)
    expect(window.document.querySelector('#body + footer #confirm')).not.toBeNull()
  } finally {
    window.close()
  }
})
