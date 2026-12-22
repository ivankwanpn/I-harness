import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUp, Brain, ChevronDown, MessageCircle, Plus, Square, RotateCcw } from 'lucide-react'
import Markdown from 'react-markdown'
import { asideReplyId } from '@ih-neo/core'
import { admissionMatches, refusedBeforeAdmission } from './composer-delivery.mjs'
import messageMarkdown from './message-markdown.mjs'
import { sideAnchor } from './side-chat.mjs'
import { uiText, useLanguage } from './ui-language.mjs'
import { phaseText } from './view.mjs'
import { ModelPicker } from './ModelPicker.jsx'
import { RetryProgress } from './RetryProgress.jsx'
import { choiceOf, effortText, sameModel } from './model-choice.mjs'

function status(item) {
  if (item.status === 'asking') {
    if (!item.listening) return '未取得結果'
    if (item.retry?.phase === 'waiting') return '等候重試'
    if (item.retry?.phase === 'attempting') return '模型服務重試中'
    return phaseText[item.phase] ?? '等待模型'
  }
  return item.status === 'completed' ? '已回答' : item.status === 'stopped' ? '已停止' : '回答失敗'
}

export function SideQuestionList({ chats, open }) {
  useLanguage()
  return (
    <section className="neo-progress-asides">
      <div className="neo-team-kicker">
        <strong>{uiText('側邊對話')} <small dir="ltr">/btw</small></strong>
        <button type="button" className="neo-icon" onClick={() => open()} disabled={!open}
          aria-label={uiText('新增側邊對話')} title={uiText('新增側邊對話')}>
          <Plus size={14} />
        </button>
      </div>
      {chats.length ? (
        <div className="neo-activity-scroll neo-job-rows" role="region" tabIndex={0} aria-label={uiText('側邊對話')}>
          {chats.map(chat => (
            <button key={chat.key} type="button" title={chat.title} onClick={() => open(chat.key)}>
              <MessageCircle size={14} />
              <span dir="auto">{chat.title}</span>
              <small>{uiText(chat.state ?? status(chat.items.at(-1)))}</small>
            </button>
          ))}
        </div>
      ) : <p className="neo-activity-empty">{uiText('目前沒有側邊對話')}</p>}
    </section>
  )
}

// Each page has its own composer. An uncertain reply is retried only with
// the same id and original turn, even if the user switched tabs mid-send.
export function SideQuestionPage({ page, store, chat, bridge, view, disabled, choices = [], parentModel, refreshModels }) {
  useLanguage()
  const anchor = sideAnchor(page)
  const items = chat?.items ?? []
  const last = items.at(-1)
  const active = last?.status === 'asking'
  const [draft, setDraft] = useState(() => store.sideDraft(page) ?? { text: '' })
  const [choice, setChoice] = useState(() => store.sideChoice(page))
  const current = choice ?? parentModel
  const route = choices.find(item => sameModel(item, current))
  const levels = route?.reasoningEfforts ?? []
  const stale = choice && (!route || (choice.reasoningEffort && !levels.includes(choice.reasoningEffort)))
  const [picker, choosePicker] = useState(null)
  const closePicker = useCallback(() => choosePicker(null), [])
  const modelButton = useRef(null)
  const effortButton = useRef(null)
  function select(value) {
    const model = choiceOf(value)
    setChoice(model)
    store.saveSideChoice(page, model)
    setError('')
    closePicker()
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const locked = useRef(false)
  const list = useRef(null)
  const pinned = useRef(true)
  const valid = !!anchor && anchor.birth === view.birth
  const known = draft.attempt && items.some(q => q.asideId === draft.attempt.id)
  const retry = draft.attempt && !known
  const canAsk = valid && !disabled && !active && !busy && (!stale || retry) && !!view.live && !view.unconfirmed &&
    !!draft.text.trim() && (!last || /^[A-Za-z0-9_-]{1,96}$/.test(anchor.id))
  function update(value) {
    setDraft(value)
    store.saveSideDraft(page, value.text ? value : null)
  }
  useEffect(() => {
    if (known) {
      setDraft({ text: '' })
      store.saveSideDraft(page, null)
      setError('')
    }
  }, [known, page, store])
  useEffect(() => {
    if (list.current && pinned.current) list.current.scrollTop = list.current.scrollHeight
  }, [last?.asideId, last?.preview, last?.status, last?.retry?.phase])
  async function send() {
    if (!canAsk || locked.current) return
    const id = draft.attempt?.id ?? (last ? asideReplyId(anchor.id, crypto.randomUUID()) : anchor.id)
    const attempt = draft.attempt ?? {
      kind: 'aside', id,
      payload: { asideId: id, text: draft.text, ifStartedAt: view.live.start, attemptBirth: view.birth,
        ...(choice && { selection: choice }) },
    }
    locked.current = true
    pinned.current = true
    setBusy(true)
    setError('')
    const pending = { text: draft.text, attempt }
    update(pending)
    try {
      const result = await bridge.deliver('aside', { sessionId: view.sessionId, ...attempt.payload })
      if (store.sideDraft(page) !== pending) return
      if (result?.ok && admissionMatches(attempt, result.value)) update({ text: '' })
      else if (refusedBeforeAdmission('aside', result)) {
        update({ text: draft.text })
        setError(result.error.message || uiText('旁問未送出，原文已保留。'))
      } else setError(uiText('旁問送出狀態待確認。可用原識別碼重試。'))
    } catch {
      if (store.sideDraft(page) === pending) setError(uiText('旁問送出狀態待確認。可用原識別碼重試。'))
    } finally {
      locked.current = false
      setBusy(false)
    }
  }
  async function stop() {
    if (!valid || !last?.listening || locked.current) return
    locked.current = true
    setBusy(true)
    try {
      await bridge.request('cancelAside', { sessionId: view.sessionId, asideId: last.asideId })
    } catch { setError(uiText('無法停止旁問，請確認目前狀態。')) }
    finally { locked.current = false; setBusy(false) }
  }
  if (!valid) return <p className="neo-agent-hint">{uiText('這個側邊對話不屬於目前會話。')}</p>
  return (
    <section className="neo-side-chat" aria-label={uiText('側邊對話')}>
      <div ref={list} className="neo-side-chat-body" onScroll={({ currentTarget: el }) => {
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36
      }}>
        {!last && <div className="neo-side-chat-empty"><MessageCircle size={20} />
          <strong>{uiText('側邊對話')}</strong>
          <p>{uiText('可詢問主回合的進度，回答只留在這裡。每次旁問都會使用模型。')}</p>
        </div>}
        {items.map(item => (
          <article key={item.asideId}>
            <div className="neo-side-question-text" dir="auto">{item.text}</div>
            <div className="neo-member-result" dir="auto">
              <Markdown remarkPlugins={[messageMarkdown]} skipHtml disallowedElements={['img', 'a', 'input']} unwrapDisallowed>
                {item.answer ?? item.preview ?? ''}
              </Markdown>
            </div>
            {item.status !== 'completed' && (
              item.retry && (item.status === 'asking' || item.status === item.retry.phase)
                ? <RetryProgress retry={item.retry} offline={disabled}
                    live={item.listening && { inputId: item.asideId, start: item.admitted }}
                    stopping={busy} />
                : <small role="status">{uiText(status(item))} {item.code}</small>
            )}
          </article>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      {stale && <p role="alert">{uiText('旁問模型或思考強度已不可用，請重新選擇。')}</p>}
      {!view.live && !active && <p role="status">{uiText('主回合進行時可以送出旁問。')}</p>}
      <form onSubmit={e => { e.preventDefault(); void send() }}>
        <textarea aria-label={uiText('旁問')} placeholder={uiText('輸入旁問…')} rows={2}
          value={draft.text} disabled={busy || !!retry} onChange={e => update({text: e.target.value})}
          onKeyDown={e => {
            e.stopPropagation()
            if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey ||
                e.nativeEvent.isComposing || e.keyCode === 229) return
            e.preventDefault()
            void send()
          }} />
        <div className="neo-aside-tools">
          {choice && <button type="button" disabled={busy || !!retry} onClick={() => select(undefined)}
            title={uiText('跟隨主回合模型')} aria-label={uiText('跟隨主回合模型')}><RotateCcw size={13} /></button>}
          <button ref={modelButton} type="button" className="neo-aside-model" disabled={busy || !!retry}
            title={current?.model ?? uiText('跟隨主回合模型')} aria-label={uiText('旁問模型')}
            aria-expanded={picker === 'models'} aria-haspopup="dialog"
            onClick={() => choosePicker(picker === 'models' ? null : 'models')}>
            <span>{route?.label || current?.model || uiText('跟隨主回合模型')}</span><ChevronDown size={12} />
          </button>
          {!!levels.length && <button ref={effortButton} type="button" disabled={busy || !!retry}
            aria-label={uiText('旁問思考強度')} aria-expanded={picker === 'effort'} aria-haspopup="dialog"
            onClick={() => choosePicker(picker === 'effort' ? null : 'effort')}>
            <Brain size={13} />{uiText(effortText(current?.reasoningEffort))}
          </button>}
        </div>
        {active && last.listening ? (
          <button type="button" aria-label={uiText('停止旁問')} disabled={busy || disabled} onClick={() => void stop()}>
            <Square size={13} />
          </button>
        ) : (
          <button type="submit" aria-label={uiText(retry ? '重試旁問' : '送出旁問')} disabled={!canAsk}>
            <ArrowUp size={16} />
          </button>
        )}
      </form>
      {picker && <ModelPicker key={picker} kind={picker} menuId="neo-aside-picker"
        trigger={picker === 'effort' ? effortButton : modelButton}
        directory={{ choices }} current={current} levels={levels} close={closePicker}
        refresh={() => refreshModels?.()}
        choose={item => select(sameModel(item, current) ? current : item)}
        chooseEffort={value => select({ ...current, reasoningEffort: value })} />}
    </section>
  )
}
