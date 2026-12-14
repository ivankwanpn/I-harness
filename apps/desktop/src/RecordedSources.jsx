import { uiText } from './ui-language.mjs'
import React, { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ExternalLink, FileText, Search } from 'lucide-react'
import { MatchedText } from './SidebarFiles.jsx'
import { sourceScope } from './source-tab.mjs'

const chooseKey = (item) => item.receipt + ':' + item.index
const where = (item) =>
  (item.sourceName ? item.sourceName + ' / ' : '') +
  item.path +
  (item.line ? ':' + item.line + ':' + item.column : '')
function sourceNote(note) {
  if (note.unavailable) return '這筆工具紀錄未包含可定位的版本。'
  return [
    note.sourceName,
    '「' + note.pattern + '」',
    note.project && '分析範圍 · ' + note.project,
    note.empty && '這一頁沒有命中',
    note.omitted && '部分內容已略過',
    note.continued && '當時仍有後續搜尋頁',
  ]
    .filter(Boolean)
    .join(' · ')
}
export function RecordedSources({ bridge, sessionId, tab, store, openCurrent }) {
  const scope = sourceScope(tab)
  const saved = useRef(store.sourcePosition(tab))
  const [cursor, setCursor] = useState(() => saved.current?.cursor ?? null)
  const [page, setPage] = useState(null),
    [selected, select] = useState(null),
    [error, setError] = useState('')
  const back = useRef([])
  useEffect(() => {
    let mounted = true
    const requestId = crypto.randomUUID()
    setPage(null)
    select(null)
    setError('')
    bridge
      .request('source/list', { sessionId, requestId, ...scope, ...(cursor && { cursor }) })
      .then((result) => {
        if (!mounted) return
        setPage({ ...result, cursor })
        const choice =
          result.items.find(
            (i) => i.receipt === saved.current?.receipt && i.index === saved.current?.index,
          ) ?? result.items[0]
        if (choice) select(choice)
      })
      .catch((e) => {
        if (mounted) setError(e.message)
      })
    return () => {
      mounted = false
      void bridge.request('source/cancel', { sessionId, requestId }).catch(() => {})
    }
  }, [bridge, sessionId, tab, cursor])
  useEffect(() => {
    if (selected && page?.cursor === cursor) {
      const basename = selected.path.split(/[\\/]/).at(-1)
      saved.current = {
        receipt: selected.receipt,
        index: selected.index,
        cursor,
        label:
          (selected.sourceName ? selected.sourceName + ' / ' : '') +
          basename +
          (selected.line
            ? ':' + selected.line
            : (scope.focus?.offset ?? selected.offset)
              ? ' · byte ' + (scope.focus?.offset ?? selected.offset)
              : ''),
        shortVersion: selected.version.slice(0, 8),
      }
      store.rememberSource(tab, saved.current)
    }
  }, [selected, page, cursor, store, tab, scope.focus?.offset])
  const showList = page && (page.items.length > 1 || page.next || cursor)
  return (
    <section className="neo-recorded-sources" aria-label="本回合已提交的程式碼來源">
      {error ? (
        <p role="alert">{error}</p>
      ) : !page ? (
        <small role="status">正在讀取來源紀錄…</small>
      ) : (
        <>
          {showList && (
            <div className="neo-recorded-list">
              <div aria-label="已記錄的來源位置" className="neo-recorded-entries">
                {page.items.map((item) => (
                  <button
                    type="button"
                    key={chooseKey(item)}
                    data-recorded-item={chooseKey(item)}
                    aria-current={
                      selected && chooseKey(selected) === chooseKey(item) ? 'location' : undefined
                    }
                    onClick={() => select((prev) => ({ ...item, sequence: (prev?.sequence ?? 0) + 1 }))}
                    title={where(item) + ' · 紀錄 ' + item.receipt.split('.')[0]}
                  >
                    {item.tool !== 'read_file' ? <Search size={14} /> : <FileText size={14} />}
                    <span>
                      <strong>{where(item)}</strong>
                      <small>
                        {item.tool !== 'read_file'
                          ? (item.tool.endsWith('_references') ? '符號引用 · ' : '') + item.preview
                          : '讀取時的原文 · byte ' + item.offset + ' · ' + item.bytes + ' bytes'}
                      </small>
                    </span>
                  </button>
                ))}
              </div>
              {(cursor || page.next) && (
                <div className="neo-recorded-paging">
                  {cursor && (
                    <button type="button" onClick={() => setCursor(back.current.pop() ?? null)}>
                      <ArrowLeft size={13} />
                      {back.current.length ? '上一頁' : '回到開頭'}
                    </button>
                  )}
                  {page.next && (
                    <button
                      type="button"
                      onClick={() => {
                        back.current.push(cursor)
                        setCursor(page.next)
                      }}
                    >
                      下一頁
                      <ArrowRight size={13} />
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          {!!page.notes.length && (
            <div className="neo-recorded-notes" role="status">
              {page.notes.map((note) => (
                <p key={note.receipt}>{sourceNote(note)}</p>
              ))}
            </div>
          )}
          {!page.items.length && !page.notes.length && (
            <small role="status">
              {page.next ? '本頁沒有來源位置，可繼續翻頁。' : '這段紀錄沒有可開啟的程式碼來源。'}
            </small>
          )}
          {selected && (
            <RecordedFile
              key={chooseKey(selected) + ':' + (selected.sequence ?? 0)}
              bridge={bridge}
              sessionId={sessionId}
              scope={scope}
              item={selected}
              openCurrent={openCurrent}
            />
          )}
        </>
      )}
    </section>
  )
}
function RecordedFile({ bridge, sessionId, scope, item, openCurrent }) {
  const [file, setFile] = useState(null),
    [busy, setBusy] = useState(true),
    [error, setError] = useState('')
  const generation = useRef(0),
    pending = useRef(false)
  const [requestId] = useState(() => crypto.randomUUID())
  const request = (offset) =>
    bridge.request('source/open', {
      sessionId,
      requestId,
      ...scope,
      receipt: item.receipt,
      index: item.index,
      ...(offset !== undefined && { offset }),
    })
  useEffect(() => {
    const current = ++generation.current
    pending.current = true
    request()
      .then((reply) => {
        if (current === generation.current) setFile(reply)
      })
      .catch((e) => {
        if (current === generation.current) setError(e.message)
      })
      .finally(() => {
        if (current === generation.current) {
          pending.current = false
          setBusy(false)
        }
      })
    return () => {
      generation.current++
      void bridge.request('source/cancel', { sessionId, requestId }).catch(() => {})
    }
  }, [
    bridge,
    sessionId,
    scope.anchor,
    scope.from,
    scope.focus?.index,
    scope.focus?.offset,
    scope.focus?.bytes,
    item.receipt,
    item.index,
  ])
  async function more() {
    if (pending.current || !file || file.nextOffset === undefined) return
    const current = generation.current
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const next = await request(file.nextOffset)
      if (current !== generation.current) return
      if (next.state === 'recorded') setFile(next)
      else if (
        next.version === file.version &&
        next.revision === file.revision &&
        next.offset === file.nextOffset
      )
        setFile({ ...next, offset: file.offset, content: file.content + next.content })
      else throw Error('來源版本或頁面已變更，請重新開啟紀錄。')
    } catch (e) {
      if (current === generation.current) setError(e.message)
    } finally {
      if (current === generation.current) {
        pending.current = false
        setBusy(false)
      }
    }
  }
  return (
    <article className="neo-recorded-file" aria-label="已記錄的檔案" data-source-state={file?.state}>
      <header>
        <strong title={item.path}>{where(item)}</strong>
        {!item.sourceId && (
          <button
            type="button"
            className="neo-action"
            disabled={item.currentPath === null}
            onClick={() => openCurrent(item.currentPath ?? item.path)}
            title={item.source === 'proposal' ? '另開此檔目前的提案版本' : '另開此檔目前的工作區內容'}
          >
            <ExternalLink size={13} />
            {item.source === 'proposal' ? '開啟目前提案' : '開啟工作區現況'}
          </button>
        )}
      </header>
      <div className="neo-source-detail">
        <span>{item.source === 'proposal' ? 'Git 提案' : '工作區'}</span>
        {item.revision && <code title={item.revision}>{item.revision.slice(0, 10)}</code>}
        <span title={item.version}>
          {item.source === 'proposal' ? 'Blob' : '檔案版本'} {item.version.slice(0, 10)}
        </span>
        <span>工具紀錄 {item.receipt.split('.')[0]}</span>
        {file?.analysis && (
          <span title={file.analysis.config}>
            查詢範圍 · {file.analysis.config} · {file.analysis.programs} 個專案
          </span>
        )}
      </div>
      {file?.state === 'recorded' && (
        <p role="status" className="neo-recorded-fallback">
          無法開啟當時的檔案版本，顯示
          {item.tool === 'read_file'
            ? '讀取時保存的原文'
            : item.tool.endsWith('_references')
              ? '查找引用時保存的片段'
              : '搜尋時保存的片段'}
          。<code>{file.code}</code>
        </p>
      )}
      {file && (
        <div className="neo-recorded-code">
          <small>
            {file.state === 'excerpt'
              ? item.tool === 'read_file'
                ? '當時讀取的原文 · byte ' + file.offset + '–' + (file.offset + file.bytes)
                : item.tool.endsWith('_references')
                  ? uiText('符號引用的原文 · 第 {line} 行', { line: item.line })
                  : uiText('當時搜尋到的原文 · 第 {line} 行', { line: item.line })
              : file.state === 'recorded'
                ? '紀錄內容'
                : item.tool === 'read_file'
                  ? '已核對版本 · 起始 byte ' + file.offset
                  : '已核對版本 · 命中 byte ' + item.offset}
          </small>
          <pre aria-label="來源內容">
            <code>
              {item.tool !== 'read_file' && Number.isSafeInteger(file.offset) ? (
                <MatchedText
                  text={file.content}
                  offset={item.offset - file.offset}
                  length={item.matchBytes}
                />
              ) : (
                file.content
              )}
            </code>
          </pre>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {busy && <small role="status">正在讀取…</small>}
      {file?.nextOffset !== undefined && (
        <button className="neo-action" disabled={busy} onClick={more}>
          接著讀取同版檔案
        </button>
      )}
    </article>
  )
}
