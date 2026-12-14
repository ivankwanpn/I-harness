import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import type { Block } from './excerpts.ts'

const omitted = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'object',
  'embed',
  'canvas',
  'svg',
  'audio',
  'video',
  'input',
  'select',
  'textarea',
  'nav',
  'aside',
  'footer',
])
const boundaries = new Set([
  'address',
  'article',
  'blockquote',
  'caption',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'td',
  'th',
  'title',
  'tr',
  'ul',
])

function attribute(element: Tree.Element, name: string): string | undefined {
  return element.attrs.find((attr) => attr.name === name)?.value
}

function hiddenStyle(style: string): boolean {
  const declarations = style
    .replace(/\/\*.*?(?:\*\/|$)/gsu, '')
    .toLowerCase()
    .split(';')
  return declarations.some((declaration) => {
    const colon = declaration.indexOf(':')
    if (colon < 0) return false
    const property = declaration.slice(0, colon).trim()
    const value = declaration
      .slice(colon + 1)
      .trim()
      .replace(/!\s*important$/u, '')
      .trim()
    return (
      (property === 'display' && value === 'none') ||
      (property === 'visibility' && (value === 'hidden' || value === 'collapse')) ||
      (property === 'content-visibility' && value === 'hidden') ||
      (property === 'opacity' && /^(?:0+(?:\.0*)?|\.0+)%?$/u.test(value))
    )
  })
}

function excluded(element: Tree.Element): boolean {
  return (
    omitted.has(element.tagName) ||
    (element.tagName === 'title' && element.parentNode?.nodeName !== 'head') ||
    attribute(element, 'hidden') !== undefined ||
    attribute(element, 'popover') !== undefined ||
    attribute(element, 'aria-hidden')?.trim().toLowerCase() === 'true' ||
    (element.tagName === 'dialog' && attribute(element, 'open') === undefined) ||
    element.attrs.some((attr) => attr.name === 'style' && hiddenStyle(attr.value))
  )
}

function child(element: Tree.ParentNode, tag: string): Tree.Element | undefined {
  return element.childNodes.find((node): node is Tree.Element => 'tagName' in node && node.tagName === tag)
}

function children(element: Tree.Element): Tree.ChildNode[] {
  if (element.tagName === 'details' && attribute(element, 'open') === undefined) {
    const summary = child(element, 'summary')
    return summary ? [summary] : []
  }
  return element.childNodes
}

// Do not select a main or article from inside a hidden ancestor. Keep sibling
// articles in document order, and avoid counting nested sections twice.
function* bodyBlocks(body: Tree.Element, hasTitle: boolean): Generator<Block> {
  const mains: Tree.Element[] = []
  const articles: Tree.Element[] = []
  let heading: Tree.Element | undefined
  const stack = [body]
  while (stack.length) {
    const node = stack.pop()!
    if (excluded(node)) continue
    if (node.tagName === 'main' || attribute(node, 'role')?.toLowerCase() === 'main') {
      mains.push(node)
    } else if (node.tagName === 'article') {
      articles.push(node)
    } else {
      if (node.tagName === 'h1') heading ??= node
      const nodes = children(node)
      for (let i = nodes.length - 1; i >= 0; i--) {
        const next = nodes[i]!
        if ('tagName' in next) stack.push(next)
      }
    }
  }
  for (const roots of [mains, articles]) {
    if (!roots.length) continue
    const content = render(roots)
    const first = content.next()
    if (first.done) continue
    if (!hasTitle && !first.value.h1 && heading) yield* render([heading])
    yield first.value
    yield* content
    return
  }
  yield* render([body])
}

function kind(tag: string): Block['kind'] {
  if (tag === 'title') return 'title'
  if (tag === 'pre') return 'code'
  return /^h[1-6]$/u.test(tag) ? 'heading' : 'paragraph'
}

// An explicit stack keeps deeply nested inline markup off the JS call stack.
// A null frame ends the current block. Only parser-located nodes contribute.
function* render(roots: Tree.Element[]): Generator<Block> {
  const stack: (Tree.ChildNode | null)[] = [null, ...roots.toReversed()]
  let tag = ''
  let parts: string[] = []
  let start = Infinity
  let end = 0

  while (stack.length) {
    const node = stack.pop()!
    if (node && 'tagName' in node && excluded(node)) continue
    if (!node || ('tagName' in node && tag !== 'pre' && boundaries.has(node.tagName))) {
      const raw = parts.join('')
      const text =
        tag === 'pre'
          ? raw
          : raw
              .replace(/ +/gu, ' ')
              .replace(/ *\n */gu, '\n')
              .trim()
      if (text) yield { kind: kind(tag), h1: tag === 'h1', text, startOffset: start, endOffset: end }
      parts = []
      start = Infinity
      end = 0
      tag = node?.nodeName ?? ''
      if (!node) continue
      stack.push(null)
    }
    if (node.nodeName === 'br' || 'value' in node) {
      const loc = node.sourceCodeLocation
      if (!loc) continue
      start = Math.min(start, loc.startOffset)
      end = Math.max(end, loc.endOffset)
      if ('value' in node) {
        parts.push(tag === 'pre' ? node.value : node.value.replace(/[ \t\n\r\f]+/gu, ' '))
      } else {
        parts.push('\n')
      }
    } else if ('tagName' in node) {
      const nodes = children(node)
      for (let i = nodes.length - 1; i >= 0; i--) stack.push(nodes[i]!)
    }
  }
}

export function* htmlBlocks(decoded: string): Generator<Block> {
  const document = parse(decoded, { sourceCodeLocationInfo: true })
  const html = child(document, 'html')
  if (!html || excluded(html)) return
  const head = child(html, 'head')
  const title = head && !excluded(head) && child(head, 'title')
  const [titleBlock] = title ? render([title]) : []
  if (titleBlock) yield titleBlock
  const body = child(html, 'body')
  if (body) yield* bodyBlocks(body, Boolean(titleBlock))
}
