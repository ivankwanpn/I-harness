const valid = (n) => Number.isSafeInteger(n) && n >= 0

/** Only label the relationship the original job, selection successor and usage receipts establish. */
export function conflictLabel(state) {
  const c = state?.selectionConflict,
    j = state?.jobEvidence
  if (
    !c ||
    c.kind !== 'selection-conflict' ||
    c.jobId !== j?.id ||
    c.summaryKey !== j.summaryKey ||
    j.status !== 'completed' ||
    !valid(c.expectedVersion) ||
    c.successorVersion !== c.expectedVersion + 1 ||
    c.observedVersion < c.successorVersion
  )
    return
  const observed = j.usageRecorded && Object.values(j.reported ?? {}).some(valid)
  const generation = j.dispatchRecorded ? '模型已回覆' : '已取得原摘要'
  const usage = observed ? '供應商用量已回報' : j.dispatchRecorded ? '用量待核對' : '本工作沒有新派送紀錄'
  return {
    title:
      generation +
      ' · ' +
      usage +
      ' · ' +
      (c.wasSelectedAtSuccessor ? '該摘要曾被選用，後來選擇已變更' : '這次自動摘要未套用'),
    versions:
      '原選擇 v' +
      c.expectedVersion +
      '，下一版 v' +
      c.successorVersion +
      '，結算時 v' +
      c.observedVersion +
      '。',
    jobId: c.jobId,
  }
}
