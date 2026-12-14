import React, { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { SettingsDialog } from '../build/retained.mjs'
import { readImageDraft, watchImageDrafts } from './image-drafts.mjs'

// The editor is shared by multiple open conversations. Keep pending operations
// and late validation errors with the attachment store key that started them.
export function useImageActivity(key) {
  const active = useRef(new Map())
  const [states, show] = useState(() => new Map())
  const state = states.get(key)
  function update(value) {
    if (value) active.current.set(key, value)
    else active.current.delete(key)
    show(new Map(active.current))
  }
  function busy() {
    return active.current.get(key)?.busy === true
  }
  async function run(work) {
    if (!key || busy()) return
    update({ busy: true })
    try {
      await work()
      update(null)
      return true
    } catch (error) {
      update({ error: error?.message || '圖片草稿無法更新，請重新選取圖片。' })
      return false
    }
  }
  return {
    run,
    busy,
    pending: state?.busy === true,
    error: state?.error,
    dismiss: () => {
      if (!busy()) update(null)
    },
  }
}

export function useImageDraft(key) {
  const [current, setCurrent] = useState(null)
  useEffect(() => {
    if (!key) return
    let alive = true,
      ticket = 0
    const reload = () => {
      const version = ++ticket
      void readImageDraft(key)
        .then((items) => {
          if (alive && version === ticket) setCurrent({ key, items })
        })
        .catch(() => {
          if (alive && version === ticket) setCurrent({ key, items: [], error: '無法讀取本機圖片草稿。' })
        })
    }
    const off = watchImageDrafts((changed) => {
      if (changed === key) reload()
    })
    reload()
    return () => {
      alive = false
      off()
    }
  }, [key])
  return current?.key === key ? current : null
}
function DraftImage({ item, remove, disabled }) {
  const [url, setUrl] = useState('')
  const [preview, setPreview] = useState(false),
    [digest, setDigest] = useState(null)
  useEffect(() => {
    const value = URL.createObjectURL(item.blob)
    setUrl(value)
    return () => URL.revokeObjectURL(value)
  }, [item.blob])
  useEffect(() => {
    if (!preview) return
    let current = true
    setDigest(null)
    void item.blob
      .arrayBuffer()
      .then((bytes) => crypto.subtle.digest('SHA-256', bytes))
      .then((bytes) => {
        if (current)
          setDigest(Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join(''))
      })
      .catch(() => {
        if (current) setDigest('unavailable')
      })
    return () => {
      current = false
    }
  }, [preview, item.blob])
  const label = item.ref.name ?? '圖片'
  return (
    <div className="neo-draft-image">
      <button
        type="button"
        className="neo-open-draft-image"
        aria-label={'檢視待送圖片 ' + label}
        title={'檢視待送圖片 ' + label}
        disabled={!url}
        onClick={() => setPreview(true)}
      >
        {url && <img src={url} alt={label} />}
        <span>{label}</span>
      </button>
      <button
        type="button"
        disabled={disabled}
        aria-label={'移除圖片 ' + label}
        title={'移除圖片 ' + label}
        onClick={() => remove(item.id)}
      >
        <X size={13} />
      </button>
      {preview && (
        <SettingsDialog
          title={label}
          closeLabel="關閉圖片預覽"
          initialFocusSelector=".settings-dialog-close"
          className="timeline-image-dialog neo-original-image"
          onClose={() => setPreview(false)}
        >
          <img src={url} alt={label} />
          <p>
            {item.ref.width} × {item.ref.height} · {item.ref.bytes.toLocaleString()} bytes ·{' '}
            {item.ref.mediaType}
          </p>
          <details>
            <summary>檔案 SHA-256</summary>
            {digest === item.ref.sha256 ? (
              <code>{digest}</code>
            ) : (
              <span role={digest ? 'alert' : 'status'}>
                {digest ? '無法核對草稿原圖。' : '正在核對原圖…'}
              </span>
            )}
          </details>
        </SettingsDialog>
      )}
    </div>
  )
}
export function DraftImages({ items, remove, disabled }) {
  if (!items.length) return null
  return (
    <div className="neo-draft-images" aria-label="待送出的圖片">
      {items.map((item) => (
        <DraftImage key={item.id} item={item} remove={remove} disabled={disabled} />
      ))}
    </div>
  )
}
