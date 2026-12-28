import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ImagePreview } from '../src/ImagePreview.jsx'
import { setLanguage } from '../src/ui-language.mjs'

const file = { path: '圖像/logo.png', source: 'workspace', version: 'a',
  mediaType: 'image/png', width: 600, height: 400, totalBytes: 3, dataBase64: 'AQID' }
const find = selector => document.querySelector(selector)
const image = () => find('.neo-image-viewport img')
const pane = () => find('.neo-image-viewport')
const button = name => find('button[aria-label="' + name + '"]')
const click = name => act(async () => button(name).click())
const show = (entry = file, memory) => act(async () => root.render(<ImagePreview file={entry} memory={memory} />))
const dispatch = (node, event) => act(async () => node.dispatchEvent(new window.Event(event)))
let dom, root, create, revoke, resize, disconnect

beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'https://fixture.invalid/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setLanguage('zh-Hant')
  create = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:fixture/' + create.mock.calls.length)
  revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  disconnect = vi.fn()
  vi.stubGlobal('ResizeObserver', class {
    constructor(update) { resize = (width, height) => update([{ contentRect: { width, height } }]) }
    observe() { resize(240, 160) }
    disconnect() { disconnect() }
  })
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../src/image-preview.css', import.meta.url), 'utf8')
  document.head.append(style)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(find('main'))
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  dom.window.close()
})

async function key(name, options = {}) {
  const event = new window.KeyboardEvent('keydown', { key: name, cancelable: true, bubbles: true, ...options })
  await act(async () => pane().dispatchEvent(event))
  return event.defaultPrevented
}

// The host validates the format and pixels. Supply the image load event
// explicitly because JSDOM does not paint a raster.
it.each(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])('owns only a local %s blob and releases it', async mediaType => {
  await show({ ...file, mediaType })
  expect(image().hidden).toBe(true)
  expect(button('放大').disabled).toBe(true)
  expect(image().src).toBe('blob:fixture/1')
  expect(image().alt).toBe(file.path)
  const blob = create.mock.calls[0][0]
  expect(blob.type).toBe(mediaType)
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3))
  await dispatch(image(), 'load')
  expect(image().hidden).toBe(false)
  expect(pane().tabIndex).toBe(0)
  expect(find('.neo-image-controls').textContent).toContain('600 × 400')
  expect(window.getComputedStyle(image()).height).toBe('auto')
  expect(window.getComputedStyle(find('.neo-image-controls')).flexWrap).toBe('wrap')
  await act(async () => root.render(null))
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:fixture/1')
  expect(disconnect).toHaveBeenCalledOnce()
})

it('fits width and height, keeps small images at natural size and respects decoded orientation', async () => {
  await show()
  Object.defineProperties(image(), { naturalWidth: { value: 400 }, naturalHeight: { value: 600 } })
  await dispatch(image(), 'load')
  expect(find('.neo-image-controls').textContent).toContain('400 × 600')
  expect(parseFloat(image().style.width)).toBeCloseTo(160 * 400 / 600)
  await act(async () => resize(260, 600))
  expect(image().style.width).toBe('260px')
  await act(async () => resize(700, 800))
  expect(image().style.width).toBe('400px')
  await click('原始大小')
  expect(button('原始大小').getAttribute('aria-pressed')).toBe('true')
  await act(async () => resize(200, 500))
  expect(image().style.width).toBe('400px')
  await click('適合視窗')
  expect(image().style.width).toBe('200px')
  expect(create).toHaveBeenCalledOnce()
})

it('zooms around the current reading center, resets to fit and leaves system shortcuts alone', async () => {
  await show()
  await dispatch(image(), 'load')
  Object.defineProperties(pane(), {
    clientWidth: { value: 240 }, clientHeight: { value: 160 },
    scrollWidth: { get: () => parseFloat(image().style.width) },
    scrollHeight: { get: () => parseFloat(image().style.width) * 2 / 3 },
  })
  expect(await key('1')).toBe(true)
  expect(image().style.width).toBe('600px')
  expect([pane().scrollLeft, pane().scrollTop]).toEqual([180, 120])
  pane().scrollLeft = 60
  pane().scrollTop = 20
  await click('放大')
  expect(image().style.width).toBe('750px')
  expect([pane().scrollLeft, pane().scrollTop]).toEqual([105, 45])
  expect(await key('-')).toBe(true)
  expect(image().style.width).toBe('600px')
  expect(await key('0')).toBe(true)
  expect(image().style.width).toBe('240px')
  expect([pane().scrollLeft, pane().scrollTop]).toEqual([0, 0])
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }])
    expect(await key('+', modifier)).toBe(false)
  expect(pane().dispatchEvent(new window.WheelEvent('wheel', { ctrlKey: true, cancelable: true }))).toBe(true)
  expect(image().style.width).toBe('240px')
  for (let i = 0; i < 16; i++) await key('+')
  expect(button('放大').disabled).toBe(true)
  for (let i = 0; i < 24; i++) await key('-')
  expect(button('縮小').disabled).toBe(true)
})

it('restores zoom without retaining the Blob, and resets for a new selection or identity', async () => {
  const memory = {}
  await show(file, memory)
  await dispatch(image(), 'load')
  await key('1')
  await click('放大')
  const value = find('.neo-image-controls [role=status]')
  expect(value.textContent).toBe('125%')
  expect(window.getComputedStyle(value).whiteSpace).toBe('nowrap')
  expect(window.getComputedStyle(find('.neo-image-controls')).paddingRight).toBe('8px')
  await act(async () => root.render(null))
  expect(memory.image).toEqual({ identity: expect.any(String), zoom: 1.25 })
  expect(JSON.stringify(memory)).not.toContain('blob:')
  expect(JSON.stringify(memory)).not.toContain(file.dataBase64)
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:fixture/1')
  await show(file, memory)
  await dispatch(image(), 'load')
  expect(image().src).toBe('blob:fixture/2')
  expect(image().style.width).toBe('750px')
  await show(file, {})
  expect(image().style.width).toBe('240px')
  for (const change of [{ path: 'other.png' }, { version: 'b' }, { revision: 'new' }, { source: 'proposal' }]) {
    await show({ ...file, ...change }, memory)
    await dispatch(image(), 'load')
    expect(button('適合視窗').getAttribute('aria-pressed')).toBe('true')
    expect(image().style.width).toBe('240px')
  }
})

it('replaces a blob on revision or version changes and ignores a retired image load or error', async () => {
  await show()
  const old = image()
  await show({ ...file })
  expect(image()).toBe(old)
  await show({ ...file, revision: 'rev-2' })
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:fixture/1')
  expect(image()).not.toBe(old)
  await dispatch(old, 'load')
  expect(image().hidden).toBe(true)
  await dispatch(image(), 'load')
  await dispatch(old, 'error')
  expect(find('[role=alert]')).toBeNull()
  await key('1')
  await show({ ...file, revision: 'rev-2', version: 'b' })
  await dispatch(image(), 'load')
  expect(button('適合視窗').getAttribute('aria-pressed')).toBe('true')
  expect(revoke.mock.calls.flat()).toEqual(['blob:fixture/1', 'blob:fixture/2'])
})

it('rejects unsupported or incomplete data and revokes failed decodes before retrying', async () => {
  const invalid = [{ mediaType: 'image/svg+xml' }, { dataBase64: '!!!!' },
    { width: 0 }, { totalBytes: 10485761 }, { totalBytes: 2 }]
  for (const [i, changes] of invalid.entries()) {
    await show({ ...file, ...changes, version: 'invalid-' + i })
    expect(find('[role=alert]')).not.toBeNull()
    expect(image()).toBeNull()
  }
  expect(create).not.toHaveBeenCalled()
  await show({ ...file, version: 'b' })
  await dispatch(image(), 'error')
  expect(find('[role=alert]').textContent).toBe('無法顯示這張圖片。')
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:fixture/1')
  await act(async () => find('.neo-image-error button').click())
  expect(image().src).toBe('blob:fixture/2')
  await dispatch(image(), 'load')
  expect(image().hidden).toBe(false)
})
