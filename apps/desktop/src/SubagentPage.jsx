import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import { ChevronDown, ListChecks, RefreshCw } from 'lucide-react'
import messageMarkdown from './message-markdown.mjs'
import { adoptionText, teammateReport, checkDetails, validCheckPass } from './team-results.mjs'
import { AgentLine } from './AgentLine.jsx'
import { MemberUsage } from './TeamUsage.jsx'
import { roleName } from './team-labels.mjs'
import { effortText, recordedProviderText } from './model-choice.mjs'
import { uiText, useLanguage } from './ui-language.mjs'
import { TeamBoardControl } from './TeamBoardControl.jsx'
import { toolLabel } from './RecordedTool.jsx'
import { agentAnchor } from './agent-tab.mjs'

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
  const provider = recordedProviderText(selection && {
    ...selection, protocol: protocol ?? selection.protocol,
  }, choices, uiText('ChatGPT 訂閱'))
  return (
    <small className="neo-member-route">
      {[role && uiText(role), provider,
        selection?.model, selection && uiText(effortText(selection.reasoningEffort))].filter(Boolean).join(' · ')}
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
    if (!task.jobId || ['claimed', 'pending', 'accepted', 'preparing', 'running', 'output', 'draining'].includes(task.status)) return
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
  if (!task.jobId || ['claimed', 'pending', 'accepted', 'preparing', 'running', 'output', 'draining'].includes(task.status)) return null
  if (!receipt) return <p role="status">正在讀取工作收據…</p>
  if (receipt.error) return <p role="alert">無法讀取工作收據。</p>
  return (
    <>
      {receipt.text && <Report text={memberText(task, receipt.text)} />}
      {receipt.code && receipt.code !== task.code && <code>{receipt.code}</code>}
    </>
  )
}

const checkTools = new Map([
  ['run_workspace_check', '工作區檢查'],
  ['run_confined_snapshot_check', '隔離快照檢查'],
  ['run_confined_snapshot_command', '隔離快照指令'],
])
const activityStates = {
  completed: '已完成', failed: '失敗', pending: '等待結果', passed: '通過', unrun: '未執行', unknown: '未知',
}

function ActivityRow({ call, check = call?.check }) {
  // A completed tool call can still report a failed or inconclusive check.
  const state = call?.state === 'pending' ? 'pending'
    : check?.status === 'passed' && !validCheckPass(check) ? 'unknown' : check?.status ?? call?.state
  const tool = check?.tool ?? call?.name
  const name = checkTools.has(tool) ? uiText(checkTools.get(tool)) : toolLabel(tool)
  const detail = check?.id ?? call?.path
  return (
    <li>
      {call ? <span>{name} {detail && <bdi dir="ltr">{detail}</bdi>}</span>
        : <bdi title={name}>{check.id ?? name}</bdi>}
      <small data-state={state}>
        {uiText(activityStates[state] ?? '未知')}
        {state !== 'pending' && Number.isSafeInteger(check?.exitCode) &&
          ' · ' + uiText('退出碼 {code}', { code: check.exitCode })}
        {state !== 'pending' && checkDetails(check).map(detail => <span key={detail}> · {detail}</span>)}
        {check?.outputTruncated && <span className="neo-check-truncation">{uiText('記錄的輸出已截斷')}</span>}
      </small>
    </li>
  )
}

function TurnChecks({ verification }) {
  if (verification?.scope !== 'turn' || !Array.isArray(verification.checks)) return null
  const { checks, omitted } = verification
  return (
    <section className="neo-agent-checks">
      <h3>{uiText('本回合檢查')}</h3>
      {checks.length > 0 && <ol>{checks.map((check, i) => <ActivityRow key={i} check={check} />)}</ol>}
      {!checks.length && omitted === 0 && <span className="neo-agent-hint">{uiText('本回合未執行檢查。')}</span>}
      {omitted > 0 && <span className="neo-agent-hint">{uiText('另有 {count} 項檢查未顯示', { count: omitted })}</span>}
    </section>
  )
}

function Activity({ bridge, view, member, page, store }) {
  const [data, set] = useState(null)
  const { sessionId, birth } = view
  useEffect(() => {
    let active = true
    let sequence = 0
    const id = member.id
    async function load() {
      const tag = ++sequence
      try {
        const record = await bridge.request('teammates/activity', { sessionId, birth, memberId: id })
        if (active && tag === sequence && record?.birth === birth && record.memberId === id && Array.isArray(record.calls)) set(record)
      } catch {
        if (active && tag === sequence) set({ unavailable: true })
      }
    }
    const off = bridge.onEvent?.((event) => {
      if (event.type === 'goal-v3/changed' && event.sessionId === sessionId && (!event.birth || event.birth === birth))
        void load()
    })
    void load()
    return () => { active = false; off?.() }
  }, [bridge, sessionId, birth, member.id, member.status, member.lastReceipt?.status, member.lastReceipt?.summary])
  if (!data) return <p role="status">正在讀取工作紀錄…</p>
  if (data.unavailable) return <p className="neo-agent-hint">無法核對子代理紀錄。</p>
  // The roster and activity are read independently and may describe different turns.
  const turnId = member.lastReceipt?.turnId
  const sameTurn = member.status === 'idle' && typeof turnId === 'string' && turnId.length > 0 &&
    data.verificationTurnId === turnId
  const delivered = member.status === 'idle' && member.lastReceipt?.status === 'completed' &&
    !!member.lastReceipt.summary && !!turnId
  const integrated = data.integration?.turnId === turnId && data.integration?.goalId &&
    Number.isSafeInteger(data.integration?.revision) && data.integration.revision > 0
  return (
    <>
    {delivered && integrated && <p className="neo-agent-hint" role="status">
      {uiText('主代理已將本回合成果納入目前目標的驗收。')}
    </p>}
    {sameTurn && <TurnChecks verification={data.verification} />}
    {delivered && member.role === 'test_engineer' && (!sameTurn || !data.verification) &&
      <p className="neo-agent-hint">{uiText('本回合檢查結果待核對。')}</p>}
    <MemberUsage usage={data.usage} />
    {data.calls.length > 0 && <details className="neo-agent-log" open={store?.agentLogExpanded?.(page)}
      onToggle={(event) => store?.rememberAgentLog?.(page, event.currentTarget.open)}>
      <summary>
        <ListChecks size={15} aria-hidden="true" />
        {uiText('工具活動 · {count} 次', { count: data.total })}
        <ChevronDown size={14} aria-hidden="true" />
      </summary>
      {data.total > data.calls.length && <small>只顯示最近 100 次工具操作。</small>}
      <ol>
        {data.calls.map((call, index) => <ActivityRow key={index} call={call} />)}
      </ol>
    </details>}
    </>
  )
}

function AssignmentResult({ agent, bridge, view }) {
  const { job, task, team } = agent
  const step = task ?? { ...job, jobId: job.id }
  const change = team?.changes?.find((item) => item.operationId === step.operationId)
  return (
    <>
      {step.files?.length > 0 && (
        <ul className="neo-agent-files">{step.files.map((file, i) => <li key={i}><bdi dir="ltr">{file}</bdi></li>)}</ul>
      )}
      {step.dependsOn?.length > 0 && (
        <p className="neo-agent-hint">{uiText('依賴：{deps}', {
          deps: step.dependsOn.map((id) => {
            const prior = team?.tasks.find((item) => item.id === id)
            return prior ? roleName(team, prior.role) : id
          }).join(', '),
        })}</p>
      )}
      {change && <small role="status">{change.decided ? '等待原工作停止' : '主代理評估中 · 原工作繼續執行'}</small>}
      {step.code && <code>{step.code}</code>}
      {step.receipt?.approved && <p>複核通過</p>}
      {agent.status === 'unknown' && <p>結果待確認</p>}
      {step.permission === 'propose' && step.status === 'completed' && step.jobId ? (
        <ProposalStatus key={[step.jobId, team?.revision, view.completedCount, view.writable].join(':')}
          bridge={bridge} sessionId={view.sessionId} jobId={step.jobId} />
      ) : (
        <MemberResult key={step.jobId} bridge={bridge} sessionId={view.sessionId} task={step} />
      )}
    </>
  )
}

export function SubagentPage({ bridge, view, data, agents, page, store, choices }) {
  useLanguage()
  const locator = agentAnchor(page)
  const agent = agents?.find((item) => item.key === page)
  const body = useRef(null)
  const [revision, reload] = useState(0)
  const [loading, refresh] = useState(false)
  const invalid = !locator || locator.birth !== view.birth
  useLayoutEffect(() => {
    const element = body.current
    if (!element || !store?.agentOffset) return
    const saved = store.agentOffset(page)
    if (!saved) return
    const restore = () => {
      if (element.scrollHeight > element.clientHeight) element.scrollTop = saved
    }
    restore()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => {
      restore()
      if (element.scrollHeight - element.clientHeight >= saved) observer.disconnect()
    })
    if (element.firstElementChild) observer.observe(element.firstElementChild)
    const stop = () => observer.disconnect()
    element.addEventListener('wheel', stop, { once: true })
    return () => { observer.disconnect(); element.removeEventListener('wheel', stop) }
  }, [page, store, !!agent])
  const retry = () => {
    reload((n) => n + 1)
    refresh(true)
    Promise.resolve(data?.refresh?.()).catch(() => {}).finally(() => refresh(false))
  }
  const task = locator?.type === 'task'
  return (
    <section className="neo-agent-page" aria-label={task ? uiText('共享任務') : uiText('子代理詳情')}>
      <header className="neo-agent-heading">
        {agent ? (
          <AgentLine name={agent.name} state={agent.status} reported={agent.reported} />
        ) : <strong>{task ? '共享任務' : '子代理'}</strong>}
        {!invalid && <button type="button" className="neo-icon" disabled={loading}
          aria-label="重新整理紀錄" title="重新整理紀錄" onClick={retry}><RefreshCw size={14} /></button>}
      </header>
      <div className="neo-agent-page-scroll" ref={body} tabIndex={0}
        onScroll={(event) => store?.rememberAgentOffset?.(page, event.currentTarget.scrollTop)}>
        {invalid ? <p role="alert">此紀錄不屬於目前的對話。</p> : task ? (
          <TeamBoardControl key={revision} bridge={bridge} sessionId={view.sessionId}
            view={view} selectedId={locator.id} />
        ) : !agent ? (
          <p role="status">{!data ? '正在讀取工作紀錄…' : '無法核對子代理紀錄。'}</p>
        ) : (
          <article>
            <RouteDetails selection={agent.selection} choices={choices} protocol={agent.task?.protocol}
              role={agent.name === agent.role ? null : agent.role} />
            {agent.description && (
              <section className="neo-agent-brief">
                <h3>{agent.member ? uiText('最初指派') : uiText('任務')}</h3>
                <p dir="auto">{agent.description}</p>
              </section>
            )}
            {agent.member && <Activity key={JSON.stringify([page, revision, agent.member.status, agent.member.lastReceipt?.turnId])}
              member={agent.member} bridge={bridge} view={view} page={page} store={store} />}
            <section className="neo-agent-report">
              <h3>{agent.member?.lastReceipt?.summary
                ? uiText(agent.member.status === 'running' ? '上次回報' : '最新回報')
                : uiText('回報')}</h3>
              {agent.member ? (
                <>
                  {agent.member.failureCode && <code>{agent.member.failureCode}</code>}
                  {agent.member.lastReceipt?.summary
                    ? <Report text={teammateReport(agent.member.lastReceipt.summary)} />
                    : <p className="neo-agent-hint">尚未收到子代理回報。</p>}
                </>
              ) : (
                <>
                  {['pending', 'claimed', 'running', 'accepted', 'preparing', 'output'].includes(agent.status) &&
                    <p className="neo-agent-hint">尚未收到子代理回報。</p>}
                  <AssignmentResult key={revision} agent={agent} bridge={bridge} view={view} />
                </>
              )}
            </section>
          </article>
        )}
      </div>
    </section>
  )
}
