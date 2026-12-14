const identifiers = /[\p{L}\p{N}\p{M}_$]+/gu

export function tokenize(text) {
  const terms = new Map()
  let length = 0
  for (const match of text.matchAll(identifiers)) {
    const word = match[0]
    if (word.length > 128) continue
    const parts = word
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
      .replace(/([\p{Ll}\p{M}\p{N}])(\p{Lu})/gu, '$1 $2')
      .replace(/(\p{L})(\p{N})|(\p{N})(\p{L})/gu, '$1$3 $2$4')
      .split(/[ _$]+/u)
    parts.push(word)
    for (const term of new Set(parts.filter(Boolean).map((part) => part.normalize('NFC').toLowerCase()))) {
      terms.set(term, (terms.get(term) ?? 0) + 1)
      length++
    }
  }
  return { terms, length }
}

export function addPosting(index, term, document, frequency) {
  let posting = index.get(term)
  if (!posting) {
    posting = new Map()
    index.set(term, posting)
  }
  posting.set(document, frequency)
}

export function removePosting(index, term, document) {
  const posting = index.get(term)
  posting.delete(document)
  if (!posting.size) index.delete(term)
}

export function idf(documents, matching) {
  return Math.log1p((documents - matching + 0.5) / (matching + 0.5))
}

export function bm25(frequency, length, average) {
  const k1 = 1.2
  const b = 0.75
  return (frequency * (k1 + 1)) / (frequency + k1 * (1 - b + (b * length) / average))
}

export function textOrder(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}
