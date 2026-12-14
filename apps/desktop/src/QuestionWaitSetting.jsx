import React, { useEffect, useState } from 'react'
export function QuestionWaitSetting({ bridge }) {
  const [choice, set] = useState(null),
    [busy, work] = useState(false),
    [error, issue] = useState(''),
    [nonce, refresh] = useState(0)
  useEffect(() => {
    let live = true
    bridge.request('settings/question-wait').then(
      (v) => {
        if (live) set(v)
      },
      (e) => {
        if (live) issue(e.message)
      },
    )
    return () => {
      live = false
    }
  }, [bridge, nonce])
  async function save(value) {
    work(true)
    issue('')
    try {
      set(
        await bridge.request('settings/save-question-wait', {
          revision: choice.revision,
          idleMinutes: value === '' ? null : Number(value),
        }),
      )
    } catch (e) {
      issue(e.message)
      refresh((n) => n + 1)
    } finally {
      work(false)
    }
  }
  return (
    <>
      <label className="neo-setting-row">
        <span>
          問題無人回答時<small>等待期間若有輸入就重新計時。這項設定不適用於權限核準。</small>
        </span>
        <select
          aria-label="問題無人回答時"
          disabled={!choice || busy}
          value={choice?.idleMinutes ?? ''}
          onChange={(e) => save(e.target.value)}
        >
          {[1, 5, 10, 30, 60].map((m) => (
            <option key={m} value={m}>
              {m} 分鐘後略過
            </option>
          ))}
          <option value="">一直等候</option>
        </select>
      </label>
      {error && <small role="alert">{error}</small>}
    </>
  )
}
