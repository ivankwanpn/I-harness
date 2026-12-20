import React, { useMemo, useState } from 'react'
import { Check, ChevronRight, GitBranch, Search } from 'lucide-react'

const conflicts = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])
const change = { A: '新增', D: '刪除', M: '修改', R: '重新命名', C: '複製', T: '類型變更' }
const sections = {
  conflicts: '合併衝突',
  unstaged: '未暫存',
  staged: '已暫存',
  untracked: '未追蹤',
  ignored: '已忽略',
}

// Git porcelain v1 with --branch. Keep quoted paths and renames intact as
// display text. A presentation string must never become a filesystem target.
export function parseGitStatus(text, entries) {
  if (typeof text !== 'string' || !text.startsWith('## ') || text.includes('\0')) return null
  const [heading, ...lines] = text.replace(/\r?\n$/, '').split(/\r?\n/)
  if (heading.length === 3) return null
  const rows = []
  for (const [index, line] of lines.entries()) {
    const start = rows.length
    const code = line.slice(0, 2)
    const path = line.slice(3)
    if (!path || line[2] !== ' ' || code === '  ') return null
    if (conflicts.has(code)) rows.push({ group: 'conflicts', label: '未合併', path })
    else if (code === '??') rows.push({ group: 'untracked', label: '未追蹤', path })
    else if (code === '!!') rows.push({ group: 'ignored', label: '已忽略', path })
    else {
      if (!/^[ MADRCT]{2}$/.test(code)) return null
      if (code[0] !== ' ') rows.push({ group: 'staged', label: change[code[0]], status: code[0], path })
      if (code[1] !== ' ') rows.push({ group: 'unstaged', label: change[code[1]], status: code[1], path })
    }
    const entry = entries?.[index]
    if (entry?.display === line && typeof entry.path === 'string' && entry.path)
      for (let i = start; i < rows.length; i++) rows[i].target = entry.path
  }
  return { branch: heading.slice(3), rows, count: lines.length }
}

export function GitStatus({ text, entries, onView, openFile }) {
  const data = useMemo(() => parseGitStatus(text, entries), [text, entries])
  const [filter, setFilter] = useState('')
  const [limit, setLimit] = useState(120)
  const raw = <pre className="neo-git-status" dir="ltr" tabIndex={0}>{text}</pre>
  if (!data) return raw
  const query = filter.trim().toLowerCase()
  const rows = data.rows.filter(({ path }) => path.toLowerCase().includes(query))
  const shown = rows.slice(0, limit)
  return (
    <div className="neo-git-overview">
      <div className="neo-git-branch">
        <GitBranch size={14} aria-hidden="true" />
        <bdi dir="ltr" title={data.branch}>{data.branch}</bdi>
        <span>變更 <strong>{data.count}</strong></span>
      </div>
      {(data.count > 8 || filter) && (
        <label className="neo-tree-search">
          <Search size={14} aria-hidden="true" />
          <input type="search" aria-label="篩選變更檔案" placeholder="篩選檔案" value={filter}
            onChange={(event) => { setFilter(event.target.value); setLimit(120) }} />
        </label>
      )}
      {!data.count ? (
        <p className="neo-git-clean"><Check size={14} aria-hidden="true" />工作區沒有變更</p>
      ) : !shown.length ? (
        <p role="status">找不到符合的檔案。</p>
      ) : Object.entries(sections).map(([key, title]) => {
        const group = shown.filter((row) => row.group === key)
        if (!group.length) return null
        const link = onView && (key === 'staged' || key === 'unstaged')
        const heading = <>{title}<span>{rows.filter((row) => row.group === key).length}</span></>
        return (
          <section key={key} data-change-group={key} aria-label={title}>
            {link ? (
              <button type="button" onClick={() => onView(key)}>
                {heading}<ChevronRight size={13} aria-hidden="true" />
              </button>
            ) : <h4>{heading}</h4>}
            <ul>
              {group.map(({ path, label, status, target }, index) => {
                const contents = <><bdi dir="ltr">{path}</bdi>
                  {key !== 'untracked' && key !== 'ignored' && <small>{label}</small>}</>
                const usable = target && (link || (openFile && ['untracked', 'conflicts'].includes(key)))
                return (
                  <li key={index} data-state={key === 'conflicts' ? 'conflict' : status}>
                    {usable ? (
                      <button type="button" className="neo-git-path" title={target}
                        onClick={() => link ? onView(key, target) : openFile(target)}>
                        {contents}
                      </button>
                    ) : contents}
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
      {rows.length > limit && (
        <button type="button" onClick={() => setLimit(limit + 120)}>顯示更多變更</button>
      )}
      <details><summary>{entries ? '文字清單' : '原始 Git 輸出'}</summary>{raw}</details>
    </div>
  )
}
