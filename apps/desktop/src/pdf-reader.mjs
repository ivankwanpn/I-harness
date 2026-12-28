import { renderPdfText } from './pdf-text.mjs'

// Keep the renderer bundle independent of PDF.js and its optional resources.
export const loadPdfReader = () => import(new URL('./pdf.mjs', import.meta.url).href)

function bytes(text) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(text)
  const binary = atob(text)
  const result = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) result[i] = binary.charCodeAt(i)
  return result
}

// PDF.js transfers each buffer to its worker. Only the build's own keys can
// select bytes. A document-supplied name never becomes a URL.
class LocalPdfAssets {
  async fetch({ kind, filename }) {
    const { default: assets } = await import(new URL('./pdf-assets.mjs', import.meta.url).href)
    if (!Object.hasOwn(assets, kind) || !Object.hasOwn(assets[kind], filename))
      throw Error('Missing local PDF resource')
    return bytes(assets[kind][filename])
  }
}

export function openPdf({ mediaType, dataBase64, totalBytes }, reader, failed) {
  let port, worker, loading, closed = false, timer

  function release() {
    if (!port) return
    clearTimeout(timer)
    port.onerror = port.onmessageerror = null
    worker?.destroy()
    port.terminate()
    port = null
  }

  function destroy() {
    if (closed) return
    closed = true
    if (!loading) return release()
    // A worker which failed during startup cannot acknowledge Terminate.
    timer = setTimeout(release, 1000)
    loading.destroy().then(release, release)
  }

  async function load() {
    if (mediaType !== 'application/pdf' || !Number.isSafeInteger(totalBytes) || totalBytes < 1 ||
        totalBytes > 20 * 1024 * 1024 || typeof dataBase64 !== 'string' ||
        dataBase64.length !== 4 * Math.ceil(totalBytes / 3)) throw Error('Invalid PDF payload')
    const { getDocument, PDFWorker, AnnotationMode, TextLayer } = await reader()
    if (closed) return
    const data = bytes(dataBase64)
    if (data.byteLength !== totalBytes) throw Error('Incomplete PDF payload')
    // A private module worker avoids cross-origin wrappers for file:// URLs.
    port = new Worker(new URL('./pdf.worker.mjs', import.meta.url), { type: 'module', name: 'neo-pdf' })
    port.onerror = port.onmessageerror = () => {
      if (!closed) failed()
      release()
    }
    worker = PDFWorker.create({ port })
    loading = getDocument({
      data, worker, BinaryDataFactory: LocalPdfAssets, cMapPacked: true, useWorkerFetch: false,
      // The image decoders import their own JS fallback relative to this directory.
      wasmUrl: new URL('./', import.meta.url).href,
      enableXfa: false, disableWorkerRendering: true, stopAtErrors: true,
      canvasMaxAreaInBytes: 64 * 1024 * 1024,
    })
    const pdf = await loading.promise
    if (!Number.isSafeInteger(pdf.numPages) || pdf.numPages < 1) throw Error('Empty PDF')
    return { pdf, annotationMode: AnnotationMode.DISABLE, TextLayer }
  }

  return { promise: load(), destroy }
}

// Each request owns a fresh canvas. A cancelled draw may settle after its
// successor, including when getPage was still pending at cancellation.
export async function drawPage({ pdf, annotationMode, TextLayer }, number, canvas, width, zoom, signal, textHost, painted) {
  const page = await pdf.getPage(number)
  try {
    signal.throwIfAborted()
    const unit = 96 / 72
    const scale = zoom ?? width / page.getViewport({ scale: unit }).width
    const viewport = page.getViewport({ scale: unit * scale })
    const { width: w, height: h } = viewport
    if (!(w > 0 && h > 0 && w <= 32768 && h <= 32768)) throw Error('Invalid PDF page geometry')
    const x = Math.max(1, Math.round(w)), y = Math.max(1, Math.round(h))
    const ratio = Math.min(window.devicePixelRatio || 1, 8192 / x, 8192 / y, Math.sqrt(16777216 / (x * y)))
    canvas.width = Math.max(1, Math.floor(x * ratio))
    canvas.height = Math.max(1, Math.floor(y * ratio))
    canvas.style.width = x + 'px'
    canvas.style.height = y + 'px'
    const transform = [canvas.width / w, 0, 0, canvas.height / h, 0, 0]
    const task = page.render({ canvas, viewport, annotationMode, transform })
    const cancel = () => task.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      await task.promise
      signal.throwIfAborted()
    } finally {
      signal.removeEventListener('abort', cancel)
    }
    // A scan or an unreadable text stream must not block viewing the page.
    painted(scale)
    const reading = await renderPdfText(TextLayer, page, viewport, textHost, signal)
      .catch(() => ({ error: true }))
    signal.throwIfAborted()
    return { scale, reading }
  } finally {
    page.cleanup()
  }
}
