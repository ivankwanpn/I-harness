import { uiText } from './ui-language.mjs'
import React, { useEffect, useMemo, useState } from 'react'
import { Bot, ChevronDown, Files, GitCompare, FileSearch, ListChecks, ArrowUpRight } from 'lucide-react'
import { SessionTodos } from './SessionTodos.jsx'
import { useReviewRefresh } from './TurnChanges.jsx'
import { projectChangeCounts } from './project-activity.mjs'
import { jobName, jobStatus, jobSummary } from './BackgroundJobs.jsx'
import { roleName } from './team-labels.mjs'

export function progressSources(rows) {
  const unique = new Map()
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i],
      s = row.source
    if (!s || !['read', 'search', 'references'].includes(s.kind)) continue
    const title =
      s.kind === 'search'
        ? '搜尋 ' + (row.args?.pattern ?? row.args?.query ?? '命中結果')
        : (row.args?.path ?? (s.kind === 'read' ? '讀取來源' : '符號引用'))
    // Repeated reads can be different revisions. Keep the most recent
    // anchor for each display path. The receipt still has the earlier ones.
    const k =
      typeof title === 'string' && row.args?.path
        ? s.kind + ':' + (s.sourceId ? s.sourceId + ':' : '') + title
        : s.anchor
    const label = s.sourceName ? s.sourceName + ' / ' + title : String(title)
    if (!unique.has(k)) unique.set(k, { key: k, label, source: s })
  }
  return [...unique.values()]
}

function MoreList({ title, items, children, initiallyOpen = false }) {
  const [shown, show] = useState(3)
  if (!items.length) return null
  return (
    <details open={initiallyOpen}>
      <summary>
        {title} <span>{items.length}</span> <ChevronDown size={14} aria-hidden="true" />
      </summary>
      <section aria-label={title}>
        {items.slice(0, shown).map(children)}
        {items.length > shown ? (
          <button type="button" className="neo-progress-more" onClick={() => show((n) => n + 6)}>
            再顯示 {Math.min(items.length - shown, 6)} 項 <ChevronDown size={12} />
          </button>
        ) : (
          shown > 3 && (
            <button type="button" className="neo-progress-more" onClick={() => show(3)}>
              顯示較少
            </button>
          )
        )}
      </section>
    </details>
  )
}

function useChanges(bridge, view) {
  const [result, set] = useState()
  const { epoch } = useReviewRefresh()
  const lastWrite =
    view.live?.changeRevision ?? view.records.findLast((r) => r.changeRevision)?.changeRevision
  const key = JSON.stringify([
    view.sessionId,
    view.birth,
    view.lastRenameRevision,
    view.lastProposalRevision,
    lastWrite,
    epoch,
    view.hasProjectSources,
  ])
  useEffect(() => {
    let current = true
    if (!view.birth) return
    void bridge
      .request('review', {
        sessionId: view.sessionId,
        statistics: true,
        ...(view.hasProjectSources && view.proposal && { includeSources: true }),
      })
      .then(
        (value) => {
          if (current) set({ key, ...projectChangeCounts(value) })
        },
        () => {
          if (current) set(undefined)
        },
      )
    return () => {
      current = false
    }
  }, [bridge, key, view.sessionId, view.birth])
  return result?.key === key ? result : undefined
}

function useTeamNames(bridge, view) {
  const [saved, record] = useState(null)
  const sessionId = view.sessionId,
    birth = view.birth
  const roster = useMemo(
    () =>
      (view.jobs ?? [])
        .filter((j) => j.operationId?.startsWith('team-v1-'))
        .map((j) => j.id)
        .sort()
        .join(','),
    [view.jobs],
  )
  useEffect(() => {
    if (!roster || !birth) return
    let active = true
    void bridge.request('team/list', { sessionId }).then(
      (teams) => {
        if (!active) return
        const jobs = new Map()
        for (const team of teams)
          if (team.birth === birth)
            for (const task of team.tasks)
              if (task.jobId) jobs.set(task.jobId, { team, role: task.role, task })
        record({ sessionId, birth, jobs })
      },
      () => {},
    )
    return () => {
      active = false
    }
  }, [bridge, sessionId, birth, roster])
  return (job) => {
    const item = saved?.sessionId === sessionId && saved.birth === birth && saved.jobs.get(job.id)
    return item
      ? roleName(item.team, item.role) +
          ' · ' +
          (job.binding?.model ?? item.team.roles[item.role].selection.model)
      : job.title || jobName(job)
  }
}

export function SessionProgress({ bridge, view, rows, selected, showTool, showTeam, openSource, visible }) {
  const childName = useTeamNames(bridge, view)
  const { openRoot } = useReviewRefresh()
  const changes = useChanges(bridge, view)
  const stats = changes?.statistics
  const sources = useMemo(() => progressSources(rows), [rows])
  const [children, jobs] = useMemo(() => {
    const reviews = [],
      others = []
    for (const job of view.jobs ?? []) {
      if (job.kind === 'review' && ['operator', 'approved-tool'].includes(job.trigger)) reviews.push(job)
      else others.push(job)
    }
    reviews.sort(
      (a, b) =>
        Number(!!b.owned) - Number(!!a.owned) || String(b.createdAt).localeCompare(String(a.createdAt)),
    )
    return [reviews, others]
  }, [view.jobs])
  return (
    <aside className="neo-progress-stack" id="neo-session-progress" hidden={!visible} aria-label="會話進度">
      {selected !== 'todos' && (
        <SessionTodos compact bridge={bridge} view={view} showAll={() => showTool('todos')} />
      )}
      {stats?.files > 0 && (
        <section aria-label="變更">
          <button
            type="button"
            onClick={() => {
              if (changes.sourceId !== undefined) openRoot?.(changes.sourceId)
              showTool('changes')
            }}
            title={
              (changes.source === 'proposal' ? 'Git 提案' : 'Git 暫存區') +
              ' · ' +
              uiText('{count} 個檔案', { count: stats.files }) +
              (stats.binary ? '，含 ' + stats.binary + ' 個二進位檔案' : '')
            }
          >
            <GitCompare size={14} />
            <span>
              {changes.source === 'proposal' ? '提案' : '已暫存'} ·{' '}
              {uiText('{count} 個檔案', { count: stats.files })}
            </span>
            <span className="neo-diff-stat">
              <b>+{stats.insertions.toLocaleString()}</b> <em>−{stats.deletions.toLocaleString()}</em>
            </span>
          </button>
        </section>
      )}
      {view.heldReports?.length > 0 && showTeam && selected !== 'model-work' && (
        <section>
          <button type="button" onClick={() => showTeam()}>
            <Bot size={14} />
            <span>查看未送回主代理的團隊結果</span>
            <small>{view.heldReports.length}</small>
          </button>
        </section>
      )}
      <MoreList title="子代理" items={children} initiallyOpen>
        {(job) => (
          <button
            key={job.id}
            type="button"
            title={childName(job) + (job.title ? ' · ' + job.title : '')}
            onClick={() =>
              job.operationId?.startsWith('team-v1-') && showTeam
                ? showTeam(job.id)
                : showTool('job:' + job.id)
            }
          >
            <Bot size={14} />
            <span>{childName(job)}</span>
            <small>{jobStatus(job)}</small>
          </button>
        )}
      </MoreList>
      {jobs.length > 0 && selected !== 'jobs' && (
        <section>
          <button type="button" onClick={() => showTool('jobs')}>
            <ListChecks size={14} />
            背景工作<small>{jobSummary(jobs)}</small>
          </button>
        </section>
      )}
      <MoreList title="來源" items={sources}>
        {(item) => (
          <button type="button" title={item.label} key={item.key} onClick={() => openSource(item.source)}>
            {item.source.kind === 'search' ? <FileSearch size={14} /> : <Files size={14} />}
            <span>{item.label}</span>
            <ArrowUpRight size={12} />
          </button>
        )}
      </MoreList>
    </aside>
  )
}
