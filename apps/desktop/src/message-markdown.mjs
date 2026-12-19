import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'

// Apply CJK emphasis rules at parse time. Source text, copied replies,
// inline code, fenced samples and stored conversation records stay intact.
export default function messageMarkdown() {
  this.use(remarkGfm).use(remarkCjkFriendly)
}
