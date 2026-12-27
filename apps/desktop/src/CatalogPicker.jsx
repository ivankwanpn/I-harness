import React, { useState, useRef, useEffect } from 'react'
import { ListPlus, RefreshCw, Search } from 'lucide-react'
import { useSettingsChanges } from './SettingsLeave.jsx'

export function CatalogPicker({ bridge, row, change, busy }) {
  const active = useRef(0)
  const [items, set] = useState(),
    [error, tell] = useState(''),
    [pending, loading] = useState(false)
  const [query, search] = useState(''),
    [selected, pick] = useState(new Set())
  const saveModels = useSettingsChanges(Boolean(items && selected.size))
  useEffect(
    () => () => {
      active.current++
    },
    [],
  )
  async function discover() {
    const id = ++active.current
    loading(true)
    tell('')
    search('')
    pick(new Set())
    set(undefined)
    try {
      const reply = await bridge.request('settings/discover-models', { id: row.id, revision: row.revision })
      if (active.current === id) set(reply)
    } catch (error) {
      if (active.current === id) tell(error.message || '目前無法取得清單，仍可手動新增模型。')
    } finally {
      if (active.current === id) loading(false)
    }
  }
  const installed = new Set(row.models.map((m) => m.id))
  const results =
    items?.models.filter((m) => (m.name + ' ' + m.id).toLowerCase().includes(query.trim().toLowerCase())) ??
    []
  const available = results.filter((r) => !installed.has(r.id))
  const all = available.length > 0 && available.every((r) => selected.has(r.id))
  function mark(rows, value) {
    pick((old) => {
      const next = new Set(old)
      for (const m of rows)
        if (value) next.add(m.id)
        else next.delete(m.id)
      return next
    })
  }
  return (
    <div className="neo-catalog">
      <div className="neo-catalog-line">
        <button type="button" disabled={pending || busy} onClick={discover}>
          {items ? <RefreshCw size={14} /> : <ListPlus size={15} />}
          {pending ? '正在取得模型…' : items ? '重新取得' : '取得模型清單'}
        </button>
        <small>
          {row.protocol === 'bedrock' ? '使用目前 AWS 區域的模型目錄。' : '取得清單後可選擇要加入的模型。'}
        </small>
      </div>
      {error && <p role="alert">{error}</p>}
      {items && (
        <div className="neo-catalog-choice">
          {items.models.length ? (
            <>
              <div className="neo-catalog-line">
                <label>
                  <Search size={14} />
                  <input
                    type="search"
                    autoFocus
                    aria-label="篩選可用模型"
                    placeholder="搜尋名稱或模型 ID"
                    value={query}
                    onChange={(e) => search(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  disabled={!available.length || busy}
                  onClick={() => mark(available, !all)}
                >
                  {all ? '取消全選' : '全選符合項目'}
                </button>
              </div>
              <div className="neo-catalog-rows" role="group" aria-label="供應商回報的模型">
                {results.map((m) => {
                  const known = installed.has(m.id)
                  return (
                    <label key={m.id} title={m.id}>
                      <input
                        type="checkbox"
                        disabled={known || busy}
                        aria-label={m.id}
                        checked={known || selected.has(m.id)}
                        onChange={(e) => mark([m], e.target.checked)}
                      />
                      <span>
                        {m.name}
                        {m.name !== m.id && <small>{m.id}</small>}
                      </span>
                      <small>
                        {known
                          ? '已加入'
                          : [
                              m.contextWindow ? m.contextWindow.toLocaleString() + ' tokens' : null,
                              m.inputModalities?.includes('image') ? '圖片' : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                      </small>
                    </label>
                  )
                })}
                {!results.length && <p role="status">找不到符合的模型。</p>}
              </div>
            </>
          ) : (
            <p role="status">供應商沒有回報可用的文字模型。已保留原有清單。</p>
          )}
          <div className="neo-pref-actions">
            <small>
              共 {items.models.length} 項 · 已選 {selected.size} 項新增
            </small>
            <button type="button" disabled={busy} onClick={() => set(undefined)}>
              關閉清單
            </button>
            {items.models.length > 0 && (
              <button
                type="button"
                disabled={!selected.size || busy}
                className="neo-pref-primary"
                onClick={() => saveModels(async () => {
                  if (await change('catalog', { version: items.version, models: [...selected] }, row))
                    set(undefined)
                })}
              >
                加入所選模型
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
