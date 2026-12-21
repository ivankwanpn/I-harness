import React, { useState } from 'react'
import {
  Brain,
  Bot,
  File,
  FileSearch,
  ListChecks,
  MessageCircle,
  NotebookText,
  Plus,
  ListTodo,
  BookOpen,
  Target,
  Network,
  Users,
  GitBranch,
} from 'lucide-react'
import { panelGlyph } from './PanelGlyphs.jsx'
import { turnAnchor } from './turn-locator.mjs'
import { agentAnchor } from './agent-tab.mjs'
import { sideAnchor } from './side-chat.mjs'
import { shellAnchor } from './command-activity.mjs'
import { uiText } from './ui-language.mjs'
const Globe = panelGlyph('globe'),
  SquareTerminal = panelGlyph('terminal')

export const panelTools = {
  changes: { label: '檢閱', Icon: panelGlyph('review'), shortcut: 'R' },
  browser: { label: '瀏覽器', Icon: Globe, shortcut: 'B' },
  terminal: { label: '終端機', Icon: SquareTerminal, shortcut: 'T' },
  files: { label: '開啟檔案', Icon: panelGlyph('folder'), shortcut: 'P' },
  context: { label: '上下文', Icon: Brain },
  instructions: { label: '指令來源', Icon: NotebookText },
  jobs: { label: '背景工作', Icon: ListChecks },
  todos: { label: '待辦清單', Icon: ListTodo },
  skills: { label: '專案技能', Icon: BookOpen },
  notes: { label: '工作區筆記', Icon: NotebookText },
  goal: { label: '會話目標', Icon: Target },
  services: { label: 'MCP 工具', Icon: Network },
  language: { label: '語言服務', Icon: Network },
  relations: { label: '相關會話', Icon: GitBranch },
  outputs: { label: '工具輸出', Icon: FileSearch },
  'model-work': { label: '子會話與歷史摘要', Icon: Users },
}
export const launchers = ['changes', 'browser', 'terminal', 'files']
export function tabInfo(key, tabs, title) {
  if (panelTools[key]) return panelTools[key]
  if (key.startsWith('new:')) return { label: '新增分頁', Icon: Plus }
  if (key.startsWith('picker:')) return panelTools.files
  if (key.startsWith('output:'))
    return { label: /^#\d+$/.test(title) ? '輸出 · ' + title : title || '工具輸出', Icon: FileSearch }
  if (key.startsWith('job:')) return { label: title || '收據 · ' + key.slice(-8), Icon: ListChecks }
  const shell = shellAnchor(key)
  if (shell) return { label: uiText('背景命令') + ' · ' + shell.id.slice(-6), Icon: SquareTerminal }
  if (sideAnchor(key)) return { label: title || uiText('側邊對話'), Icon: MessageCircle }
  const agent = agentAnchor(key)
  if (agent) return agent.type === 'task'
    ? { label: title || '共享任務', Icon: ListChecks }
    : { label: title || '子代理', Icon: Bot }
  if (turnAnchor(key)) {
    const peers = tabs.filter((item) => turnAnchor(item))
    const suffix = title?.split('/').at(-1) || (peers.length > 1 ? peers.indexOf(key) + 1 : '')
    return { label: suffix ? uiText('回合變更 · {file}', { file: suffix }) : uiText('回合變更'), Icon: panelTools.changes.Icon }
  }
  if (key.startsWith('source:'))
    return { label: title || '來源 · ' + key.slice(7).split('.')[0], Icon: FileSearch }
  if (key.startsWith('browser:')) return { label: title || '新增分頁', Icon: Globe }
  if (key.startsWith('terminal:')) {
    const peers = tabs.filter((item) => item.startsWith('terminal:'))
    return { label: peers.length > 1 ? '終端機 ' + (peers.indexOf(key) + 1) : '終端機', Icon: SquareTerminal }
  }
  const path = key.slice(5),
    name = path.split('/').at(-1)
  const repeated = tabs.some(
    (other) => other !== key && other.startsWith('file:') && other.slice(5).split('/').at(-1) === name,
  )
  return { label: repeated ? path : name, Icon: File }
}
export function PanelLaunchers({ choose, recent, reopen, tabs }) {
  const [all, setAll] = useState(false)
  return (
    <div className="neo-launch-page">
      <div className="neo-launch-list">
        {launchers
          .filter((key) => key !== 'changes' || !tabs.includes(key))
          .map((key) => {
            const { Icon, label, shortcut } = panelTools[key]
            return (
              <button
                type="button"
                className="neo-launch-row"
                key={key}
                aria-keyshortcuts={'Control+Alt+' + shortcut}
                onClick={() => choose(key)}
              >
                <span>
                  <Icon size={16} />
                  {label}
                </span>
                <span className="neo-keys" aria-hidden="true">
                  <kbd>CTRL</kbd>
                  <kbd>ALT</kbd>
                  <kbd>{shortcut}</kbd>
                </span>
              </button>
            )
          })}
        {recent.length > 0 && (
          <section className="neo-recent-tabs" aria-label="最近關閉">
            <h3>最近關閉</h3>
            {(all ? recent : recent.slice(0, 5)).map((entry, i) => {
              const { Icon, label } = tabInfo(entry.key, [], entry.label)
              return (
                <button
                  type="button"
                  key={entry.key}
                  className="neo-recent-tab"
                  onClick={() => reopen(entry.key)}
                >
                  <span>
                    <Icon size={15} />
                    {entry.key.startsWith('file:') ? entry.key.slice(5) : label}
                  </span>
                  {i === 0 && <small>Ctrl+Shift+T</small>}
                </button>
              )
            })}
            {!all && recent.length > 5 && (
              <button type="button" className="neo-show-more" onClick={() => setAll(true)}>
                顯示更多
              </button>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
