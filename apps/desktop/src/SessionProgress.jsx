import React, { useMemo, useRef } from 'react'
import { ListChecks, Monitor, MousePointer2 } from 'lucide-react'
import { computerActivity } from './computer-activity.mjs'
import { SideQuestionList } from './SideQuestions.jsx'
import { LocalCommandRows } from './LocalCommands.jsx'
import { AgentRows } from './AgentLine.jsx'
import { activityCount, backgroundWork } from './agent-list.mjs'
import { SessionTodos } from './SessionTodos.jsx'
import { usePanelDismiss } from './activity-panel.mjs'
import { jobName, jobStatus } from './BackgroundJobs.jsx'
import { uiText } from './ui-language.mjs'

const states = {
  success: '已完成', running: '執行中', failed: '失敗', cancelled: '已取消',
  unknown: '未取得結果', denied: '已拒絕', disabled: '未執行', 'timed-out': '等待逾時',
}

export function SessionProgress({
  bridge, view, showTool, agents = [], openAgent, visible, progress, chats = [], openSideChat, openOutput,
  commands = [],
}) {
  const activity = useMemo(() => visible ? computerActivity(view) : [],
    [visible, view.records, view.live?.inputId, view.live?.start])
  const panel = useRef(null)
  usePanelDismiss(panel, progress?.trigger, progress?.close, visible && !progress?.docked)
  const { jobs, agentCount, jobCount } = progress?.jobs ? progress : backgroundWork(view, agents, commands)
  function show(key) {
    progress?.close?.()
    showTool(key)
  }
  return (
    <aside ref={panel} className="neo-progress-stack" id="neo-session-progress" hidden={!visible} aria-label="會話進度">
      <SessionTodos snapshot={progress?.snapshot} compact bridge={bridge} view={view} showAll={() => show('todos')} />
      <section className="neo-progress-agents">
        <div className="neo-team-kicker"><strong>子代理</strong><span>{activityCount(agentCount, agents.length)}</span></div>
        {agents.length ? <AgentRows agents={agents} openAgent={openAgent} label={uiText('子代理')} />
          : <p className="neo-activity-empty">{uiText('目前沒有子代理')}</p>}
      </section>
      <section className="neo-progress-jobs">
        <div className="neo-team-kicker"><strong>背景工作</strong><span>{activityCount(jobCount, jobs.length + commands.length)}</span></div>
        {jobs.length + commands.length > 0 ? (
          <div className="neo-activity-scroll neo-job-rows" role="region" tabIndex={0} aria-label="背景工作">
            <LocalCommandRows commands={commands} birth={view.birth} show={show}
              bridge={bridge} view={view} visible={visible} />
            {jobs.map((job) => (
              <button key={job.id} type="button" onClick={() => show('job:' + job.id)}>
                <ListChecks size={14} aria-hidden="true" />
                <span>{job.title || jobName(job)}</span><small>{jobStatus(job)}</small>
              </button>
            ))}
          </div>
        ) : <p className="neo-activity-empty">{uiText('目前沒有背景工作')}</p>}
      </section>
      <section className="neo-progress-computer">
        <div className="neo-team-kicker"><strong>Computer Use</strong><span>{activity.length}</span></div>
        {activity.length ? (
          <div className="neo-activity-scroll neo-job-rows" role="region" tabIndex={0} aria-label="Computer Use">
            {activity.map(row => {
              const control = row.tool === 'cua_control'
              const Icon = control ? MousePointer2 : Monitor
              const title = row.name || uiText(control ? '操作應用程式' : '查看應用程式')
              return (
                <button key={row.key} type="button" disabled={!row.output || !openOutput}
                  title={[title, row.action, uiText('{count} 次呼叫', { count: row.count })].filter(Boolean).join(' · ')}
                  onClick={() => { progress?.close?.(); openOutput(row.output) }}>
                  <Icon size={14} aria-hidden="true" />
                  <span dir="auto">{title}{row.action && <span> · {row.action}</span>}</span>
                  <small data-state={row.state}>{uiText(states[row.state] ?? '未取得結果')}</small>
                </button>
              )
            })}
          </div>
        ) : <p className="neo-activity-empty">{uiText('目前沒有電腦操作')}</p>}
      </section>
      <SideQuestionList chats={chats} open={openSideChat} />
    </aside>
  )
}
