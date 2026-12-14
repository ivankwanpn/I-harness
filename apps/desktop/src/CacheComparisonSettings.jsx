import React, { useEffect, useRef, useState } from 'react'

export function CacheComparisonSettings({ bridge }) {
  const [pref, setPref] = useState(null),
    [error, issue] = useState(''),
    [busy, setBusy] = useState(false)
  const current = useRef(0)
  function adopt(p) {
    setPref((old) => (!old || p.revision >= old.revision ? p : old))
  }
  useEffect(() => {
    const key = ++current.current
    setPref(null)
    issue('')
    setBusy(false)
    const read = () =>
      bridge.request('usage/cache-comparison').then(
        (p) => {
          if (key === current.current) adopt(p)
        },
        (e) => {
          if (key === current.current) issue(e.message || '無法讀取比較設定。')
        },
      )
    void read()
    const stop = bridge.onEvent((e) => {
      if (e.type === 'usage/comparison-changed') void read()
    })
    return () => {
      current.current++
      stop()
    }
  }, [bridge])
  async function change(action) {
    if (!pref || busy) return
    const key = current.current
    setBusy(true)
    issue('')
    try {
      const p = await bridge.request('usage/configure-comparison', { action, expected: pref.revision })
      if (current.current === key) adopt(p)
    } catch (e) {
      if (current.current === key) {
        issue(e.message || '無法變更比較設定。')
        try {
          const p = await bridge.request('usage/cache-comparison')
          if (current.current === key) adopt(p)
        } catch {}
      }
    } finally {
      if (current.current === key) setBusy(false)
    }
  }
  return (
    <details className="neo-cache-pref">
      <summary>本機輸入比較</summary>
      <label>
        <input
          type="checkbox"
          role="switch"
          checked={pref?.enabled === true}
          disabled={!pref || busy}
          onChange={() => change(pref.enabled ? 'disable' : 'enable')}
        />{' '}
        重開後比較輸入
      </label>
      <p className="neo-usage-note">
        開啟後，這個工作區會為每段會話的各種用途保存最近一次的加密比對資料。可核對指令、工具、訊息及路由的變化。對話原文和圖片不會寫入比對資料。
      </p>
      {pref?.enabled && (
        <>
          <p className="neo-usage-note">
            {pref.protection === 'windows-current-user'
              ? '金鑰由目前 Windows 使用者的 DPAPI 保護。'
              : '金鑰保存在僅限目前系統使用者讀寫的目錄。'}{' '}
            關閉會清除已儲存的基準。原用量收據會保留。
          </p>
          <button type="button" disabled={busy} onClick={() => change('clear')}>
            清除已儲存的比較基準
          </button>
        </>
      )}
      {pref?.cleanupPending && (
        <p role="status">
          舊基準已停用，尚未確認清除完成。{' '}
          <button type="button" disabled={busy} onClick={() => change('retry-erasure')}>
            重試清除
          </button>
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  )
}
