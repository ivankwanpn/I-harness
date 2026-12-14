import React, { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Check, ChevronLeft, ChevronRight, Clock3, MessageCircleQuestion, Pencil, X } from 'lucide-react'
import { createQuestionDrafts, questionKey } from './question-drafts.mjs'

export function QuestionCard({ drafts, sessionScope, sessionId, item, reply, touch }) {
  const key = useMemo(() => questionKey(sessionScope, sessionId, item), [sessionScope, sessionId, item])
  const scoped =
    drafts &&
    sessionScope &&
    sessionId &&
    item.token &&
    item.requestId &&
    !item.sensitive &&
    (!item.scope || item.scope.sessionId === sessionId)
  const draft = useMemo(
    () => (scoped ? drafts.open(sessionScope, sessionId, key) : createQuestionDrafts().open(null, null, key)),
    [scoped, drafts, sessionScope, sessionId, key],
  )
  useLayoutEffect(draft.mount, [draft])
  const status = useSyncExternalStore(draft.subscribe, draft.status)
  if (status === 'closed') return null
  return (
    <QuestionForm
      key={draft.formId}
      item={item}
      reply={reply}
      touch={touch}
      draft={draft}
      busy={status === 'sending'}
    />
  )
}

const answered = (answer) => answer?.kind === 'option' || !!answer?.text?.trim()

function QuestionForm({ item, reply, touch, draft, busy }) {
  const { questions, requestId } = item
  const [index, move] = useState(draft.index),
    [answers, setAnswers] = useState(draft.answers),
    [error, issue] = useState('')
  useLayoutEffect(() => {
    draft.save(index, answers, questions)
  }, [draft, index, answers, questions])
  const title = useId(),
    current = questions[index]
  const chosen = answers[index]
  const full = questions.every((_, i) => answered(answers[i]))
  const touched = useRef(-Infinity)
  const options = useRef(null)
  const advance = () => {
    interact()
    move((v) => Math.min(v + 1, questions.length - 1))
  }
  const previous = () => {
    interact()
    move((v) => Math.max(v - 1, 0))
  }
  function interact() {
    const t = performance.now()
    if (item.deadline != null && t - touched.current >= 2000) {
      touched.current = t
      void touch?.(item.token)?.catch((e) => {
        if (e?.code === 'QUESTION_CLOSED') draft.close()
      })
    }
  }
  function select(next) {
    interact()
    setAnswers((previous) => {
      const updated = previous.slice()
      updated[index] = next
      return updated
    })
    issue('')
  }
  async function submit(status) {
    if ((status === 'answered' && !full) || !draft.begin()) return
    issue('')
    try {
      await reply(item.token, {
        requestId,
        status,
        ...(status === 'answered' && { answers }),
      })
      draft.close()
    } catch (e) {
      if (e.code === 'QUESTION_CLOSED') return draft.close()
      issue(e.message)
      draft.retry()
    }
  }
  return (
    <section
      className="neo-question-card"
      aria-label="問題"
      aria-labelledby={title}
      onKeyDown={(e) => {
        if (
          busy ||
          e.nativeEvent.isComposing ||
          e.keyCode === 229 ||
          e.altKey ||
          e.metaKey ||
          e.ctrlKey ||
          e.target.matches('input,textarea')
        )
          return
        if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key) && options.current?.contains(e.target)) {
          const buttons = [...options.current.querySelectorAll('button')]
          const index = buttons.indexOf(e.target)
          if (index >= 0) {
            e.preventDefault()
            const next =
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? buttons.length - 1
                  : (index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
            buttons[next]?.focus()
            interact()
          }
          return
        }
        if (/^[1-6]$/.test(e.key)) {
          const o = current.options[Number(e.key) - 1]
          if (o) {
            e.preventDefault()
            select({ questionId: current.id, kind: 'option', optionId: o.id })
          }
        }
      }}
    >
      <header>
        <span>
          <MessageCircleQuestion size={16} aria-hidden="true" />
          需要你的回覆{questions.length > 1 && ' · ' + (index + 1) + ' / ' + questions.length}
        </span>
        <button type="button" aria-label="略過並關閉問題" disabled={busy} onClick={() => submit('dismissed')}>
          <X size={15} />
        </button>
      </header>
      <h3 id={title}>{current.question}</h3>
      {item.deadline != null && (
        <small className="neo-question-deadline">
          <Clock3 size={12} aria-hidden="true" /> 若沒有回應，
          {new Date(item.deadline).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} 自動略過
        </small>
      )}
      <div
        ref={options}
        className="neo-question-options"
        role="group"
        aria-label={current.label || current.question}
      >
        {current.options.map((o, i) => (
          <button
            key={o.id}
            type="button"
            disabled={busy}
            aria-pressed={chosen?.kind === 'option' && chosen.optionId === o.id}
            onClick={() => select({ questionId: current.id, kind: 'option', optionId: o.id })}
          >
            <kbd aria-hidden="true">{i + 1}</kbd>
            <span>
              {o.label}
              {o.description && <small>{o.description}</small>}
            </span>
            {chosen?.optionId === o.id && <Check size={15} />}
          </button>
        ))}
      </div>
      <footer>
        <label>
          <Pencil size={14} />
          <input
            type="text"
            autoComplete="off"
            disabled={busy}
            aria-label="自行輸入回覆"
            placeholder="或自行輸入回覆"
            onKeyDown={(e) => {
              if (
                e.key !== 'Enter' ||
                e.nativeEvent.isComposing ||
                e.keyCode === 229 ||
                e.shiftKey ||
                e.metaKey ||
                e.altKey ||
                e.ctrlKey
              )
                return
              e.preventDefault()
              if (full) void submit('answered')
              else if (answered(chosen) && index < questions.length - 1) advance()
            }}
            value={chosen?.text ?? ''}
            onChange={(e) => select({ questionId: current.id, kind: 'text', text: e.target.value })}
          />
        </label>
        {questions.length > 1 && (
          <>
            <button type="button" disabled={busy || index === 0} onClick={previous} aria-label="上一題">
              <ChevronLeft size={14} />
            </button>
            <button
              type="button"
              disabled={busy || index === questions.length - 1}
              onClick={advance}
              aria-label="下一題"
            >
              <ChevronRight size={14} />
            </button>
          </>
        )}
        <button type="button" className="neo-skip" disabled={busy} onClick={() => submit('dismissed')}>
          略過
        </button>
        <button
          type="button"
          className="neo-question-send"
          disabled={busy || !full}
          onClick={() => submit('answered')}
        >
          {busy ? '處理中…' : '傳送'}
        </button>
      </footer>
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
