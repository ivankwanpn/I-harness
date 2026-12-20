import React, { useRef } from 'react'
import { ListChecks } from 'lucide-react'
import { AgentRows } from './AgentLine.jsx'
import { SessionTodos } from './SessionTodos.jsx'
import { usePanelDismiss } from './activity-panel.mjs'
import { jobName, jobStatus } from './BackgroundJobs.jsx'
import { uiText } from './ui-language.mjs'

// Only progress lives here. Both launchers open the same pinned agent page.
export function SessionProgress({ bridge, view, selected, showTool, agents = [], openAgent, visible, progress }) {
  const panel = useRef(null)
  usePanelDismiss(panel, progress?.trigger, progress?.close, visible && !progress?.docked)
  const jobs = (view.jobs ?? []).filter((job) =>
    !(job.kind === 'review' && ['operator', 'approved-tool'].includes(job.trigger)) &&
    !agents.some((agent) => agent.task?.jobId === job.id || agent.job?.id === job.id))
  function show(key) {
    progress?.close()
    showTool(key)
  }
  return (
    <aside ref={panel} className="neo-progress-stack" id="neo-session-progress" hidden={!visible} aria-label="會話進度">
      {selected !== 'todos' && (
        <SessionTodos snapshot={progress?.snapshot} compact bridge={bridge} view={view} showAll={() => show('todos')} />
      )}
      {agents.length > 0 && (
        <section className="neo-progress-agents">
          <div className="neo-team-kicker"><strong>子代理</strong><span>{agents.length}</span></div>
          <AgentRows agents={agents} openAgent={openAgent} label={uiText('子代理')} />
        </section>
      )}
      {jobs.length > 0 && selected !== 'jobs' && (
        <section>
          <div className="neo-team-kicker"><strong>背景工作</strong><span>{jobs.length}</span></div>
          <div className="neo-activity-scroll neo-job-rows" role="region" tabIndex={0} aria-label="背景工作">
            {jobs.map((job) => (
              <button key={job.id} type="button" onClick={() => show('job:' + job.id)}>
                <ListChecks size={14} aria-hidden="true" />
                <span>{job.title || jobName(job)}</span><small>{jobStatus(job)}</small>
              </button>
            ))}
          </div>
        </section>
      )}
    </aside>
  )
}
