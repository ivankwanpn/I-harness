// Only the display projection can bridge a page boundary. It must never
// manufacture an event, or replace an admission that has since been paged in.
export function humanPrompt(record) {
  return record?.fact?.type === 'input/admitted' && record.fact.origin?.kind === 'human' &&
    record.origin?.kind !== 'goal' && !/^team-(?:review|report):/.test(record.fact.inputId)
}

function earlierPrompt(record, first) {
  const source = record.promptAdmission
  if (source && (record.fact.type === 'turn/start' || record.fact.type === 'input/cancelled') &&
      Number.isSafeInteger(source.revision) && source.revision > 0 && source.revision < first &&
      humanPrompt(source) && source.fact.inputId === record.fact.inputId) return source
}

export function promptAdmissions(records, historical = false) {
  const inputs = new Map()
  for (const record of records) {
    const input = record.fact.type === 'input/admitted' ? record :
      !historical && earlierPrompt(record, records[0].revision)
    if (input) inputs.set(input.fact.inputId, input)
  }
  return inputs
}

export function promptRecordAt(records, revision) {
  if (revision < records[0]?.revision) {
    const carrier = records.find(record => record.promptAdmission?.revision === revision)
    return carrier && earlierPrompt(carrier, records[0].revision)
  }
  return records.find(record => record.revision === revision)
}
