import React, { useEffect, useRef, useState } from 'react'
import { Pencil, Check, ChevronRight } from 'lucide-react'
import { FileContentSearch } from './FileContentSearch.jsx'
import { RenameWarnings } from './RenameWarnings.jsx'
import { ProjectConfigField } from './ReferenceProjects.jsx'
export function RenameAction({
  bridge,
  sessionId,
  file,
  point,
  showJob,
  project,
  selectProject,
  catalog,
  loading,
  load,
}) {
  const [open, toggle] = useState(false),
    [name, edit] = useState(''),
    [busy, pending] = useState(false),
    [message, issue] = useState('')
  const intent = useRef(null),
    alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  async function start(e) {
    e.preventDefault()
    if (busy || !name.trim()) return
    pending(true)
    issue('')
    try {
      const chosen = project.trim() || (await load()).defaultProject
      if (!chosen) {
        if (alive.current) issue('請選擇涵蓋這個符號與使用者的專案設定。')
        return
      }
      const query = {
        path: file.path,
        revision: file.revision,
        version: file.version,
        offset: point.offset,
        newName: name,
        project: chosen,
      }
      const key = JSON.stringify(query)
      if (intent.current?.key !== key) intent.current = { key, id: crypto.randomUUID() }
      const j = await bridge.request('renames/start', { sessionId, operationId: intent.current.id, query })
      if (alive.current) {
        intent.current = null
        showJob(j.id)
      }
    } catch (e) {
      if (alive.current) issue(e.message)
    } finally {
      if (alive.current) pending(false)
    }
  }
  return (
    <>
      <button
        type="button"
        className="neo-action"
        aria-expanded={open}
        onClick={() => {
          toggle(!open)
          if (!open && !catalog) void load().catch((e) => alive.current && issue(e.message))
        }}
      >
        <Pencil size={14} />
        重新命名符號
      </button>
      {open && (
        <form className="neo-symbol-rename" onSubmit={start} aria-label="重新命名符號">
          <label>
            新名稱
            <input
              autoFocus
              aria-label="符號新名稱"
              placeholder={point.text}
              value={name}
              onChange={(e) => edit(e.target.value)}
            />
          </label>
          <ProjectConfigField
            catalog={catalog}
            project={project}
            select={selectProject}
            loading={loading}
            more={() => void load(catalog.nextCursor).catch((e) => issue(e.message))}
          />
          <small>在所選版本預覽每處修改。套用後另存為一個提案提交。</small>
          <button className="neo-action" type="submit" disabled={busy || !name.trim()}>
            {busy ? '正在送出…' : '預覽重新命名'}
          </button>
          {message && <p role="alert">{message}</p>}
        </form>
      )}
    </>
  )
}
export function RenamePreview({ bridge, sessionId, id, writable, choose }) {
  const [scope, showScope] = useState(false),
    [cursor, setCursor] = useState(null),
    [page, display] = useState(null),
    [error, issue] = useState(''),
    [busy, pending] = useState(false),
    [proof, setProof] = useState(null)
  const back = useRef([]),
    alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    let latest = true
    display(null)
    issue('')
    bridge
      .request('renames/page', {
        sessionId,
        query: { id, view: scope ? 'projects' : 'edits', ...(cursor && { cursor }) },
      })
      .then(
        (v) => {
          if (latest) display(v)
        },
        (e) => {
          if (latest) issue(e.message)
        },
      )
    return () => {
      latest = false
    }
  }, [bridge, sessionId, id, scope, cursor])
  async function publication(apply) {
    if (!page || busy) return
    pending(true)
    issue('')
    try {
      const result = await bridge.request(apply ? 'renames/apply' : 'renames/observe', {
        sessionId,
        query: { id, revision: page.revision, digest: page.digest },
      })
      if (alive.current) setProof(result)
    } catch (e) {
      if (alive.current) {
        issue(e.message)
        if (e.code === 'STALE_PROPOSAL') setProof({ status: 'stale' })
      }
    } finally {
      if (alive.current) pending(false)
    }
  }
  if (!page) return <p role={error ? 'alert' : 'status'}>{error || '正在讀取原預覽…'}</p>
  if (page.status !== 'completed') return <p role="status">{page.message ?? page.code ?? page.status}</p>
  const pageRows = scope ? page.projects : page.rows,
    total = scope ? page.coverage.projects : page.total
  return (
    <section className="neo-rename-preview" aria-label="符號重新命名預覽">
      <h3>
        <code>{page.oldName}</code> → <code>{page.newName}</code>
      </h3>
      <p>
        {page.fileCount} 個檔案，共 {page.total} 處修改 · Git <code>{page.revision.slice(0, 10)}</code>
      </p>
      <p>
        TypeScript {page.compilerVersion} · <code>{page.query.project}</code> · 分析 {page.coverage.files}{' '}
        個來源檔。此範圍以外的使用者與動態存取仍需另行確認。
      </p>
      <RenameWarnings receipt={page} />
      {page.baselineErrorCount > 0 && (
        <p>原專案有 {page.baselineErrorCount} 個既有錯誤，預覽沒有新增已核對的診斷。</p>
      )}
      <div role="group" aria-label="預覽內容">
        <button
          type="button"
          className="neo-action"
          aria-pressed={!scope}
          onClick={() => {
            setCursor(null)
            back.current = []
            showScope(false)
          }}
        >
          修改位置
        </button>
        <button
          type="button"
          className="neo-action"
          aria-pressed={scope}
          onClick={() => {
            setCursor(null)
            back.current = []
            showScope(true)
          }}
        >
          分析範圍
        </button>
      </div>
      <ol className="neo-rename-rows">
        {pageRows.map((e, i) => (
          <li key={page.start + i}>
            {scope ? (
              <button
                type="button"
                className="neo-action"
                onClick={() => choose(e.config, page.revision, true)}
              >
                {e.config} · {e.checkedFiles} 個來源檔
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="neo-action"
                  onClick={() =>
                    choose(e.path, page.revision, true, {
                      path: e.path,
                      revision: page.revision,
                      version: e.version,
                      offset: e.offset,
                      matchBytes: e.length,
                      line: e.line,
                      column: e.column,
                    })
                  }
                >
                  {e.path}:{e.line}:{e.column}
                </button>
                <div className="neo-rename-change">
                  <del>{e.oldText}</del>
                  <ChevronRight size={13} />
                  <ins>{e.newText}</ins>
                </div>
                <details>
                  <summary>查看前後文</summary>
                  <pre>
                    <code>{e.before}</code>
                  </pre>
                  <pre>
                    <code>{e.after}</code>
                  </pre>
                  {e.clipped && <small>顯示該位置的原文片段。</small>}
                </details>
              </>
            )}
          </li>
        ))}
      </ol>
      {(cursor || page.nextCursor) && (
        <div className="neo-recorded-paging">
          {cursor && <button onClick={() => setCursor(back.current.pop() ?? null)}>上一頁</button>}
          <small>
            {page.start + 1}–{page.start + pageRows.length} / {total}
          </small>
          {page.nextCursor && (
            <button
              onClick={() => {
                back.current.push(cursor)
                setCursor(page.nextCursor)
              }}
            >
              下一頁
            </button>
          )}
        </div>
      )}
      <div className="neo-rename-confirm">
        <p>套用只會修改這份 Git 提案。稍後可在「變更」檢閱及交付至工作區。</p>
        {proof?.status === 'published' ? (
          <>
            <p role="status">
              <Check size={14} /> 已套用至提案 <code>{proof.revision.slice(0, 12)}</code>
            </p>
            <button
              type="button"
              className="neo-action"
              onClick={() => choose(page.query.path, proof.revision, true)}
            >
              開啟改名後的檔案
            </button>
            <FileContentSearch
              key={proof.revision}
              bridge={bridge}
              sessionId={sessionId}
              choose={choose}
              originalName={{ name: page.oldName, revision: proof.revision }}
            />
          </>
        ) : (
          <>
            <button
              type="button"
              className="neo-action"
              disabled={!writable || busy || proof?.status === 'stale'}
              onClick={() => publication(true)}
            >
              將 {page.total} 處修改套用至提案
            </button>
            {!writable && <small>需要允許編輯此提案才能套用。</small>}
            {proof?.status === 'stale' && <p role="status">提案已變更。請從目前版本重新預覽。</p>}
            {proof?.status === 'not-published' && <small>已核對，這份預覽尚未套用。</small>}
          </>
        )}
        <button className="neo-action" type="button" disabled={busy} onClick={() => publication(false)}>
          核對套用結果
        </button>
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  )
}
