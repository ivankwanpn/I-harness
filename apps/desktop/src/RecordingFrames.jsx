import React, { useRef, useEffect, useState } from 'react'
import { Film, X } from 'lucide-react'
import { openChromiumVideo } from '@ih-neo/media'

const elements = {
  video: () => document.createElement('video'),
  canvas: () => document.createElement('canvas'),
  audioContext: (rate) => new OfflineAudioContext(1, 1, rate),
}
function url(file, signal) {
  signal.throwIfAborted()
  const reader = new FileReader()
  return new Promise((resolve, reject) => {
    const cancel = () => reader.abort()
    const finish = () => signal.removeEventListener('abort', cancel)
    reader.onload = () => {
      finish()
      resolve(reader.result)
    }
    reader.onabort = reader.onerror = () => {
      finish()
      reject(Error('影片資料已失效。'))
    }
    signal.addEventListener('abort', cancel, { once: true })
    reader.readAsDataURL(file)
  })
}
async function sample(media, call, signal) {
  if (call.kind === 'metadata') return media.info
  if (call.kind !== 'read') return null
  const audio = call.modalities.includes('audio')
  const result = await media.read(
    {
      startSeconds: call.startSeconds,
      endSeconds: call.endSeconds,
      ...(call.frames && { frames: call.frames }),
      audio,
    },
    signal,
  )
  const out = {}
  if (call.frames) {
    out.frames = []
    for (const { timestampSeconds, file } of result.frames)
      out.frames.push({ timestampSeconds, imageUrl: await url(file, signal) })
  }
  if (audio) {
    if (result.audio) {
      const { file, startSeconds } = result.audio
      out.audio = {
        startSeconds,
        durationSeconds: (file.size - 44) / 48000,
        audioUrl: await url(file, signal),
      }
    } else if (media.info.hasAudio === false) out.audio = null
  }
  return out
}

// The file stays in this window, scoped to a single input. No file paths or
// external URLs are accepted by the reader. Unmounting a session view alone
// must not interrupt the active conversation in another tab.
export function useVideoAttachments(bridge, sessionId) {
  const drafts = useRef(new Map()),
    leases = useRef(new Map())
  const [, draw] = useState(0)
  const refresh = () => draw((n) => n + 1)
  function discard(owner) {
    const prior = drafts.current.get(owner)
    drafts.current.delete(owner)
    if (prior && !leases.current.has(prior.id)) prior.controller.abort()
    refresh()
  }
  function select(file) {
    const id = crypto.randomUUID(),
      controller = new AbortController()
    discard(sessionId)
    const item = { id, name: file.name, controller, sessionId }
    drafts.current.set(sessionId, item)
    refresh()
    void openChromiumVideo(file, elements, controller.signal).then(
      (media) => {
        if (drafts.current.get(sessionId) !== item) {
          media.close()
          return
        }
        item.media = media
        refresh()
      },
      () => {
        if (drafts.current.get(sessionId) !== item) return
        item.error = '這個影片無法在本機解碼。請檢查檔案格式。'
        refresh()
      },
    )
  }
  function bind(id) {
    const draft = drafts.current.get(sessionId)
    if (!draft?.media || id !== draft.id || leases.current.has(id)) throw Error('請重新選取影片。')
    leases.current.set(id, draft)
  }
  function release(id) {
    const clip = leases.current.get(id)
    leases.current.delete(id)
    if (clip && clip !== drafts.current.get(clip.sessionId)) clip.controller.abort()
  }
  useEffect(() => {
    const inflight = new Map()
    const onNotice = async (evt) => {
      const fact = evt.record?.fact
      const inputId = evt.inputId ?? fact?.inputId
      if (!inputId?.startsWith('video:')) return
      const id = inputId.slice(6),
        item = leases.current.get(id)
      if (evt.type === 'video/read') {
        const { sessionId, token, call } = evt
        const active = new AbortController()
        inflight.set(token, active)
        let data = null
        try {
          if (item && item.sessionId === sessionId && call.videoId === id) {
            data = await sample(item.media, call, AbortSignal.any([active.signal, item.controller.signal]))
          }
        } catch {
          /* a missing segment is reported as unavailable, never replaced by another source */
        } finally {
          inflight.delete(token)
        }
        if (!active.signal.aborted)
          await bridge.request('video/return', { sessionId, inputId, token, data }).catch(() => {})
        return
      }
      if (!item || evt.sessionId !== item.sessionId) return
      if (evt.type === 'video/release') inflight.get(evt.token)?.abort()
      if (
        evt.type === 'committed' &&
        fact?.type === 'input/admitted' &&
        drafts.current.get(evt.sessionId) === item
      ) {
        drafts.current.delete(evt.sessionId)
        refresh()
      }
      if (
        ['turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted', 'input/cancelled'].includes(
          fact?.type,
        )
      ) {
        if (drafts.current.get(evt.sessionId) === item) drafts.current.delete(evt.sessionId)
        release(id)
        refresh()
      }
    }
    const stop = bridge.onEvent((e) => {
      void onNotice(e).catch(() => {})
    })
    return () => {
      stop()
      for (const v of inflight.values()) v.abort()
      for (const m of [leases.current, drafts.current]) {
        for (const item of m.values()) item.controller.abort()
        m.clear()
      }
    }
  }, [bridge])
  return { draft: drafts.current.get(sessionId), select, clear: () => discard(sessionId), bind, release }
}
export function VideoAttachment({ item, disabled, remove, modelName }) {
  if (!item) return null
  const info = item.media?.info
  return (
    <div className="neo-video-attachment">
      <Film size={16} />
      <span title={item.name}>
        <b>{item.name}</b>
        <small>
          {info
            ? info.durationSeconds.toFixed(1) +
              ' 秒 · ' +
              info.width +
              ' × ' +
              info.height +
              (modelName
                ? ' · 送出後 ' + modelName + ' 可按需讀取畫面' + (info.hasAudio === false ? '' : '與聲音')
                : '')
            : item.error || '正在檢查影片…'}
        </small>
      </span>
      <button type="button" className="neo-icon" disabled={disabled} onClick={remove} aria-label="移除影片">
        <X size={15} />
      </button>
    </div>
  )
}
