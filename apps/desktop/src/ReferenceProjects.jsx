import React, { useEffect, useId, useRef, useState } from 'react'

export function useProjectChoices(bridge, sessionId, revision, path) {
  const [catalog, setCatalog] = useState(null),
    [loading, setLoading] = useState(false)
  const generation = useRef(0),
    opening = useRef(null)
  useEffect(() => {
    generation.current++
    opening.current = null
    setCatalog(null)
    setLoading(false)
    return () => {
      generation.current++
    }
  }, [bridge, sessionId, revision, path])
  async function load(next) {
    if (!next && catalog) return catalog
    if (opening.current) return opening.current
    const turn = generation.current
    setLoading(true)
    const request = bridge
      .request('references/projects', { sessionId, query: { revision, path, ...(next && { cursor: next }) } })
      .then((r) => {
        if (
          r.revision !== revision ||
          r.path !== path ||
          (next && (catalog?.nextCursor !== next || r.start !== catalog.items.length))
        )
          throw Error('專案設定來自不同版本。')
        const value = next ? { ...r, items: [...catalog.items, ...r.items] } : r
        if (turn === generation.current) setCatalog(value)
        return value
      })
      .finally(() => {
        if (turn === generation.current) {
          opening.current = null
          setLoading(false)
        }
      })
    opening.current = request
    return request
  }
  return { catalog, loading, load }
}

export function ProjectConfigField({ catalog, project, select, more, loading }) {
  const id = useId()
  return (
    <div className="neo-ref-config">
      <label>
        專案設定
        <input
          aria-label="專案設定路徑"
          value={project}
          list={id}
          placeholder={catalog?.defaultProject ?? '選擇或輸入設定檔'}
          onChange={(e) => select(e.target.value)}
        />
        <datalist id={id}>
          {catalog?.items.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      </label>
      {catalog && (
        <small>
          {catalog.defaultProject
            ? '自動選擇 · ' + catalog.defaultProject
            : catalog.total
              ? '請選擇要分析的設定檔。'
              : '這份提交沒有標準設定檔，可輸入自訂檔名。'}
        </small>
      )}
      {catalog?.nextCursor && (
        <button className="neo-action" type="button" disabled={loading} onClick={more}>
          載入更多設定
        </button>
      )}
    </div>
  )
}

function ChangeScope({ bridge, sessionId, page, showJob }) {
  const [edit, setEdit] = useState(false),
    [project, setProject] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const { catalog, loading, load } = useProjectChoices(bridge, sessionId, page.revision, page.query.path)
  const intent = useRef(null),
    alive = useRef(true),
    typed = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const onError = (e) => {
    if (alive.current) setError(e.message)
  }
  async function run() {
    if (busy || !project.trim()) return
    setBusy(true)
    setError('')
    if (intent.current?.project !== project)
      intent.current = { id: page.id, project, operationId: crypto.randomUUID() }
    try {
      const j = await bridge.request('references/rescope', { sessionId, intent: intent.current })
      if (alive.current) {
        intent.current = null
        showJob(j.id)
      }
    } catch (e) {
      onError(e)
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  return (
    <div className="neo-change-ref-scope">
      {edit ? (
        <>
          <ProjectConfigField
            catalog={catalog}
            project={project}
            select={(v) => {
              typed.current = true
              setProject(v)
            }}
            loading={loading}
            more={() => void load(catalog.nextCursor).catch(onError)}
          />
          <small>沿用原提交與符號位置，另存一份查詢。</small>
          <button
            className="neo-action"
            type="button"
            disabled={busy || !project.trim() || project === page.coverage.config}
            onClick={run}
          >
            以選定範圍重查
          </button>
        </>
      ) : (
        <button
          type="button"
          className="neo-action"
          onClick={() => {
            setEdit(true)
            void load()
              .then((r) => {
                if (alive.current && !typed.current && r.defaultProject !== page.coverage.config)
                  setProject(r.defaultProject ?? '')
              })
              .catch(onError)
          }}
        >
          更換查詢範圍
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}

export function ReferenceScope({ bridge, sessionId, page, choose, showJob }) {
  const [open, setOpen] = useState(false),
    [cursor, setCursor] = useState(null),
    [result, setResult] = useState(null),
    [error, setError] = useState('')
  const prev = useRef([])
  useEffect(() => {
    if (!open) return
    let active = true
    setResult(null)
    setError('')
    bridge
      .request('references/page', {
        sessionId,
        query: { id: page.id, view: 'projects', ...(cursor && { cursor }) },
      })
      .then(
        (r) => {
          if (!active) return
          if (
            r.kind !== 'reference-projects' ||
            r.coverage.digest !== page.coverage.digest ||
            r.revision !== page.revision
          )
            setError('這頁設定與原始查詢不符。')
          else setResult(r)
        },
        (e) => {
          if (active) setError(e.message)
        },
      )
    return () => {
      active = false
    }
  }, [open, bridge, sessionId, page.id, page.revision, page.coverage.digest, cursor])
  const c = page.coverage
  return (
    <details className="neo-ref-scope" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        分析範圍 · {c.config} · {c.programs} 個專案 · {c.files} 個來源檔
      </summary>
      {open &&
        (error ? (
          <p role="alert">{error}</p>
        ) : !result ? (
          <p role="status">正在讀取已記錄的範圍…</p>
        ) : (
          <>
            <small>
              相依圖中有 {c.projects} 份專案設定，來源檔已去重。圖外的程式與測試未納入。
            </small>
            <ul aria-label="已分析的專案設定">
              {result.projects.map((p) => (
                <li key={p.config}>
                  <button
                    type="button"
                    className="neo-action"
                    onClick={() =>
                      choose(p.config, page.revision, true, { kind: 'version', version: p.version })
                    }
                  >
                    {p.config}
                  </button>
                  <span>
                    {p.checked ? p.checkedFiles + ' 個來源檔' : '彙整設定'} · {p.referenceCount} 個直接相依
                  </span>
                </li>
              ))}
            </ul>
            {(cursor || result.nextCursor) && (
              <div className="neo-recorded-paging">
                {cursor && <button onClick={() => setCursor(prev.current.pop() ?? null)}>上一頁設定</button>}
                {result.nextCursor && (
                  <button
                    onClick={() => {
                      prev.current.push(cursor)
                      setCursor(result.nextCursor)
                    }}
                  >
                    下一頁設定
                  </button>
                )}
              </div>
            )}
            {showJob && <ChangeScope bridge={bridge} sessionId={sessionId} page={page} showJob={showJob} />}
          </>
        ))}
    </details>
  )
}
