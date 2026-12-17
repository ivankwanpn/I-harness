import { expect, test } from 'vitest'
import { workspaceDiffLimits, workspaceFileChange } from '../src/workspace-turn-changes.mjs'

const target = 'src/value.ts'
const receipt = JSON.stringify({ path: target, version: 'v2', totalBytes: 1 })

function diffLines(oldLines, newLines) {
  const oldText = oldLines.join('\n') + '\n'
  const newText = newLines.join('\n') + '\n'
  return workspaceFileChange(
    'edit_workspace_file',
    JSON.stringify({ path: target, oldText, newText }),
    receipt,
  )
}

function lcsLength(left, right) {
  let previous = new Int32Array(right.length + 1)
  for (let i = 1; i <= left.length; i++) {
    const current = new Int32Array(right.length + 1)
    for (let j = 1; j <= right.length; j++) {
      current[j] =
        left[i - 1] === right[j - 1]
          ? previous[j - 1] + 1
          : Math.max(previous[j], current[j - 1])
    }
    previous = current
  }
  return previous[right.length]
}

test('keeps exact shortest edit scripts for small diffs', () => {
  expect(diffLines(['a', 'b', 'c'], ['a', 'x', 'c'])).toMatchObject({
    added: 1,
    deleted: 1,
    hunks: [
      {
        oldLines: 3,
        newLines: 3,
        lines: [
          { kind: 'context', text: 'a' },
          { kind: 'delete', text: 'b' },
          { kind: 'add', text: 'x' },
          { kind: 'context', text: 'c' },
        ],
      },
    ],
  })

  let seed = 0x12345678
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed
  }
  const alphabet = ['a', 'b', 'c', 'd']
  for (let round = 0; round < 80; round++) {
    const oldLines = Array.from({ length: 1 + (next() % 8) }, () => alphabet[next() % 4])
    const newLines = Array.from({ length: 1 + (next() % 8) }, () => alphabet[next() % 4])
    const change = diffLines(oldLines, newLines)
    expect(change.added + change.deleted).toBe(
      oldLines.length + newLines.length - 2 * lcsLength(oldLines, newLines),
    )
    const lines = change.hunks[0].lines
    expect(lines.filter((line) => line.kind !== 'delete').map((line) => line.text)).toEqual(newLines)
    expect(lines.filter((line) => line.kind !== 'add').map((line) => line.text)).toEqual(oldLines)
    expect(change.added).toBe(lines.filter((line) => line.kind === 'add').length)
    expect(change.deleted).toBe(lines.filter((line) => line.kind === 'delete').length)
  }
})

test('falls back to removed then added blocks for a large balanced change', () => {
  const shared = Array.from({ length: 1998 }, (_, i) => 'same ' + i)
  const started = performance.now()
  const change = diffLines(
    ['old first', ...shared, 'old last'],
    ['new first', ...shared, 'new last'],
  )
  const elapsed = performance.now() - started

  expect(change.added).toBe(2000)
  expect(change.deleted).toBe(2000)
  expect(change.truncated).toBe(true)
  expect(change.hunks[0]).toMatchObject({
    oldStart: 1,
    oldLines: 2000,
    newStart: 1,
    newLines: 0,
  })
  expect(change.hunks[0].lines).toHaveLength(2000)
  expect(change.hunks[0].lines[0]).toEqual({ kind: 'delete', text: 'old first' })
  expect(change.hunks[0].lines[1999]).toEqual({ kind: 'delete', text: 'old last' })
  expect(change.hunks[0].lines.every((line) => line.kind === 'delete')).toBe(true)
  expect(elapsed).toBeLessThan(2000)
})

test('bounds a highly unbalanced 50000 by 1 change through the line cap', () => {
  const oldLines = Array.from({ length: 50000 }, (_, i) => 'l' + i)
  const started = performance.now()
  const change = diffLines(oldLines, ['l25000'])
  const elapsed = performance.now() - started

  expect(change.added).toBe(1)
  expect(change.deleted).toBe(50000)
  expect(change.truncated).toBe(true)
  expect(change.hunks[0]).toMatchObject({
    oldStart: 1,
    oldLines: 2000,
    newStart: 1,
    newLines: 0,
  })
  expect(change.hunks[0].lines).toHaveLength(2000)
  expect(change.hunks[0].lines.every((line) => line.kind === 'delete')).toBe(true)
  expect(change.hunks[0].lines[0]).toEqual({ kind: 'delete', text: 'l0' })
  expect(elapsed).toBeLessThan(2000)
})

test('applies both exact search budgets to the trimmed middle region', () => {
  expect(workspaceDiffLimits).toEqual({ maxLines: 4000, maxPairs: 1000000 })
  const { maxLines, maxPairs } = workspaceDiffLimits

  const pairCommon = Array.from({ length: 998 }, (_, i) => 'same ' + i)
  const atPairs = diffLines(
    ['old first', ...pairCommon, 'old last'],
    ['new first', ...pairCommon, 'new last'],
  )
  expect(atPairs.added).toBe(2)
  expect(atPairs.deleted).toBe(2)
  expect(atPairs.truncated).toBeUndefined()
  expect(atPairs.hunks[0].lines.filter((line) => line.kind === 'context')).toHaveLength(998)

  const pairOverflow = diffLines(
    ['old first', ...Array.from({ length: 999 }, (_, i) => 'same ' + i), 'old last'],
    ['new first', ...Array.from({ length: 999 }, (_, i) => 'same ' + i)],
  )
  expect(pairOverflow.added).toBe(1000)
  expect(pairOverflow.deleted).toBe(1001)
  expect(pairOverflow.truncated).toBe(true)
  expect(pairOverflow.hunks[0]).toMatchObject({
    oldStart: 1,
    oldLines: 1001,
    newStart: 1,
    newLines: 999,
  })
  expect(pairOverflow.hunks[0].lines).toHaveLength(2000)
  expect(pairOverflow.hunks[0].lines.every((line) => line.kind !== 'context')).toBe(true)

  const many = Array.from({ length: maxLines - 1 }, (_, i) => 'l ' + i)
  const atLines = diffLines(many, ['l 100'])
  expect(atLines.added).toBe(0)
  expect(atLines.deleted).toBe(maxLines - 2)
  expect(
    atLines.hunks[0].lines.some((line) => line.kind === 'context' && line.text === 'l 100'),
  ).toBe(true)

  const lineOverflow = diffLines([...many, 'l ' + (maxLines - 1)], ['l 100'])
  expect(lineOverflow.added).toBe(1)
  expect(lineOverflow.deleted).toBe(maxLines)
  expect(lineOverflow.truncated).toBe(true)
  expect(lineOverflow.hunks[0].lines.every((line) => line.kind === 'delete')).toBe(true)

  // The constants above are the white-box limits used by the boundary cases.
  expect(1000 * 1000).toBe(maxPairs)
  expect(1001 * 1000).toBeGreaterThan(maxPairs)
  expect((maxLines - 1) + 1).toBe(maxLines)
})

test('keeps line-ending markers in the bounded fallback block', () => {
  const oldLines = Array.from({ length: 1500 }, (_, i) => 'line ' + i + '\r')
  const newLines = Array.from({ length: 1000 }, (_, i) => 'line ' + i)
  const change = diffLines(oldLines, newLines)

  expect(change.added).toBe(1000)
  expect(change.deleted).toBe(1500)
  expect(change.truncated).toBe(true)
  expect(change.hunks[0]).toMatchObject({
    oldStart: 1,
    oldLines: 1500,
    newStart: 1,
    newLines: 500,
  })
  expect(change.hunks[0].lines).toHaveLength(2000)
  expect(change.hunks[0].lines[0]).toEqual({ kind: 'delete', text: 'line 0', marker: '␍␊' })
  expect(change.hunks[0].lines[999]).toEqual({
    kind: 'delete',
    text: 'line 999',
    marker: '␍␊',
  })
  expect(change.hunks[0].lines[1000]).toEqual({ kind: 'delete', text: 'line 1000' })
  expect(change.hunks[0].lines[1500]).toEqual({ kind: 'add', text: 'line 0', marker: '␊' })
  expect(change.hunks[0].lines[1999]).toEqual({ kind: 'add', text: 'line 499', marker: '␊' })
  expect(change.hunks[0].lines.every((line) => !/[␍␊]/.test(line.text))).toBe(true)
})

test('handles 65k-line and 130k-line fallback blocks without argument spread errors', () => {
  const started = performance.now()
  const both = diffLines(Array.from({ length: 65000 }, () => 'a'), Array.from({ length: 65000 }, () => 'b'))
  expect(both.added).toBe(65000)
  expect(both.deleted).toBe(65000)
  expect(both.truncated).toBe(true)
  expect(both.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 2000, newStart: 1, newLines: 0 })
  expect(both.hunks[0].lines).toHaveLength(2000)
  expect(both.hunks[0].lines[0]).toEqual({ kind: 'delete', text: 'a' })

  const unbalanced = workspaceFileChange(
    'edit_workspace_file',
    JSON.stringify({ path: target, oldText: 'a\n'.repeat(130000), newText: 'b\n' }),
    receipt,
  )
  expect(unbalanced.added).toBe(1)
  expect(unbalanced.deleted).toBe(130000)
  expect(unbalanced.truncated).toBe(true)
  expect(unbalanced.hunks[0]).toMatchObject({
    oldStart: 1,
    oldLines: 2000,
    newStart: 1,
    newLines: 0,
  })
  expect(unbalanced.hunks[0].lines).toHaveLength(2000)
  expect(unbalanced.hunks[0].lines[0]).toEqual({ kind: 'delete', text: 'a' })
  expect(performance.now() - started).toBeLessThan(2000)
})

test('bounds a million-line edit with one middle line changed', () => {
  const before = 'a\n'.repeat(500000)
  const after = 'a\n'.repeat(499999)
  const oldText = before + 'old\n' + after
  const newText = before + 'new\n' + after
  expect(oldText.length).toBeLessThanOrEqual(2 * 1024 * 1024)
  expect(newText.length).toBeLessThanOrEqual(2 * 1024 * 1024)

  const started = performance.now()
  const change = workspaceFileChange(
    'edit_workspace_file',
    JSON.stringify({ path: target, oldText, newText }),
    receipt,
  )
  const elapsed = performance.now() - started

  expect(change.added).toBe(1)
  expect(change.deleted).toBe(1)
  expect(change.truncated).toBe(true)
  expect(change.hunks[0]).toEqual({
    oldStart: 499998,
    oldLines: 7,
    newStart: 499998,
    newLines: 7,
    lines: [
      { kind: 'context', text: 'a' },
      { kind: 'context', text: 'a' },
      { kind: 'context', text: 'a' },
      { kind: 'delete', text: 'old' },
      { kind: 'add', text: 'new' },
      { kind: 'context', text: 'a' },
      { kind: 'context', text: 'a' },
      { kind: 'context', text: 'a' },
    ],
  })
  expect(elapsed).toBeLessThan(2000)
})
