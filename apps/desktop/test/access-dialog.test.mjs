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
    /改檔.*執行指令.*控制電腦不再逐次詢問/,
    /沒有沙箱隔離.*安裝軟體.*變更系統設定.*主代理.*內建測試/,
    /應用程式.*滑鼠.*鍵盤.*另行授權/,
    /刪除或外傳資料.*本會話.*重開.*撤回/,
  ],
  [
    'zh-Hans',
    /系统账户.*联网.*读写工作区外的文件/,
    /修改文件.*执行命令.*控制电脑.*不再逐次询问/,
    /没有沙箱隔离.*安装软件.*更改系统设置.*主代理.*内置测试/,
    /应用.*鼠标.*键盘.*另行授权/,
    /删除或外传数据.*本会话.*重新打开.*撤回/,
  ],
  [
    'en',
    /system account.*network.*files outside the workspace/i,
    /edits.*commands.*computer control no longer require approval for each action/i,
    /outside a sandbox.*install software.*change system settings.*lead.*built-in tests/i,
    /apps.*mouse.*keyboard.*separate consent/i,
    /deleting or sharing data.*this chat.*reopening.*revoke/i,
  ],
])(
  'explains automatic commands, separate device consent and revocation before expanding details in %s',
  (language, scope, approvals, local, consent, risk) => {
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
      expect(document.activeElement).toBe(dialog.querySelector('#cancel'))
      expect(dialog.getAttribute('aria-describedby')).toBe('description control-consent warning-text')
      expect(dialog.textContent).not.toMatch(/仍會逐次詢問|仍会逐次询问|still need approval every time/)
      const more = dialog.querySelector('#more')
      expect(more.hidden).toBe(true)
      expect(more.textContent).toMatch(/run_command.*run_local_command.*cua_control/)
      more.remove()
      const description = dialog.querySelector('#description').textContent
      expect(description).toMatch(scope)
      expect(description).toMatch(approvals)
      expect(dialog.querySelector('ul').textContent).toMatch(local)
      expect(dialog.querySelector('#control-consent').textContent).toMatch(consent)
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
