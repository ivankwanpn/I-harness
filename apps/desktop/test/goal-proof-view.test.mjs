import { describe, expect, it } from 'vitest'
import { groupGoalProof, sourceAction } from '../src/goal-proof.mjs'
const a = '35.' + 'a'.repeat(64),
  b = '55.' + 'b'.repeat(64)
const fact = (id, kind, anchor, extra = {}) => ({
  id,
  coverage: { kind, ...extra },
  ...(anchor && { source: { anchor } }),
})
describe('presenting original goal evidence', () => {
  it('makes exact selection primary even if the verifier cited the surrounding read first', () => {
    const all = fact('base', 'read', a),
      one = fact('bytes1', 'exact-bytes', a),
      two = fact('bytes2', 'exact-bytes', a),
      ans = fact('answer', 'delivered-answer')
    const facts = [all, ans, one, two]
    const sections = groupGoalProof(facts)
    expect(sections.map((g) => g.primary.map((f) => f.id))).toEqual([['bytes1', 'bytes2'], ['answer']])
    expect(sections[0].related).toEqual([all])
    expect(facts.map((f) => f.id)).toEqual(['base', 'answer', 'bytes1', 'bytes2'])
    expect(sourceAction(all)).toBe('查看整次讀取')
    expect(sourceAction(one)).toBe('定位這段引文')
  })
  it('keeps hits from their own search and keeps standalone receipts and unknown old facts visible', () => {
    const h = fact('hit', 'search-hit', a, { line: 73 }),
      search = fact('search', 'search', a),
      independent = fact('other', 'read', b),
      job = { id: 'job:abc' },
      old = { id: 'pre', source: { anchor: 'old' } }
    const rows = groupGoalProof([h, search, independent, job, old])
    expect(rows[0].related).toEqual([search])
    expect(rows.slice(1).map((g) => g.primary)).toEqual([[independent], [job], [old]])
    expect(sourceAction(h)).toBe('定位第 73 行')
    expect(sourceAction(job)).toBeNull()
    expect(sourceAction(old)).toBe('查看來源紀錄')
  })
})
