import React from 'react'
import { Bot, ChevronRight, LoaderCircle } from 'lucide-react'
import { uiText } from './ui-language.mjs'

const labels = {
  pending: '待開始',
  claimed: '執行中',
  running: '執行中',
  completed: '已完成',
  failed: '失敗',
  blocked: '受阻',
  active: '執行中',
  partial: '部分完成',
  stopped: '已停止',
  cancelled: '已取消',
  interrupted: '已中斷',
  idle: '待命',
  unknown: '結果待確認',
  rejected: '未通過',
  'abandoned-unknown': '結果待確認',
}

export function taskState(team, task) {
  return team.phase === 'active' && !team.running && task.status === 'claimed' ? 'unknown' : task.status
}

export function AgentRows({ agents, openAgent, label }) {
  return (
    <div className="neo-activity-scroll neo-agent-rows" role="region" tabIndex={0} aria-label={label}>
      {agents.map((agent) => (
        <button type="button" className="neo-member" key={agent.key}
          title={uiText('在右側開啟 {name}', { name: agent.name })}
          onClick={() => openAgent?.(agent.key, agent.name)}>
          <AgentLine name={agent.name} model={agent.selection?.model} state={agent.status} reported={agent.reported} />
          <ChevronRight size={13} aria-hidden="true" />
        </button>
      ))}
    </div>
  )
}

export function AgentLine({ name, model, state, status, reported }) {
  const running = state === 'running' || state === 'claimed'
  const description = model ? name + ' · ' + model : name
  return (
    <>
      <Bot size={15} aria-hidden="true" />
      <span className="neo-agent-label" title={description}>
        {name}
        {model && <span> · {model}</span>}
      </span>
      <small className="neo-agent-state" data-state={state}>
        {running && <LoaderCircle className="neo-progress-running" size={12} aria-hidden="true" />}
        {status ?? (reported ? uiText('已提交報告') : Object.hasOwn(labels, state) ? labels[state] : '結果待確認')}
      </small>
    </>
  )
}
