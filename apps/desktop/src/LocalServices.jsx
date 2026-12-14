import React, { useEffect, useRef, useState } from 'react'
import { Play, Square, Settings2 } from 'lucide-react'
import { ConnectRemote, McpResources } from './McpResources.jsx'

const states = {
  starting: '啟動中',
  ready: '已連線',
  stopping: '停止中',
  closed: '已關閉',
  running: '執行中',
  completed: '已完成',
  'tool-error': '工具回報錯誤',
  unconfirmed: '結果待確認',
  failed: '失敗',
  input_required: '服務需要更多輸入',
}
const labels = { mcp: 'MCP', lsp: '語言服務' }
function Connected({ info, request, openLocation, worktree, showJob }) {
  const [include, setInclude] = useState(false)
  const [tool, setTool] = useState(info.tools?.[0]?.name ?? ''),
    [args, setArgs] = useState('{}')
  const [filename, setFile] = useState(''),
    [line, setLine] = useState(1),
    [column, setColumn] = useState(1)
  const [answer, setAnswer] = useState(null),
    [error, issue] = useState(''),
    [busy, work] = useState(false)
  const intent = useRef(null),
    lock = useRef(false)
  async function submit(e) {
    e.preventDefault()
    if (lock.current) return
    lock.current = true
    work(true)
    issue('')
    setAnswer(null)
    try {
      if (info.kind === 'mcp') {
        const input = JSON.parse(args)
        const signature = JSON.stringify([info.id, tool, args])
        if (intent.current?.signature !== signature) intent.current = { signature, id: crypto.randomUUID() }
        const r = await request('services/call', {
          instanceId: info.id,
          operationId: intent.current.id,
          name: tool,
          args: input,
        })
        setAnswer(r)
        if (r.status !== 'unconfirmed') intent.current = null
      } else if (e.nativeEvent.submitter?.value === 'references') {
        const query = {
          instanceId: info.id,
          path: filename,
          line: Number(line),
          column: Number(column),
          includeDeclaration: include,
        }
        const signature = JSON.stringify(query)
        if (intent.current?.signature !== signature) intent.current = { signature, id: crypto.randomUUID() }
        const job = await request('references/start', { operationId: intent.current.id, query })
        intent.current = null
        showJob(job.id)
      } else
        setAnswer(
          await request('services/definition', {
            instanceId: info.id,
            path: filename,
            line: Number(line),
            column: Number(column),
          }),
        )
    } catch (e) {
      issue(e.message)
    } finally {
      lock.current = false
      work(false)
    }
  }
  const selected = info.tools?.find((t) => t.name === tool)
  return (
    <>
      {info.resources && <McpResources request={request} instanceId={info.id} />}
      {(info.kind !== 'mcp' || info.tools?.length > 0) && (
        <form onSubmit={submit}>
          {info.kind === 'mcp' ? (
            <>
              <label>
                工具
                <select
                  value={tool}
                  onChange={(e) => {
                    setTool(e.target.value)
                    setAnswer(null)
                  }}
                >
                  {info.tools.map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
              {selected && (
                <details>
                  <summary>工具說明與參數</summary>
                  <p>{selected.description}</p>
                  <pre>{JSON.stringify(selected.inputSchema, null, 2)}</pre>
                </details>
              )}
              <label>
                JSON 參數
                <textarea value={args} rows={3} onChange={(e) => setArgs(e.target.value)} />
              </label>
              <button type="submit" disabled={busy || !tool}>
                {busy ? '執行中…' : '執行所選工具'}
              </button>
            </>
          ) : (
            <>
              <label>
                工作區檔案
                <input required value={filename} onChange={(e) => setFile(e.target.value)} />
              </label>
              <div className="neo-price-fields">
                <label>
                  行
                  <input
                    type="number"
                    min="1"
                    required
                    value={line}
                    onChange={(e) => setLine(e.target.value)}
                  />
                </label>
                <label>
                  欄（UTF-16）
                  <input
                    type="number"
                    min="1"
                    required
                    value={column}
                    onChange={(e) => setColumn(e.target.value)}
                  />
                </label>
              </div>
              <button type="submit" disabled={busy || !info.capabilities?.definition}>
                {busy ? '查詢中…' : '查詢定義'}
              </button>
              {info.capabilities?.references && (
                <>
                  <button type="submit" value="references" disabled={busy}>
                    查找引用
                  </button>
                  <label>
                    <input type="checkbox" checked={include} onChange={(e) => setInclude(e.target.checked)} />
                    包含宣告
                  </label>
                </>
              )}
            </>
          )}
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {answer?.locations ? (
        answer.locations.length ? (
          <ul>
            {answer.locations.map((v, i) => (
              <li key={i}>
                {worktree ? (
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        openLocation(await request('services/location', { instanceId: info.id, location: v }))
                      } catch (e) {
                        issue(e.message)
                      }
                    }}
                  >
                    {v.path}:{v.line}:{v.column}
                  </button>
                ) : (
                  <span>
                    {v.path}:{v.line}:{v.column} · 工作區現況
                  </span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p>找不到定義。</p>
        )
      ) : (
        answer && (
          <>
            <p>{states[answer.status] ?? answer.status}</p>
            <pre>
              {answer.content?.map((c) => c.text ?? c.name ?? c.type).join('\n') ?? answer.message ?? ''}
            </pre>
            {answer.structuredContent !== undefined && (
              <pre>{JSON.stringify(answer.structuredContent, null, 2)}</pre>
            )}
          </>
        )
      )}
      {info.diagnostics
        ?.filter((d) => d.items.length > 0)
        .map((d) => (
          <details key={d.path}>
            <summary>
              {d.path} · {d.items.length} 項診斷
            </summary>
            <ul>
              {d.items.map((v, i) => (
                <li key={i}>
                  {v.range.start.line + 1}:{v.range.start.character + 1} · {v.message}
                </li>
              ))}
            </ul>
          </details>
        ))}
    </>
  )
}
export function LocalServices({ bridge, view, openLocation, manageServices, showJob, kind = 'mcp' }) {
  const id = view.sessionId
  const [data, setData] = useState(null),
    [error, issue] = useState('')
  const [revision, reload] = useState(0),
    [receipt, see] = useState(null)
  const request = (k, p = {}) => bridge.request(k, { ...p, sessionId: id })
  useEffect(() => {
    let active = true
    const stop = bridge.onEvent((n) => {
      if ((n.type === 'services/changed' && n.sessionId === id) || n.type === 'services/profiles-changed')
        reload((i) => i + 1)
    })
    void request('services/list').then(
      (r) => {
        if (active)
          setData({
            ...r,
            profiles: r.profiles.filter((p) => p.kind === kind),
            instances: r.instances.filter((s) => s.kind === kind),
            calls: kind === 'mcp' ? r.calls : [],
          })
      },
      (e) => {
        if (active) issue(e.message)
      },
    )
    return () => {
      active = false
      stop()
    }
  }, [bridge, id, revision, kind])
  async function action(k, p) {
    issue('')
    try {
      const v = await request(k, p)
      reload((i) => i + 1)
      return v
    } catch (e) {
      issue(e.message)
    }
  }
  return (
    <div className="neo-side-content neo-feature-form neo-services">
      {error && <p role="alert">{error}</p>}
      {!data ? (
        <p role="status">正在讀取服務設定…</p>
      ) : (
        <>
          <header className="neo-services-heading">
            <strong>{kind === 'mcp' ? '本次會話的 MCP 工具' : '語言服務診斷'}</strong>
            <button type="button" onClick={manageServices}>
              <Settings2 size={14} />
              {kind === 'mcp' ? '管理 MCP 伺服器' : '管理語言服務'}
            </button>
          </header>
          {!data.profiles.length && !data.instances.length && <p>此工作區還沒有可啟動的服務。</p>}
          {data.profiles.map((profile) => {
            const active = data.instances.find((s) => s.profileId === profile.id),
              live = active && active.state !== 'closed'
            return (
              <section key={profile.id}>
                <header>
                  <strong>{profile.label}</strong>
                  <small>
                    {labels[profile.kind]} · {active ? states[active.state] : '尚未啟動'}
                  </small>
                </header>
                {!live && profile.transport === 'http' ? (
                  <ConnectRemote
                    key={JSON.stringify([profile.endpoint, data.revision])}
                    profile={profile}
                    revision={data.revision}
                    request={request}
                    start={action}
                  />
                ) : (
                  <div className="neo-price-actions">
                    <button
                      type="button"
                      disabled={active?.state === 'stopping'}
                      onClick={() =>
                        live
                          ? action('services/stop', { instanceId: active.id })
                          : action('services/start', { profileId: profile.id, revision: data.revision })
                      }
                    >
                      {live ? <Square size={13} /> : <Play size={13} />} {live ? '停止服務' : '啟動服務'}
                    </button>
                  </div>
                )}
                {active?.error === 'MCP_SIGN_IN_REQUIRED' && <p role="alert">MCP 授權已失效，請重新登入。</p>}
                {active?.error === 'MCP_CLEANUP_UNCONFIRMED' && (
                  <p role="alert">本機已中斷，遠端尚未確認連線已關閉。</p>
                )}
                {live && active?.endpoint && <small>{active.endpoint}</small>}
                {active?.error && <p role="status">{active.error}</p>}
                {live && active.settingsChanged && <small>目前連線使用啟動時的設定。</small>}
                {active?.state === 'ready' && (
                  <Connected
                    key={active.id}
                    info={active}
                    request={request}
                    openLocation={openLocation}
                    showJob={showJob}
                    worktree={view.fileSourceKind === 'workspace'}
                  />
                )}
              </section>
            )
          })}
          {data.instances
            .filter((s) => s.state !== 'closed' && !data.profiles.some((p) => p.id === s.profileId))
            .map((s) => (
              <button type="button" key={s.id} onClick={() => action('services/stop', { instanceId: s.id })}>
                停止 {s.label}
              </button>
            ))}
          {data.calls.length > 0 && (
            <details>
              <summary>工具呼叫紀錄</summary>
              <ul>
                {data.calls.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={async () => see(await action('services/receipt', { operationId: c.id }))}
                    >
                      {c.label} · {c.name} · {states[c.status] ?? c.status}
                    </button>
                  </li>
                ))}
              </ul>
              {receipt && <pre>{JSON.stringify(receipt.outcome ?? { status: receipt.status }, null, 2)}</pre>}
            </details>
          )}
        </>
      )}
    </div>
  )
}
