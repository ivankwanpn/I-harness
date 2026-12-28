import React, { useLayoutEffect, useRef, useState } from 'react'
import { Maximize, ZoomIn, ZoomOut } from 'lucide-react'
import { uiText, useLanguage } from './ui-language.mjs'
import './image-preview.css'

const formats = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

function imageUrl({ mediaType, dataBase64, totalBytes, width, height }) {
  if (!formats.has(mediaType) || ![width, height, totalBytes].every(n => Number.isSafeInteger(n) && n > 0) ||
      totalBytes > 10 * 1024 * 1024 || typeof dataBase64 !== 'string' ||
      dataBase64.length !== 4 * Math.ceil(totalBytes / 3)) throw Error('Invalid image payload')
  let bytes
  if (Uint8Array.fromBase64) bytes = Uint8Array.fromBase64(dataBase64)
  else {
    const binary = atob(dataBase64)
    bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  }
  if (bytes.byteLength !== totalBytes) throw Error('Incomplete image payload')
  return URL.createObjectURL(new Blob([bytes], { type: mediaType }))
}

// A verified UTF-8 SVG is displayed only as an image. Do not insert its
// markup in the workbench or navigate a browser to its object URL.
function previewUrl(file) {
  if (!/\.svg$/i.test(file.path)) return imageUrl(file)
  if (!file.content || file.nextOffset !== undefined || file.offset !== 0 || file.totalBytes > 1024 * 1024)
    throw Error('Invalid SVG source')
  return URL.createObjectURL(new Blob([file.content], { type: 'image/svg+xml' }))
}

export function ImagePreview({ file, memory }) {
  useLanguage()
  const identity = JSON.stringify([file.source, file.path, file.version, file.revision])
  return (
    <section className="neo-image-preview" aria-label={uiText('圖片預覽')}>
      <ImageFile key={identity} file={file} identity={identity} memory={memory} />
    </section>
  )
}

function ImageFile({ file, identity, memory }) {
  const [url, setUrl] = useState(null)
  const failed = url === false
  useLayoutEffect(() => {
    if (failed) return
    let local
    try {
      local = previewUrl(file)
    } catch {
      setUrl(false)
      return
    }
    setUrl(local)
    return () => URL.revokeObjectURL(local)
  }, [failed, file.mediaType, file.content, file.path, file.dataBase64, file.totalBytes, file.width, file.height])

  if (failed) return (
    <div className="neo-image-error">
      <p role="alert">{uiText('無法顯示這張圖片。')}</p>
      <button type="button" className="neo-action" onClick={() => setUrl(null)}>{uiText('重新載入圖片')}</button>
    </div>
  )
  return url && <ImageView key={url} file={file} url={url} fail={() => setUrl(false)}
    identity={identity} memory={memory} />
}

function ImageView({ file, url, fail, identity, memory }) {
  const viewport = useRef(null), center = useRef(null)
  const [size, loaded] = useState(null)
  const [area, resize] = useState(null)
  const [local, update] = useState(null)
  const { width, height } = size ?? file
  const fit = area && Math.min(1, area.width / width, area.height / height)
  const minimum = Math.min(0.1, fit)
  const maximum = 8
  const saved = memory ? memory.image : local
  const zoom = saved?.identity === identity && Number.isFinite(saved.zoom) &&
    saved.zoom > 0 && saved.zoom <= maximum ? saved.zoom : null
  const scale = zoom ?? fit
  const ready = !!size && !!scale

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      if (width > 0 && height > 0) resize({ width, height })
    })
    observer.observe(viewport.current)
    return () => observer.disconnect()
  }, [])

  // Keep the point at the middle of the pane in view as either scrollbar appears.
  function change(value) {
    if (!ready || value === zoom) return
    const pane = viewport.current
    center.current = value === null || !pane.scrollWidth || !pane.scrollHeight ? null : {
      x: (pane.scrollLeft + pane.clientWidth / 2) / pane.scrollWidth,
      y: (pane.scrollTop + pane.clientHeight / 2) / pane.scrollHeight,
    }
    const next = { identity, zoom: value }
    if (memory) memory.image = next
    update(next)
  }
  useLayoutEffect(() => {
    const pane = viewport.current, point = zoom === null ? null : center.current
    pane.scrollLeft = point ? pane.scrollWidth * point.x - pane.clientWidth / 2 : 0
    pane.scrollTop = point ? pane.scrollHeight * point.y - pane.clientHeight / 2 : 0
  }, [zoom])
  const smaller = () => change(Math.max(minimum, scale * 0.8))
  const larger = () => change(Math.min(maximum, scale * 1.25))
  function keyDown(event) {
    if (!ready || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey ||
        event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === '+' || event.key === '=') larger()
    else if (event.key === '-') smaller()
    else if (event.key === '1') change(1)
    else if (event.key === '0') change(null)
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  const fitLabel = uiText('適合視窗'), original = uiText('原始大小')
  return <>
    <div className="neo-image-controls">
      <span dir="ltr">{width && height ? width + ' × ' + height : 'SVG'}</span>
      <div>
        <button type="button" className="neo-icon" aria-label={uiText('縮小')} title={uiText('縮小')}
          aria-keyshortcuts="-" disabled={!ready || scale <= minimum} onClick={smaller}>
          <ZoomOut size={15} aria-hidden="true" />
        </button>
        <span role="status">{ready ? (scale < 0.01 ? (scale * 100).toFixed(1) : Math.round(scale * 100)) + '%' : '—'}</span>
        <button type="button" className="neo-icon" aria-label={uiText('放大')} title={uiText('放大')}
          aria-keyshortcuts="=" disabled={!ready || scale >= maximum} onClick={larger}>
          <ZoomIn size={15} aria-hidden="true" />
        </button>
        <button type="button" className="neo-icon" aria-label={original} title={original}
          aria-keyshortcuts="1" disabled={!ready} aria-pressed={zoom === 1} onClick={() => change(1)}>1:1</button>
        <button type="button" className="neo-icon" aria-label={fitLabel} title={fitLabel}
          aria-keyshortcuts="0" disabled={!ready} aria-pressed={zoom === null} onClick={() => change(null)}>
          <Maximize size={15} aria-hidden="true" />
        </button>
      </div>
    </div>
    <div className="neo-image-viewport" ref={viewport} tabIndex={0} role="region"
      aria-label={file.path} aria-busy={!ready} onKeyDown={keyDown}>
      {!ready && <p role="status">{uiText('正在載入圖片…')}</p>}
      <img src={url} alt={file.path} draggable={false} hidden={!ready}
        style={ready ? { width: width * scale } : undefined}
        onError={fail}
        onLoad={({ currentTarget: image }) => loaded({
          width: image.naturalWidth || file.width, height: image.naturalHeight || file.height,
        })} />
    </div>
  </>
}
