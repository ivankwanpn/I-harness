import React, { useCallback, useEffect, useState } from 'react'
import { Plus, RefreshCw, Server, Code2 } from 'lucide-react'
import { DefinitionWaitSettings } from './DefinitionWaitSettings.jsx'
const blank = () => ({
  id: crypto.randomUUID(),
  kind: 'mcp',
  label: '',
  executable: '',
  transport: 'stdio',
  endpoint: '',
  argsText: '',
  mode: 'modern',
  languageId: 'typescript',
  optionsText: '',
})
function formFor(p) {
  return {
    ...blank(),
    ...p,
    ...(p.routeDigest && { endpoint: '' }),
    argsText: p.args?.join('\n') ?? '',
    optionsText: p.initializationOptions ? JSON.stringify(p.initializationOptions, null, 2) : '',
  }
}
function ProfileEditor({ profile, save, remove, back, existing }) {
  const [draft, set] = useState(profile),
    [confirm, drop] = useState(false)
  const [busy, work] = useState(false),
    [error, issue] = useState('')
  const field = (k, v) => set((d) => ({ ...d, [k]: v }))
  const remote = draft.kind === 'mcp' && draft.transport === 'http'
  async function change(deleting) {
    if (busy) return
    work(true)
    issue('')
    try {
      if (deleting) await remove(draft.id)
      else
        await save({
          id: draft.id,
          kind: draft.kind,
          label: draft.label,
          ...(remote
            ? { transport: 'http', endpoint: draft.endpoint.trim() }
            : {
                executable: draft.executable.trim(),
                args: draft.argsText ? draft.argsText.split(/\r?\n/) : [],
              }),
          ...(draft.kind === 'mcp'
            ? { mode: draft.mode }
            : {
                languageId: draft.languageId,
                ...(draft.optionsText.trim() && { initializationOptions: JSON.parse(draft.optionsText) }),
              }),
        })
      back()
    } catch (e) {
      issue(e.message)
    } finally {
      work(false)
    }
  }
  return (
    <form
      className="neo-pref-card neo-pref-form"
      onSubmit={(e) => {
        e.preventDefault()
        void change(false)
      }}
    >
      <label>
        名稱
        <input required value={draft.label} onChange={(e) => field('label', e.target.value)} />
      </label>
      <label>
        服務類型
        <select disabled value={draft.kind} onChange={(e) => field('kind', e.target.value)}>
          <option value="mcp">MCP</option>
          <option value="lsp">語言服務（LSP）</option>
        </select>
      </label>
      {draft.kind === 'mcp' && (
        <label>
          連線方式
          <select value={draft.transport} onChange={(e) => field('transport', e.target.value)}>
            <option value="stdio">本機程式 · stdio</option>
            <option value="http">遠端伺服器 · Streamable HTTP</option>
          </select>
        </label>
      )}
      {remote ? (
        <label>
          HTTPS 端點
          <input
            type="url"
            required
            value={draft.endpoint}
            placeholder="https://example.org/mcp"
            onChange={(e) => field('endpoint', e.target.value)}
            autoComplete="off"
          />
          <small>請勿在網址中包含密鑰、查詢參數或片段。自訂路徑只保留摘要，連線時須再次提供完整網址。</small>
        </label>
      ) : (
        <>
          <label>
            本機程式的絕對路徑
            <input required value={draft.executable} onChange={(e) => field('executable', e.target.value)} />
          </label>
          <label>
            啟動參數，每行一項
            <textarea rows={3} value={draft.argsText} onChange={(e) => field('argsText', e.target.value)} />
          </label>
        </>
      )}
      {draft.kind === 'mcp' ? (
        <label>
          協議
          <select value={draft.mode} onChange={(e) => field('mode', e.target.value)}>
            <option value="modern">2026-07-28</option>
            <option value="legacy">舊版握手</option>
          </select>
        </label>
      ) : (
        <>
          <label>
            語言識別碼
            <input required value={draft.languageId} onChange={(e) => field('languageId', e.target.value)} />
          </label>
          <details>
            <summary>初始化選項（JSON）</summary>
            <textarea
              aria-label="LSP 初始化選項"
              rows={3}
              value={draft.optionsText}
              onChange={(e) => field('optionsText', e.target.value)}
            />
            <button
              type="button"
              onClick={() =>
                field('optionsText', JSON.stringify({ tsserver: { useSyntaxServer: 'never' } }, null, 2))
              }
            >
              填入 TypeScript Language Server 範例
            </button>
          </details>
        </>
      )}
      <small>{remote ? '儲存後，請在會話的 MCP 工具中連線。' : '啟動時會在這個工作區執行所選程式。'}</small>
      {error && <p role="alert">{error}</p>}
      <div className="neo-price-actions">
        <button type="submit" disabled={busy}>
          儲存服務
        </button>
        <button type="button" disabled={busy} onClick={back}>
          取消
        </button>
        {existing && (
          <button type="button" disabled={busy} onClick={() => (confirm ? change(true) : drop(true))}>
            {confirm ? '確認移除設定' : '移除設定'}
          </button>
        )}
      </div>
    </form>
  )
}

export function ServiceSettings({ bridge, workspace, kind = 'mcp' }) {
  const [data, load] = useState(null),
    [editor, edit] = useState(null),
    [error, issue] = useState(''),
    [version, refresh] = useState(0)
  const reload = useCallback(() => refresh((n) => n + 1), [])
  useEffect(() => {
    let live = true
    const off = bridge.onEvent((e) => {
      if (e.type === 'services/profiles-changed') reload()
    })
    bridge.request('settings/service-profiles').then(
      (v) => {
        if (live) {
          load({ ...v, profiles: v.profiles.filter((p) => p.kind === kind) })
          issue('')
        }
      },
      (e) => {
        if (live) issue(e.message)
      },
    )
    return () => {
      live = false
      off()
    }
  }, [bridge, workspace, version, reload, kind])
  const commit = async (change) => {
    await bridge.request('settings/save-service-profile', { revision: editor.revision, ...change })
    reload()
  }
  return (
    <div className="neo-feature-form neo-service-settings">
      <p className="neo-settings-help">
        {kind === 'mcp'
          ? '讓 agent 使用額外工具，例如查詢工單。設定後從會話的「工具 → MCP 工具」啟動。'
          : '提供跳到定義及型別診斷，例如 TypeScript 語言伺服器。會話右上角可查看狀態或啟動。'}
      </p>
      <small className="neo-settings-path" title={workspace}>
        {workspace}
      </small>
      {error && (
        <p role="alert">
          {error}{' '}
          <button type="button" onClick={reload}>
            重新整理
          </button>
        </p>
      )}
      {editor ? (
        <ProfileEditor
          key={editor.profile.id}
          profile={editor.profile}
          existing={editor.existing}
          back={() => edit(null)}
          save={(profile) => commit({ profile })}
          remove={(id) => commit({ id, remove: true })}
        />
      ) : data ? (
        <>
          <div className="neo-setting-actions">
            <button
              type="button"
              className="neo-pref-primary"
              onClick={() =>
                edit({ profile: { ...blank(), kind }, revision: data.revision, existing: false })
              }
            >
              <Plus size={15} />
              {kind === 'mcp' ? '新增 MCP 伺服器' : '新增語言服務'}
            </button>
            <button type="button" className="neo-icon" aria-label="重新整理服務設定" onClick={reload}>
              <RefreshCw size={14} />
            </button>
          </div>
          {kind === 'lsp' && <DefinitionWaitSettings key={workspace} bridge={bridge} workspace={workspace} />}
          {!data.profiles.length && (
            <div className="neo-pref-card neo-pref-empty">
              {kind === 'mcp' ? <Server size={21} /> : <Code2 size={21} />}
              <strong>{kind === 'mcp' ? '還沒有 MCP 伺服器' : '還沒有語言服務'}</strong>
              <span>新增設定後，仍需由你在會話中啟動服務。</span>
            </div>
          )}
          {data.profiles.map((p) => {
            const Icon = p.kind === 'lsp' ? Code2 : Server
            return (
              <div className="neo-setting-row neo-pref-card" key={p.id}>
                <span>
                  <Icon size={16} /> {p.label}
                  <small>
                    {p.kind === 'lsp'
                      ? '語言服務'
                      : p.routeDigest
                        ? p.endpoint + '…'
                        : (p.endpoint ?? 'MCP · 本機程式')}
                  </small>
                </span>
                <button
                  type="button"
                  aria-label={'編輯 ' + p.label}
                  onClick={() => edit({ profile: formFor(p), revision: data.revision, existing: true })}
                >
                  編輯
                </button>
              </div>
            )
          })}
        </>
      ) : (
        !error && <p role="status">正在讀取服務…</p>
      )}
    </div>
  )
}
