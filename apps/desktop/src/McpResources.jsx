import React, { useEffect, useRef, useState } from 'react'
import { Globe, Library, RefreshCw } from 'lucide-react'

export function ConnectRemote({ profile, revision, start, request }) {
  const [busy, setBusy] = useState(false)
  const [oauth, chooseLogin] = useState(false)
  const secret = useRef(null)
  const address = useRef(null)
  async function connect() {
    if (busy) return
    setBusy(true)
    const token = secret.current.value
    secret.current.value = ''
    const endpoint = address.current?.value.trim() ?? profile.endpoint
    if (address.current) address.current.value = ''
    try {
      await start('services/start', {
        profileId: profile.id,
        revision,
        access: { endpoint, ...(token && { token }) },
      })
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <small>{profile.endpoint}</small>
      {profile.routeDigest && (
        <label>
          完整 HTTPS 端點
          <input
            ref={address}
            type="password"
            autoComplete="off"
            placeholder="含先前核對的自訂路徑"
            disabled={busy}
          />
        </label>
      )}
      {request && (
        <div className="neo-setting-segment" role="group" aria-label="MCP 登入方式">
          <button type="button" disabled={busy} aria-pressed={!oauth} onClick={() => chooseLogin(false)}>
            直接連線
          </button>
          <button type="button" disabled={busy} aria-pressed={oauth} onClick={() => chooseLogin(true)}>
            瀏覽器登入
          </button>
        </div>
      )}
      {oauth ? (
        <RemoteLogin
          profile={profile}
          revision={revision}
          address={address}
          request={request}
          onBusy={setBusy}
        />
      ) : (
        <>
          <label>
            Bearer 權杖（選填）
            <input
              ref={secret}
              type="password"
              autoComplete="off"
              maxLength={8192}
              placeholder="僅供本次連線使用"
              disabled={busy}
            />
          </label>
          <button type="button" disabled={busy} onClick={connect}>
            <Globe size={14} /> {busy ? '連線中…' : '連線'}
          </button>
        </>
      )}
    </>
  )
}

function RemoteLogin({ profile, revision, request, address, onBusy }) {
  const [draft, set] = useState({ issuer: '', clientId: '', redirectUri: '' })
  const [allowRefresh, setRefresh] = useState(false)
  const [plan, preview] = useState(null),
    [pending, wait] = useState(false),
    [failure, issue] = useState('')
  const active = useRef(null),
    mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const data = active.current
      if (data && !data.confirmed)
        void request('services/login-cancel', { ticket: data.ticket }).catch(() => {})
    }
  }, [])
  const field = (id, label, placeholder) => (
    <label>
      {label}
      <input
        type="text"
        autoComplete="off"
        spellCheck={false}
        disabled={!!plan || pending}
        value={draft[id]}
        placeholder={placeholder}
        onChange={(e) => set((prev) => ({ ...prev, [id]: e.target.value }))}
      />
    </label>
  )
  async function perform() {
    if (pending) return
    wait(true)
    issue('')
    try {
      if (!plan) {
        const endpoint = address.current?.value.trim() ?? profile.endpoint
        const registration = Object.fromEntries(Object.entries(draft).map(([k, v]) => [k, v.trim()]))
        const value = await request('services/login-prepare', {
          profileId: profile.id,
          revision,
          endpoint,
          registration,
          ...(allowRefresh && { allowRefresh: true }),
        })
        if (!mounted.current) {
          await request('services/login-cancel', { ticket: value.ticket })
          return
        }
        active.current = { ticket: value.ticket, confirmed: false }
        preview(value)
        onBusy(true)
      } else {
        active.current.confirmed = true
        await request('services/login', { ticket: plan.ticket })
        active.current = null
      }
    } catch (e) {
      if (mounted.current && (!plan || active.current)) {
        issue(e.message)
        onBusy(false)
        preview(null)
        active.current = null
      }
    } finally {
      if (mounted.current) wait(false)
    }
  }
  async function cancel() {
    if (!plan) return
    active.current = null
    try {
      await request('services/login-cancel', { ticket: plan.ticket })
    } catch (e) {
      if (mounted.current) issue(e.message)
    } finally {
      if (mounted.current) {
        preview(null)
        onBusy(false)
        wait(false)
      }
    }
  }
  return (
    <div className="neo-mcp-login">
      <small>使用服務已註冊的 OAuth 公開客戶端。授權僅供這次連線使用。</small>
      {field('issuer', '授權伺服器', 'https://auth.example.com')}
      {field('clientId', '公開客戶端 ID', 'Client ID')}
      {field('redirectUri', '已註冊的本機回呼網址', 'http://127.0.0.1:8080/callback')}
      <label className="neo-mcp-renewal">
        <input
          type="checkbox"
          checked={allowRefresh}
          disabled={!!plan || pending}
          onChange={(event) => setRefresh(event.target.checked)}
        />
        <span>允許這次連線在授權到期後按需續期</span>
      </label>
      {plan && (
        <div className="neo-mcp-destinations">
          <strong>確認授權範圍</strong>
          <small>
            {profile.label} · {profile.endpoint}
          </small>
          <span>{plan.approval.scopes.join(' · ') || '伺服器預設範圍'}</span>
          {plan.approval.allowRefresh && (
            <small>只在下一次操作前向同一服務續期。連線關閉時清除授權，不會自動重送工具操作。</small>
          )}
          <small>{plan.approval.authorizationEndpoint}</small>
          <small>{plan.approval.tokenEndpoint}</small>
        </div>
      )}
      <div className="neo-price-actions">
        {plan && (
          <button type="button" onClick={cancel}>
            取消
          </button>
        )}
        <button
          type="button"
          disabled={pending || Object.values(draft).some((v) => !v.trim())}
          onClick={perform}
        >
          {pending ? (plan ? '等待瀏覽器登入…' : '正在核對…') : plan ? '開啟瀏覽器登入' : '查看授權範圍'}
        </button>
      </div>
      {failure && <p role="alert">{failure}</p>}
    </div>
  )
}

export function McpResources({ instanceId, request }) {
  const [items, setItems] = useState(null)
  const [data, setData] = useState(null)
  const [error, issue] = useState('')
  const [busy, work] = useState(false)
  async function query(resourceId) {
    if (busy) return
    work(true)
    issue('')
    setData(null)
    try {
      if (!resourceId) {
        setItems(null)
        setItems(await request('services/resources', { instanceId }))
      } else setData(await request('services/read-resource', { instanceId, resourceId }))
    } catch (e) {
      issue(e.message)
    } finally {
      work(false)
    }
  }
  return (
    <section className="neo-mcp-resources" aria-label="服務資源">
      <button type="button" disabled={busy} onClick={() => void query()}>
        {items ? <RefreshCw size={14} /> : <Library size={14} />} {items ? '重新載入資源' : '瀏覽資源'}
      </button>
      {busy && <small role="status">正在讀取…</small>}
      {error && <p role="alert">{error}</p>}
      {items &&
        (items.length ? (
          <ul>
            {items.map((item) => (
              <li key={item.id}>
                <button type="button" disabled={busy} onClick={() => void query(item.id)}>
                  {item.title || item.name}
                </button>
                <small>
                  {[item.mimeType, item.size !== undefined && item.size + ' bytes']
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              </li>
            ))}
          </ul>
        ) : (
          <p>這個服務沒有列出可讀取的資源。</p>
        ))}
      {data &&
        (data.status === 'input_required' ? (
          <p>服務需要額外輸入，尚未取得資源。</p>
        ) : (
          <>
            <strong>{data.name}</strong>
            <small>來自 MCP 服務，僅在此處預覽</small>
            {data.contents.map((part, i) => (
              <div key={i}>
                <small title={part.sha256}>
                  {part.mimeType} · {part.bytes} bytes · SHA-256 {part.sha256.slice(0, 12)}
                </small>
                {part.binary ? <p>二進位內容不提供文字預覽。</p> : <pre>{part.text}</pre>}
              </div>
            ))}
          </>
        ))}
    </section>
  )
}
