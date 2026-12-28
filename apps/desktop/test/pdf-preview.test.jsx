import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PdfPreview } from '../src/PdfPreview.jsx'
import { SelectionDraft } from '../src/selection-draft.jsx'
import { setLanguage } from '../src/ui-language.mjs'

const payload = '%PDF-1.7'
const file = { path: '會議紀錄.pdf', source: 'workspace', version: 'a', mediaType: 'application/pdf',
  totalBytes: payload.length, dataBase64: btoa(payload) }
let dom, root, resize, ports, disconnected
const find = selector => document.querySelector(selector)
const button = name => find('button[aria-label="' + name + '"]')
const canvas = () => find('canvas:not([hidden])')
const page = () => find('input')
const render = (reader, props = file, memory) =>
  act(async () => root.render(<PdfPreview file={props} reader={reader} memory={memory} />))
const click = name => act(async () => button(name).click())

beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'https://fixture.invalid/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(window, 'CSS', { value: { highlights: new Map() } })
  window.Highlight = class extends Set {
    constructor(...ranges) { super(ranges) }
  }
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) } })
  vi.stubGlobal('navigator', window.navigator)
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('No external resources') }))
  setLanguage('zh-Hant')
  ports = []
  vi.stubGlobal('Worker', class {
    constructor(url, options) {
      this.url = url.href
      this.options = options
      this.terminate = vi.fn()
      ports.push(this)
    }
  })
  disconnected = vi.fn()
  vi.stubGlobal('ResizeObserver', class {
    constructor(update) { resize = width => update([{ contentRect: { width } }]) }
    observe() { resize(240) }
    disconnect() { disconnected() }
  })
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../src/pdf-preview.css', import.meta.url), 'utf8')
  document.head.append(style)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(find('main'))
})

afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})

function sheet(options = {}) {
  const { width = 300, height = 450, promise = Promise.resolve() } = options
  const cancel = vi.fn()
  return {
    getViewport: ({ scale }) => ({ scale, userUnit: 1, rotation: 0, width: width * scale, height: height * scale }),
    render: vi.fn(() => ({ promise, cancel })), cancel, cleanup: vi.fn(),
  }
}

function fixture() {
  const pdf = { numPages: 3, getPage: vi.fn(async () => sheet()) }
  const task = { promise: Promise.resolve(pdf), destroy: vi.fn(async () => {}) }
  const worker = { destroy: vi.fn() }
  const api = { PDFWorker: { create: vi.fn(() => worker) }, getDocument: vi.fn(() => task),
    AnnotationMode: { DISABLE: 0 } }
  return { pdf, api, worker, task, reader: vi.fn(async () => api) }
}
async function key(name, target = find('.neo-pdf-viewport'), options = {}) {
  const event = new window.KeyboardEvent('keydown', { key: name, cancelable: true, bubbles: true, ...options })
  await act(async () => target.dispatchEvent(event))
  return event.defaultPrevented
}
async function type(value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(page(), value)
    page().dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

it('opens only the supplied bytes in a private worker and paints one accessible page', async () => {
  const f = fixture(), first = sheet()
  f.pdf.getPage.mockResolvedValueOnce(first)
  await render(f.reader)
  const [options] = f.api.getDocument.mock.calls[0]
  expect(Buffer.from(options.data).toString()).toBe(payload)
  expect(options).toMatchObject({ worker: f.worker, useWorkerFetch: false, cMapPacked: true,
    enableXfa: false, disableWorkerRendering: true, BinaryDataFactory: expect.any(Function) })
  expect(options).not.toHaveProperty('url')
  expect(ports[0].url).toMatch(/\/pdf\.worker\.mjs$/)
  expect(ports[0].options.type).toBe('module')
  expect(f.api.PDFWorker.create).toHaveBeenCalledWith({ port: ports[0] })
  expect(first.render).toHaveBeenCalledWith(expect.objectContaining({ canvas: canvas(), annotationMode: 0 }))
  expect(first.cleanup).toHaveBeenCalledOnce()
  expect(fetch).not.toHaveBeenCalled()
  expect(find('a,object,embed,iframe')).toBeNull()
  expect(canvas().getAttribute('aria-label')).toBe('第 1 頁，共 3 頁')
  expect(find('.neo-pdf-viewport').tabIndex).toBe(0)
  expect(window.getComputedStyle(find('.neo-pdf-controls')).flexWrap).toBe('wrap')
  expect(button('上一頁').disabled).toBe(true)
  expect(button('下一頁').disabled).toBe(false)
  await act(async () => root.render(null))
  expect(f.task.destroy).toHaveBeenCalledOnce()
  expect(f.worker.destroy).toHaveBeenCalledOnce()
  expect(ports[0].terminate).toHaveBeenCalledOnce()
  expect(disconnected).toHaveBeenCalledOnce()
})

it('navigates by controls, page field and keyboard without swallowing modifiers or IME', async () => {
  const f = fixture()
  await render(f.reader)
  await click('下一頁')
  expect(page().value).toBe('2')
  await click('上一頁')
  await type('999')
  expect(await key('Enter', page(), { isComposing: true })).toBe(false)
  expect(page().value).toBe('999')
  await key('Enter', page())
  expect(page().value).toBe('3')
  expect(button('下一頁').disabled).toBe(true)
  await type('2')
  await key('Escape', page())
  expect(page().value).toBe('3')
  expect(await key('PageUp')).toBe(true)
  expect(page().value).toBe('2')
  expect(await key('ArrowLeft', undefined, { ctrlKey: true })).toBe(false)
  expect(page().value).toBe('2')
  await key('Home')
  expect(page().value).toBe('1')
  await key('PageDown')
  await key('End')
  expect(page().value).toBe('3')
  expect(f.api.getDocument).toHaveBeenCalledOnce()
})

it('fits the column across resizes, keeps explicit zoom and bounds high DPI rasters', async () => {
  const f = fixture()
  await render(f.reader)
  expect(canvas().style.width).toBe('240px')
  await click('放大')
  expect(canvas().style.width).toBe('300px')
  expect(button('符合欄寬').getAttribute('aria-pressed')).toBe('false')
  const fixed = canvas()
  await act(async () => resize(320))
  expect(canvas()).toBe(fixed)
  await key('-')
  expect(canvas().style.width).toBe('240px')
  await click('符合欄寬')
  expect(canvas().style.width).toBe('320px')
  Object.defineProperty(window, 'devicePixelRatio', { value: 4 })
  await act(async () => resize(5000))
  expect(canvas().style.width).toBe('5000px')
  expect(canvas().width * canvas().height).toBeLessThanOrEqual(16777216)
  expect(Math.max(canvas().width, canvas().height)).toBeLessThanOrEqual(8192)
})

it('keeps 109% on one line and remembers the page and zoom only for this tab and file version', async () => {
  const memory = {}, f = fixture()
  await render(f.reader, file, memory)
  await act(async () => resize(436))
  const value = find('.neo-pdf-controls > div:last-child span')
  expect(value.textContent).toBe('109%')
  expect(window.getComputedStyle(value).whiteSpace).toBe('nowrap')
  expect(window.getComputedStyle(find('.neo-pdf-controls')).paddingLeft).toBe('8px')
  await click('下一頁')
  await click('放大')
  const width = canvas().style.width
  await act(async () => root.render(null))
  expect(memory.pdf).toEqual({ identity: expect.any(String), page: 2, zoom: expect.any(Number) })
  expect(JSON.stringify(memory)).not.toContain(file.dataBase64)
  const reopened = fixture()
  await render(reopened.reader, file, memory)
  expect(reopened.pdf.getPage.mock.calls).toEqual([[2]])
  expect(page().value).toBe('2')
  expect(canvas().style.width).toBe(width)
  expect(button('符合欄寬').getAttribute('aria-pressed')).toBe('false')
  await render(reopened.reader, file, {})
  expect(page().value).toBe('1')
  expect(canvas().style.width).toBe('240px')
  for (const change of [{ path: 'another.pdf' }, { version: 'b' }, { revision: 'new' }, { source: 'proposal' }]) {
    await render(f.reader, { ...file, ...change }, memory)
    expect(page().value).toBe('1')
    expect(button('符合欄寬').getAttribute('aria-pressed')).toBe('true')
  }
})

it('retires delayed pages and cancelled draws without letting old work replace a new revision', async () => {
  const f = fixture(), wait = Promise.withResolvers(), slow = Promise.withResolvers()
  const pending = sheet(), drawing = sheet({ promise: slow.promise })
  f.pdf.getPage.mockReturnValueOnce(wait.promise).mockResolvedValueOnce(drawing)
  await render(f.reader)
  expect(find('.neo-pdf-viewport').getAttribute('aria-busy')).toBe('true')
  await click('下一頁')
  const old = find('canvas')
  expect(drawing.render).toHaveBeenCalledOnce()
  await render(f.reader, { ...file, revision: 'new' })
  expect(drawing.cancel).toHaveBeenCalledOnce()
  expect(ports[0].terminate).toHaveBeenCalledOnce()
  expect(page().value).toBe('1')
  const fresh = canvas()
  expect(fresh).not.toBe(old)
  expect(old.width).toBe(0)
  await act(async () => { wait.resolve(pending); slow.reject(Error('late')) })
  expect(pending.render).not.toHaveBeenCalled()
  expect(pending.cleanup).toHaveBeenCalledOnce()
  expect(drawing.cleanup).toHaveBeenCalledOnce()
  expect(canvas()).toBe(fresh)
  expect(find('[role=alert]')).toBeNull()
})

it('never opens a worker for a module that resolves after its file changed', async () => {
  const f = fixture(), wait = Promise.withResolvers()
  f.reader.mockReturnValueOnce(wait.promise)
  await render(f.reader)
  expect(find('[role=status]').textContent).toBe('正在載入 PDF…')
  await render(f.reader, { ...file, version: 'b' })
  const fresh = canvas()
  await act(async () => wait.resolve(f.api))
  expect(ports).toHaveLength(1)
  expect(canvas()).toBe(fresh)
})

it('reports a failed page without exposing diagnostics and still permits navigation', async () => {
  const f = fixture()
  f.pdf.getPage.mockRejectedValueOnce(Error('sensitive path'))
  await render(f.reader)
  expect(find('[role=alert]').textContent).toBe('無法顯示第 1 頁。')
  await click('下一頁')
  expect(find('[role=alert]')).toBeNull()
  expect(canvas()).not.toBeNull()
  await act(async () => ports[0].onerror())
  expect(find('[role=alert]').textContent).toBe('無法開啟這份 PDF。')
  expect(ports[0].terminate).toHaveBeenCalledOnce()
  await act(async () => find('.neo-pdf-error button').click())
  expect(ports).toHaveLength(2)
  expect(canvas()).not.toBeNull()
})

it('does not run a document password flow or accept missing or oversized data', async () => {
  const f = fixture()
  for (const changes of [{ totalBytes: 0 }, { totalBytes: 20971521 }, { dataBase64: '' }, { mediaType: 'text/html' }]) {
    await render(f.reader, { ...file, ...changes })
    expect(find('[role=alert]')).not.toBeNull()
  }
  expect(ports).toHaveLength(0)
  f.api.getDocument.mockImplementationOnce(() => ({
    promise: Promise.reject(Object.assign(Error('sensitive path'), { name: 'PasswordException' })),
    destroy: vi.fn(async () => {}),
  }))
  await render(f.reader)
  expect(find('[role=alert]').textContent).toBe('這份 PDF 受密碼保護，無法預覽。')
  expect(find('input')).toBeNull()
  expect(ports[0].terminate).toHaveBeenCalledOnce()
})

function withText(content) {
  const f = fixture(), layers = []
  f.api.TextLayer = class {
    constructor({ textContentSource, viewport, container }) {
      this.container = container
      this.viewport = viewport
      this.cancel = vi.fn()
      container.dataset.mainRotation = String(viewport.rotation)
      this.render = async () => {
        const runs = await textContentSource
        for (const run of runs) {
          const el = document.createElement(run === null ? 'br' : 'span')
          if (run !== null) el.textContent = run
          container.append(el)
        }
      }
      layers.push(this)
    }
  }
  f.pdf.getPage.mockImplementation(async n => {
    const page = sheet()
    page.streamTextContent = () => content(n)
    return page
  })
  return { ...f, layers }
}

const textRoot = () => find('[data-pdf-text] .neo-pdf-text')
const search = () => find('.neo-pdf-reader input[type=search]')
const highlight = () => [...window.CSS.highlights.get('neo-pdf-match') ?? []][0]
const choose = async (a, from, b, to) => act(async () => {
  const range = document.createRange()
  range.setStart(a, from)
  range.setEnd(b, to)
  const selection = document.getSelection()
  selection.removeAllRanges()
  selection.addRange(range)
  document.dispatchEvent(new window.Event('selectionchange'))
})

it('uses the canvas viewport for rotated text, finds across split glyph runs and clears only this page', async () => {
  const f = withText(n => n === 2 ? ['Ad', 'a Lovelace', null, 'ADA LOVELACE'] : ['other page'])
  const rotated = sheet()
  rotated.getViewport = ({ scale }) => ({ width: 600 * scale, height: 417 * scale, rotation: 90, scale, userUnit: 2 })
  rotated.streamTextContent = () => ['Ad', 'a Lovelace', null, 'ADA LOVELACE']
  f.pdf.getPage.mockResolvedValueOnce(rotated)
  await act(async () => root.render(<PdfPreview file={file} reader={f.reader} initialPage={2} />))
  expect(page().value).toBe('2')
  const layer = f.layers[0]
  expect(layer.viewport).toBe(rotated.render.mock.calls[0][0].viewport)
  expect(textRoot().dataset.mainRotation).toBe('90')
  const [sx, sy] = textRoot().style.scale.split(' ').map(Number)
  expect(parseFloat(textRoot().style.width) * sy).toBeCloseTo(parseFloat(canvas().style.height))
  expect(parseFloat(textRoot().style.height) * sx).toBeCloseTo(parseFloat(canvas().style.width))
  expect(Number(textRoot().style.getPropertyValue('--neo-pdf-scale'))).toBeCloseTo(layer.viewport.scale * 2)
  expect(await key('f', undefined, { ctrlKey: true })).toBe(true)
  expect(document.activeElement).toBe(search())
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(search(), 'ada lovelace')
    search().dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  expect(find('.neo-file-find [role=status]').textContent).toBe('1 / 2')
  expect(highlight().toString()).toBe('Ada Lovelace')
  expect(document.getSelection().isCollapsed).toBe(true)
  expect(await key('Enter', search(), { isComposing: true })).toBe(false)
  expect(await key('F3', search())).toBe(true)
  expect(highlight().toString()).toBe('ADA LOVELACE')
  await click('上一處符合文字')
  expect(highlight().toString()).toBe('Ada Lovelace')
  await click('下一處符合文字')
  expect(highlight().toString()).toBe('ADA LOVELACE')
  await click('放大')
  expect(layer.cancel).toHaveBeenCalledOnce()
  expect(layer.container.isConnected).toBe(false)
  expect(textRoot().contains(highlight().startContainer)).toBe(true)
  expect(highlight().toString()).toBe('ADA LOVELACE')
  await key('Escape', search())
  expect(document.activeElement).toBe(button('搜尋本頁'))
  expect(search()).toBeNull()
  expect(highlight()).toBeUndefined()
  await click('搜尋本頁')
  await click('下一頁')
  expect(search()).toBeNull()
  expect(textRoot().textContent).toBe('other page')
  await act(async () => root.render(null))
  expect(f.layers.at(-1).cancel).toHaveBeenCalledOnce()
})

it('copies only an actual selection and quotes its page and exact version to the same session on request', async () => {
  const f = withText(() => ['skip alpha', 'beta', null, '末尾 extra'])
  const append = vi.fn(() => true)
  const draw = id => act(async () => root.render(
    <SelectionDraft.Provider value={{ append, sessionId: id }}>
      <PdfPreview sessionId="main" initialPage={2} file={{ ...file, revision: 'rev' }} reader={f.reader} />
    </SelectionDraft.Provider>,
  ))
  await draw('main')
  const [a, , b] = textRoot().querySelectorAll('span')
  await choose(a.firstChild, 5, b.firstChild, 2)
  expect(append).not.toHaveBeenCalled()
  expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
  const copy = new window.Event('copy', { bubbles: true, cancelable: true })
  const setData = vi.fn()
  Object.defineProperty(copy, 'clipboardData', { value: { setData } })
  a.dispatchEvent(copy)
  expect(copy.defaultPrevented).toBe(true)
  expect(setData).toHaveBeenCalledExactlyOnceWith('text/plain', 'alphabeta\n末尾')
  await click('複製選取文字')
  expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('alphabeta\n末尾')
  expect(append).not.toHaveBeenCalled()
  await click('將選取文字加入草稿')
  expect(append).toHaveBeenCalledExactlyOnceWith('會議紀錄.pdf · 第 2 頁，共 3 頁 · rev · a', 'alphabeta\n末尾')
  await draw('different')
  await choose(a.firstChild, 0, b.firstChild, 1)
  expect(button('複製選取文字')).not.toBeNull()
  expect(button('將選取文字加入草稿')).toBeNull()
  await draw('main')
  await choose(a.firstChild, 1, b.firstChild, 1)
  const stale = button('將選取文字加入草稿')
  expect(stale).not.toBeNull()
  await click('下一頁')
  expect(find('.neo-pdf-selection')).toBeNull()
  await act(async () => stale.click())
  expect(append).toHaveBeenCalledOnce()
  await choose(find('.neo-pdf-controls span').firstChild, 0, textRoot().querySelector('span').firstChild, 5)
  expect(find('.neo-pdf-selection')).toBeNull()
})

it('keeps the painted page through slow, missing or failed text and never mounts stale spans', async () => {
  const delayed = Promise.withResolvers()
  const f = withText(n => n === 1 ? delayed.promise : n === 2 ? [] : Promise.reject(Error('private document detail')))
  await render(f.reader)
  expect(canvas()).not.toBeNull()
  expect(textRoot()).toBeNull()
  await click('下一頁')
  expect(canvas()).not.toBeNull()
  expect(f.layers[0].cancel).toHaveBeenCalledOnce()
  expect(find('.neo-pdf-text-note').textContent).toBe('本頁沒有可選取的文字。')
  expect(button('搜尋本頁')).toBeNull()
  await act(async () => delayed.resolve(['stale']))
  expect(textRoot()).toBeNull()
  expect(document.body.textContent).not.toContain('stale')
  await click('下一頁')
  expect(canvas()).not.toBeNull()
  expect(find('.neo-pdf-text-note').textContent).toBe('此頁的文字無法讀取。')
  expect(document.body.textContent).not.toContain('private')
  await click('上一頁')
  expect(page().value).toBe('2')
})
