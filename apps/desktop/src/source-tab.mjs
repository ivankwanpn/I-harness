const anchorPattern = /^[1-9]\d{0,15}\.[a-f0-9]{64}(?:\.p[1-9]\d{0,5})?$/
export function sourceTab(reference) {
  const focus = reference.focus
  return (
    'source:' +
    reference.anchor +
    (reference.from ? '~' + reference.from : '') +
    (focus
      ? '!' + focus.index + (focus.offset !== undefined ? '@' + focus.offset + '+' + focus.bytes : '')
      : '')
  )
}
export function sourceScope(key) {
  if (typeof key !== 'string' || !key.startsWith('source:')) return
  const [scope, suffix, ...rest] = key.slice(7).split('!'),
    parts = scope.split('~')
  if (rest.length) return
  if (
    parts.length > 2 ||
    !parts.every((s) => anchorPattern.test(s) && Number.isSafeInteger(Number(s.split('.')[0])))
  )
    return
  if (suffix !== undefined) {
    const m = /^(0|[1-9]\d?)(?:@(0|[1-9]\d{0,15})\+([1-9]\d{0,3}))?$/.exec(suffix)
    if (
      parts.length !== 1 ||
      !m ||
      (m[2] !== undefined && (m[1] !== '0' || !Number.isSafeInteger(Number(m[2])) || Number(m[3]) > 8192))
    )
      return
    return {
      anchor: parts[0],
      focus: {
        index: Number(m[1]),
        ...(m[2] !== undefined && { offset: Number(m[2]), bytes: Number(m[3]) }),
      },
    }
  }
  return { anchor: parts[0], ...(parts[1] && { from: parts[1] }) }
}
export function sourcePosition(key, value) {
  if (
    !sourceScope(key) ||
    !value ||
    typeof value.receipt !== 'string' ||
    !anchorPattern.test(value.receipt) ||
    !Number.isSafeInteger(value.index) ||
    value.index < 0 ||
    value.index >= 100
  )
    return
  const cursor = value.cursor
  const prefix = key.slice(7) + ':'
  if (
    cursor != null &&
    (typeof cursor !== 'string' ||
      !cursor.startsWith(prefix) ||
      !/^[1-9]\d{0,15}(?:\.p[1-9]\d{0,5})?:\d{1,3}$/.test(cursor.slice(prefix.length)))
  )
    return
  const display =
    typeof value.label === 'string' &&
    value.label.length <= 320 &&
    !/[\x00-\x1f\x7f]/.test(value.label) &&
    /^[a-f0-9]{8}$/.test(value.shortVersion ?? '')
  return {
    receipt: value.receipt,
    index: value.index,
    cursor: cursor ?? null,
    ...(display && { label: value.label, shortVersion: value.shortVersion }),
  }
}
export function sourceLabel(key, sources, tabs) {
  const selected = sources.get(key)
  if (!selected?.label) return
  const same = tabs.filter((t) => t !== key && sources.get(t)?.label === selected.label)
  if (!same.length) return selected.label
  if (!same.some((t) => sources.get(t).shortVersion === selected.shortVersion))
    return selected.label + ' · ' + selected.shortVersion
  return (
    selected.label +
    ' · #' +
    key
      .slice(7)
      .split('~')
      .reverse()
      .map((a) => a.split('.')[0])
      .join('–')
  )
}
