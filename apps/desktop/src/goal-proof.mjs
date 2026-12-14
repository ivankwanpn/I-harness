import { uiText } from './ui-language.mjs'
// Keep every cited fact. For a single receipt, show precise excerpts before the surrounding read.
export function groupGoalProof(facts) {
  const groups = [],
    byAnchor = new Map()
  for (const fact of facts) {
    const anchor = fact.source?.anchor
    let group = anchor && byAnchor.get(anchor)
    if (!group) {
      group = { key: anchor ? 'source/' + anchor : 'fact/' + fact.id, facts: [] }
      groups.push(group)
      if (anchor) byAnchor.set(anchor, group)
    }
    group.facts.push(fact)
  }
  return groups.map(({ key, facts: group }) => {
    const isDetail = (fact) => ['exact-bytes', 'search-hit'].includes(fact.coverage?.kind)
    const exact = group.filter(isDetail)
    return {
      key,
      primary: exact.length ? exact : group,
      related: exact.length ? group.filter((f) => !isDetail(f)) : [],
    }
  })
}
export function sourceAction(fact) {
  if (!fact.source) return null
  switch (fact.coverage?.kind) {
    case 'exact-bytes':
      return '定位這段引文'
    case 'search-hit':
      return uiText('定位第 {line} 行', { line: fact.coverage.line })
    case 'read':
      return '查看整次讀取'
    case 'search':
      return '查看這次搜尋'
    default:
      return '查看來源紀錄'
  }
}
