import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import { workspaceLink } from './workspace-links.mjs'

// Apply CJK emphasis rules at parse time. Source text, copied replies,
// inline code, fenced samples and stored conversation records stay intact.
export default function messageMarkdown() {
  this.use(remarkGfm).use(remarkCjkFriendly)
  return (tree, file) => {
    const source = String(file)
    if (!source.includes('\r') && !source.includes(':')) return
    // Markdown strips the last code line ending, then emits a synthetic LF.
    // The timeline copies the rendered code string, including this last break.
    function preserveBreak(node) {
      // A bare "file.ts:12" is treated as a scheme by the Markdown URL
      // sanitizer. Only explicit, validated local positions need a prefix.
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
      for (const child of node.children ?? []) preserveBreak(child)
    }
    preserveBreak(tree)
  }
}
