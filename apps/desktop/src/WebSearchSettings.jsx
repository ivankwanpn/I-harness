import React, { useEffect, useRef, useState } from 'react'
import { Globe, RefreshCw, Search } from 'lucide-react'
import { ui } from './ui-language.mjs'
import { useSettingsChanges } from './SettingsLeave.jsx'

const fields = ['searchProvider', 'fetchProvider', 'count', 'maxUses', 'searchBilling', 'fetchBilling']
const changed = (draft) => draft && fields.some((name) => draft[name] !== draft.saved[name])
const snapshot = (saved) => ({ saved, ...saved, stale: false })

function Billing({ label, state, value, onChange, showProviders }) {
  const { accounts, hasEnvKey } = state
  const selected = accounts.find((account) => account.id === value)
  const ready =
    value === 'auto' ? hasEnvKey || accounts.length === 1 : value === 'env' ? hasEnvKey : !!selected
  return (
    <>
      <label className="neo-setting-row">
        <span>
          {label}
          <small>
            {value === 'auto'
              ? '優先使用會話的 DeepSeek 官方連線，再檢查 DEEPSEEK_API_KEY 或唯一可用的官方連線。'
              : '只使用所選連線的 API 金鑰。'}
          </small>
        </span>
        <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="auto">自動選擇</option>
          {(hasEnvKey || value === 'env') && (
            <option value="env" disabled={!hasEnvKey}>
              DEEPSEEK_API_KEY
            </option>
          )}
          {!selected && !['auto', 'env'].includes(value) && (
            <option value={value} disabled>
              原連線無法使用
            </option>
          )}
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name === a.id ? a.name : a.name + ' · ' + a.id}
            </option>
          ))}
        </select>
      </label>
      {!ready && (
        <div className="neo-setting-row neo-web-hint" role="status">
          <span>
            {value === 'auto' && accounts.length > 1
              ? '有多條可用連線，請選擇一條計費連線。'
              : '尚無可用金鑰。請先設定 DeepSeek 官方 API 連線，再選擇計費方式。'}
          </span>
          <button type="button" onClick={showProviders}>
            供應商與模型
          </button>
        </div>
      )}
    </>
  )
}

export function WebSearchSettings({ bridge, showTools, showProviders }) {
  const [draft, change] = useState(null)
  const [enabledServices, setServices] = useState(null)
  const [error, issue] = useState('')
  const [busy, work] = useState(false)
  const [saved, markSaved] = useState(false)
  const [nonce, reload] = useState(0)
  const pending = useRef(false)
  useEffect(() => {
    let active = true,
      generation = 0
    const load = async (reset) => {
      const n = ++generation
      try {
        const [state, catalog] = await Promise.all([
          bridge.request('settings/web-search'),
          bridge.request('extensions/list'),
        ])
        if (!active || n !== generation) return
        setServices(catalog.entries.some((row) => row.id === 'connected-services' && row.enabled))
        change((current) => {
          if (current && state.revision < current.saved.revision) return current
          if (!reset && changed(current))
            return { ...current, stale: current.saved.revision !== state.revision }
          return snapshot(state)
        })
        if (reset) issue('')
      } catch (e) {
        if (active && n === generation) issue(e.message)
      }
    }
    const off = bridge.onEvent((event) => {
      if (
        event.type === 'web-search/changed' ||
        event.type === 'extensions/changed' ||
        event.type === 'models/changed'
      )
        void load(false)
    })
    void load(true)
    return () => {
      active = false
      off()
    }
  }, [bridge, nonce])

  function edit(fields) {
    issue('')
    markSaved(false)
    change((s) => ({ ...s, ...fields }))
  }
  function reset() {
    markSaved(false)
    reload((n) => n + 1)
  }
  async function submit(event) {
    event.preventDefault()
    if (pending.current || !changed(draft) || draft.stale) return
    pending.current = true
    work(true)
    issue('')
    try {
      const state = await bridge.request('settings/save-web-search', {
        revision: draft.saved.revision,
        searchProvider: draft.searchProvider,
        fetchProvider: draft.fetchProvider,
        count: draft.count,
        maxUses: draft.maxUses,
        searchBilling: draft.searchProvider === 'off' ? 'auto' : draft.searchBilling,
        fetchBilling: draft.fetchProvider !== 'deepseek' ? 'auto' : draft.fetchBilling,
      })
      change((s) => (s.saved.revision > state.revision ? s : snapshot(state)))
      markSaved(true)
    } catch (e) {
      if (e.code === 'WEB_SEARCH_CHANGED') change((s) => ({ ...s, stale: true }))
      issue(e.message)
    } finally {
      pending.current = false
      work(false)
    }
  }
  const dirty = Boolean(changed(draft))
  useSettingsChanges(dirty, busy)
  if (!draft)
    return error ? (
      <div role="alert">
        {error}{' '}
        <button type="button" onClick={reset}>
          重新載入
        </button>
      </div>
    ) : (
      <p role="status">正在讀取搜尋設定…</p>
    )

  const disabled = busy || draft.stale
  const { searchProvider: search, fetchProvider: page } = draft
  const invalidCount = !Number.isInteger(draft.count) || draft.count < 1 || draft.count > 50
  const invalidMax = !Number.isInteger(draft.maxUses) || draft.maxUses < 1 || draft.maxUses > 10
  return (
    <form className="neo-web-search" aria-label="網頁搜尋設定" onSubmit={submit} noValidate>
      <fieldset className="neo-pref-card" disabled={disabled}>
        <label className="neo-setting-row">
          <span>
            <strong>
              <Search size={15} aria-hidden="true" />
              搜尋網頁
            </strong>
            <small>
              {search === 'off'
                ? '模型無法使用網頁搜尋工具。'
                : search === 'messages'
                  ? '由 DeepSeek 模型執行搜尋，每次查詢會額外消耗模型 token。'
                  : search === 'auto'
                    ? '自動使用 DeepSeek Search API。查詢可能產生費用。'
                    : '直接取得網頁標題、摘要和來源連結。查詢可能產生費用。'}
            </small>
          </span>
          <select
            aria-label="搜尋服務"
            value={search}
            onChange={(e) =>
              edit({
                searchProvider: e.target.value,
                count: invalidCount ? draft.saved.count : draft.count,
                maxUses: invalidMax ? draft.saved.maxUses : draft.maxUses,
              })
            }
          >
            <option value="off">停用</option>
            <option value="auto">自動選擇</option>
            <option value="deepseek">DeepSeek Search API</option>
            <option value="messages">DeepSeek Messages（舊版）</option>
          </select>
        </label>
        {search !== 'off' && (
          <div className="neo-web-options">
            {search === 'messages' ? (
              <label className="neo-setting-row">
                <span>
                  每次請求的搜尋上限<small>1–10</small>
                </span>
                <input
                  aria-label="每次請求的搜尋上限"
                  type="number"
                  min="1"
                  max="10"
                  step="1"
                  aria-invalid={invalidMax}
                  value={draft.maxUses}
                  onChange={(e) => edit({ maxUses: e.target.value === '' ? '' : Number(e.target.value) })}
                />
              </label>
            ) : (
              <label className="neo-setting-row">
                <span>
                  搜尋結果數量<small>1–50</small>
                </span>
                <input
                  aria-label="搜尋結果數量"
                  type="number"
                  min="1"
                  max="50"
                  step="1"
                  aria-invalid={invalidCount}
                  value={draft.count}
                  onChange={(e) => edit({ count: e.target.value === '' ? '' : Number(e.target.value) })}
                />
              </label>
            )}
            <Billing
              label={ui('搜尋計費連線')}
              state={draft}
              value={draft.searchBilling}
              onChange={(searchBilling) => edit({ searchBilling })}
              showProviders={showProviders}
            />
          </div>
        )}
      </fieldset>
      <fieldset className="neo-pref-card" disabled={disabled}>
        <label className="neo-setting-row">
          <span>
            <strong>
              <Globe size={15} aria-hidden="true" />
              讀取網址
            </strong>
            <small>
              {page === 'off'
                ? '模型無法使用一般網頁讀取工具。'
                : page === 'http'
                  ? '由本機匿名讀取公開 HTTPS 網頁，無須 API 金鑰。'
                  : '將網址交給 DeepSeek 讀取，取得 Markdown 內容。可能產生費用。'}
            </small>
          </span>
          <select
            aria-label="網頁讀取服務"
            value={page}
            onChange={(e) => edit({ fetchProvider: e.target.value })}
          >
            <option value="off">停用</option>
            <option value="http">本機直接讀取</option>
            <option value="deepseek">DeepSeek Fetch API</option>
          </select>
        </label>
        {page === 'deepseek' && (
          <div className="neo-web-options">
            <Billing
              label={ui('讀取計費連線')}
              state={draft}
              value={draft.fetchBilling}
              onChange={(fetchBilling) => edit({ fetchBilling })}
              showProviders={showProviders}
            />
          </div>
        )}
      </fieldset>
      {(search !== 'off' || page !== 'off') && !enabledServices && (
        <div className="neo-pref-toolbar" role="status">
          <span>網頁搜尋需要啟用「已連接的 MCP 與語言工具」。</span>
          <button type="button" disabled={busy} onClick={showTools}>
            前往工作區工具
          </button>
        </div>
      )}
      <small>儲存不會送出查詢。下次載入工具時套用，停用或更換服務會阻止尚未送出的舊請求。</small>
      {draft.stale ? (
        <p role="alert">網頁搜尋設定已變更，請重新整理。</p>
      ) : (
        error && <p role="alert">{error}</p>
      )}
      <div className="neo-pref-actions">
        <small role="status">{dirty ? '尚未儲存' : saved ? '已儲存' : null}</small>
        {(dirty || draft.stale || error) && (
          <button type="button" onClick={reset} disabled={busy}>
            <RefreshCw size={13} />
            {draft.stale || error ? '重新載入' : '取消'}
          </button>
        )}
        <button
          type="submit"
          className="neo-pref-primary"
          disabled={disabled || !dirty || invalidCount || invalidMax}
        >
          {busy ? '正在儲存…' : '儲存搜尋設定'}
        </button>
      </div>
    </form>
  )
}
