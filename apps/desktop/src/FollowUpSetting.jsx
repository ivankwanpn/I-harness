import React, { useSyncExternalStore } from 'react'
const key = 'neo-busy-follow-up'
function read() {
  try {
    return localStorage.getItem(key) === 'steer' ? 'steer' : 'queue'
  } catch {
    return 'queue'
  }
}
function subscribe(f) {
  const update = (e) => {
    if (e.type === 'neo-follow-up-changed' || e.key === key || e.key === null) f()
  }
  window.addEventListener('storage', update)
  window.addEventListener('neo-follow-up-changed', update)
  return () => {
    window.removeEventListener('storage', update)
    window.removeEventListener('neo-follow-up-changed', update)
  }
}
export function useFollowUp() {
  return useSyncExternalStore(subscribe, read, () => 'queue')
}
export function FollowUpSetting() {
  const value = useFollowUp()
  return (
    <label className="neo-setting-row">
      <span>
        回合進行中按送出<small>引導在當前回合的下一步生效。圖片需目前模型支援；含引用的訊息會排隊。閒置時開始一般對話。</small>
      </span>
      <select
        aria-label="回合進行中按送出"
        value={value}
        onChange={(e) => {
          localStorage.setItem(key, e.target.value)
          window.dispatchEvent(new Event('neo-follow-up-changed'))
        }}
      >
        <option value="queue">排入下一回合</option>
        <option value="steer">引導目前回合</option>
      </select>
    </label>
  )
}
