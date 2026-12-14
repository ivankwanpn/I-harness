import React, { useEffect, useState } from 'react'
import { Monitor, Sun, Moon, Check } from 'lucide-react'
import { languages, setLanguage, useLanguage } from './ui-language.mjs'

const themes = [
  ['system', '跟隨系統', Monitor],
  ['light', '淺色', Sun],
  ['dark', '深色', Moon],
]
const preferences = {
  theme: { key: 'neo-appearance-v1', fallback: 'dark', values: themes },
  size: {
    key: 'neo-message-size-v1',
    fallback: 'normal',
    values: [
      ['small', '較小'],
      ['normal', '標準'],
      ['large', '較大'],
    ],
  },
  spacing: {
    key: 'neo-message-spacing-v1',
    fallback: 'normal',
    values: [
      ['compact', '緊湊'],
      ['normal', '標準'],
    ],
  },
}
function load(id) {
  const { key, values, fallback } = preferences[id]
  try {
    const v = localStorage.getItem(key)
    if (values.some(([value]) => value === v)) return v
  } catch {}
  return fallback
}
function read() {
  return { theme: load('theme'), size: load('size'), spacing: load('spacing') }
}
function apply(state, media) {
  const screen = document.documentElement.dataset
  screen.theme = state.theme === 'system' ? (media.matches ? 'dark' : 'light') : state.theme
  screen.messageSize = state.size
  screen.messageSpacing = state.spacing
}
const belongs = (key) => key === null || Object.values(preferences).some((p) => p.key === key)
export function initializeAppearance() {
  const media = matchMedia('(prefers-color-scheme: dark)')
  const refresh = () => apply(read(), media)
  refresh()
  media.addEventListener('change', refresh)
  window.addEventListener('storage', (e) => {
    if (belongs(e.key)) refresh()
  })
}
const localChange = 'neo-appearance-changed'
function saveAppearance(id, value) {
  localStorage.setItem(preferences[id].key, value)
  const next = read()
  apply(next, matchMedia('(prefers-color-scheme: dark)'))
  window.dispatchEvent(new Event(localChange))
  return next
}
export function toggleAppearance() {
  return saveAppearance('theme', document.documentElement.dataset.theme === 'light' ? 'dark' : 'light')
}

export function Appearance() {
  const language = useLanguage()
  const [state, set] = useState(read),
    [error, issue] = useState('')
  useEffect(() => {
    const changed = (e) => {
      if (belongs(e.key)) set(read())
    }
    window.addEventListener('storage', changed)
    const sync = () => set(read())
    window.addEventListener(localChange, sync)
    return () => {
      window.removeEventListener('storage', changed)
      window.removeEventListener(localChange, sync)
    }
  }, [])
  function select(id, value) {
    try {
      set(saveAppearance(id, value))
      issue('')
    } catch {
      issue('無法儲存這台裝置的外觀偏好。')
    }
  }
  const setting = (id, label) => (
    <div className="neo-setting-row">
      <span>{label}</span>
      <div className="neo-setting-segment" role="group" aria-label={label}>
        {preferences[id].values.map(([v, title]) => (
          <button key={v} type="button" aria-pressed={state[id] === v} onClick={() => select(id, v)}>
            {title}
          </button>
        ))}
      </div>
    </div>
  )
  return (
    <>
      <p className="neo-settings-help">調整這台裝置上的配色與對話閱讀方式。</p>
      <div className="neo-pref-group">
        <h4>介面語言</h4>
        <div className="neo-pref-card">
          <div className="neo-setting-row neo-interface-language">
            <span>這項設定只影響介面，不會改變模型回覆的語言。</span>
            <div className="neo-setting-segment" role="group" aria-label="切換介面語言">
              {languages.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  lang={id}
                  aria-pressed={language === id}
                  onClick={() => {
                    try {
                      setLanguage(id)
                      issue('')
                    } catch {
                      issue('無法儲存這台裝置的外觀偏好。')
                    }
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
      <div className="neo-pref-group">
        <h4>配色</h4>
        <div className="neo-theme-options" role="group" aria-label="工作台配色">
          {themes.map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              aria-pressed={state.theme === id}
              onClick={() => select('theme', id)}
            >
              <span className={'neo-theme-thumbnail ' + id} aria-hidden="true">
                <span>
                  <i />
                  <i />
                  <i />
                </span>
                <span>
                  <i />
                  <i />
                  <i />
                  <i />
                </span>
              </span>
              <span>
                <Icon size={15} />
                {label}
                {state.theme === id && <Check size={15} />}
              </span>
            </button>
          ))}
        </div>
      </div>
      <div className="neo-pref-group">
        <h4>對話</h4>
        <div className="neo-pref-card">
          {setting('size', '訊息文字大小')}
          {setting('spacing', '訊息間距')}
        </div>
      </div>
      <div className="neo-pref-group">
        <h4>對話預覽</h4>
        <div className="neo-pref-card neo-text-preview">
          <div className="timeline-message timeline-user">初次接手這個專案，可以從哪裡開始？</div>
          <div className="timeline-message timeline-assistant">
            先讀 <code>README.md</code> 了解啟動方式，再從入口檔案追蹤一次完整的執行流程。
          </div>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
    </>
  )
}
