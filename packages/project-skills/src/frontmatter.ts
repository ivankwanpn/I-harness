import { isMap, isScalar, parseDocument } from 'yaml'

export function frontmatter(text: string, eof: boolean) {
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(text)
  if (!opening) return
  const from = opening[0].length
  const closing = /(?:^|\n)---[ \t]*(?:\r?\n|(?![\s\S]))/.exec(text.slice(from))
  if (!closing) return
  const end = from + closing.index + closing[0].length
  if (end === text.length && !eof && !closing[0].endsWith('\n')) return
  const closingStart = from + closing.index + (closing[0].startsWith('\n') ? 1 : 0)
  return { yaml: text.slice(from, closingStart), end }
}

export function skillMetadata(yaml: string, directoryName: string) {
  const doc = parseDocument(yaml, { schema: 'core', strict: true, uniqueKeys: true })
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) return

  const name = doc.get('name', true)
  const description = doc.get('description', true)
  const disableModelInvocation = doc.get('disable-model-invocation', true)
  if (
    !isScalar(name) ||
    name.value !== directoryName ||
    !isScalar(description) ||
    typeof description.value !== 'string' ||
    (doc.has('disable-model-invocation') &&
      (!isScalar(disableModelInvocation) || typeof disableModelInvocation.value !== 'boolean'))
  )
    return

  const summary = description.value.replace(/\s+/gu, ' ').trim()
  if (!summary || /[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(summary) || [...summary].length > 1024)
    return
  return {
    name: directoryName,
    description: summary,
    manualOnly: isScalar(disableModelInvocation) && disableModelInvocation.value === true,
  }
}
