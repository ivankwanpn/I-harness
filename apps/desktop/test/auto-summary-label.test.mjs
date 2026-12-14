import { it, expect } from 'vitest'
import { conflictLabel } from '../src/auto-summary-label.mjs'
const selectionConflict = {
  kind: 'selection-conflict',
  jobId: 'job',
  summaryKey: 'key',
  expectedVersion: 2,
  successorVersion: 3,
  observedVersion: 4,
  wasSelectedAtSuccessor: false,
}
const jobEvidence = {
  id: 'job',
  summaryKey: 'key',
  status: 'completed',
  usageRecorded: true,
  dispatchRecorded: true,
  reported: { input: 0, output: 2 },
}
it('requires the same completed job and both selection versions and never equates usage with a paid amount', () => {
  expect(conflictLabel({ selectionConflict, jobEvidence }).title).toBe(
    '模型已回覆 · 供應商用量已回報 · 這次自動摘要未套用',
  )
  expect(
    conflictLabel({ selectionConflict: { ...selectionConflict, wasSelectedAtSuccessor: true }, jobEvidence })
      .title,
  ).toContain('曾被選用')
  expect(
    conflictLabel({ selectionConflict, jobEvidence: { ...jobEvidence, reported: { input: null } } }).title,
  ).toContain('用量待核對')
  for (const input of [
    { jobEvidence },
    { selectionConflict, jobEvidence: { ...jobEvidence, id: 'different' } },
    { selectionConflict: { ...selectionConflict, successorVersion: 8 }, jobEvidence },
  ])
    expect(conflictLabel(input)).toBeUndefined()
})
