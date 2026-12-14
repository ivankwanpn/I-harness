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

// Desktop owns the files. A workbench can unmount while its host is reading
// a bound input or its next draft is still decoding.
export function useVideoLibrary(bridge) {
  return useWindowVideos(bridge, true)
}

// A single-workspace port already scopes its events and requests.
export function useVideoAttachments(bridge, sessionId) {
  const getAttachments = useWindowVideos(bridge, false)
  return getAttachments(undefined, sessionId)
}

const inputKey = (workspaceScope, sessionId, id) => JSON.stringify([workspaceScope, sessionId, id])

function useWindowVideos(bridge, scoped) {
  const drafts = useRef(new Map()),
    leases = useRef(new Map())
  const [, draw] = useState(0)
  const refresh = () => draw((n) => n + 1)
  const hasTarget = (workspaceScope, sessionId) =>
    !!sessionId && (!scoped || (typeof workspaceScope === 'string' && !!workspaceScope))

  function release(key) {
    const lease = leases.current.get(key)
    if (!lease) return
    leases.current.delete(key)
    for (const active of lease.reads.values()) active.abort()
    if (lease.item !== drafts.current.get(lease.owner)) lease.item.controller.abort()
  }

  useEffect(() => {
    const onNotice = async (evt) => {
      const { sessionId, token, call } = evt
      const workspaceScope = scoped ? evt.workspaceScope : undefined
      const fact = evt.type === 'committed' ? evt.record?.fact : undefined
      const inputId = fact?.inputId ?? evt.inputId
      if (!inputId?.startsWith('video:') || !hasTarget(workspaceScope, sessionId)) return
      const id = inputId.slice(6),
        key = inputKey(workspaceScope, sessionId, id),
        lease = leases.current.get(key)
      if (evt.type === 'video/read') {
        if (!token || lease?.reads.has(token)) return
        let data = null
        if (lease && call?.videoId === id) {
          const active = new AbortController()
          lease.reads.set(token, active)
          try {
            data = await sample(lease.item.media, call, active.signal)
          } catch {
            /* a missing segment is reported as unavailable, never replaced by another source */
          } finally {
            lease.reads.delete(token)
          }
          if (active.signal.aborted) return
        }
        await bridge.request('video/return', {
          ...(scoped && { workspaceScope }),
          sessionId,
          inputId,
          token,
          data,
        })
        return
      }
      if (!lease) return
      if (evt.type === 'video/release') {
        lease.reads.get(token)?.abort()
        return
      }
      const done = [
        'turn/end',
        'turn/failed',
        'turn/stopped',
        'turn/interrupted',
        'input/cancelled',
      ].includes(fact?.type)
      if ((done || fact?.type === 'input/admitted') && drafts.current.get(lease.owner) === lease.item) {
        drafts.current.delete(lease.owner)
        refresh()
      }
      if (done) release(key)
    }
    const stop = bridge.onEvent((event) => {
      void onNotice(event).catch(() => {})
    })
    return () => {
      stop()
      for (const key of leases.current.keys()) release(key)
      for (const item of drafts.current.values()) item.controller.abort()
      drafts.current.clear()
    }
  }, [bridge, scoped])

  return function getAttachments(workspaceScope, sessionId) {
    const owner = JSON.stringify([workspaceScope, sessionId])
    const key = (id) => inputKey(workspaceScope, sessionId, id)
    function clear() {
      const prior = drafts.current.get(owner)
      if (!prior) return
      drafts.current.delete(owner)
      if (leases.current.get(key(prior.id))?.item !== prior) prior.controller.abort()
      refresh()
    }
    function select(file) {
      if (!hasTarget(workspaceScope, sessionId)) return
      const id = crypto.randomUUID(),
        controller = new AbortController()
      clear()
      const item = { id, name: file.name, controller, sessionId }
      drafts.current.set(owner, item)
      refresh()
      void openChromiumVideo(file, elements, controller.signal).then(
        (media) => {
          if (drafts.current.get(owner) !== item) {
            media.close()
            return
          }
          item.media = media
          refresh()
        },
        () => {
          if (drafts.current.get(owner) !== item) return
          item.error = '這個影片無法在本機解碼。請檢查檔案格式。'
          refresh()
        },
      )
    }
    function bind(id) {
      const draft = drafts.current.get(owner)
      if (!draft?.media || id !== draft.id || leases.current.has(key(id))) throw Error('請重新選取影片。')
      leases.current.set(key(id), { owner, item: draft, reads: new Map() })
    }
    return { draft: drafts.current.get(owner), select, clear, bind, release: (id) => release(key(id)) }
  }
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
