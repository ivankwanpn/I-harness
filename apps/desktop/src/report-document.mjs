// Only this fixed skeleton is parsed by a live browsing context. The file
// itself is read from one verified version and rebuilt as static nodes.
export const reportFrame = '<!doctype html><html><head><meta charset="utf-8">' +
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\'; ' +
  'style-src \'unsafe-inline\'; img-src data:; font-src data:; base-uri \'none\'; form-action \'none\'">' +
  '</head><body></body></html>'

const sections = new Set(('a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup ' +
  'data dd del details dfn div dl dt em figure figcaption footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ins kbd ' +
  'li main mark nav ol p pre q rp rt ruby s samp section small span strong sub summary sup table tbody td tfoot th ' +
  'thead time tr u ul var wbr meter progress').split(' '))
const skip = new Set(('base button embed iframe input link math meta noscript object script select ' +
  'style svg template textarea title audio video frame frameset canvas').split(' '))
const attributes = new Set(('id class style title lang dir role aria-label aria-labelledby aria-describedby aria-hidden ' +
  'open reversed start colspan rowspan scope span align valign alt width height datetime value min max').split(' '))

function presentation(source, dest) {
  for (const { name, value } of source.attributes) {
    if (attributes.has(name) || (name.startsWith('data-') && name !== 'data-inline-image')) dest.setAttribute(name, value)
  }
}

// Keep layout, headings, in-page links, and inline CSS without granting the
// report the application's preload, a base path, or live resource URLs.
export function showReport(doc, text, dark, stylesheets = []) {
  const inert = new doc.defaultView.DOMParser().parseFromString(text, 'text/html')
  const anchors = new WeakMap()
  let remaining = 60000
  function copy(node, parent, depth) {
    if (depth > 128 || --remaining < 0) throw new RangeError('REPORT_TOO_COMPLEX')
    if (node.nodeType === 3) {
      parent.append(doc.createTextNode(node.data))
      return
    }
    if (node.nodeType !== 1 || node.hasAttribute('hidden')) return
    if (node.namespaceURI === 'http://www.w3.org/2000/svg' && node.localName === 'svg') {
      // Treat charts as images, never live nested documents.
      const image = doc.createElement('img')
      image.alt = node.getAttribute('aria-label') || node.querySelector('title')?.textContent || ''
      presentation(node, image)
      const xml = new doc.defaultView.XMLSerializer().serializeToString(node)
      image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml)
      parent.append(image)
      return
    }
    if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml') return
    const tag = node.localName
    if (skip.has(tag)) return
    let into = parent
    if (sections.has(tag)) {
      into = doc.createElement(tag)
      presentation(node, into)
      if (tag === 'a') {
        if (node.hasAttribute('name') && !into.id) into.id = node.getAttribute('name')
        if (node.hasAttribute('href')) {
          anchors.set(into, node.getAttribute('href'))
          into.setAttribute('href', '#')
          into.title = node.getAttribute('href')
        }
      }
      if (tag === 'img') {
        const src = node.getAttribute('src') || ''
        if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/=\s]+$/i.test(src)) into.src = src
        else if (src) {
          const link = doc.createElement(parent.closest?.('a[href]') ? 'span' : 'a')
          if (link.localName === 'a') link.href = '#'
          link.dataset.inlineImage = ''
          const label = doc.createElement('span')
          label.textContent = node.alt || src.split('/').at(-1) || src
          into.hidden = true
          into.alt = label.textContent
          link.append(into, label)
          link.title = src
          anchors.set(link, src)
          parent.append(link)
          return
        }
      }
      parent.append(into)
    }
    for (const child of node.childNodes) copy(child, into, depth + 1)
  }
  const content = doc.createDocumentFragment()
  if (!inert.body.hidden) for (const node of inert.body.childNodes) copy(node, content, 1)
  const theme = dark ? 'dark' : 'light'
  const defaults = doc.createElement('style')
  defaults.textContent = ':root {color-scheme:' + theme + '} body{font:15px/1.65 system-ui,sans-serif;margin:16px;overflow-wrap:anywhere}' +
    'img{max-width:100%;height:auto}pre{white-space:pre-wrap}a{cursor:pointer}html{scrollbar-width:thin}' +
    '::highlight(neo-match){background:#fac85a;color:#24231d}'
  doc.head.append(defaults)
  for (const source of inert.querySelectorAll('style,link[rel~="stylesheet"][href]')) {
    if (source.closest('[hidden],svg,template,noscript') || source.hasAttribute('disabled')) continue
    const style = doc.createElement('style')
    if (source.localName === 'style') style.textContent = source.textContent
    else stylesheets.push({ href: source.getAttribute('href'), style })
    if (source.media) style.media = source.media
    doc.head.append(style)
  }
  presentation(inert.documentElement, doc.documentElement)
  presentation(inert.body, doc.body)
  doc.body.replaceChildren(content)
  return anchors
}

const block = /^(?:H[1-6]|P|BR|HR|DIV|LI|TR|TH|TD|PRE|SUMMARY|DT|DD|SECTION|BLOCKQUOTE|FIGCAPTION)$/

// Text offsets in rendered content must not be presented as file line
// numbers. Map a search hit to its own range without rewriting the markup.
export function indexReading(root, styled = root.localName === 'body') {
  const nodes = []
  let text = ''
  function visit(node) {
    if (node.nodeType === 3) {
      if (node.length) {
        nodes.push({ node, offset: text.length })
        text += node.data
      }
      return
    }
    if (node.nodeType !== 1 || node.hidden || node.hasAttribute('data-inline-image') ||
        /^(STYLE|SCRIPT|TEMPLATE|BUTTON)$/.test(node.tagName)) return
    if (styled) {
      const style = root.ownerDocument.defaultView.getComputedStyle(node)
      if (style.display === 'none' || style.visibility === 'hidden' ||
          style.contentVisibility === 'hidden' || style.opacity === '0') return
    }
    const separate = block.test(node.tagName)
    if (separate && text && !text.endsWith('\n')) text += '\n'
    for (const child of node.childNodes) visit(child)
    if (separate && text && !text.endsWith('\n')) text += '\n'
  }
  visit(root)
  return {
    text,
    range(start, end) {
      const from = nodes.findLast(n => n.offset <= start)
      const to = nodes.findLast(n => n.offset < end)
      if (!from || !to || end - to.offset > to.node.length || start - from.offset > from.node.length) return
      const range = root.ownerDocument.createRange()
      range.setStart(from.node, start - from.offset)
      range.setEnd(to.node, end - to.offset)
      return range
    },
  }
}

export function readingAnchor(root, id) {
  const nodes = root.querySelectorAll('[id],h1,h2,h3,h4,h5,h6')
  const slug = text => text.normalize('NFC').toLowerCase().trim()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s+/g, '-')
  const name = slug(id)
  let byTitle
  const names = new Set()
  for (const node of nodes) {
    if (node.id === id) return node
    if (!/^H[1-6]$/.test(node.tagName)) continue
    const base = slug(node.textContent)
    let key = base, suffix = 0
    while (names.has(key)) key = base + '-' + ++suffix
    names.add(key)
    if (key && key === name) byTitle = node
  }
  return byTitle
}

// A document restored before its images arrive may be shorter than the
// remembered offset. Retry only that clamped restore, never the user's scroll.
export function trackReadingPosition(root, embedded, memory) {
  const doc = root.ownerDocument
  const viewport = embedded ? doc.scrollingElement ?? doc.documentElement : root
  const target = embedded ? doc : root
  const initial = memory.position
  let pending = initial != null, last
  function place() {
    if (!pending) return
    viewport.scrollTop = initial
    last = viewport.scrollTop
    pending = last < initial - 1
  }
  function remember() {
    if (pending && Math.abs(viewport.scrollTop - last) <= 1) return
    pending = false
    memory.position = viewport.scrollTop
  }
  function cancel() {
    if (pending) memory.position = viewport.scrollTop
    pending = false
  }
  place()
  const input = ['wheel', 'pointerdown', 'touchstart', 'keydown']
  for (const name of input) target.addEventListener(name, cancel, { passive: true, capture: true })
  target.addEventListener('scroll', remember)
  return {
    place, cancel,
    close() {
      pending = false
      target.removeEventListener('scroll', remember)
      for (const name of input) target.removeEventListener(name, cancel, true)
    },
  }
}
