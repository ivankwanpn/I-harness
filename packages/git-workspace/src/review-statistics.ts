import { Refusal } from './git-values.ts'

export type ReviewStatistics = { files: number; insertions: number; deletions: number; binary: number }
export type ReviewFileStatistics = {
  path: string
  status: string
  insertions: number | null
  deletions: number | null
}

const invalid = () => new Refusal('REVIEW_INVALID', '無法核對 Git 檢閱清單與變更統計。')

/** With --no-renames the same diff emits one numstat record per raw path, in order. */
export function reviewStatistics(
  data: Buffer,
  files: readonly { path: string; status: string }[],
  skippedNames: number,
): { statistics: ReviewStatistics; files: ReviewFileStatistics[] } {
  if (skippedNames) throw invalid()
  const seen = new Set<string>()
  const rows: ReviewFileStatistics[] = []
  let offset = 0,
    insertions = 0,
    deletions = 0,
    binary = 0
  for (const { path, status } of files) {
    const end = data.indexOf(0, offset)
    if (end < 0 || !path || seen.has(path) || !/^[ADMT]$/.test(status)) throw invalid()
    seen.add(path)
    const record = data.subarray(offset, end)
    offset = end + 1
    // Only the first two tabs delimit counts. The rest is the literal Git path.
    const first = record.indexOf(9),
      second = record.indexOf(9, first + 1)
    if (first < 1 || second < 0 || !record.subarray(second + 1).equals(Buffer.from(path))) throw invalid()
    const counts = record.toString('latin1', 0, second)
    if (counts === '-\t-') {
      binary++
      rows.push({ path, status, insertions: null, deletions: null })
      continue
    }
    if (!/^\d+\t\d+$/.test(counts)) throw invalid()
    const added = Number(counts.slice(0, first)),
      removed = Number(counts.slice(first + 1))
    insertions += added
    deletions += removed
    if (!Number.isSafeInteger(insertions) || !Number.isSafeInteger(deletions)) throw invalid()
    rows.push({ path, status, insertions: added, deletions: removed })
  }
  if (offset !== data.length) throw invalid()
  return { statistics: { files: rows.length, insertions, deletions, binary }, files: rows }
}
