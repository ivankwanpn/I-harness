export const readPageUnits = 4096

export function splits(text: string, at: number) {
  if (at <= 0 || at >= text.length) return false
  const a = text.charCodeAt(at - 1),
    b = text.charCodeAt(at)
  return a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff
}

export function textPage(text: string, offset: number, limit: number) {
  let end = Math.min(text.length, offset + limit)
  if (splits(text, end)) end--
  return { text: text.slice(offset, end), nextOffset: end < text.length ? end : null }
}
