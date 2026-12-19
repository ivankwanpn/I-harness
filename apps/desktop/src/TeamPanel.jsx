import React, { useEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import messageMarkdown from './message-markdown.mjs'
import { adoptionText, teammateReport } from './team-results.mjs'
import { ChevronRight, Users, X } from 'lucide-react'
import { AgentLine, taskState } from './AgentLine.jsx'
import { roleName, roles } from './team-labels.mjs'
import { effortText, providerText, sameProtocolModel } from './model-choice.mjs'
import { uiText, useLanguage } from './ui-language.mjs'
import { TeamBoardControl } from './TeamBoardControl.jsx'
import './team.css'

// Subscribe once per conversation. Only read the roster while its panel is open.
export function useTeamActivity(bridge, view, open) {
  const sessionId = view?.sessionId
  const birth = view?.birth
  const jobs = view?.jobs?.some((j) => j.operationId?.startsWith('team-v1-'))
  const revision =
    open &&
    view?.records?.findLast(
      (r) =>
        ['turn/end', 'turn/stopped', 'turn/failed'].includes(r.fact.type) ||
        (r.fact.type === 'tool/result' &&
          ['subagent', 'send_message', 'wait_agent', 'list_agents', 'interrupt_agent'].includes(r.toolName)),
    )?.revision
  const [data, setData] = useState(null)
  useEffect(() => {
    let active = true
    if (!sessionId || !birth || (!open && !jobs)) return
    let sequence = 0
    async function load() {
      const n = ++sequence
      const [runs, roster] = await Promise.allSettled([
        bridge.request('team/list', { sessionId }),
        open ? bridge.request('teammates/quarantine/read', { sessionId }) : null,
      ])
      if (!active || n !== sequence) return
      setData({
        sessionId,
        birth,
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
  }, [bridge, sessionId, birth, revision, open, jobs])
  return data && data.sessionId === sessionId && data.birth === birth ? data : null
}

function Report({ text }) {
  return (
    <div className="neo-member-result">
      <Markdown
        remarkPlugins={[messageMarkdown]}
        skipHtml
        disallowedElements={['img', 'a', 'input']}
        unwrapDisallowed
      >
        {text}
      </Markdown>
    </div>
  )
}

function RouteDetails({ selection, protocol, choices = [], role }) {
  const route = selection && choices.find((item) =>
    sameProtocolModel({ ...selection, protocol: protocol ?? selection.protocol }, item),
  )
  const provider = providerText(route, choices) || selection?.profile
  return (
    <small className="neo-member-route">
      {[role, provider, selection?.model, selection && effortText(selection.reasoningEffort)].filter(Boolean).join(' · ')}
    </small>
  )
}

// Only a validated host receipt establishes a verdict. Never treat arbitrary
// assistant JSON as an approval, even if it has the same field names.
function memberText(task, text) {
  if (task.permission !== 'review' || typeof text !== 'string') return text
  const expected = task.receipt?.approved === true ? 'approve' : task.status === 'rejected' ? 'reject' : null
  if (!expected) return text
  try {
    const reply = JSON.parse(text)
    if (reply?.verdict === expected && typeof reply.summary === 'string' && reply.summary.trim())
      return reply.summary
  } catch {}
  return text
}

function ProposalStatus({ bridge, sessionId, jobId }) {
  const [preview, setPreview] = useState()
  useEffect(() => {
    let active = true
    bridge.request('coding/preview', { sessionId, id: jobId }).then(
      (reply) => { if (active) setPreview(reply) },
      () => { if (active) setPreview(null) },
    )
    return () => { active = false }
  }, [bridge, sessionId, jobId])
  return preview === undefined ? null : (
    <small className="neo-team-adoption" role="status">{adoptionText(preview)}</small>
  )
}

function MemberResult({ bridge, sessionId, task }) {
  const [receipt, set] = useState(null)
  useEffect(() => {
    if (!task.jobId || ['claimed', 'pending'].includes(task.status)) return
    let active = true
    bridge.request('job', { sessionId, id: task.jobId }).then(
      (job) => {
        if (active) set({ text: job?.result?.text ?? job?.result?.summary?.text, code: job?.code })
      },
      () => {
        if (active) set({ error: true })
      },
    )
    return () => {
      active = false
    }
  }, [bridge, sessionId, task.jobId, task.status])
  if (!task.jobId || ['claimed', 'pending'].includes(task.status)) return null
  if (!receipt) return <p role="status">正在讀取工作收據…</p>
  if (receipt.error) return <p role="alert">無法讀取工作收據。</p>
  return (
    <>
      {receipt.text && <Report text={memberText(task, receipt.text)} />}
      {receipt.code && receipt.code !== task.code && <code>{receipt.code}</code>}
    </>
  )
}

function Member({ label, model, status, description, children, initial = false }) {
  const [open, setOpen] = useState(initial)
  const row = useRef(null)
  useEffect(() => {
    if (initial && row.current) {
      row.current.querySelector('summary').focus({ preventScroll: true })
      row.current.scrollIntoView?.({ block: 'nearest' })
    }
  }, [initial])
  return (
    <details
      ref={row}
      className="neo-member"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <AgentLine name={label} model={model} state={status} />
        <ChevronRight size={13} aria-hidden="true" />
      </summary>
      {open && (
        <div className="neo-member-body">
          {description && <p>{description}</p>}
          {children}
        </div>
      )}
    </details>
  )
}

function TeamRun({ bridge, view, team, focusJob, choices }) {
  const completed = team.tasks.filter((task) => task.status === 'completed').length
  const held = view.heldReports?.includes(team.id)
  const delivered = view.records?.some(
    ({ fact }) =>
      (fact.type === 'input/admitted' && fact.inputId === 'team-report:' + team.id) ||
      (fact.type === 'steer/admitted' && fact.steerId === 'team-report:' + team.id),
  )
  const unknown = team.phase === 'active' && !team.running
  return (
    <section className="neo-team-run">
      <div className="neo-team-kicker">
        <strong>{team.fromChat ? '主代理分工' : '團隊紀錄'}</strong>
        <span>
          {uiText('已完成 {count} / {total} 項任務', { count: completed, total: team.tasks.length })}
        </span>
      </div>
      {team.tasks.map((task) => {
        const route = task.selection ?? team.roles[task.role]?.selection
        const change = team.changes?.find((item) => item.operationId === task.operationId)
        return (
          <Member
            key={task.operationId}
            label={roleName(team, task.role)}
            status={taskState(team, task)}
            initial={!!focusJob && task.jobId === focusJob}
            model={route?.model}
            description={task.brief}
          >
            {route && <RouteDetails selection={route} protocol={task.protocol} choices={choices} />}
            {task.files?.length > 0 && <small>{task.files.join(' · ')}</small>}
            {task.dependsOn?.length > 0 && (
              <small>{uiText('依賴：{deps}', {
                deps: task.dependsOn.map((id) => {
                  const prior = team.tasks.find((item) => item.id === id)
                  return prior ? roleName(team, prior.role) : id
                }).join(', '),
              })}</small>
            )}
            {change && <small role="status">{change.decided ? '等待原工作停止' : '主代理評估中 · 原工作繼續執行'}</small>}
            {task.code && <code>{task.code}</code>}
            {task.receipt?.approved && <small>複核通過</small>}
            {task.permission === 'propose' && task.status === 'completed' && task.jobId ? (
              <ProposalStatus
                key={[task.jobId, team.revision, view.completedCount, view.writable].join(':')}
                bridge={bridge}
                sessionId={view.sessionId}
                jobId={task.jobId}
              />
            ) : (
              <MemberResult key={task.jobId} bridge={bridge} sessionId={view.sessionId} task={task} />
            )}
          </Member>
        )
      })}
      {held ? (
        <p className="neo-team-note">結果保留在這裡，沒有自動送回主代理。</p>
      ) : delivered ? (
        <p className="neo-team-note">結果已交回主代理。</p>
      ) : unknown ? (
        <p className="neo-team-note">結果待確認</p>
      ) : null}
    </section>
  )
}

// The panel is a view of the lead's work, never a second dispatch surface.
// A child may exist without a board entry and a board task without a child.
export function TeamPanel({ bridge, view, close, trigger, data, focusJob, choices }) {
  useLanguage()
  const panel = useRef(null)
  const { sessionId } = view
  useEffect(() => {
    const outside = (event) => {
      if (!panel.current?.contains(event.target) && !trigger?.current?.contains(event.target)) close()
    }
    const escape = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229)
        return
      if (event.target.closest?.('dialog, [role="dialog"], [role="menu"]')) return
      event.preventDefault()
      close(true)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [close, trigger])
  return (
    <aside id="neo-session-team" aria-label="團隊協作" className="neo-team-float" ref={panel}>
      <header>
        <Users size={15} aria-hidden="true" />
        <strong>團隊協作</strong>
        <button type="button" className="neo-icon" onClick={() => close(true)} aria-label="關閉團隊面板">
          <X size={15} />
        </button>
      </header>
      {!data && (
        <p className="neo-team-note" role="status">
          正在讀取團隊進度…
        </p>
      )}
      {data?.error && (
        <p className="neo-team-note" role="alert">
          部分團隊紀錄無法讀取。
        </p>
      )}
      {data?.members.length > 0 && (
        <section>
          <div className="neo-team-kicker">
            <strong>子代理</strong>
            <span>{data.members.length}</span>
          </div>
          {data.members.map((member) => (
            <Member
              key={member.id}
              label={member.name}
              model={member.selection?.model}
              status={member.status === 'idle' ? (member.lastReceipt?.status ?? 'idle') : member.status}
              description={member.description}
            >
              <RouteDetails
                role={Object.hasOwn(roles, member.role) ? roles[member.role] : member.role}
                selection={member.selection}
                choices={choices}
              />
              {member.failureCode && <code>{member.failureCode}</code>}
              {member.lastReceipt?.summary && (
                <>
                  {member.status === 'running' && <small>上次回報</small>}
                  <Report text={teammateReport(member.lastReceipt.summary)} />
                </>
              )}
            </Member>
          ))}
        </section>
      )}
      {data?.teams.map((team) => (
        <TeamRun key={team.id} bridge={bridge} view={view} team={team} focusJob={focusJob} choices={choices} />
      ))}
      <TeamBoardControl showInactive bridge={bridge} sessionId={sessionId} view={view} />
      {data && !data.error && !data.members.length && !data.teams.length && (
        <div className="neo-team-empty">
          <strong>等候主代理分工</strong>
          <p>在對話中請主代理分工。成員、進度與結果會顯示在這裡。</p>
        </div>
      )}
    </aside>
  )
}
