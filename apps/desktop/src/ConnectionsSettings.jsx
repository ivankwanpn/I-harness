import { ui, uiText } from './ui-language.mjs'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { bridgeErrorCode } from './bridge-errors.mjs'
import { CatalogPicker } from './CatalogPicker.jsx'
import { ModelEditor } from './ModelEditor.jsx'
import { useSettingsChanges, useSettingsLeave } from './SettingsLeave.jsx'
import {
  Cable,
  Copy,
  ExternalLink,
  ChevronDown,
  ChevronRight,
  KeyRound,
  Plus,
  RefreshCw,
  Sparkles,
  Check,
  Pencil,
  Server,
  Trash2,
  UserRound,
  ArrowRight,
} from 'lucide-react'
const labels = {
  'openai-completions': 'OpenAI Chat',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  gemini: 'Google Gemini',
  bedrock: 'Amazon Bedrock',
}
function ModelList({ bridge, row, busy, change, editing, edit }) {
  const [expanded, expand] = useState(false)
  const [draft, update] = useState('')
  const saveModels = useSettingsChanges(Boolean(draft.trim()))
  const setDefault = useSettingsChanges(false, busy)
  const locked = busy || editing !== null
  function add(e) {
    e.preventDefault()
    if (locked) return
    return saveModels(async () => {
      const models = readModels(draft)
      if (models.length && (await change('models', { models }, row))) {
        update('')
        expand(false)
      }
    })
  }
  return (
    <>
      <div className="neo-pref-subhead">
        <h4>
          可用模型 <small>{row.models.length}</small>
        </h4>
        {!row.readOnlyReason && (
          <button
            type="button"
            className="neo-pref-link"
            disabled={locked}
            aria-expanded={expanded}
            onClick={() => expand((v) => !v)}
          >
            <Plus size={15} />
            新增模型
          </button>
        )}
      </div>
      {expanded && (
        <form className="neo-pref-form" onSubmit={add}>
          <label>
            新增模型 ID
            <textarea
              autoFocus
              required
              rows={2}
              placeholder="每行一個模型 ID"
              disabled={busy}
              value={draft}
              onChange={(e) => update(e.target.value)}
            />
          </label>
          <div className="neo-pref-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                update('')
                expand(false)
              }}
            >
              取消
            </button>
            <button type="submit" disabled={busy || !readModels(draft).length} className="neo-pref-primary">
              加入模型
            </button>
          </div>
        </form>
      )}
      {row.models.length ? (
        <ul className="neo-connections-list">
          {row.models.map((m) => (
            <li key={m.id} className="neo-setting-row">
              <span>
                {m.name}
                {m.name !== m.id && (
                  <small>
                    <code>{m.id}</code>
                  </small>
                )}
              </span>
              <div className="neo-model-actions">
                {!row.subscription && !row.readOnlyReason && row.renameWritable && (
                  <button
                    type="button"
                    disabled={locked}
                    aria-label={'編輯模型 ' + m.id}
                    aria-expanded={editing === m.id}
                    onClick={() => {
                      expand(false)
                      edit(m.id)
                    }}
                  >
                    <Pencil size={13} />
                    編輯
                  </button>
                )}
                {row.defaultModel === m.id ? (
                  <span className="neo-pref-tag">
                    <Check size={13} />
                    預設模型
                  </span>
                ) : (
                  !row.readOnlyReason && (
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => setDefault(() => change('default', { model: m.id }, row))}
                    >
                      設為預設
                    </button>
                  )
                )}
              </div>
              {editing === m.id && (
                <ModelEditor
                  key={m.id}
                  bridge={bridge}
                  row={row}
                  model={m}
                  protocols={labels}
                  busy={busy}
                  change={change}
                  close={() => edit(null)}
                />
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="neo-pref-empty">還沒有模型，加入模型 ID 後即可選擇。</p>
      )}
    </>
  )
}
const readModels = (text) => [
  ...new Set(
    text
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  ),
]

function RemoveProvider({ row, busy, change, close }) {
  const dialog = useRef(null)
  useLayoutEffect(() => {
    const node = dialog.current
    if (node.showModal) node.showModal()
    else node.setAttribute('open', '')
    return () => node.close?.()
  }, [])
  return (
    <dialog
      className="neo-remove-provider"
      ref={dialog}
      aria-labelledby="remove-provider-title"
      aria-describedby="remove-provider-impact"
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation()
      }}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) close()
      }}
    >
      <h4 id="remove-provider-title">{uiText('移除供應商「{name}」？', { name: row.name })}</h4>
      <div id="remove-provider-impact">
        <code>{row.id}</code>
        <p>將移除這台裝置上的連線和模型設定，保留既有對話。</p>
        {row.removal === 'with-key' ? (
          <p>這條連線專用的本機 API 金鑰也會一併清除。</p>
        ) : (
          row.credential && <p>共用或外部管理的金鑰會保留。</p>
        )}
        {row.defaultModel && <p>預設模型將清空，請重新選擇。</p>}
      </div>
      <div className="neo-pref-actions">
        <button type="button" disabled={busy} onClick={close}>
          取消
        </button>
        <button
          type="button"
          className="neo-pref-danger"
          disabled={busy}
          onClick={async () => {
            await change('remove', {}, row)
            close()
          }}
        >
          <Trash2 size={14} />
          確認移除
        </button>
      </div>
    </dialog>
  )
}

function ProviderDetails({ row, busy, change, bridge }) {
  const [manage, show] = useState(false),
    [rename, edit] = useState(false),
    [name, update] = useState(row.name)
  const [editing, editModel] = useState(null)
  const [removing, askRemove] = useState(false)
  const locked = busy || editing !== null
  const input = useRef(null)
  const [keyPending, markKey] = useState(false)
  const block = useSettingsLeave()
  const saveKey = useSettingsChanges(keyPending)
  const saveName = useSettingsChanges(name.trim() !== row.name.trim())
  function toggleKey() {
    const toggle = () => {
      markKey(false)
      show(!manage)
    }
    if (!keyPending || !block?.(toggle)) toggle()
  }
  const canEnterKey = !row.readOnlyReason && !row.credentialIssue && row.credentialWritable !== false
  function store(e) {
    e.preventDefault()
    if (!locked) return saveKey(storeKey)
  }
  async function storeKey() {
    const field = input.current
    const value = field.value
    if (!value.trim()) return
    field.value = ''
    markKey(false)
    if (await change('credential', { value }, row)) show(false)
  }
  function label(e) {
    e.preventDefault()
    if (locked) return
    return saveName(async () => {
      if (await change('rename', { name: name.trim() }, row)) edit(false)
    })
  }
  return (
    <div className="neo-provider-settings">
      {!row.readOnlyReason && !row.credentialIssue && !row.subscription && row.protocol && (
        <CatalogPicker bridge={bridge} row={row} busy={locked} change={change} />
      )}
      <ModelList bridge={bridge} row={row} busy={busy} change={change} editing={editing} edit={editModel} />
      <div className="neo-provider-controls">
        <small>
          連線 ID　<code>{row.id}</code>
        </small>
        <div>
          {!row.readOnlyReason && row.renameWritable && (
            <button type="button" disabled={locked} onClick={() => edit((v) => !v)} aria-expanded={rename}>
              <Pencil size={14} />
              重新命名
            </button>
          )}
          {canEnterKey && row.credential && (
            <button type="button" disabled={locked} onClick={toggleKey} aria-expanded={manage}>
              <KeyRound size={14} />
              管理金鑰
            </button>
          )}
          {row.removal && !row.subscription && !row.readOnlyReason && (
            <button
              type="button"
              className="neo-pref-danger"
              disabled={locked}
              aria-haspopup="dialog"
              onClick={() => askRemove(true)}
            >
              <Trash2 size={14} />
              移除供應商
            </button>
          )}
        </div>
      </div>
      {removing && <RemoveProvider row={row} busy={busy} change={change} close={() => askRemove(false)} />}
      {rename && (
        <form onSubmit={label} className="neo-pref-form">
          <label>
            顯示名稱
            <input
              autoFocus
              maxLength={128}
              value={name}
              required
              disabled={locked}
              onChange={(e) => update(e.target.value)}
            />
          </label>
          <div className="neo-pref-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                edit(false)
                update(row.name)
              }}
            >
              取消
            </button>
            <button
              className="neo-pref-primary"
              disabled={locked || !name.trim() || name.trim() === row.name}
            >
              儲存名稱
            </button>
          </div>
        </form>
      )}
      {row.credentialIssue && <p role="alert">{row.credentialIssue}</p>}
      {row.readOnlyReason && <p className="neo-pref-note">{row.readOnlyReason}</p>}
      {!row.readOnlyReason && !row.credentialIssue && row.credentialWritable === false && (
        <p className="neo-pref-note">驗證資料由執行環境管理。</p>
      )}
      {canEnterKey && (manage || !row.credential) && (
        <form onSubmit={store} className="neo-pref-form neo-key-form">
          <label>
            API 金鑰
            <input
              ref={input}
              type="password"
              name="newApiKey"
              disabled={locked}
              maxLength={16384}
              autoComplete="new-password"
              onInput={event => markKey(!event.currentTarget.validity.valueMissing)}
              required
              placeholder={row.credential ? '輸入新金鑰以取代原設定' : '輸入這條連線的金鑰'}
            />
          </label>
          <button type="submit" disabled={locked}>
            儲存金鑰
          </button>
          <small>已儲存的金鑰不會回傳到設定頁。更換端點時請建立新連線。</small>
        </form>
      )}
    </div>
  )
}
function ProviderCreate({ data, busy, create, cancel }) {
  const [id, key] = useState(''),
    [name, title] = useState(''),
    [protocol, choose] = useState('openai-completions'),
    [url, endpoint] = useState(''),
    [models, editModels] = useState('')
  const needEndpoint = !['gemini', 'bedrock'].includes(protocol)
  useSettingsChanges(Boolean(id || name.trim() || url.trim() || models.trim() || protocol !== 'openai-completions'))
  return (
    <form
      className="neo-pref-card neo-pref-form"
      onSubmit={(e) => {
        e.preventDefault()
        if (!busy)
          void create({ id, name: name.trim(), protocol, url: url.trim(), models: readModels(models) })
      }}
    >
      <div className="neo-pref-subhead">
        <h4>新增 API 連線</h4>
      </div>
      <div className="neo-field-pair">
        <label>
          連線 ID
          <input
            autoFocus
            maxLength={96}
            required
            pattern="[A-Za-z0-9][A-Za-z0-9_.\-]*"
            value={id}
            placeholder="例如 team-api"
            disabled={busy}
            onChange={(e) => key(e.target.value)}
          />
        </label>
        <label>
          顯示名稱
          <input
            maxLength={128}
            required
            value={name}
            placeholder="在模型選單顯示的名稱"
            disabled={busy}
            onChange={(e) => title(e.target.value)}
          />
        </label>
      </div>
      <label>
        協議
        <select value={protocol} disabled={busy} onChange={(e) => choose(e.target.value)}>
          {data.protocols.map((p) => (
            <option key={p} value={p}>
              {labels[p] ?? p}
            </option>
          ))}
        </select>
      </label>
      <label>
        端點網址
        <input
          type="url"
          value={url}
          required={needEndpoint}
          placeholder={needEndpoint ? 'https://…' : '使用預設端點時可留空'}
          disabled={busy}
          onChange={(e) => endpoint(e.target.value)}
        />
      </label>
      <label>
        模型 ID，每行一項
        <textarea
          placeholder="可先留空，建立連線後取得清單"
          rows={3}
          value={models}
          disabled={busy}
          onChange={(e) => editModels(e.target.value)}
        />
      </label>
      <small>建立後再輸入金鑰，請勿將金鑰放在網址中。</small>
      <div className="neo-pref-actions">
        <button type="button" disabled={busy} onClick={cancel}>
          取消
        </button>
        <button className="neo-pref-primary" type="submit" disabled={busy || !id || !name.trim()}>
          建立連線
        </button>
      </div>
    </form>
  )
}

export function ConnectionsSettings({ bridge, navigate }) {
  const [data, set] = useState(null),
    [selected, pick] = useState(null),
    [busy, lock] = useState(false)
  const [error, issue] = useState(''),
    [rev, refresh] = useState(0)
  const generation = useRef(0)
  const block = useSettingsLeave()
  useSettingsChanges(false, busy)
  useEffect(() => {
    const serial = ++generation.current
    const off = bridge.onEvent((e) => {
      if (e.type === 'models/changed') refresh((v) => v + 1)
    })
    bridge.request('settings/providers').then(
      (r) => {
        if (serial === generation.current) set(r)
      },
      (e) => {
        if (serial === generation.current) issue(e.message)
      },
    )
    return () => {
      off()
      generation.current++
    }
  }, [bridge, rev])
  async function change(action, args, row) {
    if (busy) return false
    const serial = ++generation.current
    lock(true)
    issue('')
    try {
      const next = await bridge.request('settings/change-provider', {
        action,
        ...args,
        ...(row && { id: row.id, revision: row.revision }),
      })
      if (serial === generation.current) set(next)
      if (action === 'create') pick(args.id)
      if (action === 'remove') pick(null)
      return true
    } catch (e) {
      issue(e.message)
      if (e.code === 'PROVIDER_CHANGED' || e.code === 'PROVIDER_REMOVE_UNCONFIRMED') refresh((v) => v + 1)
      return false
    } finally {
      lock(false)
    }
  }
  const rows = data?.rows.filter((r) => !r.subscription) ?? []
  const configured = rows.filter((r) => r.configured || r.credential)
  const available = rows.filter((r) => !r.configured && !r.credential)
  function open(id) {
    const switchRow = () => {
      issue('')
      pick(selected === id ? null : id)
    }
    if (!block?.(switchRow)) switchRow()
  }
  function entry(row) {
    const expanded = selected === row.id
    return (
      <li key={row.id} className="neo-pref-card">
        <button
          type="button"
          className="neo-provider-summary"
          disabled={busy}
          aria-expanded={expanded}
          onClick={() => open(row.id)}
        >
          <span className="neo-pref-symbol">
            <Server size={18} />
          </span>
          <span className="neo-provider-id">
            <strong>{row.name}</strong>
            <small>
              {labels[row.protocol] ?? row.protocol} · {row.url ?? '由執行環境決定'}
            </small>
          </span>
          <span className="neo-pref-status" data-active={row.credential && !row.credentialIssue}>
            {row.credentialIssue ? '待核對' : row.credential ? '已設定憑證' : '未設定憑證'}
          </span>
          <ChevronDown className="neo-fold" size={16} />
        </button>
        {expanded && (
          <ProviderDetails bridge={bridge} key={row.revision} row={row} change={change} busy={busy} />
        )}
      </li>
    )
  }
  return (
    <div className="neo-feature-form neo-connections">
      <div className="neo-pref-toolbar">
        <p>管理這台裝置的 API 連線，展開供應商可設定金鑰與預設模型。</p>
        {selected !== ':new' && (
          <button
            type="button"
            disabled={busy || !data}
            className="neo-pref-primary"
            onClick={() => open(':new')}
          >
            <Plus size={15} />
            新增 API 連線
          </button>
        )}
      </div>
      {error && (
        <p role="alert">
          {error}{' '}
          <button
            type="button"
            onClick={() => {
              issue('')
              refresh((n) => n + 1)
            }}
          >
            重新整理
          </button>
        </p>
      )}
      {!data ? (
        !error && <p role="status">正在讀取連線…</p>
      ) : selected === ':new' ? (
        <ProviderCreate
          data={data}
          busy={busy}
          cancel={() => open(null)}
          create={(p) => change('create', p)}
        />
      ) : (
        <>
          <div className="neo-pref-subhead">
            <h4>API 連線</h4>
            <small>{configured.length} 條連線</small>
          </div>
          {configured.length ? (
            <ul className="neo-provider-list">{configured.map(entry)}</ul>
          ) : (
            <div className="neo-pref-card neo-pref-empty">
              <Cable size={21} />
              <strong>尚未設定 API 連線</strong>
              <span>{available.length
                ? '可新增端點，或從下方的內建供應商選擇。'
                : '按「新增 API 連線」連接模型，或在下方管理 ChatGPT 訂閱。'}</span>
            </div>
          )}
          {available.length > 0 && (
            <details className="neo-provider-builtin">
              <summary>
                內建的供應商 <small>{available.length}</small>
              </summary>
              <ul className="neo-provider-list">{available.map(entry)}</ul>
            </details>
          )}
          <div className="neo-pref-subhead">
            <h4>訂閱服務</h4>
          </div>
          <div className="neo-setting-row neo-pref-card">
            <span className="neo-pref-row-name">
              <span className="neo-pref-symbol">
                <Sparkles size={18} />
              </span>
              <span>
                {ui('ChatGPT／Codex')}
                <small>由 Coding Plan 管理登入和額度。</small>
              </span>
            </span>
            <button type="button" onClick={() => navigate('coding-plans')}>
              管理訂閱
              <ChevronRight size={14} />
            </button>
          </div>
        </>
      )}
    </div>
  )
}

function WindowUsage({ window }) {
  const percent = Number.isFinite(window.usedPercent) ? window.usedPercent : null
  const date = window.resetsAt ? new Date(window.resetsAt) : null
  return (
    <li>
      <div>
        <strong>{window.name}</strong>
        <span>{percent == null ? '使用量未回報' : percent + '% 已使用'}</span>
      </div>
      {percent != null && (
        <progress
          max={100}
          value={Math.max(0, Math.min(percent, 100))}
          aria-label={window.name + '已用額度'}
        />
      )}
      {date && Number.isFinite(+date) && <small>{date.toLocaleString()} 重設</small>}
    </li>
  )
}
// A new provider supplies its own login, quota and model actions. Unavailable
// providers never appear as disabled placeholders in the picker.
const subscriptionProviders = [{ id: 'openai-codex', name: 'OpenAI / Codex', Panel: OpenAiSubscription }]

export function CodingPlansSettings({ bridge, navigate }) {
  const [provider, choose] = useState(subscriptionProviders[0].id)
  const selected = subscriptionProviders.find((entry) => entry.id === provider) ?? subscriptionProviders[0]
  const Panel = selected.Panel
  return (
    <div className="neo-feature-form neo-coding-plan">
      <p>連接訂閱帳號，管理授權與可用模型。</p>
      <label className="neo-plan-provider">
        <span>訂閱提供商</span>
        <select aria-label="訂閱提供商" value={selected.id} onChange={(e) => choose(e.target.value)}>
          {subscriptionProviders.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <Panel key={selected.id} bridge={bridge} navigate={navigate} />
      <div className="neo-pref-subhead">
        <h4>按用量計費</h4>
      </div>
      <div className="neo-setting-row neo-pref-card">
        <span>
          API 連線<small>另外管理金鑰、供應商與模型。費用由設定的 API 價目估算。</small>
        </span>
        <button type="button" onClick={() => navigate('providers')}>
          供應商與模型
          <ChevronRight size={14} />
        </button>
      </div>
    </div>
  )
}

function SubscriptionContexts({ rows, busy, act }) {
  if (!rows?.length) return null
  const adjustable = rows.some(({ standard, maximum }) => standard && maximum > standard)
  return (
    <details className="neo-plan-context">
      <summary>模型上下文</summary>
      <p>
        {adjustable
          ? '依模型設定可用的上下文長度。調整後，已儲存的角色或目標可能需要重新確認模型。'
          : '更新模型清單後，可調整支援延長上下文的模型。'}
      </p>
      {rows.map(({ id, current, standard, maximum }) => (
        <div key={id} className="neo-setting-row">
          <span>
            {id}
            <small>{current.toLocaleString()} tokens</small>
          </span>
          {standard && maximum > standard && (
            <div className="neo-pref-actions">
              {current !== standard && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => act('set-context', { id, current, mode: 'default' })}
                >
                  恢復預設 <span>{standard.toLocaleString()}</span>
                </button>
              )}
              {current < maximum && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => act('set-context', { id, current, mode: 'maximum' })}
                >
                  使用上限 <span>{maximum.toLocaleString()}</span>
                </button>
              )}
            </div>
          )}
        </div>
      ))}
    </details>
  )
}

// The main process independently checks the current login and opens this
// exact page. Never construct a link from a response or include the code.
const devicePage = 'https://auth.openai.com/codex/device'

function DeviceAuthorization({ bridge, code, busy, recheck, cancel }) {
  const [browser, setBrowser] = useState('idle')
  const [copy, setCopy] = useState('idle')
  async function openPage() {
    setBrowser('opening')
    try {
      const accepted = await bridge.request('coding-plans/open-login')
      setBrowser(accepted === true ? 'requested' : 'failed')
    } catch (error) {
      if (bridgeErrorCode(error) === 'SUBSCRIPTION_SIGN_IN_CLOSED') {
        setBrowser('closed')
        void recheck()
      } else setBrowser('failed')
    }
  }
  async function copyAddress() {
    setCopy('copying')
    try {
      await navigator.clipboard.writeText(devicePage)
      setCopy('copied')
    } catch {
      setCopy('failed')
    }
  }
  return (
    <div className="neo-plan-login">
      {browser === 'closed' ? (
        <p role="alert">這次授權已結束，請重新檢查登入狀態。</p>
      ) : code ? (
        <>
          <strong>1. 開啟 OpenAI 授權頁</strong>
          <div className="neo-device-page">
            <span dir="ltr">{devicePage}</span>
            <button type="button" onClick={copyAddress} disabled={copy === 'copying'} aria-live="polite">
              {copy === 'copied' ? <Check size={14} /> : <Copy size={14} />}
              {copy === 'copied' ? '已複製網址' : '複製網址'}
            </button>
          </div>
          {copy === 'failed' && <p role="alert">無法複製，請選取網址手動複製。</p>}
          <button
            type="button"
            className="neo-pref-primary"
            disabled={busy || browser === 'opening'}
            onClick={openPage}
          >
            <ExternalLink size={15} />
            {browser === 'requested' || browser === 'failed' ? '重新開啟授權頁' : '開啟授權頁'}
          </button>
          <p role={browser === 'failed' ? 'alert' : 'status'}>
            {browser === 'opening'
              ? '正在請求系統開啟瀏覽器…'
              : browser === 'requested'
                ? '已請求系統開啟瀏覽器。若沒有看到新頁面，請在自己的裝置上手動開啟上方網址。'
                : browser === 'failed'
                  ? '無法開啟瀏覽器。請重試，或在自己的裝置上手動開啟上方網址。'
                  : '請按「開啟授權頁」，或在自己的裝置上手動開啟上方網址。'}
          </p>
          <strong>2. 輸入驗證碼並確認授權</strong>
          <div className="neo-device-code">
            <code dir="ltr">{code}</code>
            <small>僅在上方的 OpenAI 網址輸入，請勿分享驗證碼。</small>
          </div>
          <p role="status">正在等待 OpenAI 確認授權。完成後若仍未連接，請重新檢查登入。</p>
        </>
      ) : (
        <p role="status">此視窗沒有驗證碼。請回到開始登入的視窗，或取消後重新登入。</p>
      )}
      <div className="neo-price-actions">
        <button type="button" disabled={busy} onClick={recheck}>
          <RefreshCw size={14} />
          重新檢查登入
        </button>
        <button type="button" disabled={busy} onClick={cancel}>
          取消登入
        </button>
      </div>
    </div>
  )
}

function OpenAiSubscription({ bridge }) {
  const generation = useRef(0)
  const [{ data, attempt, ended }, update] = useState({ data: null, attempt: 0 })
  function set(next, action) {
    update((prev) => ({
      data: next,
      // Keep browser feedback on focus/refresh but never carry it into a new attempt.
      attempt: prev.attempt + Number(next?.login?.code !== prev.data?.login?.code),
      ended: !next || next.status === 'pending' || next.status === 'connected'
        ? null
        : action === 'cancel'
          ? 'cancelled'
          : prev.data?.status === 'pending' || action === 'start'
            ? 'ended'
            : prev.ended,
    }))
  }
  const [busy, lock] = useState(false),
    [error, issue] = useState(''),
    [confirm, ask] = useState(false),
    [nonce, reload] = useState(0)
  const refresh = useRef(null)
  const acting = useRef(false)
  const queued = useRef(false)
  const reconcileStart = useRef(false)
  useEffect(() => {
    let active = true
    let reading = false
    const load = async () => {
      if (!active) return
      if (reading || (acting.current && acting.current !== 'start')) {
        queued.current = true
        return
      }
      reading = true
      queued.current = false
      const serial = generation.current
      try {
        const result = await bridge.request('coding-plans/read')
        if (active && serial === generation.current) {
          // A read racing start may have seen the state before login or
          // after a cancellation in another window. Resolve that ambiguity
          // with one read after start, without flashing an obsolete code.
          if (acting.current === 'start') {
            if (result.status === 'connected') generation.current++
            else reconcileStart.current = result.status !== 'pending'
          }
          set(result)
          issue('')
        }
      } catch (e) {
        if (active && serial === generation.current) issue(e.message)
      } finally {
        reading = false
        if (active && queued.current && (!acting.current || acting.current === 'start')) void load()
      }
    }
    refresh.current = load
    const off = bridge.onEvent((e) => {
      if (e.type !== 'coding-plans/changed') return
      ask(false)
      void load()
    })
    void load()
    return () => {
      active = false
      refresh.current = null
      generation.current++
      off()
    }
  }, [bridge, nonce])
  useEffect(() => {
    if (data?.status !== 'pending') return
    const onFocus = () => {
      void refresh.current?.()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [data?.status])
  async function act(action, context) {
    if (acting.current) return
    const serial = ++generation.current
    acting.current = action
    reconcileStart.current = false
    lock(true)
    issue('')
    try {
      const r = await bridge.request('coding-plans/change', {
        action,
        account: data?.account,
        ...(context && { context }),
      })
      if (serial === generation.current) {
        if (action === 'start' && r.status === 'pending' && reconcileStart.current) queued.current = true
        else set(r, action)
      }
      ask(false)
    } catch (e) {
      if (serial === generation.current) {
        issue(action === 'start' ? '無法取得驗證碼。請檢查連線，再按「使用 ChatGPT 繼續」。' : e.message)
        if (
          [
            'SUBSCRIPTION_CHANGED',
            'SUBSCRIPTION_ALREADY_ACTIVE',
            'PROVIDER_CHANGED',
            'CATALOG_CONTEXT_CHANGED',
          ].includes(e.code)
        ) {
          ask(false)
          set(null)
          queued.current = true
        }
      }
    } finally {
      acting.current = false
      lock(false)
      if (queued.current) void refresh.current?.()
    }
  }
  const connected = data?.status === 'connected'
  const expired = data?.status === 'reauth-required'
  const pending = data?.status === 'pending'
  const confirmCurrent = (connected || expired) && data.account != null && confirm === data.account
  return (
    <>
      <section className="neo-plan-account neo-pref-card" aria-label="ChatGPT 訂閱">
        <header>
          <span className="neo-pref-symbol">
            <Sparkles size={20} />
          </span>
          <strong>{ui('ChatGPT／Codex')}</strong>
          <span className="neo-pref-status" data-active={connected}>
            {connected
              ? '已連接'
              : pending
                ? '等待授權'
                : expired
                  ? '需要重新授權'
                  : data
                    ? '未連接'
                    : error
                      ? '無法讀取'
                      : '讀取中'}
          </span>
        </header>
        {data?.label && (
          <div className="neo-pref-place">
            <UserRound size={17} />
            <div>
              <strong>{data.label}</strong>
              {typeof data.plan === 'string' && <small>{data.plan}</small>}
            </div>
          </div>
        )}
        {data && !connected && !pending && (
          <div className="neo-plan-login">
            <p>
              {expired
                ? '請重新授權目前的帳號。想使用其他帳號時，請先登出。'
                : '登入 ChatGPT 後，可在 I-Harness 中選用訂閱提供的 Codex 模型。'}
            </p>
            <p role="status">
              {busy && acting.current === 'start'
                ? '正在向 OpenAI 取得驗證碼…'
                : ended === 'cancelled'
                  ? '已取消登入。'
                  : ended
                    ? '這次登入已結束或驗證碼已過期。請重新登入以取得新碼。'
                    : '下一步會顯示驗證碼，不會自動開啟瀏覽器。'}
            </p>
            <button type="button" className="neo-pref-primary" disabled={busy} onClick={() => act('start')}>
              使用 ChatGPT 繼續
              <ArrowRight size={15} />
            </button>
          </div>
        )}
        {pending && (
          <DeviceAuthorization
            key={attempt}
            bridge={bridge}
            code={data.login?.code}
            busy={busy}
            recheck={() => refresh.current?.()}
            cancel={() => act('cancel')}
          />
        )}
        {connected && (
          <div className="neo-setting-row">
            <span>
              訂閱模型
              <small>
                {data.linked
                  ? '已連結 ' + data.models.length + ' 個模型，開啟工作台時會自動更新。'
                  : '加入後，你可以在會話的模型選單中選擇。'}
              </small>
              {data.catalogVersion && <small>Codex 模型目錄版本 {data.catalogVersion}</small>}
              {data.catalogIssue && <small role="alert">{data.catalogIssue}</small>}
            </span>
            <button type="button" disabled={busy} onClick={() => act('use-models')}>
              {data.linked ? '更新模型清單' : '把可用模型加入選單'}
            </button>
          </div>
        )}
        {connected && data.linked && <SubscriptionContexts rows={data.contexts} busy={busy} act={act} />}
      </section>
      {error && (
        <p role="alert">
          {error}{' '}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              issue('')
              reload((n) => n + 1)
            }}
          >
            重新整理
          </button>
        </p>
      )}
      {connected && (
        <>
          <div className="neo-pref-subhead">
            <h4>訂閱額度</h4>
            <button type="button" disabled={busy} onClick={() => act('refresh')}>
              <RefreshCw size={14} />
              更新額度
            </button>
          </div>
          {data.windows?.length ? (
            <ul className="neo-plan-windows neo-pref-card">
              {data.windows.map((w, i) => (
                <WindowUsage key={i} window={w} />
              ))}
            </ul>
          ) : (
            <small>目前沒有已回報的額度視窗。</small>
          )}
          {(data.creditBalance?.balance != null || data.availableCount != null) && (
            <dl className="neo-pref-card neo-plan-credits">
              {data.creditBalance?.balance != null && (
                <div>
                  <dt>可用點數</dt>
                  <dd>{data.creditBalance.balance}</dd>
                </div>
              )}
              {data.availableCount != null && (
                <div>
                  <dt>可用重置卡</dt>
                  <dd>{data.availableCount}</dd>
                </div>
              )}
            </dl>
          )}
        </>
      )}
      {(connected || expired) && data.account && (
        <div className="neo-setting-row neo-pref-card">
          <span>
            {confirmCurrent ? '確認登出目前的 ChatGPT 帳號？' : '管理登入狀態'}
            <small>登出後，這個訂閱將無法再用於模型請求。</small>
          </span>
          <div className="neo-pref-actions">
            {confirmCurrent && (
              <button type="button" disabled={busy} onClick={() => ask(false)}>
                保留帳號
              </button>
            )}
            <button
              type="button"
              className={confirmCurrent ? 'neo-pref-danger' : ''}
              disabled={busy || !data.account}
              onClick={() => (confirmCurrent ? act('signout') : ask(data.account))}
            >
              {confirmCurrent ? '確認登出此帳號' : '登出'}
            </button>
          </div>
        </div>
      )}
    </>
  )
}
