// Only the token at the caret participates. Text elsewhere in the prompt stays user-authored.
export function fileMention(text, start, end = start) {
  if (start !== end || !Number.isInteger(start) || start < 0 || start > text.length) return null
  const match = /(?:^|\s)(@(?:"((?:\\.|[^"\\\r\n])*)|([^\s"]*)))$/u.exec(text.slice(0, start))
  if (!match) return null
  const quoted = match[2] !== undefined,
    from = start - match[1].length
  const query = quoted ? match[2].replace(/\\(["\\])/gu, '$1') : match[3]
  let to = start
  if (quoted) {
    const rest = /^(?:\\.|[^"\\\r\n])*"/u.exec(text.slice(start))
    if (rest) to += rest[0].length
  } else {
    while (to < text.length && !/\s/u.test(text[to])) to++
  }
  return { from, to, query }
}

export function insertFileMention(text, range, item) {
  const directory = item.kind === 'directory'
  const escaped = /[\s"\\]/u.test(item.path) ? JSON.stringify(item.path) : item.path
  const name = directory && escaped.startsWith('"') ? escaped.slice(0, -1) : escaped
  const rest = text.slice(range.to)
  const prefix = text.slice(0, range.from) + '@' + name
  const space = !directory && !/^\s/u.test(rest) ? ' ' : ''
  return {
    text: prefix + space + rest,
    caret: prefix.length + space.length + (!directory && rest.startsWith(' ') ? 1 : 0),
  }
}
