import React, { useId, useRef, useState } from 'react'
import { ChevronDown, GitBranch } from 'lucide-react'
import { ui } from './ui-language.mjs'

// Literal command starters only. The user supplies paths, messages and branch
// names at the shell prompt. Never paste a line ending or repository data.
const groups = [
  ['查看狀態', ['git status -sb', 'git diff', 'git diff --staged', 'git log --oneline -20']],
  ['暫存與提交', ['git add -- ', 'git add -p', 'git restore --staged -- ', 'git commit -m ']],
  [
    '分支與工作樹',
    ['git branch -vv', 'git switch ', 'git switch -c ', 'git worktree list', 'git worktree add '],
  ],
  ['遠端同步', ['git remote -v', 'git fetch', 'git pull --ff-only', 'git push']],
  ['初始化儲存庫', ['git init']],
]

export function GitCommands({ insert }) {
  const [open, toggle] = useState(false)
  const id = useId()
  const trigger = useRef(null)
  return (
    <div
      className="neo-git-commands"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) toggle(false)
      }}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          toggle(false)
          trigger.current?.focus()
        }
      }}
    >
      <button
        ref={trigger}
        className="neo-action"
        type="button"
        aria-label="Git 指令"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => toggle(!open)}
      >
        <GitBranch size={13} /> Git <ChevronDown size={12} />
      </button>
      {open && (
        <div className="ih-menu-surface neo-git-list" id={id}>
          <p>選取後貼到目前終端機，按 Enter 才執行。</p>
          {groups.map(([title, commands]) => (
            <section key={title} aria-label={ui(title)}>
              <strong>{ui(title)}</strong>
              {commands.map((command) => (
                <button
                  key={command}
                  className="ih-menu-item"
                  type="button"
                  onClick={() => {
                    toggle(false)
                    insert(command)
                  }}
                >
                  <code>{command}</code>
                  {command.endsWith(' ') && <span aria-hidden="true">…</span>}
                </button>
              ))}
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
