// Journal locations and DOM Range offsets are both measured in UTF-16 units.
// Keep whitespace matching identical in the worker and the mounted passage.
export function conversationPattern(query) {
  const literal = query.trim().split(/\s+/u)
    .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')
  return new RegExp(literal, 'giu')
}
