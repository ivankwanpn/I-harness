import React, { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'

const status = {
  loaded: '完整',
  partial: '部分內容',
  omitted: '超出本次預算',
  unavailable: '無法讀取',
  removed: '已移除',
}
const modes = {
  'explicit-reads': '依核準模式逐次讀取',
  disabled: '已停用',
  unavailable: '無法核對來源',
  'request-budget': '請求空間不足，這次省略全域及根目錄指引。',
}
export function ProjectInstructions({ bridge, view }) {
  const [path, setPath] = useState(''),
    [request, inspect] = useState({ path: '' }),
    [chain, setChain] = useState(null)
  const [busy, setBusy] = useState(true),
    [error, setError] = useState('')
  useEffect(() => {
    let active = true
    setBusy(true)
    setError('')
    setChain(null)
    bridge
      .request('instructions/preview', { sessionId: view.sessionId, path: request.path })
      .then(
        (r) => {
          if (active) setChain(r)
        },
        (e) => {
          if (active) setError(e.message)
        },
      )
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [bridge, view.sessionId, request])
  const recent = view.projectGuidance?.turn,
    tool = view.projectGuidance?.tool
  return (
    <div className="neo-side-content neo-instruction-panel">
      <form
        onSubmit={(e) => {
          e.preventDefault()
          inspect({ path: path.trim() })
        }}
      >
        <label>
          依路徑查看指引
          <input
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="留空查看根目錄，例如 src/main.ts"
          />
        </label>
        <button type="submit" aria-label="查看目前指引" disabled={busy}>
          <RefreshCw size={14} /> 查看
        </button>
      </form>
      {busy && <p role="status">正在讀取指引…</p>}
      {error && <p role="alert">{error}</p>}
      {chain && (
        <>
          <p className="neo-instruction-source" title={chain.revision}>
            {chain.kind === 'proposal' ? 'Git 提案' : '工作區檔案'}
            {chain.revision && ' · ' + chain.revision.slice(0, 10)}
          </p>
          {!chain.files.length && <p>{chain.limit ? '此路徑沒有適用的專案指引。' : '已停用專案指引。'}</p>}
          {chain.files.map((f) => (
            <details key={f.scope + '/' + f.path} open={chain.files.length === 1}>
              <summary>
                <strong>{f.scope === '<global>' ? '全域 AGENTS.md' : f.path}</strong>
                <small>
                  {status[f.status]} · {f.bytes.toLocaleString()} / {f.totalBytes?.toLocaleString() ?? '—'}{' '}
                  bytes
                </small>
              </summary>
              {f.code && <p>{f.code}</p>}
              {f.text && <pre>{f.text}</pre>}
            </details>
          ))}
        </>
      )}
      {recent && (
        <div className="neo-instruction-last">
          <h4>最近模型請求的指引</h4>
          <p>
            {modes[recent.mode]}
            {recent.files
              .filter((f) => f.bytes > 0)
              .map((f, index) => (
                <React.Fragment key={f.scope + '/' + f.path}>
                  {index || modes[recent.mode] ? ' · ' : ''}
                  {f.scope === '<global>' ? '全域 AGENTS.md' : f.path}
                </React.Fragment>
              ))}
            {!modes[recent.mode] && !recent.files.some((f) => f.bytes > 0) && '這個回合沒有載入根目錄指引。'}
          </p>
          {tool?.files.length > 0 && (
            <p>
              {tool.mode === 'request-budget' ? '工具指引超出本次請求預算' : '最近工具操作'} ·{' '}
              {tool.files.map((f) => f.path).join('、')}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
