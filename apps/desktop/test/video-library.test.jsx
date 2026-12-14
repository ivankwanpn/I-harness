import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openChromiumVideo } from '@ih-neo/media'
import { useVideoAttachments, useVideoLibrary } from '../src/RecordingFrames.jsx'

vi.mock('@ih-neo/media', () => ({ openChromiumVideo: vi.fn() }))

const a = { workspaceScope: 'a', sessionId: 'same' }
const b = { workspaceScope: 'b', sessionId: 'same' }
const frame = { kind: 'read', startSeconds: 0, endSeconds: 1, modalities: ['frames'], frames: { fps: 1 } }

let dom, root, bridge, listeners, videos
beforeEach(async () => {
  openChromiumVideo.mockReset()
  dom = new JSDOM('<main></main>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('FileReader', dom.window.FileReader)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
  listeners = new Set()
  bridge = {
    onEvent: vi.fn((listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }),
    request: vi.fn(async () => true),
  }
})

afterEach(async () => {
  try {
    await act(async () => root.unmount())
  } finally {
    dom.window.close()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

function Workbench({ getAttachments, target }) {
  videos = getAttachments(target.workspaceScope, target.sessionId)
  return null
}

function Desktop({ target }) {
  const getAttachments = useVideoLibrary(bridge)
  return <Workbench key={target.workspaceScope} getAttachments={getAttachments} target={target} />
}

const show = (target) => act(async () => root.render(<Desktop target={target} />))
const emit = (event) =>
  act(async () => {
    for (const listener of listeners) listener(event)
  })
const read = (address, token, call = { kind: 'metadata' }) =>
  emit({ type: 'video/read', ...address, token, call: { videoId: address.inputId.slice(6), ...call } })
const commit = ({ inputId, ...target }, type) =>
  emit({ type: 'committed', ...target, record: { fact: { type, inputId } } })
const reply = (address, token, data) => ['video/return', { ...address, token, data }]
const file = () => new window.File(['fixture'], 'clip.mp4', { type: 'video/mp4' })

async function select(durationSeconds) {
  const media = { info: { durationSeconds, width: 16, height: 9 }, read: vi.fn(), close: vi.fn() }
  openChromiumVideo.mockImplementationOnce(async (_file, _elements, signal) => {
    signal.addEventListener('abort', media.close, { once: true })
    return media
  })
  await act(async () => videos.select(file()))
  return { ...media, id: videos.draft.id, inputId: 'video:' + videos.draft.id }
}

it('requires an explicit target and keeps a late decoder result with the original draft', async () => {
  for (const target of [{}, { sessionId: 'same' }, { workspaceScope: 'a' }]) {
    await show(target)
    await act(async () => videos.select(file()))
    expect(videos.draft).toBeUndefined()
  }
  expect(openChromiumVideo).not.toHaveBeenCalled()
  expect(bridge.request).not.toHaveBeenCalled()
  await show(a)
  const pending = Promise.withResolvers()
  openChromiumVideo.mockReturnValueOnce(pending.promise)
  await act(async () => videos.select(file()))
  const draft = videos.draft
  await show(b)
  const other = await select(1)
  const media = { info: { durationSeconds: 3 }, close: vi.fn() }
  await act(async () => pending.resolve(media))
  expect(videos.draft.id).toBe(other.id)
  expect(videos.draft.media.info).toEqual(other.info)
  await show(a)
  expect(videos.draft).toBe(draft)
  expect(videos.draft.media).toBe(media)
})

it('retains unsent drafts and serves a bound input while its workbench is unmounted', async () => {
  await show(a)
  const sent = await select(2)
  const address = { ...a, inputId: sent.inputId }
  videos.bind(sent.id)
  await show(b)
  expect(videos.draft).toBeUndefined()
  expect(() => videos.bind(sent.id)).toThrow()
  videos.release(sent.id)
  await commit(address, 'input/admitted')
  const other = await select(3)
  await read(address, 'background')
  expect(bridge.request.mock.calls).toEqual([reply(address, 'background', sent.info)])
  await show(a)
  expect(videos.draft).toBeUndefined()
  const draft = await select(4)
  await show(b)
  expect(videos.draft.id).toBe(other.id)
  await commit(address, 'turn/end')
  expect(sent.close).toHaveBeenCalledTimes(1)
  expect(other.close).not.toHaveBeenCalled()
  await show(a)
  expect(videos.draft.id).toBe(draft.id)
  expect(draft.close).not.toHaveBeenCalled()
  expect(bridge.onEvent).toHaveBeenCalledTimes(1)
  await act(async () => videos.clear())
  expect(draft.close).toHaveBeenCalledTimes(1)
  expect(other.close).not.toHaveBeenCalled()
})

it('matches workspace, session, input and call before returning media to the requesting host', async () => {
  await show(a)
  const clip = await select(5)
  const address = { ...a, inputId: clip.inputId }
  videos.bind(clip.id)
  await read({ sessionId: a.sessionId, inputId: clip.inputId }, 'no-scope')
  expect(bridge.request).not.toHaveBeenCalled()
  for (const mismatch of [b, { sessionId: 'other' }, { inputId: 'video:other' }]) {
    const target = { ...address, ...mismatch }
    await commit(target, 'input/cancelled')
    await read(target, 'missing')
    expect(bridge.request.mock.calls.at(-1)).toEqual(reply(target, 'missing', null))
  }
  await read(address, 'wrong-call', { kind: 'metadata', videoId: 'other' })
  expect(bridge.request.mock.calls.at(-1)).toEqual(reply(address, 'wrong-call', null))
  expect(videos.draft.id).toBe(clip.id)
  await read(address, 'valid')
  expect(bridge.request.mock.calls.at(-1)).toEqual(reply(address, 'valid', clip.info))
})

it('isolates pending reads even when two hosts issue the same input ID and token', async () => {
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001')
  const pending = Promise.withResolvers()
  const cancelled = Promise.withResolvers()
  await show(a)
  const first = await select(6)
  videos.bind(first.id)
  const inputId = first.inputId
  first.read.mockReturnValueOnce(pending.promise)
  await show(b)
  const second = await select(7)
  expect(second.inputId).toBe(inputId)
  videos.bind(second.id)
  second.read.mockReturnValueOnce(cancelled.promise)
  await read({ ...b, inputId }, 'shared', frame)
  // Cancel the older request after a second host has reused its token.
  await read({ ...a, inputId }, 'shared', frame)
  const firstSignal = first.read.mock.calls[0][1]
  const secondSignal = second.read.mock.calls[0][1]
  const release = { type: 'video/release', ...b, inputId, token: 'shared' }
  for (const mismatch of [{ sessionId: 'other' }, { inputId: 'video:other' }, { token: 'other' }]) {
    await emit({ ...release, ...mismatch })
    expect(secondSignal.aborted).toBe(false)
  }
  await emit(release)
  expect(secondSignal.aborted).toBe(true)
  expect(firstSignal.aborted).toBe(false)
  cancelled.resolve({ frames: [] })
  const image = new window.Blob(['A'], { type: 'image/png' })
  pending.resolve({ frames: [{ timestampSeconds: 0, file: image }] })
  await vi.waitFor(() => expect(bridge.request).toHaveBeenCalledTimes(1))
  expect(bridge.request).toHaveBeenCalledWith('video/return', {
    ...a,
    inputId,
    token: 'shared',
    data: { frames: [{ timestampSeconds: 0, imageUrl: 'data:image/png;base64,QQ==' }] },
  })
  await commit({ ...a, inputId }, 'turn/stopped')
  expect(first.close).toHaveBeenCalledTimes(1)
  expect(second.close).not.toHaveBeenCalled()
  expect(videos.draft.media.info).toEqual(second.info)
})

it('aborts pending reads and disposes both leases and drafts on final unmount', async () => {
  await show(a)
  const clip = await select(8)
  videos.bind(clip.id)
  const address = { ...a, inputId: clip.inputId }
  await commit(address, 'input/admitted')
  const pending = Promise.withResolvers()
  clip.read.mockReturnValueOnce(pending.promise)
  await read(address, 'pending', frame)
  await show(b)
  const draft = await select(9)
  await act(async () => root.render(null))
  expect(listeners.size).toBe(0)
  expect(clip.read.mock.calls[0][1].aborted).toBe(true)
  expect(clip.close).toHaveBeenCalledTimes(1)
  expect(draft.close).toHaveBeenCalledTimes(1)
  await act(async () => pending.resolve({ frames: [] }))
  expect(bridge.request).not.toHaveBeenCalled()
})

it('keeps single-workspace requests compatible and allows a rejected draft to be rebound', async () => {
  function Legacy() {
    videos = useVideoAttachments(bridge, 'old')
    return null
  }
  await act(async () => root.render(<Legacy />))
  const clip = await select(10)
  videos.bind(clip.id)
  videos.release(clip.id)
  expect(clip.close).not.toHaveBeenCalled()
  videos.bind(clip.id)
  const address = { sessionId: 'old', inputId: clip.inputId }
  await read(address, 'retry')
  expect(bridge.request.mock.calls).toStrictEqual([reply(address, 'retry', clip.info)])
})
