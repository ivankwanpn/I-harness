import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'

// Apply CJK emphasis rules at parse time. Source text, copied replies,
// inline code, fenced samples and stored conversation records stay intact.
export default function messageMarkdown() {
  this.use(remarkGfm).use(remarkCjkFriendly)
  return (tree, file) => {
    const source = String(file)
    if (!source.includes('\r')) return
    // Markdown strips the last code line ending, then emits a synthetic LF.
    // The timeline copies the rendered code string, including this last break.
    function preserveBreak(node) {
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
