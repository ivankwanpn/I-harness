import { usePanelDismiss } from './activity-panel.mjs'
import React, { useEffect, useRef, useState } from 'react'
import { Users, X } from 'lucide-react'
import { AgentRows } from './AgentLine.jsx'
import { agentTab } from './agent-tab.mjs'
import { activeAgents, activityCount, listedAgents } from './agent-list.mjs'
import { isTeammateNotice } from './team-results.mjs'
import { uiText, useLanguage } from './ui-language.mjs'
import { TeamBoardControl } from './TeamBoardControl.jsx'
import './team.css'

const agentTools = new Set(['subagent', 'send_message', 'wait_agent', 'list_agents', 'interrupt_agent'])

// Subscribe once per conversation. Do not acquire actors when reopening a page.
export function useTeamActivity(bridge, view, open) {
  const sessionId = view?.sessionId
  const birth = view?.birth
  const jobs = view?.jobs?.some((j) => j.operationId?.startsWith('team-v1-'))
  const hasChild = view?.records?.some((entry) => entry.toolName === 'subagent' || isTeammateNotice(entry.fact) ||
    entry.program?.rows?.some(call => call.tool === 'subagent') ||
    entry.fact.type === 'tool/request' && entry.fact.calls?.some((c) => c.name === 'subagent'))
  const inspect = open || hasChild || Boolean(view?.workspaceEdits && view.headRevision && !view.live)
  const revision =
    inspect &&
    view?.records?.findLast(
      (r) =>
        ['turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted'].includes(r.fact.type) ||
        // A completion may only retire a wake. No new lead turn is guaranteed.
        (r.fact.type === 'input/admitted' && isTeammateNotice(r.fact)) ||
        (r.fact.type === 'tool/result' &&
          (agentTools.has(r.toolName) || r.program?.rows?.some(call => agentTools.has(call.tool)))),
    )?.revision
  const [data, setData] = useState(null)
  useEffect(() => {
    let active = true
    if (!sessionId || !birth || (!inspect && !jobs)) return
    let sequence = 0
    async function load() {
      const n = ++sequence
      const [runs, roster] = await Promise.allSettled([
        bridge.request('team/list', { sessionId }),
        inspect ? bridge.request('teammates/quarantine/read', { sessionId }) : null,
      ])
      if (!active || n !== sequence) return
      setData({
        sessionId,
        birth,
        refresh: load,
        teams: (runs.value ?? []).filter((row) => row.birth === birth).reverse(),
        members: (roster.value?.agents ?? []).filter((agent) => !agent.isRoot),
        error:
          runs.status === 'rejected' ||
          roster.status === 'rejected' ||
          roster.value?.reasonCode === 'ledger-invalid',
      })
    }
    const off = bridge.onEvent?.((event) => {
      if (event.sessionId !== sessionId || (event.birth && event.birth !== birth)) return
      if (
        [
          'team/changed',
          'team/report-held',
          'teammates/quarantine/changed',
          'teammates/mode/changed',
          'team-board/changed',
        ].includes(event.type)
      )
        void load()
    })
    void load()
    return () => {
      active = false
      off?.()
    }
  }, [bridge, sessionId, birth, revision, inspect, jobs])
  return data && data.sessionId === sessionId && data.birth === birth ? data : null
}

// The floating lists are launchers for read-only pages. They never render
// report bodies or start/cancel an agent. Both surfaces address the same key.
function AssignmentGroup({ view, data, agents, openAgent }) {
  const tasks = agents.filter((row) => row.team)
  if (!tasks.length) return (
    <section className="neo-team-run">
      <div className="neo-team-kicker"><strong>主代理分工</strong><span>{data ? 0 : '…'}</span></div>
      {data && !data.error && <p className="neo-activity-empty">{uiText('目前沒有分工')}</p>}
    </section>
  )
  const delivered = data.teams.some((team) => view.records?.some(
    ({ fact }) => (fact.type === 'input/admitted' && fact.inputId === 'team-report:' + team.id) ||
      (fact.type === 'steer/admitted' && fact.steerId === 'team-report:' + team.id)))
  const held = data.teams.some((team) => view.heldReports?.includes(team.id))
  const active = activeAgents(tasks)
  return (
    <section className="neo-team-run">
      <div className="neo-team-kicker">
        <strong>{data.teams.some((t) => t.fromChat) ? '主代理分工' : '團隊紀錄'}</strong>
        <span>{active > 0 && activityCount(active, tasks.length) + ' · '}{uiText('已完成 {count} / {total} 項任務', {
          count: tasks.filter((row) => row.status === 'completed').length, total: tasks.length,
        })}</span>
      </div>
      <AgentRows agents={tasks} openAgent={openAgent} label={uiText('主代理分工')} />
      {held ? <p className="neo-team-note">結果尚未交回主代理。</p>
        : delivered && <p className="neo-team-note">結果已交回主代理。</p>}
    </section>
  )
}

export function TeamPanel({ bridge, view, close, trigger, data, agents, openAgent, openUsage }) {
  useLanguage()
  const panel = useRef(null)
  usePanelDismiss(panel, trigger, close, true)
  const all = agents ?? listedAgents(view, data)
  const members = all.filter((agent) => !agent.team)
  return (
    <aside id="neo-session-team" aria-label="團隊協作" className="neo-team-float" ref={panel}>
      <header>
        <Users size={15} aria-hidden="true" />
        <strong>團隊協作</strong>
        {members.length > 0 && openUsage && (
          <button type="button" className="neo-team-usage-button" onClick={openUsage}
            title={uiText('查看團隊用量')}>{uiText('團隊用量')}</button>
        )}
        <button type="button" className="neo-icon" onClick={() => close(true)} aria-label="關閉團隊面板">
          <X size={15} />
        </button>
      </header>
      {!data && <p className="neo-team-note" role="status">正在讀取團隊進度…</p>}
      {data?.error && <p className="neo-team-note" role="alert">部分團隊紀錄無法讀取。</p>}
      <section>
        <div className="neo-team-kicker">
          <strong>子代理</strong>
          <span>{data ? activityCount(activeAgents(members), members.length) : '…'}</span>
        </div>
        {members.length ? <AgentRows agents={members} openAgent={openAgent} label={uiText('子代理')} />
          : data && !data.error && <p className="neo-activity-empty neo-team-empty">{uiText('目前沒有子代理')}</p>}
      </section>
      <AssignmentGroup view={view} data={data} agents={all} openAgent={openAgent} />
      <TeamBoardControl showInactive bridge={bridge} sessionId={view.sessionId} view={view}
        openTask={(task) => openAgent?.(agentTab(view.birth, 'task', task.id), task.title)} />
    </aside>
  )
}
