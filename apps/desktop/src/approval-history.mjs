// Only the kind of a matching decision is display data. Reading this index
// never restores a grant or exposes its fingerprint, reason or private scope.
const key = ({ inputId, start, request, callId }) => JSON.stringify([inputId, start, request, callId])
const types = new Map([
  ['creating-grant', 'session'],
  ['consuming-grant', 'remembered'],
  ['delegated-decision', 'delegate'],
  ['host-attested-decision', 'host'],
  ['session-operation', 'host'],
])
export function approvalHistory() {
  const values = new Map()
  return {
    add(row) {
      if (!row.inputId || !row.start || !row.request || !row.callId) return
      const id = key(row)
      if (row.kind === 'delegated-withdrawn') {
        const prior = values.get(id)
        if (prior?.type === 'delegate' && prior.policyRevision === row.policyRevision) values.delete(id)
        return
      }
      const type = row.kind === 'goal-control' && ['create_goal', 'update_goal'].includes(row.tool)
        ? 'host' : types.get(row.kind)
      if (!type) return
      if (type === 'session' && row.repeat !== 'session') return
      values.set(id, { type, policyRevision: row.policyRevision })
    },
    take(fact, consume = false, revision = fact.start) {
      if (fact.type !== 'tool/approval') return
      const id = key(fact),
        value = values.get(id)
      if (consume) values.delete(id)
      if (fact.source === 'policy') return
      if (!value || (value.policyRevision ?? fact.start) !== revision) return
      if (fact.decision === 'deny' && !['delegate', 'host'].includes(value.type)) return
      return value.type
    },
  }
}
