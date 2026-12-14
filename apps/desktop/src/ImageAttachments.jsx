import React, { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { X } from 'lucide-react'
import { SettingsDialog } from '../build/retained.mjs'
import { inspectFiles, readImageDraft, watchImageDrafts } from './image-drafts.mjs'

// Desktop owns one of these across workspace visits. Only pending work and
// notices live here. IndexedDB still owns the verified images.
export function createImageActivity() {
  const states = new Map(),
    listeners = new Set()
  let current
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    get: (key) => states.get(key),
    update(key, value) {
      if (value) states.set(key, value)
      else if (!states.delete(key)) return
      for (const notify of listeners) notify()
    },
    bind(key, bridge) {
      const target = { key, bridge }
      current = target
      return () => {
        if (current === target) current = null
      }
    },
    // FileReader can finish after a round trip. Resolve the port only when
    // inspectFiles actually requests validation, and only for the same draft.
    inspect(key, sessionId, files) {
      const port = {
        request(kind, params) {
          if (!key || current?.key !== key)
            throw Object.assign(Error('已切換會話。'), { code: 'VIEW_REPLACED' })
          return current.bridge.request(kind, params)
        },
      }
      return inspectFiles(port, sessionId, files)
    },
  }
}

export function useImageActivity(key, images, bridge) {
  const store = useMemo(() => images ?? createImageActivity(), [images])
  const state = useSyncExternalStore(store.subscribe, () => store.get(key))
  useLayoutEffect(() => {
    if (key && bridge) return store.bind(key, bridge)
  }, [store, key, bridge])
  function busy() {
    return store.get(key)?.busy === true
  }
  async function run(work) {
    if (!key || busy()) return
    store.update(key, { busy: true })
    try {
      await work()
      store.update(key, null)
      return true
    } catch (error) {
      const retry = '圖片草稿無法更新，請重新選取圖片。'
      const replaced = error?.code === 'VIEW_REPLACED' || /^VIEW_REPLACED(?: · |$)/.test(error?.message)
      store.update(key, { error: replaced ? ['已切換會話。', retry].join(' ') : error?.message || retry })
      return false
    }
  }
  return {
    run,
    busy,
    inspect: (sessionId, files) => store.inspect(key, sessionId, files),
    pending: state?.busy === true,
    error: state?.error,
    dismiss: () => {
      if (!busy()) store.update(key, null)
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
