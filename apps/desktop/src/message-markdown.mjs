import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import { localLinkSpelling, workspaceLink } from './workspace-links.mjs'

function destination(node, text) {
  // In a drive path, the separator before ".notes" or "_draft" is
  // punctuation to Markdown. Recover it only when the source agrees.
  if (node.position && !node.title && /^[a-z]:\\/i.test(node.url)) {
    const raw = text.slice(node.position.start.offset, node.position.end.offset)
    const value = (node.type === 'definition' ? raw.slice(raw.indexOf(']:') + 2) :
      raw.slice(raw.lastIndexOf('](') + 2, -1)).trim().replace(/^<(.+)>$/, '$1')
    if (value.replace(/\\([!-/:-@\[-\x60{-~])/gu, '$1') === node.url)
      return localLinkSpelling(value)
  }
  return localLinkSpelling(node.url)
}

// A common generated Windows link has literal spaces and no angle
// brackets. Limit recovery to unescaped, single-line, explicit file paths.
function spacedLinks(node, text) {
  if (node.type !== 'text' || !node.position || !node.value.includes('](') ||
      text.slice(node.position.start.offset, node.position.end.offset) !== node.value) return node
  const matches = node.value.matchAll(/(?<![!\\])\[([^[\]\n]{1,256})\]\(((?:[a-z]:[\\/]|file:\/\/\/|\.\/|\/)[^<>"\r\n()]{1,4096}\.[a-z\d]{1,16}(?:#[-\p{L}\p{N}_]+)?)\)/giu)
  const out = []
  let offset = 0
  for (const { 0: all, 1: label, 2: url, index } of matches) {
    if (!url.includes(' ')) continue
    if (offset < index) out.push({ type: 'text', value: node.value.slice(offset, index) })
    out.push({ type: 'link', url: localLinkSpelling(url), children: [{ type: 'text', value: label }] })
    offset = index + all.length
  }
  if (!out.length) return node
  if (offset < node.value.length) out.push({ type: 'text', value: node.value.slice(offset) })
  return out
}

// Apply CJK emphasis rules at parse time. Source text, copied replies,
// inline code, fenced samples and stored conversation records stay intact.
export default function messageMarkdown() {
  this.use(remarkGfm).use(remarkCjkFriendly)
  return (tree, file) => {
    const source = String(file)
    if (!source.includes('\r') && !source.includes(':') && !source.includes('](')) return
    // Markdown strips the last code line ending, then emits a synthetic LF.
    // The timeline copies the rendered code string, including this last break.
    function preserveBreak(node) {
      // A bare "file.ts:12" is treated as a scheme by the Markdown URL
      // sanitizer. Only explicit, validated local positions need a prefix.
      if (node.type === 'link' || node.type === 'definition' || node.type === 'image')
        node.url = destination(node, source)
      if (node.type === 'link' && /^[^/:]+\.\w+:\d/u.test(node.url) && workspaceLink(node.url)?.location)
        node.url = './' + node.url
      if (node.type === 'code' && node.position) {
        const { start, end } = node.position
        if (end.line <= start.line + 1) return
        const block = source.slice(start.offset, end.offset)
        const fence = /^(`{3,}|~{3,})/u.exec(block)?.[0]
        const closing = /(\r\n?)[ \t>]*(`{3,}|~{3,})[ \t]*$/u.exec(block)
        if (fence && closing?.[2].startsWith(fence)) {
          node.data = { ...node.data, hChildren: [{ type: 'text', value: node.value + closing[1] }] }
        }
      }
      if (node.children && node.type !== 'link' && node.type !== 'linkReference' &&
          node.children.some(c => c.type === 'text' && c.value.includes('](')))
        node.children = node.children.flatMap(child => spacedLinks(child, source))
      for (const child of node.children ?? []) preserveBreak(child)
    }
    preserveBreak(tree)
  }
}
