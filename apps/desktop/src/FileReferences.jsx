import React, { useEffect, useRef, useState } from 'react'
import { ListTree } from 'lucide-react'
import { RenameAction } from './SymbolRename.jsx'
import { CallHierarchy } from './CallHierarchy.jsx'
import { MatchedText } from './MatchedText.jsx'
import { ProjectConfigField, ReferenceScope, useProjectChoices } from './ReferenceProjects.jsx'

export function selectedSourceOffset(code, file, selection) {
  if (
    !code ||
    !file ||
    !selection ||
    selection.rangeCount !== 1 ||
    selection.isCollapsed ||
    code.textContent !== file.content
  )
    return
  const r = selection.getRangeAt(0)
  if (!code.contains(r.startContainer) || !code.contains(r.endContainer)) return
  const selected = r.toString()
  if (!selected.trim() || selected.length > 256 || /[\r\n]/u.test(selected) || !selected.isWellFormed())
    return
  const prefix = r.cloneRange()
  prefix.selectNodeContents(code)
  prefix.setEnd(r.startContainer, r.startOffset)
  const before = prefix.toString()
  if (!before.isWellFormed() || !file.content.startsWith(before + selected)) return
  return { offset: file.offset + new TextEncoder().encode(before).length, text: selected }
}

export function FileReferenceAction({ file, point, bridge, sessionId, showJob, showLanguage, choose }) {
  const git = file.source === 'proposal',
    [available, setAvailable] = useState(null),
    [instance, setInstance] = useState('')
  const [include, setInclude] = useState(false),
    [project, setProject] = useState(''),
    [error, setError] = useState('')
  const [busy, setBusy] = useState(false),
    current = useRef(true),
    pending = useRef(null)
  const {
    catalog,
    loading: loadingConfig,
    load: loadConfigs,
  } = useProjectChoices(bridge, sessionId, file.revision, file.path)
  const opts = useRef(null)
  useEffect(() => {
    current.current = true
    return () => {
      current.current = false
    }
  }, [])
  useEffect(() => {
    if (git) return
    let active = true,
      version = 0
    function refresh() {
      const mine = ++version
      bridge.request('services/status', { sessionId }).then(
        (r) => {
          if (!active || mine !== version) return
          const options = r.instances.filter(
            (s) => s.kind === 'lsp' && s.state === 'ready' && (s.references || s.callHierarchy),
          )
          setAvailable(options)
          setInstance((old) =>
            options.some((s) => s.id === old) ? old : options.length === 1 ? options[0].id : '',
          )
        },
        (e) => {
          if (active && mine === version) setError(e.message)
        },
      )
    }
    const stop = bridge.onEvent((event) => {
      if (event.type === 'services/changed' && event.sessionId === sessionId) refresh()
    })
    refresh()
    return () => {
      active = false
      stop()
    }
  }, [git, bridge, sessionId])
  const activeService = available?.find((s) => s.id === instance)
  const canReference = git || activeService?.references
  async function run() {
    if (busy) return
    const query = {
      path: file.path,
      version: file.version,
      offset: point.offset,
      includeDeclaration: include,
      ...(git ? { revision: file.revision, project } : { instanceId: instance }),
    }
    setBusy(true)
    setError('')
    try {
      if (git && !project.trim()) {
        const selection = await loadConfigs()
        if (!current.current) return
        if (!selection.defaultProject) {
          opts.current.open = true
          opts.current.querySelector('input[list]')?.focus()
          return
        }
        query.project = selection.defaultProject
      }
      const key = JSON.stringify(query)
      if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() }
      const job = await bridge.request('references/start', {
        sessionId,
        operationId: pending.current.id,
        query,
      })
      if (current.current) {
        pending.current = null
        showJob(job.id)
      }
    } catch (e) {
      if (current.current) setError(e.message)
    } finally {
      if (current.current) setBusy(false)
    }
  }
  return (
    <div className="neo-file-ref-actions" aria-label="選取符號的操作">
      {git || available?.length ? (
        <>
          {canReference && (
            <button className="neo-action" type="button" disabled={busy || (!git && !instance)} onClick={run}>
              <ListTree size={14} />
              查找引用
            </button>
          )}
          {git && (
            <RenameAction
              bridge={bridge}
              sessionId={sessionId}
              file={file}
              point={point}
              showJob={showJob}
              project={project}
              selectProject={setProject}
              catalog={catalog}
              loading={loadingConfig}
              load={loadConfigs}
            />
          )}
          {!git && available.length > 1 && (
            <select aria-label="分析語言服務" value={instance} onChange={(e) => setInstance(e.target.value)}>
              <option value="">選擇語言服務</option>
              {available.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          )}
          {canReference && (
            <details
              ref={opts}
              onToggle={(e) => {
                if (git && e.currentTarget.open && !catalog)
                  void loadConfigs().catch((e) => {
                    if (current.current) setError(e.message)
                  })
              }}
            >
              <summary>查詢選項</summary>
              <label>
                <input type="checkbox" checked={include} onChange={(e) => setInclude(e.target.checked)} />
                包含宣告
              </label>
              {git && (
                <ProjectConfigField
                  catalog={catalog}
                  project={project}
                  select={setProject}
                  loading={loadingConfig}
                  more={() =>
                    void loadConfigs(catalog.nextCursor).catch((e) => {
                      if (current.current) setError(e.message)
                    })
                  }
                />
              )}
            </details>
          )}
          {!git && activeService?.callHierarchy && choose && (
            <CallHierarchy
              key={instance}
              instanceId={instance}
              bridge={bridge}
              sessionId={sessionId}
              file={file}
              point={point}
              choose={choose}
            />
          )}
        </>
      ) : (
        available && (
          <button className="neo-action" type="button" onClick={showLanguage}>
            開啟語言服務以查找引用
          </button>
        )
      )}
      {error && <small role="alert">{error}</small>}
    </div>
  )
}

export function ReferenceResults({ bridge, sessionId, id, choose, canOpenWorkspace, showJob }) {
  const [cursor, setCursor] = useState(null),
    back = useRef([]),
    [page, setPage] = useState(null),
    [error, setError] = useState('')
  useEffect(() => {
    let active = true
    setPage(null)
    setError('')
    bridge.request('references/page', { sessionId, query: { id, ...(cursor && { cursor }) } }).then(
      (v) => {
        if (active && v.kind === 'symbol-references') setPage(v)
        else if (active) setError(v.message ?? '找不到已完成的引用結果。')
      },
      (e) => {
        if (active) setError(e.message)
      },
    )
    return () => {
      active = false
    }
  }, [bridge, sessionId, id, cursor])
  if (error) return <p role="alert">{error}</p>
  if (!page) return <p role="status">正在讀取符號引用…</p>
  return (
    <section className="neo-ref-results" aria-label="符號引用">
      <h3>
        符號引用 <small>{page.total}</small>
      </h3>
      <p>
        {page.source === 'proposal' ? 'TypeScript · Git ' + page.revision.slice(0, 10) : '語言服務 · 工作區'}{' '}
        · {page.query.path}:{page.query.line}:{page.query.column} ·{' '}
        {page.query.includeDeclaration
          ? '包含宣告'
          : page.source === 'workspace'
            ? '已要求排除宣告'
            : '排除宣告'}
      </p>
      {!page.total && <p>在這份專案的分析範圍內找不到引用。</p>}
      {page.coverage && (
        <ReferenceScope bridge={bridge} sessionId={sessionId} page={page} choose={choose} showJob={showJob} />
      )}
      <ul>
        {page.matches.map((hit, i) => (
          <li key={page.start + i}>
            <button
              type="button"
              className="neo-action"
              disabled={page.source === 'workspace' && !canOpenWorkspace}
              onClick={() => choose(hit.path, page.revision, true, hit)}
            >
              {hit.path}:{hit.line}:{hit.column}
            </button>
            <pre title="查詢時保存的原文">
              <code>
                <MatchedText
                  text={hit.preview}
                  offset={hit.offset - hit.previewOffset}
                  length={hit.matchBytes}
                />
              </code>
            </pre>
          </li>
        ))}
      </ul>
      {(cursor || page.nextCursor) && (
        <div className="neo-recorded-paging">
          {cursor && <button onClick={() => setCursor(back.current.pop() ?? null)}>上一頁</button>}
          <span>
            {page.start + 1}–{page.start + page.matches.length} / {page.total}
          </span>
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
    </section>
  )
}
