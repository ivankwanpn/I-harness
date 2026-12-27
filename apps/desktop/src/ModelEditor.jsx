import React, { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import { useSettingsChanges } from './SettingsLeave.jsx'

const limits = [
  ['contextWindow', '上下文視窗'],
  ['maxTokens', '每次請求的輸出上限'],
  ['inputTokenLimit', '模型輸入上限'],
  ['outputTokenLimit', '模型輸出上限'],
]
const fieldText = (fields) => ({
  id: fields.id,
  name: fields.name ?? '',
  protocol: fields.protocol ?? '',
  inputModalities: fields.inputModalities?.slice().sort().join(',') ?? '',
  ...Object.fromEntries(limits.map(([key]) => [key, String(fields[key] ?? '')])),
})
const tokenFields = new Set(limits.map(([key]) => key))
function changes(original, draft) {
  const patch = {}
  for (const [key, raw] of Object.entries(draft)) {
    const value = raw.trim()
    if (value === original[key]) continue
    patch[key] =
      value === ''
        ? null
        : tokenFields.has(key)
          ? Number(value)
          : key === 'inputModalities'
            ? value.split(',').reverse()
            : value
  }
  return patch
}
export function ModelEditor({ bridge, row, model, protocols, busy, change, close }) {
  const [original, init] = useState(null)
  const [draft, update] = useState(null)
  const [error, issue] = useState('')
  useEffect(() => {
    let active = true
    bridge.request('settings/model', { id: row.id, revision: row.revision, model: model.id }).then(
      (data) => {
        if (!active) return
        if (!data?.fields) {
          issue('這個模型沒有可單獨編輯的設定。')
          return
        }
        const saved = fieldText(data.fields)
        init(saved)
        update(saved)
      },
      (e) => {
        if (active) issue(e.message)
      },
    )
    return () => {
      active = false
    }
  }, [bridge, row.id, row.revision, model.id])
  const changed = draft ? changes(original, draft) : {}
  const dirty = Object.keys(changed).length > 0
  const saveModel = useSettingsChanges(dirty, busy)
  if (!draft)
    return (
      <div className="neo-model-pending">
        {error ? <small role="alert">{error}</small> : <small role="status">正在讀取模型設定…</small>}
        <button type="button" onClick={close}>
          取消
        </button>
      </div>
    )
  const duplicate = draft.id.trim() !== model.id && row.models.some((m) => m.id === draft.id.trim())
  const invalid = limits.some(
    ([key]) =>
      draft[key] !== '' &&
      (!/^\d+$/.test(draft[key]) || !Number.isSafeInteger(+draft[key]) || +draft[key] < 1),
  )
  const errorText = duplicate ? '這條連線已有相同識別碼的模型。' : invalid ? 'Token 上限須為正整數。' : ''
  const blocked = busy || !!errorText || !draft.id.trim() || !dirty
  const bind = (key) => ({
    value: draft[key],
    disabled: busy,
    onChange: (e) => update({ ...draft, [key]: e.target.value }),
  })
  const numberInput = ([key, label]) => (
    <label key={key}>
      {label}
      <input type="text" name={key} inputMode="numeric" placeholder="自動" {...bind(key)} />
    </label>
  )
  return (
    <form
      className="neo-pref-form neo-model-editor"
      aria-label={'編輯模型 ' + model.id}
      onSubmit={(e) => {
        e.preventDefault()
        if (!blocked) return saveModel(async () => {
          if (await change('edit-model', { model: model.id, fields: changed }, row)) close()
        })
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && !busy) {
          e.preventDefault()
          close()
        }
      }}
    >
      <div className="neo-field-pair">
        <label>
          模型 ID
          <input
            name="id"
            autoFocus
            maxLength={256}
            autoComplete="off"
            spellCheck={false}
            required
            {...bind('id')}
          />
        </label>
        <label>
          顯示名稱
          <input name="name" maxLength={128} placeholder={draft.id || model.id} {...bind('name')} />
        </label>
        {limits.slice(0, 2).map(numberInput)}
      </div>
      <small>單位為 token。留空會移除自訂值，沿用模型或供應商設定。</small>
      <details>
        <summary>進階設定</summary>
        <div className="neo-field-pair">
          {limits.slice(2).map(numberInput)}
          <label>
            協議
            <select name="protocol" {...bind('protocol')}>
              <option value="">跟隨連線</option>
              {Object.entries(protocols).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            輸入類型
            <select name="inputModalities" {...bind('inputModalities')}>
              <option value="">跟隨連線</option>
              <option value="text">文字</option>
              <option value="image,text">文字與圖片</option>
              {original.inputModalities === 'image' && <option value="image">圖片</option>}
            </select>
          </label>
        </div>
      </details>
      {changed.id && <small>更改模型 ID 後，已指定舊 ID 的對話和角色需要重新選擇模型。</small>}
      {errorText && <small role="alert">{errorText}</small>}
      <div className="neo-pref-actions">
        <button type="button" disabled={busy} onClick={close}>
          取消
        </button>
        <button type="submit" className="neo-pref-primary" disabled={blocked}>
          <Check size={14} />
          儲存模型
        </button>
      </div>
    </form>
  )
}
