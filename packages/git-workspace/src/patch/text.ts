import { scheduler } from 'node:timers/promises'
import { Refusal } from '../git-values.ts'
import type { PatchHunk } from './types.ts'

type Line = { text: string; ending: string }
function mismatch(code: string, file: string, line: number, message: string): never {
  throw new Refusal(code, 'Patch line ' + line + ' in ' + JSON.stringify(file) + '. ' + message)
}
function split(text: string): Line[] {
  const lines: Line[] = []
  for (let from = 0; from < text.length; ) {
    const lf = text.indexOf('\n', from)
    if (lf < 0) {
      lines.push({ text: text.slice(from), ending: '' })
      break
    }
    const cr = lf > from && text.charCodeAt(lf - 1) === 13
    lines.push({ text: text.slice(from, cr ? lf - 1 : lf), ending: cr ? '\r\n' : '\n' })
    from = lf + 1
  }
  return lines
}
/** Exact line sequence search. A prefix table avoids rescanning repeated source lines. */
async function locate(
  lines: Line[],
  expected: string[],
  from: number,
  eof: boolean,
  file: string,
  line: number,
  signal: AbortSignal,
  bom: boolean,
) {
  if (bom && expected[0]?.startsWith('\uFEFF')) {
    if (
      from === 0 &&
      (!eof || expected.length === lines.length) &&
      expected.every((s, i) => lines[i]?.text === (i ? s : s.slice(1)))
    )
      return 0
    return mismatch(
      'PATCH_CONTEXT_MISMATCH',
      file,
      line,
      'The BOM-prefixed context does not match the first line.',
    )
  }
  if (eof) {
    const at = lines.length - expected.length
    if (at >= from && expected.every((s, i) => lines[at + i]?.text === s)) return at
  } else {
    const prefix = new Uint32Array(expected.length)
    for (let i = 1, j = 0; i < expected.length; i++) {
      while (j && expected[i] !== expected[j]) j = prefix[j - 1]!
      if (expected[i] === expected[j]) j++
      prefix[i] = j
    }
    let found = -1
    for (let i = from, j = 0; i < lines.length; i++) {
      if ((i & 4095) === 0) {
        await scheduler.yield()
        signal.throwIfAborted()
      }
      const text = lines[i]!.text
      while (j && text !== expected[j]) j = prefix[j - 1]!
      if (text === expected[j]) j++
      if (j !== expected.length) continue
      if (found !== -1)
        return mismatch(
          'AMBIGUOUS_PATCH',
          file,
          line,
          'Include enough unchanged lines to identify one location.',
        )
      found = i + 1 - j
      j = prefix[j - 1]!
    }
    if (found >= 0) return found
  }
  return mismatch('PATCH_CONTEXT_MISMATCH', file, line, 'The exact context does not match the observed file.')
}
export async function updateText(before: string, hunks: PatchHunk[], file: string, signal: AbortSignal) {
  const bom = before.startsWith('\uFEFF'),
    source = split(bom ? before.slice(1) : before)
  const fallback = source.find((l) => l.ending)?.ending || '\n'
  const output: Line[] = []
  let cursor = 0
  const copyUntil = (end: number) => {
    while (cursor < end) output.push(source[cursor++]!)
  }
  for (const h of hunks) {
    signal.throwIfAborted()
    let start = cursor
    if (h.context !== undefined)
      start = 1 + (await locate(source, [h.context], start, false, file, h.lineNumber, signal, bom))
    const old = h.lines.filter((l) => l.kind !== 'add').map((l) => l.text)
    const at = old.length
      ? await locate(source, old, start, h.isEndOfFile, file, h.lineNumber, signal, bom)
      : h.context === undefined || h.isEndOfFile
        ? source.length
        : start
    copyUntil(at)
    for (let i = 0; i < h.lines.length; ) {
      if (h.lines[i]!.kind === 'keep') {
        output.push(source[cursor++]!)
        i++
        continue
      }
      const first = cursor,
        added: string[] = []
      while (i < h.lines.length && h.lines[i]!.kind !== 'keep') {
        const change = h.lines[i++]!
        if (change.kind === 'remove') cursor++
        else added.push(change.text)
      }
      const ending = source[first]?.ending || source[first - 1]?.ending || fallback
      for (let j = 0; j < added.length; j++) {
        const inherited = j < cursor - first ? source[first + j]!.ending : ending
        const last = cursor === source.length && j === added.length - 1
        const text =
          bom && output.length === 0 && added[j]!.startsWith('\uFEFF') ? added[j]!.slice(1) : added[j]!
        output.push({ text, ending: last && source.length ? source.at(-1)!.ending : inherited || ending })
      }
    }
  }
  copyUntil(source.length)
  let prior = fallback
  return (
    (bom ? '\uFEFF' : '') +
    output
      .map((l, i) => {
        if (l.ending) prior = l.ending
        return l.text + (l.ending || (i + 1 < output.length ? prior : ''))
      })
      .join('')
  )
}
