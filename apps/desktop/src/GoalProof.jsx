import React from 'react'
import { FileText, MapPin } from 'lucide-react'
import { groupGoalProof, sourceAction } from './goal-proof.mjs'

function ProofFact({ fact, openSource, openJob }) {
  const kind = fact.coverage?.kind
  const exact = ['exact-bytes', 'search-hit', 'symbol-reference'].includes(kind)
  const label = fact.label ?? (fact.id.startsWith('job:') ? '背景工作收據' : '已記錄的依據')
  const prefix = label + '\n'
  const quote = exact && fact.summary.startsWith(prefix) ? fact.summary.slice(prefix.length) : fact.summary
  const action = sourceAction(fact)
  const Icon = exact ? MapPin : FileText
  return (
    <article className="neo-proof-fact" data-proof-kind={kind}>
      {exact && (
        <small
          className="neo-proof-origin"
          title="這份收據記錄當時讀到的內容。執行過哪些測試，可另外查看工作收據。"
        >
          {kind === 'exact-bytes'
            ? '已讀原文'
            : kind === 'symbol-reference'
              ? '已記錄的符號引用'
              : '已記錄的搜尋命中'}
          {fact.coverage?.analysis && ' · ' + fact.coverage.analysis.config}
        </small>
      )}
      <strong>{label}</strong>
      {exact ? (
        <pre className="neo-proof-quote">
          <code>{quote}</code>
        </pre>
      ) : (
        <p>{fact.summary}</p>
      )}
      {action && (
        <button
          type="button"
          className="neo-action"
          aria-label={action + ' · ' + label}
          onClick={() => openSource(fact.source)}
        >
          <Icon size={13} />
          {action}
        </button>
      )}
      {fact.id.startsWith('job:') && (
        <button type="button" className="neo-action" onClick={() => openJob(fact.id.slice(4))}>
          查看工作收據
        </button>
      )}
      <details>
        <summary>來源識別</summary>
        <code>
          {fact.id} · {fact.digest}
        </code>
      </details>
    </article>
  )
}
export function GoalProof({ facts, openSource, openJob }) {
  const render = (fact) => <ProofFact key={fact.id} fact={fact} openSource={openSource} openJob={openJob} />
  return (
    <ul className="neo-proof-groups">
      {groupGoalProof(facts).map((g) => (
        <li key={g.key}>
          {g.primary.map(render)}
          {!!g.related.length && (
            <details className="neo-proof-related">
              <summary>同一筆工具紀錄的其他依據</summary>
              {g.related.map(render)}
            </details>
          )}
        </li>
      ))}
    </ul>
  )
}
