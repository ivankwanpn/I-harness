import React, { useEffect, useRef, useState } from 'react'
import { CaseSensitive, Regex, Search, Square } from 'lucide-react'
import { isMenuKey } from './RowMenu.jsx'

const reasonText = {
  binary: '二進位檔',
  invalidUtf8: '非 UTF-8 檔案',
  unreadable: '無法讀取的檔案',
  changed: '已變動的檔案',
  longLines: '過長的行',
}

export function FileContentSearch({ bridge, sessionId, choose, selected, originalName, rowMenu }) {
  const [pattern, setPattern] = useState(originalName?.name ?? ''),
    [glob, setGlob] = useState('')
  const [regex, setRegex] = useState(false),
    [sensitive, setSensitive] = useState(true)
  const [page, setPage] = useState(null),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('')
  const active = useRef(null)
  const [progress, setProgress] = useState(null)
  useEffect(
    () =>
      bridge.onEvent((event) => {
        if (
          event.type === 'file-search/progress' &&
          event.sessionId === sessionId &&
          event.searchId === active.current
        )
          setProgress(event.progress)
      }),
    [bridge, sessionId],
  )
  function cancel() {
    const id = active.current
    active.current = null
    if (id) void bridge.request('cancelFileSearch', { sessionId, searchId: id }).catch(() => {})
  }
  useEffect(() => () => cancel(), [bridge, sessionId])
  function edit(set, value) {
    cancel()
    setBusy(false)
    setPage(null)
    setNotice('')
    set(value)
  }
  async function run(previous) {
    cancel()
    const id = crypto.randomUUID()
    active.current = id
    setBusy(true)
    setNotice('')
    setProgress(null)
    if (!previous) setPage(null)
    try {
      const result = await bridge.request('searchFileText', {
        sessionId,
        searchId: id,
        ...(originalName && { revision: originalName.revision }),
        query: {
          pattern,
          regex,
          caseSensitive: sensitive,
          glob,
          ...(previous && { cursor: previous.nextCursor }),
        },
      })
      if (active.current !== id) return
      if (originalName && (result.source !== 'proposal' || result.revision !== originalName.revision))
        throw Error('無法核對這份改名提交的搜尋結果。')
      const skipped = { ...result.skipped }
      if (previous) for (const key of Object.keys(skipped)) skipped[key] += previous.skipped[key]
      setPage({
        ...result,
        skipped,
        matches: previous ? [...previous.matches, ...result.matches] : result.matches,
      })
    } catch (error) {
      if (active.current === id) {
        setNotice(
          error.message.includes('STALE_SEARCH_CURSOR')
            ? '檔案清單、版本或查詢已改變。請重新搜尋。'
            : error.message,
        )
        if (error.message.includes('STALE_SEARCH_CURSOR')) setPage(null)
      }
    } finally {
      if (active.current === id) {
        active.current = null
        setBusy(false)
      }
    }
  }
  const omitted = page && [
    ...Object.entries(page.skipped)
      .filter(([, n]) => n)
      .map(([k, n]) => reasonText[k] + ' ' + n),
    ...(page.unreadableDirectories ? ['無法讀取的目錄 ' + page.unreadableDirectories] : []),
    ...(page.skippedNames ? ['無法列出的路徑 ' + page.skippedNames] : []),
  ]
  return (
    <div className="neo-content-search">
      {originalName ? (
        <div className="neo-original-name-search">
          <button
            type="button"
            className="neo-action"
            onClick={() => {
              if (busy) {
                cancel()
                setBusy(false)
                setNotice('已停止搜尋。')
              } else void run(null)
            }}
          >
            {busy ? '停止搜尋舊名稱' : '在改名提交搜尋舊名稱'}
          </button>
          <small>
            在這筆提交中逐行查找 <code>{pattern}</code> 的原字串，包含註解及字串。未涵蓋外部專案。
          </small>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (pattern) void run(null)
          }}
        >
          <label className="neo-tree-search">
            <input
              type="search"
              autoFocus
              aria-label="搜尋檔案內容"
              placeholder="搜尋檔案內容"
              value={pattern}
              onChange={(e) => edit(setPattern, e.target.value)}
            />
          </label>
          <div className="neo-content-options">
            <button
              type="button"
              className="neo-icon"
              aria-label="區分大小寫"
              title="區分大小寫"
              aria-pressed={sensitive}
              onClick={() => edit(setSensitive, !sensitive)}
            >
              <CaseSensitive size={15} />
            </button>
            <button
              type="button"
              className="neo-icon"
              aria-label="規則運算式"
              title="規則運算式（RE2）"
              aria-pressed={regex}
              onClick={() => edit(setRegex, !regex)}
            >
              <Regex size={14} />
            </button>
            {busy ? (
              <button
                type="button"
                className="neo-icon"
                aria-label="停止內容搜尋"
                title="停止搜尋"
                onClick={() => {
                  cancel()
                  setBusy(false)
                  setNotice('已停止搜尋。')
                }}
              >
                <Square size={12} />
              </button>
            ) : (
              <button
                type="submit"
                className="neo-icon"
                aria-label="執行內容搜尋"
                title="搜尋"
                disabled={!pattern}
              >
                <Search size={15} />
              </button>
            )}
          </div>
          <details>
            <summary>檔案範圍</summary>
            <label className="neo-tree-search">
              <input
                aria-label="檔案路徑篩選"
                placeholder="例如 **/*.ts"
                value={glob}
                onChange={(e) => edit(setGlob, e.target.value)}
              />
            </label>
          </details>
        </form>
      )}
      {notice && <p role="status">{notice}</p>}
      {busy && (
        <small role="status">
          {progress ? '此頁已檢查 ' + progress.filesScanned + ' 個檔案' : '正在搜尋…'}
        </small>
      )}
      {page && (
        <>
          <small role="status" title={page.revision}>
            {page.source === 'proposal' ? 'Git 提案 ' + page.revision.slice(0, 8) : '工作區'} ·{' '}
            {page.nextCursor ? '已顯示 ' : ''}
            {page.matches.length} 個符合行
          </small>
          {omitted.length > 0 && <small>部分內容略過 · {omitted.join('、')}</small>}
          <div className="neo-content-hits" aria-label="檔案內容搜尋結果">
            {page.matches.map((hit) => (
              <button
                type="button"
                data-source-hit={hit.line}
                aria-current={
                  selected?.path === hit.path &&
                  selected.version === hit.version &&
                  selected.offset === hit.offset
                    ? 'location'
                    : undefined
                }
                key={hit.path + '\0' + hit.line}
                title={hit.path + ' · ' + hit.version}
                aria-haspopup={rowMenu ? 'menu' : undefined}
                onContextMenu={event => rowMenu?.(event, hit, page.revision, hit)}
                onKeyDown={event => {
                  if (rowMenu && isMenuKey(event)) rowMenu(event, hit, page.revision, hit)
                }}
                onClick={() => choose(hit.path, page.revision, false, hit)}
              >
                <strong>
                  {hit.path}
                  <span>
                    :{hit.line}:{hit.column}
                  </span>
                </strong>
                <code>{hit.preview}</code>
              </button>
            ))}
            {page.nextCursor && (
              <button type="button" className="neo-show-more" disabled={busy} onClick={() => run(page)}>
                繼續搜尋
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
